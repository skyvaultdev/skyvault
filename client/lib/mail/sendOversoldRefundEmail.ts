import { getDB } from "@/lib/database/db";
import { getMailTransporter } from "@/lib/mail/transporter";
import { loadStoreBranding, buildBrandedEmailHtml, emailParagraph, emailItemsList } from "@/lib/mail/emailTemplate";
import { reportMailFailure } from "@/lib/mail/reportMailFailure";

function money(value: number | string): string {
  return `R$ ${Number(value).toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
}

// Avisa o cliente que o pedido foi cancelado e reembolsado por falta de
// estoque (correção 3). Só é chamado depois que o reembolso automático
// deu certo — se falhar, quem fala com o cliente é o staff (o aviso vai
// pro admin, ver handleOversoldOrder).
export async function sendOversoldRefundEmail(params: { orderId: number; to: string }): Promise<boolean> {
  const db = getDB();
  const branding = await loadStoreBranding();
  if (!branding) return false;

  const orderRes = await db.query(`SELECT order_number, total FROM orders WHERE id = $1`, [params.orderId]);
  const order = orderRes.rows[0];
  if (!order) return false;

  const itemsRes = await db.query(
    `SELECT product_name, variation_name, quantity FROM order_items WHERE order_id = $1 ORDER BY id`,
    [params.orderId]
  );
  const items = itemsRes.rows.map((row) => ({
    name: row.variation_name ? `${row.product_name} (${row.variation_name})` : row.product_name,
    quantity: row.quantity,
  }));

  const orderRef = order.order_number || `#${params.orderId}`;
  const bodyHtml =
    emailParagraph(
      `Pedimos desculpas: um ou mais itens do seu pedido <strong style="color:#fff;">${orderRef}</strong> esgotaram ` +
        `antes da confirmação do pagamento. Por isso cancelamos o pedido inteiro:`
    ) +
    emailItemsList(items) +
    emailParagraph(`Reembolsamos o valor total: <strong style="color:#fff;">${money(order.total)}</strong>.`) +
    emailParagraph(
      "PIX costuma voltar na hora. No cartão, o estorno pode levar até duas faturas para aparecer, conforme o banco emissor.",
      true
    );

  const html = buildBrandedEmailHtml({
    branding,
    headerSubtitle: "Pedido cancelado",
    title: "Pedido cancelado e reembolsado",
    bodyHtml,
  });

  try {
    await getMailTransporter().sendMail({
      from: process.env.EMAIL_USER,
      to: params.to,
      subject: `Pedido cancelado e reembolsado — ${orderRef}`,
      attachments: branding.logoAttachment ? [branding.logoAttachment] : [],
      html,
    });
    return true;
  } catch (error) {
    console.error(`Erro ao enviar email de reembolso por falta de estoque (#${params.orderId}):`, error);
    reportMailFailure(error, { stage: "sendOversoldRefundEmail", orderId: params.orderId });
    return false;
  }
}
