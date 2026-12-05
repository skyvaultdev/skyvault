-- Central de notificações pro STAFF (não confundir com `notifications`,
-- que é por cliente). Item 2/3/5 do pacote de correções pré-lançamento:
-- avisar o dono/admin quando entra pedido pago, quando o reembolso
-- automático de overselling falha, e quando o token do Melhor Envio
-- quebra. Compartilhada por loja (sem user_id — qualquer staff com
-- orders.manage vê e pode marcar como lida), store_id com RLS forçada
-- desde a criação (ao contrário de wishlist_items/data_subject_requests,
-- que nasceram sem isso e precisaram de migração de correção depois —
-- ver 2026-10-28_data_subject_requests_wishlist_rls.sql).
CREATE TABLE IF NOT EXISTS admin_notifications (
  id SERIAL PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  data JSONB,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  store_id INTEGER NOT NULL
    DEFAULT (NULLIF(current_setting('app.store_id', true), ''))::integer
    REFERENCES stores(id) ON DELETE RESTRICT
);

ALTER TABLE admin_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON admin_notifications;
CREATE POLICY tenant_isolation ON admin_notifications
  USING (store_id = (NULLIF(current_setting('app.store_id', true), ''))::integer)
  WITH CHECK (store_id = (NULLIF(current_setting('app.store_id', true), ''))::integer);

CREATE INDEX IF NOT EXISTS admin_notifications_unread_idx ON admin_notifications (store_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS admin_notifications_created_idx ON admin_notifications (store_id, created_at DESC);

-- Dono = app_user (mesmo critério de 2026-09-25_multi_tenant_phase2b_app_role.sql).
-- Se esta migração for rodada como superuser, a tabela nasceria com dono
-- "postgres" e o app_user não conseguiria rodar nenhum DDL nela. Também
-- leva junto a sequence do SERIAL. Condicional: em bancos sem app_user
-- (single-tenant antigo) não faz nada.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    ALTER TABLE admin_notifications OWNER TO app_user;
  END IF;
END $$;
