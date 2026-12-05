import type { Pool, PoolClient } from "pg";
import { getDB } from "@/lib/database/db";
import { getMailTransporter } from "@/lib/mail/transporter";
import { loadStoreBranding, buildBrandedEmailHtml, emailParagraph } from "@/lib/mail/emailTemplate";
import { captureException } from "@/lib/observability/sentry";
import { ensureAdminNotificationsTable } from "@/lib/notifications/ensureAdminNotificationsTable";
import { reportMailFailure } from "@/lib/mail/reportMailFailure";

export type AdminNotificationType =
  | "new_paid_order"
  | "overselling_refunded"
  | "overselling_refund_failed"
  | "shipping_token_invalid"
  | "shipping_provider_unavailable"
  | "shipping_token_expiring";

// Aviso operacional pro dono/staff (não pro cliente) — usado hoje pelos
// itens 2 (pedido novo pago), 3 (reembolso automático de overselling
// falhou) e 5 (token do Melhor Envio inválido). Sempre grava a
// notificação in-app (admin_notifications, aparece no painel pra quem tem
// orders.manage); email e Sentry são opcionais por chamada porque nem
// todo aviso justifica incomodar por email (ex: pode fazer sentido só
// Sentry pra erro técnico recorrente) — mas o item do pedido é SEMPRE
// in-app, pra nunca depender só de email chegando.
export async function notifyAdmin(params: {
  client?: Pool | PoolClient;
  type: AdminNotificationType;
  title: string;
  body?: string | null;
  data?: Record<string, unknown> | null;
  email?: boolean;
  sentryError?: unknown;
}): Promise<void> {
  const db = params.client ?? getDB();
  await ensureAdminNotificationsTable();

  await db.query(
    `INSERT INTO admin_notifications (type, title, body, data) VALUES ($1, $2, $3, $4)`,
    [params.type, params.title, params.body ?? null, params.data ? JSON.stringify(params.data) : null]
  );

  if (params.sentryError !== undefined) {
    captureException(params.sentryError, { stage: "notifyAdmin", type: params.type, ...params.data });
  }

  if (params.email) {
    const branding = await loadStoreBranding();
    const contactRes = await getDB().query(`SELECT contact_email FROM store_settings ORDER BY id DESC LIMIT 1`);
    const to = contactRes.rows[0]?.contact_email;
    if (!branding || !to) {
      // Sem contact_email configurado (aba Jurídico/Dados legais), o
      // admin não recebe o email — mas isso não pode ficar invisível: a
      // notificação in-app já foi gravada acima, então o pagamento nunca
      // é afetado, só o canal de email desse aviso específico fica mudo.
      const message = `notifyAdmin: contact_email não configurado em store_settings — aviso "${params.title}" não pôde ser enviado por email (ficou só no painel).`;
      console.warn(message);
      captureException(new Error(message), { stage: "notifyAdmin.missingContactEmail", type: params.type });
      return;
    }

    const html = buildBrandedEmailHtml({
      branding,
      headerSubtitle: "Aviso da loja",
      title: params.title,
      bodyHtml: emailParagraph(params.body || params.title),
    });

    try {
      await getMailTransporter().sendMail({
        from: process.env.EMAIL_USER,
        to,
        subject: params.title,
        attachments: branding.logoAttachment ? [branding.logoAttachment] : [],
        html,
      });
    } catch (error) {
      console.error(`Erro ao enviar email de aviso admin (${params.type}):`, error);
      reportMailFailure(error, { stage: "notifyAdmin.email", type: params.type });
    }
  }
}
