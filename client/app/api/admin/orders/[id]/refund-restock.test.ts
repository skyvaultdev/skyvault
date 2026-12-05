import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import { initApp } from "@/lib/database/init";
import { getDB } from "@/lib/database/db";
import { signJWT } from "@/lib/jwt/init";
import { confirmOrderPayment } from "@/lib/payments/confirmOrderPayment";

// Correção 4: reembolso de pedido ainda NÃO enviado devolve o estoque
// físico (uma vez só, na variação certa); pedido já enviado não devolve.
// Integração contra o banco real; só next/headers, emails, notifyAdmin e o
// estorno do Mercado Pago são simulados.

let cookieValue: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "auth_token" && cookieValue ? { value: cookieValue } : undefined) }),
  headers: async () => new Headers({ host: "localhost:3000" }),
}));
vi.mock("@/lib/mail/transporter", () => ({
  getMailTransporter: () => ({ sendMail: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock("@/lib/notifications/notifyAdmin", () => ({
  notifyAdmin: vi.fn().mockResolvedValue(undefined),
}));
const refundMock = vi.fn();
vi.mock("@/lib/payments/mercadoPagoProvider", () => ({
  refundMercadoPagoPayment: (...args: unknown[]) => refundMock(...args),
}));

// Simula o banco falhando NO MEIO da gravação do reembolso (depois do
// estorno no Mercado Pago ter dado certo): a próxima chamada da
// devolução de estoque lança erro uma vez.
let failNextRestock = false;
vi.mock("@/lib/stock/restockOrder", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/stock/restockOrder")>();
  return {
    ...original,
    restockOrderPhysicalItems: async (...args: Parameters<typeof original.restockOrderPhysicalItems>) => {
      if (failNextRestock) {
        failNextRestock = false;
        throw new Error("falha simulada no banco");
      }
      return original.restockOrderPhysicalItems(...args);
    },
  };
});

const { PATCH } = await import("./route");

type DB = ReturnType<typeof getDB>;

let userId: number;
const staffEmail = `teste-staff-refund-restock-${Date.now()}@teste.com`;
const productIds: number[] = [];
const orderIds: number[] = [];

beforeAll(async () => {
  await initApp();
  const res = await getDB().query(
    `INSERT INTO users (email, username) VALUES ($1, 'Teste Refund Restock') RETURNING id`,
    [`teste-refund-restock-${Date.now()}-${Math.random().toString(36).slice(2)}@teste.com`]
  );
  userId = res.rows[0].id;
});

afterAll(async () => {
  const db = getDB();
  for (const orderId of orderIds) {
    await db.query(`DELETE FROM shipment_events WHERE shipment_id IN (SELECT id FROM shipments WHERE order_id = $1)`, [orderId]);
    await db.query(`DELETE FROM shipments WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM stock_movements WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM payment_transactions WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM notifications WHERE (data->>'orderId')::bigint = $1`, [orderId]).catch(() => {});
    await db.query(`DELETE FROM order_items WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM orders WHERE id = $1`, [orderId]);
  }
  for (const productId of productIds) {
    await db.query(`DELETE FROM stock_movements WHERE product_id = $1`, [productId]);
    await db.query(`DELETE FROM product_variations WHERE product_id = $1`, [productId]);
    await db.query(`DELETE FROM products WHERE id = $1`, [productId]);
  }
  await db.query(`DELETE FROM team_actions WHERE staff_email = $1`, [staffEmail]).catch(() => {});
  await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
  await (db as unknown as { end: () => Promise<void> }).end();
});

beforeEach(() => {
  refundMock.mockReset();
});

afterEach(() => {
  cookieValue = undefined;
});

function patch(orderId: number, body: unknown) {
  return PATCH(
    new Request(`https://example.com/api/admin/orders/${orderId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: String(orderId) }) }
  );
}

async function createPhysicalProduct(db: DB, name: string, stock: number) {
  const res = await db.query(
    `INSERT INTO products (name, price, product_type, stock_count, is_unlimited, active) VALUES ($1, 10, 'physical', $2, false, true) RETURNING id`,
    [name, stock]
  );
  const id = Number(res.rows[0].id); // bigint → string no driver pg
  productIds.push(id);
  return id;
}

// Pedido físico pago de verdade (confirmOrderPayment cria a baixa de
// venda e o envio em "preparing"). paymentProvider: com "mercadopago" o
// reembolso passa pelo estorno (mockado); sem, é reembolso manual.
async function createPaidPhysicalOrder(
  db: DB,
  item: { productId: number; variationId?: number; quantity: number; name: string },
  paymentProvider: "mercadopago" | null = null
) {
  const orderRes = await db.query(
    `INSERT INTO orders (user_id, status, subtotal, total) VALUES ($1, 'pending_payment', $2, $2) RETURNING id`,
    [userId, 10 * item.quantity]
  );
  const orderId = Number(orderRes.rows[0].id);
  orderIds.push(orderId);
  await db.query(
    `INSERT INTO order_items (order_id, product_id, variation_id, quantity, unit_price, product_type, product_name)
     VALUES ($1, $2, $3, $4, 10, 'physical', $5)`,
    [orderId, item.productId, item.variationId ?? null, item.quantity, item.name]
  );
  if (paymentProvider) {
    await db.query(
      `INSERT INTO payment_transactions (order_id, provider, provider_txid, method, status, amount)
       VALUES ($1, 'mercadopago', $2, 'pix', 'pending', $3)`,
      [orderId, `mp-refund-restock-${orderId}`, 10 * item.quantity]
    );
  }
  await confirmOrderPayment(orderId);
  return orderId;
}

async function stockOf(db: DB, table: "products" | "product_variations", id: number) {
  return Number((await db.query(`SELECT stock_count FROM ${table} WHERE id = $1`, [id])).rows[0].stock_count);
}

async function refund(orderId: number, manualRefund: boolean) {
  cookieValue = await signJWT({ email: staffEmail, sid: 1, permissions: ["orders.manage"] });
  return patch(orderId, { action: "set_order_status", status: "refunded", notifyEmail: false, manualRefund });
}

describe("PATCH /api/admin/orders/[id] — reembolso devolve estoque de pedido não enviado", () => {
  it("pedido ainda em preparação: estoque volta (na variação certa) e o envio é cancelado", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock Variação", 50);
    const variationId = Number(
      (await db.query(
        `INSERT INTO product_variations (product_id, name, price, stock_count, is_unlimited) VALUES ($1, 'Azul', 10, 6, false) RETURNING id`,
        [productId]
      )).rows[0].id
    );
    const orderId = await createPaidPhysicalOrder(db, { productId, variationId, quantity: 2, name: "[TESTE] Refund Restock Variação" });
    expect(await stockOf(db, "product_variations", variationId)).toBe(4);

    const res = await refund(orderId, true);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toMatchObject({ updated: true, restockedItems: 2, alreadyShipped: false });

    expect(await stockOf(db, "product_variations", variationId)).toBe(6);
    expect(await stockOf(db, "products", productId)).toBe(50);

    const order = await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0].status).toBe("refunded");
    const shipment = await db.query(`SELECT status FROM shipments WHERE order_id = $1`, [orderId]);
    expect(shipment.rows[0].status).toBe("cancelled");
    const movement = await db.query(
      `SELECT change, staff_email FROM stock_movements WHERE order_id = $1 AND reason = 'refund_restock'`,
      [orderId]
    );
    expect(movement.rows).toEqual([{ change: 2, staff_email: staffEmail }]);
  });

  it("pedido já enviado (postado): reembolsa mas NÃO devolve estoque", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock Enviado", 10);
    const orderId = await createPaidPhysicalOrder(db, { productId, quantity: 3, name: "[TESTE] Refund Restock Enviado" });
    await db.query(`UPDATE shipments SET status = 'posted', tracking_code = 'BR123456789TS' WHERE order_id = $1`, [orderId]);
    expect(await stockOf(db, "products", productId)).toBe(7);

    const res = await refund(orderId, true);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toMatchObject({ updated: true, restockedItems: 0, alreadyShipped: true });

    expect(await stockOf(db, "products", productId)).toBe(7);
    const shipment = await db.query(`SELECT status FROM shipments WHERE order_id = $1`, [orderId]);
    expect(shipment.rows[0].status).toBe("posted");
    const order = await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0].status).toBe("refunded");
  });

  it("reembolso e depois cancelamento: o estoque volta uma vez só e o pedido continua 'refunded'", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock Duplo", 10);
    const orderId = await createPaidPhysicalOrder(db, { productId, quantity: 2, name: "[TESTE] Refund Restock Duplo" });

    expect((await refund(orderId, true)).status).toBe(200);
    expect(await stockOf(db, "products", productId)).toBe(10);

    cookieValue = await signJWT({ email: staffEmail, sid: 1, permissions: ["orders.manage"] });
    const cancelRes = await patch(orderId, { action: "cancel_order", notifyEmail: false });
    expect(cancelRes.status).toBe(200);
    expect((await cancelRes.json()).data).toEqual({ updated: false, reason: "ALREADY_REFUNDED" });

    expect(await stockOf(db, "products", productId)).toBe(10);
    const order = await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0].status).toBe("refunded");
    const movements = await db.query(
      `SELECT reason, change FROM stock_movements WHERE order_id = $1 ORDER BY id`,
      [orderId]
    );
    expect(movements.rows).toEqual([
      { reason: "sale", change: -2 },
      { reason: "refund_restock", change: 2 },
    ]);
  });

  it("via Mercado Pago: estorno OK devolve o estoque; estorno recusado não mexe em nada", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock MP", 10);

    const okOrder = await createPaidPhysicalOrder(db, { productId, quantity: 1, name: "[TESTE] Refund Restock MP" }, "mercadopago");
    refundMock.mockResolvedValue({ ok: true });
    const okRes = await refund(okOrder, false);
    expect(okRes.status).toBe(200);
    expect((await okRes.json()).data).toMatchObject({ refundedViaMercadoPago: true, restockedItems: 1 });
    expect(refundMock).toHaveBeenCalledWith(`mp-refund-restock-${okOrder}`, { idempotencyKey: `refund-order-${okOrder}` });
    expect(await stockOf(db, "products", productId)).toBe(10);

    const failOrder = await createPaidPhysicalOrder(db, { productId, quantity: 1, name: "[TESTE] Refund Restock MP" }, "mercadopago");
    expect(await stockOf(db, "products", productId)).toBe(9);
    refundMock.mockResolvedValue({ ok: false, message: "recusado", uncertain: false });
    const failRes = await refund(failOrder, false);
    expect(failRes.status).toBe(502);
    expect(await stockOf(db, "products", productId)).toBe(9);
    const order = await db.query(`SELECT status FROM orders WHERE id = $1`, [failOrder]);
    expect(order.rows[0].status).toBe("paid");
  });

  it("envio marcado como devolvido depois do reembolso de um pedido enviado: o estoque volta e o status continua 'refunded'", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock Devolvido", 10);
    const orderId = await createPaidPhysicalOrder(db, { productId, quantity: 2, name: "[TESTE] Refund Restock Devolvido" });
    await db.query(`UPDATE shipments SET status = 'posted', tracking_code = 'BR987654321TS' WHERE order_id = $1`, [orderId]);

    expect((await refund(orderId, true)).status).toBe(200);
    expect(await stockOf(db, "products", productId)).toBe(8);

    cookieValue = await signJWT({ email: staffEmail, sid: 1, permissions: ["orders.manage"] });
    const returnedRes = await patch(orderId, { action: "update_shipment", shipmentStatus: "returned", notifyEmail: false });
    expect(returnedRes.status).toBe(200);
    expect((await returnedRes.json()).data.orderStatusSynced).toBeNull();
    expect(await stockOf(db, "products", productId)).toBe(10);

    const order = await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0].status).toBe("refunded"); // antes virava "cancelled"
    const shipment = await db.query(`SELECT status FROM shipments WHERE order_id = $1`, [orderId]);
    expect(shipment.rows[0].status).toBe("returned");

    // E não volta de novo se tentarem cancelar depois.
    cookieValue = await signJWT({ email: staffEmail, sid: 1, permissions: ["orders.manage"] });
    await patch(orderId, { action: "cancel_order", notifyEmail: false });
    expect(await stockOf(db, "products", productId)).toBe(10);
  });

  it("envio devolvido num pedido NÃO reembolsado continua virando 'cancelled' (comportamento antigo mantido)", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock Devolvido Sem Reembolso", 10);
    const orderId = await createPaidPhysicalOrder(db, { productId, quantity: 1, name: "[TESTE] Refund Restock Devolvido Sem Reembolso" });
    await db.query(`UPDATE shipments SET status = 'posted', tracking_code = 'BR555666777TS' WHERE order_id = $1`, [orderId]);

    cookieValue = await signJWT({ email: staffEmail, sid: 1, permissions: ["orders.manage"] });
    const res = await patch(orderId, { action: "update_shipment", shipmentStatus: "returned", notifyEmail: false });
    expect((await res.json()).data.orderStatusSynced).toBe("cancelled");
    const order = await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0].status).toBe("cancelled");
    expect(await stockOf(db, "products", productId)).toBe(10);
  });
});

describe("PATCH /api/admin/orders/[id] — reembolso via Mercado Pago é retomável (chave de idempotência fixa)", () => {
  it("estorno OK + banco falha logo depois: nada fica gravado; nova tentativa usa a MESMA chave e conclui", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock Retomável", 10);
    const orderId = await createPaidPhysicalOrder(db, { productId, quantity: 2, name: "[TESTE] Refund Restock Retomável" }, "mercadopago");
    refundMock.mockResolvedValue({ ok: true });

    failNextRestock = true;
    const first = await refund(orderId, false);
    expect(first.status).toBe(500);

    // Estado depois da falha: tudo como antes do reembolso (transação única).
    const orderAfterFail = await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId]);
    expect(orderAfterFail.rows[0].status).toBe("paid");
    const txAfterFail = await db.query(`SELECT status FROM payment_transactions WHERE order_id = $1`, [orderId]);
    expect(txAfterFail.rows[0].status).toBe("paid");
    expect(await stockOf(db, "products", productId)).toBe(8);

    // Nova tentativa: o painel ainda vê o pagamento do MP como "paid" e
    // oferece "Reembolsar via Mercado Pago" de novo (não o manual).
    const second = await refund(orderId, false);
    expect(second.status).toBe(200);
    expect((await second.json()).data).toMatchObject({ updated: true, refundedViaMercadoPago: true, restockedItems: 2 });

    expect(refundMock).toHaveBeenCalledTimes(2);
    const keys = refundMock.mock.calls.map((c) => (c[1] as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toEqual([`refund-order-${orderId}`, `refund-order-${orderId}`]);

    const order = await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId]);
    expect(order.rows[0].status).toBe("refunded");
    const tx = await db.query(`SELECT status FROM payment_transactions WHERE order_id = $1`, [orderId]);
    expect(tx.rows[0].status).toBe("refunded");
    expect(await stockOf(db, "products", productId)).toBe(10);
  });

  it("MP diz que já foi estornado: 409 específico, nada muda; depois o staff confirma e o pedido é atualizado SEM novo estorno", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock Já Estornado", 10);
    const orderId = await createPaidPhysicalOrder(db, { productId, quantity: 2, name: "[TESTE] Refund Restock Já Estornado" }, "mercadopago");
    refundMock.mockResolvedValue({ ok: false, message: "Payment already refunded", uncertain: false, alreadyRefunded: true });

    const refused = await refund(orderId, false);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe("REFUND_ALREADY_REFUNDED_AT_PROVIDER");
    expect((await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId])).rows[0].status).toBe("paid");
    expect(await stockOf(db, "products", productId)).toBe(8);

    // Só "providerAlreadyRefunded" sem manualRefund NÃO pula o Mercado Pago.
    cookieValue = await signJWT({ email: staffEmail, sid: 1, permissions: ["orders.manage"] });
    const withoutManual = await patch(orderId, {
      action: "set_order_status", status: "refunded", notifyEmail: false, providerAlreadyRefunded: true,
    });
    expect(withoutManual.status).toBe(409);
    expect(refundMock).toHaveBeenCalledTimes(2);

    // Staff conferiu no painel do MP e confirma: atualiza o pedido sem chamar o MP.
    cookieValue = await signJWT({ email: staffEmail, sid: 1, permissions: ["orders.manage"] });
    const confirmed = await patch(orderId, {
      action: "set_order_status", status: "refunded", notifyEmail: false, manualRefund: true, providerAlreadyRefunded: true,
    });
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json()).data).toMatchObject({
      updated: true, confirmedAtProvider: true, refundedViaMercadoPago: false, restockedItems: 2,
    });
    expect(refundMock).toHaveBeenCalledTimes(2); // nenhuma chamada nova

    expect((await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId])).rows[0].status).toBe("refunded");
    expect((await db.query(`SELECT status FROM payment_transactions WHERE order_id = $1`, [orderId])).rows[0].status).toBe("refunded");
    expect(await stockOf(db, "products", productId)).toBe(10);
  });

  it("recusa genérica do MP continua 502 com a mensagem do MP", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock Recusa Genérica", 10);
    const orderId = await createPaidPhysicalOrder(db, { productId, quantity: 1, name: "[TESTE] Refund Restock Recusa Genérica" }, "mercadopago");
    refundMock.mockResolvedValue({ ok: false, message: "Invalid payment_id", uncertain: false, alreadyRefunded: false });

    const res = await refund(orderId, false);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe("REFUND_FAILED:Invalid payment_id");
  });

  it("dois cliques simultâneos: o mesmo estorno, gravado uma vez só", async () => {
    const db = getDB();
    const productId = await createPhysicalProduct(db, "[TESTE] Refund Restock Clique Duplo", 10);
    const orderId = await createPaidPhysicalOrder(db, { productId, quantity: 3, name: "[TESTE] Refund Restock Clique Duplo" }, "mercadopago");
    refundMock.mockResolvedValue({ ok: true });

    cookieValue = await signJWT({ email: staffEmail, sid: 1, permissions: ["orders.manage"] });
    const body = { action: "set_order_status", status: "refunded", notifyEmail: false, manualRefund: false };
    const results = await Promise.all([patch(orderId, body), patch(orderId, body)]);
    const datas = await Promise.all(results.map((r) => r.json().then((j) => j.data)));

    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(datas.filter((d) => d.updated === true)).toHaveLength(1);
    expect(datas.filter((d) => d.updated === false)).toHaveLength(1);
    for (const call of refundMock.mock.calls) {
      expect(call[1]).toEqual({ idempotencyKey: `refund-order-${orderId}` });
    }
    expect(await stockOf(db, "products", productId)).toBe(10);
    const movements = await db.query(
      `SELECT COUNT(*)::int AS n FROM stock_movements WHERE order_id = $1 AND reason = 'refund_restock'`,
      [orderId]
    );
    expect(movements.rows[0].n).toBe(1);
  });
});
