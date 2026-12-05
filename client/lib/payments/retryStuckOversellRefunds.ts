import { getDB } from "@/lib/database/db";
import { captureException } from "@/lib/observability/sentry";
import { handleOversoldOrder, type OversoldOutcome } from "@/lib/payments/handleOversoldOrder";

export type RetryStuckOversellRefundsResult = {
  processed: Array<{ orderId: number } & OversoldOutcome>;
  errors: Array<{ orderId: number; error: string }>;
};

// Pedido de overselling que ficou com oversell_refund_status = 'pending'
// além do normal: o processo caiu entre a confirmação do pagamento e o
// reembolso, o handleOversoldOrder lançou erro (banco fora) ou houve
// restart no meio de um deploy. Sem isso ele ficaria preso pra sempre —
// uma nova confirmação cai em alreadyProcessed e ninguém tenta de novo.
//
// Seguro de repetir: handleOversoldOrder trava o pedido e só age se ainda
// estiver 'pending', e o estorno usa chave de idempotência fixa por pedido
// (se o estorno chegou a ser feito antes da queda, o Mercado Pago devolve
// o mesmo estorno em vez de estornar de novo). A idade mínima evita
// disputar com o handleOversoldOrder que acabou de ser disparado pela
// própria confirmação (ele espera a trava e não faria nada, mas não
// precisa). Chamado pela rota POST /api/internal/cron/oversell-refunds,
// numa loja já selecionada via runWithStore.
export async function retryStuckOversellRefunds(minAgeMinutes = 10): Promise<RetryStuckOversellRefundsResult> {
  const db = getDB();
  const stuckRes = await db.query(
    `SELECT id FROM orders
     WHERE oversell_refund_status = 'pending'
       AND COALESCE(paid_at, created_at) < NOW() - ($1 || ' minutes')::interval
     ORDER BY id`,
    [minAgeMinutes]
  );

  const result: RetryStuckOversellRefundsResult = { processed: [], errors: [] };
  for (const row of stuckRes.rows) {
    const orderId = Number(row.id);
    try {
      const outcome = await handleOversoldOrder(orderId);
      result.processed.push({ orderId, ...outcome });
    } catch (err) {
      // Um pedido com problema não impede os outros; continua 'pending' e
      // a próxima rodada tenta de novo.
      console.error(`[retryStuckOversellRefunds] pedido #${orderId}:`, err);
      captureException(err, { stage: "retryStuckOversellRefunds", orderId });
      result.errors.push({ orderId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
