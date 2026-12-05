"use server";

import { getDB } from "@/lib/database/db";
import { fail, ok } from "@/lib/api/response";
import { requirePermission } from "@/lib/auth/guard";
import { ensureAdminNotificationsTable } from "@/lib/notifications/ensureAdminNotificationsTable";

// Lista as notificações operacionais da loja (pedido novo pago, falha de
// reembolso automático, token de frete inválido...) — compartilhada por
// quem tem orders.manage, não por admin individual (ver notifyAdmin.ts).
export async function GET(req: Request) {
  try {
    const { denied } = await requirePermission("orders.manage");
    if (denied) return denied;

    await ensureAdminNotificationsTable();
    const db = getDB();

    const { searchParams } = new URL(req.url);
    const rawPage = Number(searchParams.get("page"));
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? Math.min(rawPage, 100000) : 1;
    const pageSize = 20;

    const [itemsRes, countRes, unreadRes] = await Promise.all([
      db.query(`SELECT * FROM admin_notifications ORDER BY created_at DESC LIMIT $1 OFFSET $2`, [pageSize, (page - 1) * pageSize]),
      db.query(`SELECT COUNT(*) AS total FROM admin_notifications`),
      db.query(`SELECT COUNT(*) AS unread FROM admin_notifications WHERE read_at IS NULL`),
    ]);

    return ok({
      items: itemsRes.rows,
      total: Number(countRes.rows[0]?.total ?? 0),
      unread: Number(unreadRes.rows[0]?.unread ?? 0),
      page,
      pageSize,
    });
  } catch (error) {
    console.error("Erro ao listar notificações do admin:", error);
    return fail("ADMIN_NOTIFICATIONS_FETCH_ERROR", 500);
  }
}
