import { getDB } from "@/lib/database/db";
import { notifyAdmin } from "@/lib/notifications/notifyAdmin";
import { ensureAdminNotificationsTable } from "@/lib/notifications/ensureAdminNotificationsTable";
import { loadMelhorEnvioCredentials, readTokenExpiry } from "./melhorEnvioCredentials";
import type { MelhorEnvioTokenError, MelhorEnvioUnavailableError } from "./melhorEnvioProvider";

// Um alerta a cada 6h no máximo, POR TIPO, enquanto o problema durar —
// sem isso, cada cotação de cada cliente (página de produto, carrinho,
// checkout) mandaria um email e um evento pro Sentry. Duas cotações no
// exato mesmo instante podem gerar 2 avisos — aceitável; o limite existe
// pra evitar centenas, não pra garantir exatamente 1.
export const SHIPPING_ALERT_INTERVAL_HOURS = 6;

export type ShippingAlertResult = "alerted" | "throttled";

const FALLBACK_NOTE =
  'Enquanto isso, o checkout está oferecendo uma única opção "Frete padrão" com preço e prazo da tabela fixa ' +
  "(por peso), que pode não bater com o preço real da etiqueta.";

// Avisa o dono que o frete caiu na tabela fixa: Sentry + email
// (contact_email) + notificação no painel (via notifyAdmin). Tipos
// separados de propósito:
//   - shipping_token_invalid: token recusado/ilegível — precisa de ação
//     do dono (gerar token novo); acende o aviso da aba Transportadoras;
//   - shipping_provider_unavailable: Melhor Envio fora do ar — costuma
//     passar sozinho; não acende o aviso de token.
export async function reportShippingFallback(
  error: MelhorEnvioTokenError | MelhorEnvioUnavailableError
): Promise<ShippingAlertResult> {
  await ensureAdminNotificationsTable();
  const isToken = error.name === "MelhorEnvioTokenError";
  const type = isToken ? "shipping_token_invalid" : "shipping_provider_unavailable";

  // Token: um token novo salvo depois do último alerta "zera" o limite —
  // se o novo também falhar, o dono fica sabendo na hora.
  const recent = await getDB().query(
    `SELECT 1 FROM admin_notifications
     WHERE type = $1
       AND created_at > NOW() - ($2 || ' hours')::interval
       AND ($3::boolean = false
            OR created_at > COALESCE((SELECT MAX(updated_at) FROM melhor_envio_credentials), '-infinity'::timestamptz))
     LIMIT 1`,
    [type, SHIPPING_ALERT_INTERVAL_HOURS, isToken]
  );
  if (recent.rows.length > 0) {
    console.warn(`[shipping] ${error.message} Frete pela tabela fixa (alerta já enviado nas últimas ${SHIPPING_ALERT_INTERVAL_HOURS}h).`);
    return "throttled";
  }

  const tokenError = error as MelhorEnvioTokenError;
  const title = isToken
    ? "Token do Melhor Envio recusado — frete pela tabela fixa"
    : "Melhor Envio indisponível — frete pela tabela fixa";
  const body = isToken
    ? `${
        tokenError.kind === "rejected"
          ? `Token recusado: o Melhor Envio respondeu HTTP ${tokenError.httpStatus} (token inválido, expirado ou revogado).`
          : "Token recusado: o token salvo não pôde ser lido (a chave de criptografia do servidor pode ter mudado)."
      } ${FALLBACK_NOTE} Gere um token novo no Melhor Envio e salve na aba Transportadoras.`
    : `Melhor Envio indisponível: ${error.message} ${FALLBACK_NOTE} Não é preciso fazer nada se for passageiro — ` +
      `as cotações voltam ao Melhor Envio sozinhas assim que ele responder. Se continuar, confira o status do Melhor Envio.`;

  await notifyAdmin({
    type,
    title,
    body,
    data: { kind: error.kind, httpStatus: error.httpStatus },
    email: true,
    sentryError: error,
  });
  return "alerted";
}

// Pro aviso da aba Transportadoras: token marcado como inválido se houve
// alerta de token DEPOIS do último token salvo. Salvar um token novo faz o
// aviso sumir sozinho. Indisponibilidade não entra aqui.
export async function getShippingTokenInvalidSince(): Promise<Date | null> {
  await ensureAdminNotificationsTable();
  const res = await getDB().query(
    `SELECT MAX(created_at) AS since FROM admin_notifications
     WHERE type = 'shipping_token_invalid'
       AND created_at > COALESCE((SELECT MAX(updated_at) FROM melhor_envio_credentials), '-infinity'::timestamptz)`
  );
  return res.rows[0]?.since ? new Date(res.rows[0].since) : null;
}

// Lembretes de expiração do token (lida do próprio JWT — o Melhor Envio
// não tem endpoint de validade). Dois avisos por token: aos 15 e aos 3
// dias. Cada (token, etapa) só é avisado uma vez — a chave é a data de
// expiração do token, então um token novo recomeça do zero. Se a primeira
// checagem já cair com ≤ 3 dias, manda só o de 3 (o de 15 perdeu o
// sentido). Token já expirado: nada aqui — a cotação recusa e o alerta de
// token recusado cobre.
export const TOKEN_EXPIRY_REMINDER_DAYS = [15, 3] as const;

export type TokenExpiryReminderResult =
  | { status: "no_token" | "no_expiry" | "expired" | "not_due" | "already_sent" }
  | { status: "sent"; stage: number; daysLeft: number };

export async function sendTokenExpiryReminderIfDue(now: Date = new Date()): Promise<TokenExpiryReminderResult> {
  await ensureAdminNotificationsTable();

  let token: string | null = null;
  try {
    token = (await loadMelhorEnvioCredentials())?.accessToken ?? null;
  } catch {
    return { status: "no_token" }; // ilegível — o alerta de token recusado cobre
  }
  if (!token) return { status: "no_token" };

  const expiresAt = readTokenExpiry(token);
  if (!expiresAt) return { status: "no_expiry" };

  const msLeft = expiresAt.getTime() - now.getTime();
  if (msLeft <= 0) return { status: "expired" };
  const daysLeft = Math.ceil(msLeft / 86_400_000);

  const due = [...TOKEN_EXPIRY_REMINDER_DAYS].filter((d) => daysLeft <= d);
  if (due.length === 0) return { status: "not_due" };
  const stage = Math.min(...due);

  const sent = await getDB().query(
    `SELECT 1 FROM admin_notifications
     WHERE type = 'shipping_token_expiring'
       AND data->>'expiresAt' = $1
       AND (data->>'stage')::int <= $2
     LIMIT 1`,
    [expiresAt.toISOString(), stage]
  );
  if (sent.rows.length > 0) return { status: "already_sent" };

  const dateLabel = expiresAt.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
  await notifyAdmin({
    type: "shipping_token_expiring",
    title: `Token do Melhor Envio expira em ${daysLeft} dia(s)`,
    body:
      `O token do Melhor Envio salvo na aba Transportadoras expira em ${dateLabel} (faltam ${daysLeft} dia(s)). ` +
      `Gere um token novo no Melhor Envio e salve na aba Transportadoras antes disso — depois que expirar, o ` +
      `checkout passa a oferecer só o "Frete padrão" da tabela fixa até um token novo ser salvo.`,
    data: { stage, expiresAt: expiresAt.toISOString(), daysLeft },
    email: true,
  });
  return { status: "sent", stage, daysLeft };
}
