import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { initApp } from "@/lib/database/init";
import { getDB } from "@/lib/database/db";

const sendMailMock = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/mail/transporter", () => ({
  getMailTransporter: () => ({ sendMail: (args: unknown) => sendMailMock(args) }),
}));

const captureExceptionMock = vi.fn();
vi.mock("@/lib/observability/sentry", () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...args),
}));

const { notifyAdmin } = await import("./notifyAdmin");

let originalContactEmail: string | null = null;

beforeAll(async () => {
  await initApp();
  const db = getDB();
  const row = await db.query(`SELECT contact_email FROM store_settings ORDER BY id DESC LIMIT 1`);
  originalContactEmail = row.rows[0]?.contact_email ?? null;
  await db.query(`UPDATE store_settings SET contact_email = $1 WHERE id = (SELECT id FROM store_settings ORDER BY id DESC LIMIT 1)`, [
    "dono-da-loja-teste@teste.com",
  ]);
});

afterAll(async () => {
  const db = getDB();
  await db.query(`UPDATE store_settings SET contact_email = $1 WHERE id = (SELECT id FROM store_settings ORDER BY id DESC LIMIT 1)`, [
    originalContactEmail,
  ]);
  await (db as unknown as { end: () => Promise<void> }).end();
});

beforeEach(() => {
  sendMailMock.mockReset().mockResolvedValue(undefined);
  captureExceptionMock.mockReset();
});

async function cleanupNotification(title: string) {
  await getDB().query(`DELETE FROM admin_notifications WHERE title = $1`, [title]);
}

describe("notifyAdmin", () => {
  it("sempre grava a notificação in-app, independente de email/sentry", async () => {
    const title = `[TESTE] notificação simples ${Date.now()}`;
    await notifyAdmin({ type: "new_paid_order", title, body: "corpo de teste" });

    const row = await getDB().query(`SELECT type, title, body FROM admin_notifications WHERE title = $1`, [title]);
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].type).toBe("new_paid_order");
    expect(row.rows[0].body).toBe("corpo de teste");
    expect(sendMailMock).not.toHaveBeenCalled();

    await cleanupNotification(title);
  });

  it("com email:true, manda pro contact_email de store_settings", async () => {
    const title = `[TESTE] notificação com email ${Date.now()}`;
    await notifyAdmin({ type: "new_paid_order", title, body: "pedido novo", email: true });

    expect(sendMailMock).toHaveBeenCalledOnce();
    const call = sendMailMock.mock.calls[0][0] as { to: string; subject: string };
    expect(call.to).toBe("dono-da-loja-teste@teste.com");
    expect(call.subject).toBe(title);

    await cleanupNotification(title);
  });

  it("com sentryError, captura no Sentry além de gravar a notificação", async () => {
    const title = `[TESTE] notificação com erro ${Date.now()}`;
    const err = new Error("falha simulada");
    await notifyAdmin({ type: "overselling_refund_failed", title, sentryError: err, data: { orderId: 123 } });

    expect(captureExceptionMock).toHaveBeenCalledWith(err, expect.objectContaining({ stage: "notifyAdmin", type: "overselling_refund_failed" }));

    await cleanupNotification(title);
  });

  it("falha de SMTP não lança — a notificação in-app já foi gravada antes", async () => {
    const title = `[TESTE] notificação smtp falha ${Date.now()}`;
    sendMailMock.mockRejectedValueOnce(new Error("SMTP indisponível"));

    await expect(notifyAdmin({ type: "new_paid_order", title, email: true })).resolves.toBeUndefined();

    const row = await getDB().query(`SELECT 1 FROM admin_notifications WHERE title = $1`, [title]);
    expect(row.rows).toHaveLength(1);

    await cleanupNotification(title);
  });

  it("sem contact_email configurado: não lança, não manda email, mas avisa (log + Sentry) — notificação in-app continua valendo", async () => {
    const db = getDB();
    await db.query(`UPDATE store_settings SET contact_email = NULL WHERE id = (SELECT id FROM store_settings ORDER BY id DESC LIMIT 1)`);

    const title = `[TESTE] notificação sem contact_email ${Date.now()}`;
    await expect(notifyAdmin({ type: "new_paid_order", title, email: true })).resolves.toBeUndefined();

    expect(sendMailMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("contact_email não configurado") }),
      expect.objectContaining({ stage: "notifyAdmin.missingContactEmail" })
    );

    const row = await db.query(`SELECT 1 FROM admin_notifications WHERE title = $1`, [title]);
    expect(row.rows).toHaveLength(1); // a notificação no painel continua existindo

    await cleanupNotification(title);
    await db.query(`UPDATE store_settings SET contact_email = $1 WHERE id = (SELECT id FROM store_settings ORDER BY id DESC LIMIT 1)`, [
      "dono-da-loja-teste@teste.com",
    ]);
  });
});
