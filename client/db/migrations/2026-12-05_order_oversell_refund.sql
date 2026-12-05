-- Correção 3 (overselling): pedido pago sem estoque pra atender TUDO é
-- cancelado inteiro e reembolsado automaticamente. Essa coluna é a trava
-- de idempotência do reembolso automático:
--   NULL       = pedido normal (nunca entrou no fluxo de overselling)
--   'pending'  = confirmOrderPayment detectou falta; reembolso ainda não feito
--   'refunded' = reembolso automático feito; pedido cancelado
--   'failed'   = reembolso automático falhou; staff precisa reembolsar à mão
-- (o motivo fica em orders.attention_note).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS oversell_refund_status TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_oversell_refund_status_check'
  ) THEN
    ALTER TABLE orders ADD CONSTRAINT orders_oversell_refund_status_check
      CHECK (oversell_refund_status IS NULL OR oversell_refund_status IN ('pending', 'refunded', 'failed'));
  END IF;
END $$;
