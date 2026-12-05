import type { ConfirmOrderPaymentResult } from "@/lib/payments/confirmOrderPayment";
import { sendOrderDeliveryEmail } from "@/lib/mail/sendOrderDeliveryEmail";
import { sendOrderConfirmedEmail } from "@/lib/mail/sendOrderConfirmedEmail";
import { notifyAdmin } from "@/lib/notifications/notifyAdmin";

// Ponto único chamado pelos 5 lugares que confirmam pagamento (webhook,
// pay, check-payment, mock-confirm-payment, confirmação manual do admin)
// — antes cada um só disparava sendOrderDeliveryEmail (e só quando havia
// item digital entregue, deixando pedido 100% físico sem NENHUM email).
// Agora sempre dispara o resumo genérico "Pedido confirmado" (item 2) e
// avisa o admin/dono de um pedido novo pago (item 2b), além de manter o
// email de entrega digital como já era. Nunca roda em reprocessamento
// idempemente (alreadyProcessed) — o cliente e o admin já foram
// avisados na primeira vez.
export async function sendPostPaymentEmails(result: ConfirmOrderPaymentResult, orderId: number): Promise<void> {
  if (result.alreadyProcessed) return;

  if (result.deliveredItems.length > 0 && result.customerEmail) {
    sendOrderDeliveryEmail({
      to: result.customerEmail,
      orderId,
      orderNumber: result.order?.order_number,
      items: result.deliveredItems,
    }).catch((err) => console.error(`[sendPostPaymentEmails] pedido #${orderId}: falha no email de entrega —`, err));
  }

  if (result.customerEmail) {
    sendOrderConfirmedEmail({ orderId, to: result.customerEmail }).catch((err) =>
      console.error(`[sendPostPaymentEmails] pedido #${orderId}: falha no email de pedido confirmado —`, err)
    );
  }

  const orderRef = result.order?.order_number || `#${orderId}`;
  notifyAdmin({
    type: "new_paid_order",
    title: `Novo pedido pago — ${orderRef}`,
    body: `O pedido ${orderRef} acabou de ser pago.`,
    data: { orderId },
    email: true,
  }).catch((err) => console.error(`[sendPostPaymentEmails] pedido #${orderId}: falha ao avisar admin —`, err));
}
