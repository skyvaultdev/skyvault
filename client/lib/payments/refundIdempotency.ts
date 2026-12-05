// Chave de idempotência do estorno TOTAL de um pedido no Mercado Pago —
// a mesma para quem quer que peça o estorno: o reembolso automático de
// overselling (handleOversoldOrder, correção 3) e o reembolso manual do
// staff (app/api/admin/orders/[id]/route.ts, correção 4).
//
// Um pedido só tem um estorno total. Com a chave fixa, qualquer nova
// tentativa (processo caiu depois do estorno e antes de gravar no banco,
// clique duplo, staff reembolsando à mão depois de um reembolso
// automático com resultado incerto) recebe de volta o MESMO estorno em vez
// de criar outro — e o fluxo conclui a gravação no banco normalmente.
//
// Atenção: o Mercado Pago guarda a chave por tempo limitado (não
// documentado com precisão); uma nova tentativa muito tempo depois pode
// ser tratada como pedido novo — aí o próprio MP recusa estornar um
// pagamento já estornado, e o staff vê a recusa.
export function orderRefundIdempotencyKey(orderId: number): string {
  return `refund-order-${orderId}`;
}
