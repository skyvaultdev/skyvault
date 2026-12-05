import { getDB } from "@/lib/database/db";

// Auto-cria se a migração (db/migrations/2026-10-29_admin_notifications.sql)
// ainda não rodou — mesmo padrão usado pelas outras tabelas novas deste
// projeto. Mantém RLS/policy desde a criação (não repete o erro de
// wishlist_items/data_subject_requests, que nasceram sem isso).
export async function ensureAdminNotificationsTable() {
  const db = getDB();
  await db.query(`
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
    )
  `);
  await db.query(`ALTER TABLE admin_notifications ENABLE ROW LEVEL SECURITY`);
  await db.query(`ALTER TABLE admin_notifications FORCE ROW LEVEL SECURITY`);
  // Só cria a policy se ainda não existir — nunca DROP+CREATE aqui (isso é
  // uma função chamada em TODA requisição, não uma migração de uma vez só;
  // com várias chamadas concorrentes, DROP+CREATE abre uma janela real
  // onde a tabela fica sem nenhuma policy, e qualquer INSERT que caia
  // nesse instante é rejeitado pela RLS — foi exatamente isso que
  // aconteceu rodando os testes em paralelo).
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'admin_notifications' AND policyname = 'tenant_isolation'
      ) THEN
        CREATE POLICY tenant_isolation ON admin_notifications
          USING (store_id = (NULLIF(current_setting('app.store_id', true), ''))::integer)
          WITH CHECK (store_id = (NULLIF(current_setting('app.store_id', true), ''))::integer);
      END IF;
    END $$
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS admin_notifications_unread_idx ON admin_notifications (store_id) WHERE read_at IS NULL`);
  await db.query(`CREATE INDEX IF NOT EXISTS admin_notifications_created_idx ON admin_notifications (store_id, created_at DESC)`);
}
