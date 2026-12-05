import { withTransaction } from "@/lib/database/db";
import { createNotification } from "@/lib/notifications/createNotification";
import { notifyAdmin } from "@/lib/notifications/notifyAdmin";
import { refundMercadoPagoPayment, type RefundResult } from "@/lib/payments/mercadoPagoProvider";
import { sendOversoldRefundEmail } from "@/lib/mail/sendOversoldRefundEmail";

export type OversoldOutcome =
  | { outcome: "skipped" }
  | { outcome: "refunded" }
  | { outcome: "failed"; message: string; uncertain: boolean };

function money(value: number | string): string {
  return `R$ ${Number(value).toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
}

// Chave fixa por pedido: se o processo cair depois de pedir o estorno e
// antes de gravar o resultado, a próxima tentativa manda a MESMA chave e
// o Mercado Pago devolve o estorno já feito em vez de estornar de novo.
// Timeout/erro de rede/5xx: a chamada pode ter chegado ao Mercado Pago.
// Reembolsar à mão sem conferir poderia devolver o dinheiro duas vezes.
export const UNCERTAIN_REFUND_ADVICE =
  "o estorno pode ter sido feito — confira no painel do Mercado Pago antes de reembolsar manualmente.";

export function oversellRefundIdempotencyKey(orderId: number): string {
  return `oversell-refund-order-${orderId}`;
}

// Correção 3: pedido pago em que faltou estoque pra atender tudo
// (confirmOrderPayment devolveu oversold = true e deixou
// oversell_refund_status = 'pending'). Decisão de negócio: cancela o
// pedido INTEIRO e reembolsa o valor total — sem reembolso parcial.
//
// Idempotente: trava o pedido (FOR UPDATE) e só age se ainda estiver
// 'pending'. Chamadas concorrentes esperam a trava e, quando entram, já
// encontram 'refunded'/'failed' e não fazem nada. A trava fica presa
// durante a chamada ao Mercado Pago de propósito — é o que garante que
// dois processos nunca peçam o estorno ao mesmo tempo.
//
// Nada de estoque é devolvido aqui: no fluxo de overselling o
// confirmOrderPayment não debitou nada.
//
// Sem DDL em tempo de execução neste caminho (nenhum ensure*): ALTER
// TABLE exige ser dono da tabela mesmo quando a coluna já existe, e uma
// falha de permissão aqui deixaria o pedido preso sem reembolso. As
// colunas (oversell_refund_status, attention_note) e a tabela
// notifications vêm das migrações / DB_atual.sql.
//
// Pedido que ficou 'pending' (processo caiu, banco fora, restart no
// deploy) é retomado pela cron /api/internal/cron/oversell-refunds.
export async function handleOversoldOrder(orderId: number): Promise<OversoldOutcome> {
  const result = await withTransaction(async (client) => {
    const orderRes = await client.query(
      `SELECT o.id, o.user_id, o.status, o.total, o.order_number, o.attention_note, o.oversell_refund_status,
              u.email AS customer_email
       FROM orders o LEFT JOIN users u ON u.id = o.user_id
       WHERE o.id = $1 FOR UPDATE OF o`,
      [orderId]
    );
    const order = orderRes.rows[0];
    if (!order || order.status !== "paid" || order.oversell_refund_status !== "pending") {
      return { outcome: "skipped" as const };
    }

    const txRes = await client.query(
      `SELECT id, provider, provider_txid FROM payment_transactions
       WHERE order_id = $1 AND status = 'paid'
       ORDER BY created_at DESC LIMIT 1`,
      [orderId]
    );
    const tx = txRes.rows[0];

    let refund: RefundResult;
    if (tx?.provider === "mercadopago" && tx.provider_txid) {
      refund = await refundMercadoPagoPayment(tx.provider_txid, { idempotencyKey: oversellRefundIdempotencyKey(orderId) });
    } else if (tx?.provider === "mock") {
      // Pagamento de teste (MockPaymentProvider) — não existe dinheiro de
      // verdade pra devolver.
      refund = { ok: true };
    } else {
      refund = {
        ok: false,
        message: "pagamento sem transação do Mercado Pago (ex.: confirmado manualmente) — não dá para estornar automaticamente",
        uncertain: false,
      };
    }

    const shortageNote = String(order.attention_note ?? "").replace(/^Estoque insuficiente — reembolso automático em andamento\.\s*/, "");
    const orderRef = order.order_number || `#${orderId}`;

    if (!refund.ok) {
      const action = refund.uncertain ? UNCERTAIN_REFUND_ADVICE : "Reembolse o cliente manualmente.";
      await client.query(
        `UPDATE orders SET oversell_refund_status = 'failed', attention_note = $2 WHERE id = $1`,
        [orderId, `Estoque insuficiente — REEMBOLSO AUTOMÁTICO FALHOU (${refund.message}). ${action} ${shortageNote}`]
      );
      return {
        outcome: "failed" as const, message: refund.message, uncertain: refund.uncertain,
        orderRef, total: order.total, shortageNote,
      };
    }

    if (tx) {
      await client.query(`UPDATE payment_transactions SET status = 'refunded', updated_at = NOW() WHERE id = $1`, [tx.id]);
    }
    await client.query(
      `UPDATE orders SET status = 'cancelled', oversell_refund_status = 'refunded', attention_note = NULL WHERE id = $1`,
      [orderId]
    );
    await createNotification(client, {
      userId: order.user_id,
      type: "order_update",
      title: `Pedido ${orderRef} cancelado e reembolsado`,
      body: `Um ou mais itens esgotaram antes da confirmação do pagamento. Reembolsamos o valor total (${money(order.total)}).`,
      data: { orderId },
    });
    return {
      outcome: "refunded" as const, orderRef, total: order.total, shortageNote,
      customerEmail: order.customer_email as string | null,
    };
  });

  if (result.outcome === "skipped") return result;

  if (result.outcome === "failed") {
    const action = result.uncertain
      ? `Atenção: ${UNCERTAIN_REFUND_ADVICE}`
      : "Reembolse o cliente manualmente pela aba Pedidos.";
    await notifyAdmin({
      type: "overselling_refund_failed",
      title: result.uncertain
        ? `Reembolso automático com resultado incerto — pedido ${result.orderRef}`
        : `Reembolso automático falhou — pedido ${result.orderRef}`,
      body:
        `O pedido ${result.orderRef} (${money(result.total)}) foi pago mas faltou estoque (${result.shortageNote}). ` +
        `O reembolso automático falhou: ${result.message}. ${action}`,
      data: { orderId, uncertain: result.uncertain },
      email: true,
      sentryError: new Error(
        `Reembolso automático de overselling ${result.uncertain ? "com resultado incerto" : "falhou"} (pedido #${orderId}): ${result.message}`
      ),
    }).catch((err) => console.error(`[handleOversoldOrder] pedido #${orderId}: falha ao avisar admin —`, err));
    return { outcome: "failed", message: result.message, uncertain: result.uncertain };
  }

  if (result.customerEmail) {
    await sendOversoldRefundEmail({ orderId, to: result.customerEmail }).catch((err) =>
      console.error(`[handleOversoldOrder] pedido #${orderId}: falha no email ao cliente —`, err)
    );
  }
  await notifyAdmin({
    type: "overselling_refunded",
    title: `Pedido ${result.orderRef} cancelado e reembolsado por falta de estoque`,
    body:
      `O pedido ${result.orderRef} foi pago mas faltou estoque (${result.shortageNote}). ` +
      `Cancelamos e reembolsamos automaticamente o valor total (${money(result.total)}); o cliente foi avisado.`,
    data: { orderId },
    email: true,
  }).catch((err) => console.error(`[handleOversoldOrder] pedido #${orderId}: falha ao avisar admin —`, err));
  return { outcome: "refunded" };
}
