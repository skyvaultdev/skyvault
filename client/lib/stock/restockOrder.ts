import type { PoolClient } from "pg";
import { logStockMovement, type StockMovementReason } from "@/lib/stock/stockMovements";

export type RestockedLine = {
  productId: number | null;
  variationId: number | null;
  productName: string;
  variationName: string | null;
  quantity: number;
};

// Envio que já saiu da loja: o produto está com a transportadora ou com o
// cliente, então reembolso/cancelamento NÃO devolve ao estoque. Se a
// mercadoria voltar, quem devolve é o "devolvido" do envio (update_shipment).
export const SHIPPED_SHIPMENT_STATUSES = ["posted", "in_transit", "delivered"] as const;

export function isShipmentShipped(status: string | null | undefined): boolean {
  return !!status && (SHIPPED_SHIPMENT_STATUSES as readonly string[]).includes(status);
}

// Devolve ao estoque os itens FÍSICOS de um pedido — no máximo uma vez, na
// variação certa, e só o que de fato saiu do estoque.
//
// A fonte da verdade é o próprio registro de estoque (stock_movements):
// para cada produto/variação do pedido soma as baixas de venda ("sale",
// negativas) com as devoluções já feitas ("cancel_restock" /
// "refund_restock", positivas). Saldo negativo = ainda tem unidade desse
// pedido fora do estoque, e só esse saldo volta. Consequências:
//   - chamar de novo (reembolso e depois cancelamento, ou cancelamento e
//     depois "devolvido") não devolve nada a mais;
//   - pedido de overselling (confirmOrderPayment não debitou nada) não
//     devolve nada;
//   - devolve a quantidade que realmente saiu, não a pedida.
//
// Trava o pedido (FOR UPDATE) antes de ler o registro: duas devoluções
// concorrentes do mesmo pedido são serializadas, e a segunda já enxerga a
// entrada da primeira. Precisa rodar dentro de uma transação (client de
// withTransaction) — a mudança de stock_count e a entrada no registro
// entram juntas ou não entram.
//
// Digital (chave/arquivo/infinito) nunca volta: o conteúdo já foi
// entregue ao cliente.
export async function restockOrderPhysicalItems(
  client: PoolClient,
  orderId: number,
  params: { reason: Extract<StockMovementReason, "cancel_restock" | "refund_restock">; staffEmail?: string | null; note?: string | null }
): Promise<RestockedLine[]> {
  await client.query(`SELECT id FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);

  const outstandingRes = await client.query(
    `SELECT sm.product_id, sm.variation_id,
            MAX(sm.product_name) AS product_name, MAX(sm.variation_name) AS variation_name,
            SUM(sm.change)::int AS net
     FROM stock_movements sm
     WHERE sm.order_id = $1
       AND sm.reason IN ('sale', 'cancel_restock', 'refund_restock')
       AND EXISTS (
         SELECT 1 FROM order_items oi
         WHERE oi.order_id = $1 AND oi.product_type = 'physical'
           AND oi.product_id IS NOT DISTINCT FROM sm.product_id
           AND oi.variation_id IS NOT DISTINCT FROM sm.variation_id
       )
     GROUP BY sm.product_id, sm.variation_id
     HAVING SUM(sm.change) < 0
     ORDER BY sm.product_id, sm.variation_id NULLS FIRST`,
    [orderId]
  );

  const restocked: RestockedLine[] = [];
  for (const row of outstandingRes.rows) {
    const quantity = -Number(row.net);
    const variationId = row.variation_id != null ? Number(row.variation_id) : null;
    const productId = row.product_id != null ? Number(row.product_id) : null;
    const table = variationId != null ? "product_variations" : "products";
    const targetId = variationId ?? productId;
    if (targetId == null) continue; // produto removido depois da venda

    const updateRes = await client.query(
      `UPDATE ${table} SET stock_count = stock_count + $1 WHERE id = $2 AND is_unlimited = false RETURNING id`,
      [quantity, targetId]
    );
    if (updateRes.rows.length === 0) continue; // removido ou virou ilimitado — nada a devolver

    await logStockMovement(client, {
      productId, variationId,
      productName: row.product_name, variationName: row.variation_name,
      change: quantity, reason: params.reason, orderId,
      staffEmail: params.staffEmail ?? null, note: params.note ?? null,
    });
    restocked.push({ productId, variationId, productName: row.product_name, variationName: row.variation_name, quantity });
  }
  return restocked;
}
