"use server";

import { getDB } from "@/lib/database/db";
import { fail, ok } from "@/lib/api/response";
import { requirePermission } from "@/lib/auth/guard";
import { ensureAdminNotificationsTable } from "@/lib/notifications/ensureAdminNotificationsTable";

// Alimenta o selo da aba "Notificações" na barra lateral — mesmo padrão
// de app/api/admin/questions/unread-count.
export async function GET() {
  try {
    const { denied } = await requirePermission("orders.manage");
    if (denied) return denied;
    await ensureAdminNotificationsTable();
    const res = await getDB().query(`SELECT COUNT(*) AS n FROM admin_notifications WHERE read_at IS NULL`);
    return ok({ count: Number(res.rows[0].n) });
  } catch (error) {
    console.error("Erro ao contar notificações do admin:", error);
    return fail("ADMIN_NOTIFICATIONS_COUNT_ERROR", 500);
  }
}
