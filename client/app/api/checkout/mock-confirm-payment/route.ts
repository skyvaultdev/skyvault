"use server";

import { getDB } from "@/lib/database/db";
import { fail, ok } from "@/lib/api/response";
import { requireCustomer } from "@/lib/auth/customer";
import { confirmOrderPayment } from "@/lib/payments/confirmOrderPayment";
import { sendPostPaymentEmails } from "@/lib/payments/sendPostPaymentEmails";
import { logDeliveryFailure } from "@/lib/payments/deliveryFailures";
import { config } from "@/config/configuration";
import { readJsonBody } from "@/lib/api/readJsonBody";

// Endpoint de teste — simula o webhook que o Mercado Pago mandaria quando
// um Pix/boleto pendente é pago (cartão já confirma na hora, em
// /api/checkout/pay). Só existe fora de produção e com o provider em modo
// mock explícito (PAYMENT_PROVIDER=mock) — em qualquer outro cenário nem
// aparece (404), pra não ter como "descobrir" essa rota em produção. O
// cliente só pode "confirmar" o próprio pedido, e só se ele já tem uma
// payment_transactions sua com provider = 'mock' — um pedido sem nenhuma
// tentativa de pagamento, ou cobrado de verdade (provider='mercadopago'),
// nunca pode ser "confirmado" por aqui, senão dava pra desbloquear uma
// compra sem pagar.
export async function POST(req: Request) {
  try {
    if (process.env.NODE_ENV === "production" || config.payments.provider !== "mock") {
      return fail("NOT_FOUND", 404);
    }

    const { userId, denied } = await requireCustomer();
    if (denied) return denied;

    const bodyResult = await readJsonBody(req);
    if (!bodyResult.ok) return bodyResult.response;
    const { orderId } = bodyResult.body;
    const orderIdNum = Number(orderId);
    if (!orderIdNum) return fail("INVALID_ORDER_ID", 400);

    const db = getDB();
    const ownerCheck = await db.query(
      `SELECT o.id, pt.provider
       FROM orders o
       JOIN payment_transactions pt ON pt.order_id = o.id
       WHERE o.id = $1 AND o.user_id = $2
       ORDER BY pt.created_at DESC
       LIMIT 1`,
      [orderIdNum, userId]
    );
    if (ownerCheck.rows.length === 0 || ownerCheck.rows[0].provider !== "mock") {
      return fail("ORDER_NOT_FOUND", 404);
    }

    // Mesmo padrão de tratamento de erro dos outros 3 pontos que chamam
    // confirmOrderPayment (webhook, pay, check-payment): se falhar aqui
    // dentro, não deixa cair no catch genérico do fim da rota sem rastro —
    // registra em delivery_failures pra reconciliação manual.
    let result;
    try {
      result = await confirmOrderPayment(orderIdNum);
    } catch (deliveryError) {
      await logDeliveryFailure(orderIdNum, "mock_confirm_payment", deliveryError);
      return fail("DELIVERY_FAILED", 500);
    }

    // Disparado sem await — mesmo padrão dos outros pontos que chamam
    // confirmOrderPayment, pra SMTP lento nunca travar a resposta.
    sendPostPaymentEmails(result, orderIdNum).catch((err) => console.error(`[mock-confirm-payment] pedido #${orderIdNum}: falha nos emails pós-pagamento —`, err));

    return ok({ order: result.order, deliveredItems: result.deliveredItems });
  } catch (error) {
    console.error("Erro ao confirmar pagamento (mock):", error);
    return fail("MOCK_CONFIRM_INTERNAL_ERROR", 500);
  }
}
