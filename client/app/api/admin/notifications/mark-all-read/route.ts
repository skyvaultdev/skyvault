"use server";

import { getDB } from "@/lib/database/db";
import { fail, ok } from "@/lib/api/response";
import { requirePermission } from "@/lib/auth/guard";
import { ensureAdminNotificationsTable } from "@/lib/notifications/ensureAdminNotificationsTable";

export async function POST() {
  try {
    const { denied } = await requirePermission("orders.manage");
    if (denied) return denied;
    await ensureAdminNotificationsTable();
    await getDB().query(`UPDATE admin_notifications SET read_at = NOW() WHERE read_at IS NULL`);
    return ok({ updated: true });
  } catch (error) {
    console.error("Erro ao marcar notificações do admin como lidas:", error);
    return fail("ADMIN_NOTIFICATIONS_MARK_READ_ERROR", 500);
  }
}
