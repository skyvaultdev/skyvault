import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { initApp } from "@/lib/database/init";
import { getDB } from "@/lib/database/db";

// Alertas de frete (correção 5), contra o banco real:
//   - fallback: no máximo 1 aviso a cada 6h POR TIPO (token recusado x
//     Melhor Envio indisponível), com texto deixando claro qual foi;
//   - lembretes de expiração do token: aos 15 e aos 3 dias, sem repetir.
// notifyAdmin é substituído por um que só grava a linha em
// admin_notifications (o envio de email/Sentry dele é testado em
// notifyAdmin.test.ts); credenciais mockadas pra controlar o token (sem
// mexer no token salvo no banco).

type NotifyParams = { type: string; title: string; body: string; data?: Record<string, unknown> };
const notifyAdminMock = vi.fn(async (params: NotifyParams) => {
  await getDB().query(`INSERT INTO admin_notifications (type, title, body, data) VALUES ($1, $2, $3, $4)`, [
    params.type, params.title, params.body, params.data ? JSON.stringify(params.data) : null,
  ]);
});
vi.mock("@/lib/notifications/notifyAdmin", () => ({
  notifyAdmin: (params: NotifyParams) => notifyAdminMock(params),
}));

let currentToken: string | null = null;
vi.mock("./melhorEnvioCredentials", async (importOriginal) => {
  const original = await importOriginal<typeof import("./melhorEnvioCredentials")>();
  return {
    ...original,
    loadMelhorEnvioCredentials: async () => (currentToken ? { accessToken: currentToken, sandbox: true } : null),
  };
});

const { reportShippingFallback, getShippingTokenInvalidSince, sendTokenExpiryReminderIfDue } = await import("./shippingAlerts");
const { MelhorEnvioTokenError, MelhorEnvioUnavailableError } = await import("./melhorEnvioProvider");
const { ensureAdminNotificationsTable } = await import("@/lib/notifications/ensureAdminNotificationsTable");

const SHIPPING_TYPES = ["shipping_token_invalid", "shipping_provider_unavailable", "shipping_token_expiring"];
let credentialsRow: { id: number; updated_at: Date } | null = null;
let createdCredentialsRow = false;

function jwtExpiringAt(date: Date) {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ exp: Math.floor(date.getTime() / 1000) })}.assinatura`;
}
const DAY = 86_400_000;

async function clearShippingAlerts() {
  await getDB().query(`DELETE FROM admin_notifications WHERE type = ANY($1)`, [SHIPPING_TYPES]);
}

beforeAll(async () => {
  await initApp();
  await ensureAdminNotificationsTable();
  const res = await getDB().query(`SELECT id, updated_at FROM melhor_envio_credentials ORDER BY id DESC LIMIT 1`);
  credentialsRow = res.rows[0] ?? null;
  if (!credentialsRow) {
    // Banco sem credencial (ex.: CI): cria uma linha SEM token — não liga o
    // Melhor Envio pra ninguém (isMelhorEnvioConfigured exige token).
    const inserted = await getDB().query(
      `INSERT INTO melhor_envio_credentials (access_token_encrypted, sandbox) VALUES (NULL, true) RETURNING id, updated_at`
    );
    credentialsRow = inserted.rows[0];
    createdCredentialsRow = true;
  }
});

afterAll(async () => {
  await clearShippingAlerts();
  if (createdCredentialsRow) {
    await getDB().query(`DELETE FROM melhor_envio_credentials WHERE id = $1`, [credentialsRow!.id]);
  } else {
    await getDB().query(`UPDATE melhor_envio_credentials SET updated_at = $2 WHERE id = $1`, [credentialsRow!.id, credentialsRow!.updated_at]);
  }
  await (getDB() as unknown as { end: () => Promise<void> }).end();
});

beforeEach(async () => {
  notifyAdminMock.mockClear();
  currentToken = null;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await clearShippingAlerts();
  // Token "salvo" 1 dia atrás — antes de qualquer alerta deste teste.
  await getDB().query(`UPDATE melhor_envio_credentials SET updated_at = NOW() - interval '1 day' WHERE id = $1`, [credentialsRow!.id]);
});

describe("reportShippingFallback — token recusado", () => {
  it("avisa uma vez (email + Sentry + painel) com o texto de TOKEN RECUSADO; repetições em 6h não avisam", async () => {
    const error = new MelhorEnvioTokenError("rejected", 401);
    expect(await getShippingTokenInvalidSince()).toBeNull();

    expect(await reportShippingFallback(error)).toBe("alerted");
    const call = notifyAdminMock.mock.calls[0][0] as NotifyParams & { email: boolean; sentryError: unknown };
    expect(call).toMatchObject({ type: "shipping_token_invalid", email: true, sentryError: error });
    expect(call.title).toBe("Token do Melhor Envio recusado — frete pela tabela fixa");
    expect(call.body).toMatch(/^Token recusado: o Melhor Envio respondeu HTTP 401/);
    expect(call.body).toContain('"Frete padrão"');
    expect(call.body).not.toMatch(/indisponível/);
    expect(await getShippingTokenInvalidSince()).toBeInstanceOf(Date);

    expect(await reportShippingFallback(error)).toBe("throttled");
    expect(notifyAdminMock).toHaveBeenCalledOnce();
  });

  it("depois de 6h sem resolver, avisa de novo", async () => {
    await getDB().query(
      `INSERT INTO admin_notifications (type, title, created_at) VALUES ('shipping_token_invalid', 'antigo', NOW() - interval '7 hours')`
    );
    expect(await reportShippingFallback(new MelhorEnvioTokenError("rejected", 401))).toBe("alerted");
  });

  it("salvar um token novo limpa o aviso do painel; se o novo também falhar, avisa na hora", async () => {
    expect(await reportShippingFallback(new MelhorEnvioTokenError("rejected", 401))).toBe("alerted");
    await getDB().query(`UPDATE melhor_envio_credentials SET updated_at = NOW() + interval '1 second' WHERE id = $1`, [credentialsRow!.id]);
    expect(await getShippingTokenInvalidSince()).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await reportShippingFallback(new MelhorEnvioTokenError("rejected", 401))).toBe("alerted");
    expect(notifyAdminMock).toHaveBeenCalledTimes(2);
  });
});

describe("reportShippingFallback — Melhor Envio indisponível", () => {
  it("texto de INDISPONÍVEL (não de token), tipo próprio, e não acende o aviso de token do painel", async () => {
    const error = new MelhorEnvioUnavailableError("timeout");
    expect(await reportShippingFallback(error)).toBe("alerted");

    const call = notifyAdminMock.mock.calls[0][0] as NotifyParams & { email: boolean; sentryError: unknown };
    expect(call).toMatchObject({ type: "shipping_provider_unavailable", email: true, sentryError: error, data: { kind: "timeout" } });
    expect(call.title).toBe("Melhor Envio indisponível — frete pela tabela fixa");
    expect(call.body).toMatch(/^Melhor Envio indisponível: Melhor Envio não respondeu em 8s\./);
    expect(call.body).not.toMatch(/Token recusado/);
    expect(await getShippingTokenInvalidSince()).toBeNull();

    expect(await reportShippingFallback(new MelhorEnvioUnavailableError("http", 503))).toBe("throttled");
  });

  it("o limite de 6h é por tipo: uma queda não esconde um token recusado (e vice-versa)", async () => {
    expect(await reportShippingFallback(new MelhorEnvioUnavailableError("network"))).toBe("alerted");
    expect(await reportShippingFallback(new MelhorEnvioTokenError("rejected", 401))).toBe("alerted");
    expect(await reportShippingFallback(new MelhorEnvioUnavailableError("network"))).toBe("throttled");
    expect(await reportShippingFallback(new MelhorEnvioTokenError("rejected", 403))).toBe("throttled");
    expect(notifyAdminMock.mock.calls.map((c) => (c[0] as NotifyParams).type)).toEqual([
      "shipping_provider_unavailable",
      "shipping_token_invalid",
    ]);
  });
});

describe("sendTokenExpiryReminderIfDue — aviso de expiração por email", () => {
  const now = new Date("2027-01-01T12:00:00Z");

  it("aos 15 dias avisa uma vez; repetir não reenvia; aos 3 dias avisa de novo; depois não repete", async () => {
    currentToken = jwtExpiringAt(new Date(now.getTime() + 20 * DAY));
    expect(await sendTokenExpiryReminderIfDue(now)).toEqual({ status: "not_due" });

    const day15 = new Date(now.getTime() + 5 * DAY); // faltam 15
    expect(await sendTokenExpiryReminderIfDue(day15)).toEqual({ status: "sent", stage: 15, daysLeft: 15 });
    const first = notifyAdminMock.mock.calls[0][0] as NotifyParams & { email: boolean };
    expect(first).toMatchObject({ type: "shipping_token_expiring", email: true });
    expect(first.title).toBe("Token do Melhor Envio expira em 15 dia(s)");
    expect(first.body).toContain("21/01/2027");

    expect(await sendTokenExpiryReminderIfDue(new Date(day15.getTime() + 6 * 3600_000))).toEqual({ status: "already_sent" });
    expect(await sendTokenExpiryReminderIfDue(new Date(now.getTime() + 10 * DAY))).toEqual({ status: "already_sent" }); // faltam 10

    const day3 = new Date(now.getTime() + 17 * DAY); // faltam 3
    expect(await sendTokenExpiryReminderIfDue(day3)).toEqual({ status: "sent", stage: 3, daysLeft: 3 });
    expect(await sendTokenExpiryReminderIfDue(new Date(now.getTime() + 18 * DAY))).toEqual({ status: "already_sent" });
    expect(notifyAdminMock).toHaveBeenCalledTimes(2);
  });

  it("primeira checagem já com ≤ 3 dias: manda só o de 3 (e nunca o de 15 depois)", async () => {
    currentToken = jwtExpiringAt(new Date(now.getTime() + 2 * DAY));
    expect(await sendTokenExpiryReminderIfDue(now)).toEqual({ status: "sent", stage: 3, daysLeft: 2 });
    expect(await sendTokenExpiryReminderIfDue(new Date(now.getTime() + 3600_000))).toEqual({ status: "already_sent" });
    expect(notifyAdminMock).toHaveBeenCalledOnce();
  });

  it("token NOVO (outra data de expiração) recomeça os avisos", async () => {
    currentToken = jwtExpiringAt(new Date(now.getTime() + 10 * DAY));
    expect((await sendTokenExpiryReminderIfDue(now)).status).toBe("sent");

    currentToken = jwtExpiringAt(new Date(now.getTime() + 12 * DAY));
    expect(await sendTokenExpiryReminderIfDue(now)).toEqual({ status: "sent", stage: 15, daysLeft: 12 });
    expect(notifyAdminMock).toHaveBeenCalledTimes(2);
  });

  it("sem token, token sem validade (não-JWT) ou já expirado: não manda nada", async () => {
    currentToken = null;
    expect(await sendTokenExpiryReminderIfDue(now)).toEqual({ status: "no_token" });
    currentToken = "token-opaco";
    expect(await sendTokenExpiryReminderIfDue(now)).toEqual({ status: "no_expiry" });
    currentToken = jwtExpiringAt(new Date(now.getTime() - DAY));
    expect(await sendTokenExpiryReminderIfDue(now)).toEqual({ status: "expired" });
    expect(notifyAdminMock).not.toHaveBeenCalled();
  });
});
