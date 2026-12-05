import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { initApp } from "@/lib/database/init";
import { getDB } from "@/lib/database/db";

// Correção 3 (overselling): pedido pago sem estoque pra atender TUDO →
// cancela o pedido inteiro, reembolsa o valor total (idempotente) e avisa
// cliente (email + notificação) e admin. Se o reembolso falhar, mantém a
// attention_note e alerta o admin (Sentry + email, via notifyAdmin).
//
// Integração real contra o banco (locks/transações); só os efeitos
// externos são mockados: SMTP, Mercado Pago e o notifyAdmin (testado à
// parte em lib/notifications/notifyAdmin.test.ts, incluindo Sentry/email).

const sendMailMock = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/mail/transporter", () => ({
  getMailTransporter: () => ({ sendMail: (args: unknown) => sendMailMock(args) }),
}));

const refundMock = vi.fn();
vi.mock("@/lib/payments/mercadoPagoProvider", () => ({
  refundMercadoPagoPayment: (...args: unknown[]) => refundMock(...args),
}));

const notifyAdminMock = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/notifications/notifyAdmin", () => ({
  notifyAdmin: (args: unknown) => notifyAdminMock(args),
}));

const sendOrderConfirmedEmailMock = vi.fn().mockResolvedValue(true);
vi.mock("@/lib/mail/sendOrderConfirmedEmail", () => ({
  sendOrderConfirmedEmail: (args: unknown) => sendOrderConfirmedEmailMock(args),
}));

const { confirmOrderPayment } = await import("./confirmOrderPayment");
const { handleOversoldOrder, UNCERTAIN_REFUND_ADVICE } = await import("./handleOversoldOrder");
const { orderRefundIdempotencyKey } = await import("./refundIdempotency");
const { retryStuckOversellRefunds } = await import("./retryStuckOversellRefunds");
const { sendPostPaymentEmails } = await import("./sendPostPaymentEmails");

type DB = ReturnType<typeof getDB>;

let userId: number;
let userEmail: string;
const productIds: number[] = [];
const orderIds: number[] = [];

beforeAll(async () => {
  await initApp();
  const db = getDB();
  userEmail = `teste-oversell-${Date.now()}-${Math.random().toString(36).slice(2)}@teste.com`;
  const userRes = await db.query(`INSERT INTO users (email, username) VALUES ($1, 'Teste Oversell') RETURNING id`, [userEmail]);
  userId = userRes.rows[0].id;
});

afterAll(async () => {
  const db = getDB();
  for (const orderId of orderIds) {
    await db.query(`DELETE FROM shipment_events WHERE shipment_id IN (SELECT id FROM shipments WHERE order_id = $1)`, [orderId]);
    await db.query(`DELETE FROM shipments WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM payment_transactions WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM order_items WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM orders WHERE id = $1`, [orderId]);
  }
  for (const productId of productIds) {
    await db.query(`DELETE FROM stock_movements WHERE product_id = $1`, [productId]).catch(() => {});
    await db.query(`DELETE FROM stock_keys WHERE product_id = $1`, [productId]);
    await db.query(`DELETE FROM products WHERE id = $1`, [productId]);
  }
  await db.query(`DELETE FROM notifications WHERE user_id = $1`, [userId]);
  await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
  await (db as unknown as { end: () => Promise<void> }).end();
});

beforeEach(() => {
  sendMailMock.mockReset().mockResolvedValue(undefined);
  refundMock.mockReset();
  notifyAdminMock.mockReset().mockResolvedValue(undefined);
  sendOrderConfirmedEmailMock.mockReset().mockResolvedValue(true);
});

async function createPhysicalProduct(db: DB, name: string, stock: number) {
  const res = await db.query(
    `INSERT INTO products (name, price, product_type, stock_count, is_unlimited, active)
     VALUES ($1, 10, 'physical', $2, false, true) RETURNING id`,
    [name, stock]
  );
  productIds.push(res.rows[0].id);
  return res.rows[0].id as number;
}

async function createOrder(
  db: DB,
  items: Array<{ productId: number; quantity: number; name: string; type?: "physical" | "digital" }>,
  payment: { provider: "mercadopago" | "mock"; txid: string } | null
) {
  const total = items.reduce((sum, i) => sum + 10 * i.quantity, 0);
  const orderRes = await db.query(
    `INSERT INTO orders (user_id, status, subtotal, total) VALUES ($1, 'pending_payment', $2, $2) RETURNING id`,
    [userId, total]
  );
  const orderId = Number(orderRes.rows[0].id);
  orderIds.push(orderId);
  for (const item of items) {
    await db.query(
      `INSERT INTO order_items (order_id, product_id, quantity, unit_price, product_type, product_name)
       VALUES ($1, $2, $3, 10, $4, $5)`,
      [orderId, item.productId, item.quantity, item.type ?? "physical", item.name]
    );
  }
  if (payment) {
    await db.query(
      `INSERT INTO payment_transactions (order_id, provider, provider_txid, method, status, amount)
       VALUES ($1, $2, $3, 'pix', 'pending', $4)`,
      [orderId, payment.provider, payment.txid, total]
    );
  }
  return orderId;
}

describe("confirmOrderPayment — overselling detectado antes de debitar", () => {
  it("pedido com vários itens em que só um esgotou: não debita NENHUM item, não cria envio, marca pra reembolso", async () => {
    const db = getDB();
    const inStock = await createPhysicalProduct(db, "[TESTE] Oversell Tem Estoque", 5);
    const soldOut = await createPhysicalProduct(db, "[TESTE] Oversell Esgotado", 0);
    const orderId = await createOrder(
      db,
      [
        { productId: inStock, quantity: 2, name: "[TESTE] Oversell Tem Estoque" },
        { productId: soldOut, quantity: 1, name: "[TESTE] Oversell Esgotado" },
      ],
      { provider: "mock", txid: `mock_oversell_${uniqueSuffix()}` }
    );

    const result = await confirmOrderPayment(orderId);

    expect(result.oversold).toBe(true);
    expect(result.alreadyProcessed).toBe(false);
    expect(result.stockShortages).toEqual([
      expect.objectContaining({ productName: "[TESTE] Oversell Esgotado", requested: 1, delivered: 0, shortage: 1 }),
    ]);

    const stock = await db.query(`SELECT id, stock_count FROM products WHERE id = ANY($1) ORDER BY id`, [[inStock, soldOut]]);
    expect(stock.rows.map((r) => r.stock_count)).toEqual([5, 0]);

    const shipments = await db.query(`SELECT COUNT(*)::int AS n FROM shipments WHERE order_id = $1`, [orderId]);
    expect(shipments.rows[0].n).toBe(0);

    const order = await db.query(`SELECT status, oversell_refund_status, attention_note FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0]).toMatchObject({ status: "paid", oversell_refund_status: "pending" });
    expect(order.rows[0].attention_note).toContain("[TESTE] Oversell Esgotado");

    const tx = await db.query(`SELECT status FROM payment_transactions WHERE order_id = $1`, [orderId]);
    expect(tx.rows[0].status).toBe("paid");

    // Segunda confirmação (webhook reenviado) não reprocessa nada.
    const again = await confirmOrderPayment(orderId);
    expect(again.alreadyProcessed).toBe(true);
    expect(again.oversold).toBe(false);
  });

  it("soma itens repetidos do mesmo produto: 2 itens de 1 unidade com só 1 em estoque é overselling", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Oversell Repetido", 1);
    const orderId = await createOrder(
      db,
      [
        { productId, quantity: 1, name: "[TESTE] Oversell Repetido" },
        { productId, quantity: 1, name: "[TESTE] Oversell Repetido" },
      ],
      null
    );

    const result = await confirmOrderPayment(orderId);

    expect(result.oversold).toBe(true);
    expect(result.stockShortages[0]).toMatchObject({ requested: 2, shortage: 1 });
    const stock = await db.query(`SELECT stock_count FROM products WHERE id = $1`, [productId]);
    expect(stock.rows[0].stock_count).toBe(1);
  });
});

describe("handleOversoldOrder — reembolso automático", () => {
  it("reembolso OK (Mercado Pago): cancela, marca transação como reembolsada, avisa cliente (email + notificação) e admin", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Oversell MP OK", 0);
    const orderId = await createOrder(db, [{ productId, quantity: 1, name: "[TESTE] Oversell MP OK" }], {
      provider: "mercadopago",
      txid: "mp-oversell-ok-123",
    });
    refundMock.mockResolvedValue({ ok: true });

    await confirmOrderPayment(orderId);
    const outcome = await handleOversoldOrder(orderId);

    expect(outcome).toEqual({ outcome: "refunded" });
    expect(refundMock).toHaveBeenCalledOnce();
    expect(refundMock).toHaveBeenCalledWith("mp-oversell-ok-123", { idempotencyKey: orderRefundIdempotencyKey(orderId) });

    const order = await db.query(`SELECT status, oversell_refund_status, attention_note FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0]).toMatchObject({ status: "cancelled", oversell_refund_status: "refunded", attention_note: null });
    const tx = await db.query(`SELECT status FROM payment_transactions WHERE order_id = $1`, [orderId]);
    expect(tx.rows[0].status).toBe("refunded");

    const notif = await db.query(
      `SELECT title, body FROM notifications WHERE user_id = $1 AND (data->>'orderId')::bigint = $2`,
      [userId, orderId]
    );
    expect(notif.rows).toHaveLength(1);
    expect(notif.rows[0].title).toMatch(/cancelado e reembolsado/);

    expect(sendMailMock).toHaveBeenCalledOnce();
    const mail = sendMailMock.mock.calls[0][0] as { to: string; subject: string; html: string };
    expect(mail.to).toBe(userEmail);
    expect(mail.subject).toMatch(/cancelado e reembolsado/);
    expect(mail.html).toContain("[TESTE] Oversell MP OK");
    expect(mail.html).toContain("10,00");

    expect(notifyAdminMock).toHaveBeenCalledOnce();
    expect(notifyAdminMock.mock.calls[0][0]).toMatchObject({ type: "overselling_refunded", email: true, data: { orderId } });
  });

  it("é idempotente: chamadas repetidas e concorrentes pedem o estorno UMA vez só", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Oversell Idempotente", 0);
    const orderId = await createOrder(db, [{ productId, quantity: 1, name: "[TESTE] Oversell Idempotente" }], {
      provider: "mercadopago",
      txid: "mp-oversell-idem-456",
    });
    refundMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50)); // segura a trava pra forçar a disputa
      return { ok: true };
    });

    await confirmOrderPayment(orderId);
    const outcomes = await Promise.all([handleOversoldOrder(orderId), handleOversoldOrder(orderId), handleOversoldOrder(orderId)]);
    const later = await handleOversoldOrder(orderId);

    expect(refundMock).toHaveBeenCalledOnce();
    expect(outcomes.filter((o) => o.outcome === "refunded")).toHaveLength(1);
    expect(outcomes.filter((o) => o.outcome === "skipped")).toHaveLength(2);
    expect(later).toEqual({ outcome: "skipped" });
    expect(sendMailMock).toHaveBeenCalledOnce();
    expect(notifyAdminMock).toHaveBeenCalledOnce();
  });

  it("reembolso falhou: mantém o pedido pago com attention_note, NÃO avisa o cliente, alerta admin com Sentry + email", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Oversell MP Falha", 0);
    const orderId = await createOrder(db, [{ productId, quantity: 1, name: "[TESTE] Oversell MP Falha" }], {
      provider: "mercadopago",
      txid: "mp-oversell-fail-789",
    });
    refundMock.mockResolvedValue({ ok: false, message: "saldo insuficiente na conta", uncertain: false });

    await confirmOrderPayment(orderId);
    const outcome = await handleOversoldOrder(orderId);

    expect(outcome).toEqual({ outcome: "failed", message: "saldo insuficiente na conta", uncertain: false });

    const order = await db.query(`SELECT status, oversell_refund_status, attention_note FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0]).toMatchObject({ status: "paid", oversell_refund_status: "failed" });
    expect(order.rows[0].attention_note).toMatch(/REEMBOLSO AUTOMÁTICO FALHOU \(saldo insuficiente na conta\)/);
    expect(order.rows[0].attention_note).toContain("[TESTE] Oversell MP Falha");

    const tx = await db.query(`SELECT status FROM payment_transactions WHERE order_id = $1`, [orderId]);
    expect(tx.rows[0].status).toBe("paid");

    expect(sendMailMock).not.toHaveBeenCalled();
    const notif = await db.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND (data->>'orderId')::bigint = $2`,
      [userId, orderId]
    );
    expect(notif.rows[0].n).toBe(0);

    expect(notifyAdminMock).toHaveBeenCalledOnce();
    const adminCall = notifyAdminMock.mock.calls[0][0] as { type: string; email: boolean; sentryError: unknown; body: string };
    expect(adminCall.type).toBe("overselling_refund_failed");
    expect(adminCall.email).toBe(true);
    expect(adminCall.sentryError).toBeInstanceOf(Error);
    expect(adminCall.body).toContain("saldo insuficiente na conta");
    // Recusa clara: o estorno com certeza não aconteceu — não pede pra conferir.
    expect(adminCall.body).not.toContain("pode ter sido feito");

    // Não tenta de novo sozinho — a partir daqui é com o staff.
    expect(await handleOversoldOrder(orderId)).toEqual({ outcome: "skipped" });
    expect(refundMock).toHaveBeenCalledOnce();
  });

  it("pagamento sem transação do Mercado Pago (confirmado à mão): trata como falha e alerta o admin", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Oversell Manual", 0);
    const orderId = await createOrder(db, [{ productId, quantity: 1, name: "[TESTE] Oversell Manual" }], null);

    await confirmOrderPayment(orderId);
    const outcome = await handleOversoldOrder(orderId);

    expect(outcome.outcome).toBe("failed");
    expect(refundMock).not.toHaveBeenCalled();
    const order = await db.query(`SELECT oversell_refund_status FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0].oversell_refund_status).toBe("failed");
    expect(notifyAdminMock.mock.calls[0][0]).toMatchObject({ type: "overselling_refund_failed", email: true });
  });

  it("pedido normal (sem overselling) nunca é reembolsado por engano", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Oversell Normal", 5);
    const orderId = await createOrder(db, [{ productId, quantity: 1, name: "[TESTE] Oversell Normal" }], {
      provider: "mercadopago",
      txid: "mp-normal-000",
    });

    const result = await confirmOrderPayment(orderId);
    expect(result.oversold).toBe(false);
    expect(await handleOversoldOrder(orderId)).toEqual({ outcome: "skipped" });
    expect(refundMock).not.toHaveBeenCalled();
  });
});

describe("handleOversoldOrder — resultado incerto (timeout/rede)", () => {
  it("avisa o admin que o estorno PODE ter sido feito e pede pra conferir no Mercado Pago antes de reembolsar à mão", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Oversell Timeout", 0);
    const orderId = await createOrder(db, [{ productId, quantity: 1, name: "[TESTE] Oversell Timeout" }], {
      provider: "mercadopago",
      txid: "mp-oversell-timeout-321",
    });
    refundMock.mockResolvedValue({ ok: false, message: "This operation was aborted", uncertain: true });

    await confirmOrderPayment(orderId);
    const outcome = await handleOversoldOrder(orderId);

    expect(outcome).toEqual({ outcome: "failed", message: "This operation was aborted", uncertain: true });

    const order = await db.query(`SELECT status, oversell_refund_status, attention_note FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0]).toMatchObject({ status: "paid", oversell_refund_status: "failed" });
    expect(order.rows[0].attention_note).toContain(UNCERTAIN_REFUND_ADVICE);

    const adminCall = notifyAdminMock.mock.calls[0][0] as { type: string; title: string; body: string; email: boolean; sentryError: unknown };
    expect(adminCall.type).toBe("overselling_refund_failed");
    expect(adminCall.title).toMatch(/resultado incerto/);
    expect(adminCall.body).toContain(
      "o estorno pode ter sido feito — confira no painel do Mercado Pago antes de reembolsar manualmente"
    );
    expect(adminCall.email).toBe(true);
    expect(adminCall.sentryError).toBeInstanceOf(Error);
    expect(sendMailMock).not.toHaveBeenCalled();
  });
});

describe("retryStuckOversellRefunds — rotina que retoma reembolso preso em 'pending'", () => {
  async function createOversoldOrderInState(
    db: DB,
    tag: string,
    state: "pending" | "refunded" | "failed",
    paidMinutesAgo: number
  ) {
    const productId = await createPhysicalProduct(db, `[TESTE] Oversell Rotina ${tag}`, 0);
    const txid = `mp-oversell-retry-${tag}-${uniqueSuffix()}`;
    const orderId = await createOrder(db, [{ productId, quantity: 1, name: `[TESTE] Oversell Rotina ${tag}` }], {
      provider: "mercadopago",
      txid,
    });
    // Estado montado direto no banco: simula o que sobra quando o
    // processo cai entre confirmOrderPayment e handleOversoldOrder.
    await db.query(
      `UPDATE orders
       SET status = $2, paid_at = NOW() - ($3 || ' minutes')::interval, oversell_refund_status = $4,
           attention_note = 'Estoque insuficiente — reembolso automático em andamento. teste'
       WHERE id = $1`,
      [orderId, state === "refunded" ? "cancelled" : "paid", paidMinutesAgo, state]
    );
    await db.query(`UPDATE payment_transactions SET status = $2 WHERE order_id = $1`, [orderId, state === "refunded" ? "refunded" : "paid"]);
    return { orderId, txid };
  }

  it("reembolsa o pedido 'pending' antigo e ignora 'pending' recente, 'refunded' e 'failed'", async () => {
    const db = getDB();
    const stuck = await createOversoldOrderInState(db, "preso", "pending", 15);
    const recent = await createOversoldOrderInState(db, "recente", "pending", 2);
    const refunded = await createOversoldOrderInState(db, "reembolsado", "refunded", 60);
    const failed = await createOversoldOrderInState(db, "falhou", "failed", 60);
    refundMock.mockResolvedValue({ ok: true });

    const result = await retryStuckOversellRefunds();

    expect(result.processed).toContainEqual({ orderId: stuck.orderId, outcome: "refunded" });
    const touched = result.processed.map((p) => p.orderId);
    expect(touched).not.toContain(recent.orderId);
    expect(touched).not.toContain(refunded.orderId);
    expect(touched).not.toContain(failed.orderId);

    // Estorno pedido só pro pedido preso, com a MESMA chave de
    // idempotência do primeiro disparo (é isso que torna a repetição segura).
    const refundedTxids = refundMock.mock.calls.map((c) => c[0]);
    expect(refundedTxids).toContain(stuck.txid);
    expect(refundedTxids).not.toContain(recent.txid);
    expect(refundedTxids).not.toContain(refunded.txid);
    expect(refundedTxids).not.toContain(failed.txid);
    expect(refundMock).toHaveBeenCalledWith(stuck.txid, { idempotencyKey: orderRefundIdempotencyKey(stuck.orderId) });

    const rows = await db.query(
      `SELECT id, status, oversell_refund_status FROM orders WHERE id = ANY($1)`,
      [[stuck.orderId, recent.orderId, refunded.orderId, failed.orderId]]
    );
    const byId = Object.fromEntries(rows.rows.map((r) => [Number(r.id), r]));
    expect(byId[stuck.orderId]).toMatchObject({ status: "cancelled", oversell_refund_status: "refunded" });
    expect(byId[recent.orderId]).toMatchObject({ status: "paid", oversell_refund_status: "pending" });
    expect(byId[refunded.orderId]).toMatchObject({ status: "cancelled", oversell_refund_status: "refunded" });
    expect(byId[failed.orderId]).toMatchObject({ status: "paid", oversell_refund_status: "failed" });

    // Rodar de novo não reembolsa nada outra vez.
    refundMock.mockClear();
    const again = await retryStuckOversellRefunds();
    expect(again.processed.map((p) => p.orderId)).not.toContain(stuck.orderId);
    expect(refundMock.mock.calls.map((c) => c[0])).not.toContain(stuck.txid);
  });
});

describe("sendPostPaymentEmails — fluxo completo de overselling", () => {
  it("pedido esgotado: reembolsa e cancela em vez de mandar 'Pedido confirmado' / 'Novo pedido pago'", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Oversell Fluxo", 0);
    const orderId = await createOrder(db, [{ productId, quantity: 1, name: "[TESTE] Oversell Fluxo" }], {
      provider: "mock",
      txid: `mock_oversell_flow_${uniqueSuffix()}`,
    });

    const result = await confirmOrderPayment(orderId);
    await sendPostPaymentEmails(result, orderId);

    expect(sendOrderConfirmedEmailMock).not.toHaveBeenCalled();
    expect(notifyAdminMock.mock.calls.map((c) => (c[0] as { type: string }).type)).toEqual(["overselling_refunded"]);

    const order = await db.query(`SELECT status, oversell_refund_status FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0]).toMatchObject({ status: "cancelled", oversell_refund_status: "refunded" });
    const tx = await db.query(`SELECT status FROM payment_transactions WHERE order_id = $1`, [orderId]);
    expect(tx.rows[0].status).toBe("refunded");
  });
});

function uniqueSuffix() {
  return `${Date.now()}_${Math.random().toString(36).slice(2)}`;
}
