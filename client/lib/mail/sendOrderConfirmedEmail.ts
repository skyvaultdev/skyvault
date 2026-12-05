import { getDB } from "@/lib/database/db";
import { getMailTransporter } from "@/lib/mail/transporter";
import { loadStoreBranding, buildBrandedEmailHtml, emailParagraph, emailItemsList } from "@/lib/mail/emailTemplate";
import { reportMailFailure } from "@/lib/mail/reportMailFailure";

function money(value: number | string): string {
  return `R$ ${Number(value).toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
}

// Email genérico de "pedido confirmado" — dispara pra TODO pedido pago
// (físico, digital ou misto), sempre que confirmOrderPayment processa de
// verdade (nunca em reprocessamento idempotente). Item 2 do pacote de
// correções: antes, um pedido 100% físico não recebia nenhum email na
// confirmação (o único email existente, sendOrderDeliveryEmail, só
// dispara quando há item digital entregue). Esse aqui continua separado
// do de entrega — mostra resumo/valores/endereço, não o conteúdo digital
// em si.
export async function sendOrderConfirmedEmail(params: { orderId: number; to: string }): Promise<boolean> {
  const db = getDB();
  const branding = await loadStoreBranding();
  if (!branding) return false;

  const orderRes = await db.query(
    `SELECT o.order_number, o.subtotal, o.discount, o.shipping_fee, o.total,
            sa.recipient_name, sa.cep, sa.street, sa.number, sa.complement, sa.neighborhood, sa.city, sa.state
     FROM orders o LEFT JOIN shipping_addresses sa ON sa.id = o.shipping_address_id
     WHERE o.id = $1`,
    [params.orderId]
  );
  const order = orderRes.rows[0];
  if (!order) return false;

  const itemsRes = await db.query(
    `SELECT product_name, variation_name, quantity FROM order_items WHERE order_id = $1`,
    [params.orderId]
  );
  const items = itemsRes.rows.map((row) => ({
    name: row.variation_name ? `${row.product_name} (${row.variation_name})` : row.product_name,
    quantity: row.quantity,
  }));

  const orderRef = order.order_number || `#${params.orderId}`;
  const hasAddress = !!order.recipient_name;

  const totalsLine = [
    `Subtotal: ${money(order.subtotal)}`,
    Number(order.discount) > 0 ? `Desconto: -${money(order.discount)}` : null,
    Number(order.shipping_fee) > 0 ? `Frete: ${money(order.shipping_fee)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const addressBlock = hasAddress
    ? emailParagraph(
        `Endereço de entrega: ${order.street}, ${order.number}` +
          `${order.complement ? ` - ${order.complement}` : ""} - ${order.neighborhood}, ${order.city}/${order.state} - CEP ${order.cep}`,
        true
      )
    : "";

  const nextStepsLine = hasAddress
    ? "Você vai receber um novo email quando o pedido for enviado, com o código de rastreio."
    : "O conteúdo digital é entregue automaticamente — confira seu email e a área \"Meus pedidos\".";

  const bodyHtml =
    emailParagraph(`Seu pedido <strong style="color:#fff;">${orderRef}</strong> foi confirmado. Resumo:`) +
    emailItemsList(items) +
    emailParagraph(`${totalsLine} · Total: <strong style="color:#fff;">${money(order.total)}</strong>`) +
    addressBlock +
    emailParagraph(nextStepsLine, true);

  const html = buildBrandedEmailHtml({
    branding,
    headerSubtitle: "Confirmação de pedido",
    title: "Pedido confirmado",
    bodyHtml,
  });

  try {
    await getMailTransporter().sendMail({
      from: process.env.EMAIL_USER,
      to: params.to,
      subject: `Pedido confirmado — ${orderRef}`,
      attachments: branding.logoAttachment ? [branding.logoAttachment] : [],
      html,
    });
    return true;
  } catch (error) {
    console.error(`Erro ao enviar email de pedido confirmado (#${params.orderId}):`, error);
    reportMailFailure(error, { stage: "sendOrderConfirmedEmail", orderId: params.orderId });
    return false;
  }
}
