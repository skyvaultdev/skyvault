import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { initApp } from "@/lib/database/init";
import { getDB, withTransaction } from "@/lib/database/db";
import { confirmOrderPayment } from "@/lib/payments/confirmOrderPayment";
import { restockOrderPhysicalItems, isShipmentShipped } from "./restockOrder";

// Correção 4: devolução de estoque de um pedido — uma vez só, na variação
// certa, e só o que realmente saiu (fonte: o registro stock_movements).
// Integração real: os pedidos passam por confirmOrderPayment pra gerar as
// baixas de venda de verdade, como em produção.

type DB = ReturnType<typeof getDB>;

let userId: number;
const productIds: number[] = [];
const orderIds: number[] = [];

beforeAll(async () => {
  await initApp();
  const res = await getDB().query(
    `INSERT INTO users (email, username) VALUES ($1, 'Teste Restock') RETURNING id`,
    [`teste-restock-${Date.now()}-${Math.random().toString(36).slice(2)}@teste.com`]
  );
  userId = res.rows[0].id;
});

afterAll(async () => {
  const db = getDB();
  for (const orderId of orderIds) {
    await db.query(`DELETE FROM shipment_events WHERE shipment_id IN (SELECT id FROM shipments WHERE order_id = $1)`, [orderId]);
    await db.query(`DELETE FROM shipments WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM stock_movements WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM order_items WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM orders WHERE id = $1`, [orderId]);
  }
  for (const productId of productIds) {
    await db.query(`DELETE FROM stock_movements WHERE product_id = $1`, [productId]);
    await db.query(`DELETE FROM product_variations WHERE product_id = $1`, [productId]);
    await db.query(`DELETE FROM products WHERE id = $1`, [productId]);
  }
  await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
  await (db as unknown as { end: () => Promise<void> }).end();
});

async function createProduct(db: DB, name: string, stock: number, type: "physical" | "digital" = "physical") {
  const res = await db.query(
    type === "physical"
      ? `INSERT INTO products (name, price, product_type, stock_count, is_unlimited, active) VALUES ($1, 10, 'physical', $2, false, true) RETURNING id`
      : `INSERT INTO products (name, price, product_type, stock_type, stock_content, stock_count, is_unlimited, active)
         VALUES ($1, 10, 'digital', 'infinite', 'conteúdo', $2, false, true) RETURNING id`,
    [name, stock]
  );
  const id = Number(res.rows[0].id); // bigint → string no driver pg
  productIds.push(id);
  return id;
}

async function createVariation(db: DB, productId: number, name: string, stock: number) {
  const res = await db.query(
    `INSERT INTO product_variations (product_id, name, price, stock_count, is_unlimited) VALUES ($1, $2, 10, $3, false) RETURNING id`,
    [productId, name, stock]
  );
  return Number(res.rows[0].id);
}

async function createPaidOrder(
  db: DB,
  items: Array<{ productId: number; variationId?: number; quantity: number; name: string; type?: "physical" | "digital" }>
) {
  const orderRes = await db.query(
    `INSERT INTO orders (user_id, status, subtotal, total) VALUES ($1, 'pending_payment', 10, 10) RETURNING id`,
    [userId]
  );
  const orderId = Number(orderRes.rows[0].id);
  orderIds.push(orderId);
  for (const item of items) {
    await db.query(
      `INSERT INTO order_items (order_id, product_id, variation_id, quantity, unit_price, product_type, product_name)
       VALUES ($1, $2, $3, $4, 10, $5, $6)`,
      [orderId, item.productId, item.variationId ?? null, item.quantity, item.type ?? "physical", item.name]
    );
  }
  await confirmOrderPayment(orderId);
  return orderId;
}

async function stockOf(db: DB, table: "products" | "product_variations", id: number) {
  const res = await db.query(`SELECT stock_count FROM ${table} WHERE id = $1`, [id]);
  return Number(res.rows[0].stock_count);
}

describe("restockOrderPhysicalItems", () => {
  it("devolve na VARIAÇÃO certa, sem mexer no produto pai nem na outra variação", async () => {
    const db = getDB();
    const productId = await createProduct(db, "[TESTE] Restock Camiseta", 100);
    const sizeM = await createVariation(db, productId, "M", 5);
    const sizeG = await createVariation(db, productId, "G", 5);
    const orderId = await createPaidOrder(db, [{ productId, variationId: sizeM, quantity: 2, name: "[TESTE] Restock Camiseta" }]);
    expect(await stockOf(db, "product_variations", sizeM)).toBe(3);

    const restocked = await withTransaction((client) => restockOrderPhysicalItems(client, orderId, { reason: "refund_restock" }));

    expect(restocked).toEqual([expect.objectContaining({ productId, variationId: sizeM, quantity: 2 })]);
    expect(await stockOf(db, "product_variations", sizeM)).toBe(5);
    expect(await stockOf(db, "product_variations", sizeG)).toBe(5);
    expect(await stockOf(db, "products", productId)).toBe(100);

    const movement = await db.query(
      `SELECT change, variation_id FROM stock_movements WHERE order_id = $1 AND reason = 'refund_restock'`,
      [orderId]
    );
    expect(movement.rows).toEqual([{ change: 2, variation_id: sizeM }]);
  });

  it("devolve UMA vez só: chamar de novo (reembolso e depois cancelamento) não devolve nada a mais", async () => {
    const db = getDB();
    const productId = await createProduct(db, "[TESTE] Restock Uma Vez", 10);
    const orderId = await createPaidOrder(db, [{ productId, quantity: 3, name: "[TESTE] Restock Uma Vez" }]);
    expect(await stockOf(db, "products", productId)).toBe(7);

    const first = await withTransaction((client) => restockOrderPhysicalItems(client, orderId, { reason: "refund_restock" }));
    const second = await withTransaction((client) => restockOrderPhysicalItems(client, orderId, { reason: "cancel_restock" }));

    expect(first).toHaveLength(1);
    expect(second).toEqual([]);
    expect(await stockOf(db, "products", productId)).toBe(10);
  });

  it("duas devoluções CONCORRENTES do mesmo pedido devolvem uma vez só (trava do pedido)", async () => {
    const db = getDB();
    const productId = await createProduct(db, "[TESTE] Restock Concorrente", 10);
    const orderId = await createPaidOrder(db, [{ productId, quantity: 4, name: "[TESTE] Restock Concorrente" }]);

    const results = await Promise.all([
      withTransaction((client) => restockOrderPhysicalItems(client, orderId, { reason: "refund_restock" })),
      withTransaction((client) => restockOrderPhysicalItems(client, orderId, { reason: "cancel_restock" })),
    ]);

    expect(results.map((r) => r.length).sort()).toEqual([0, 1]);
    expect(await stockOf(db, "products", productId)).toBe(10);
  });

  it("itens repetidos do mesmo produto: devolve a soma, numa entrada só", async () => {
    const db = getDB();
    const productId = await createProduct(db, "[TESTE] Restock Repetido", 10);
    const orderId = await createPaidOrder(db, [
      { productId, quantity: 1, name: "[TESTE] Restock Repetido" },
      { productId, quantity: 2, name: "[TESTE] Restock Repetido" },
    ]);
    expect(await stockOf(db, "products", productId)).toBe(7);

    const restocked = await withTransaction((client) => restockOrderPhysicalItems(client, orderId, { reason: "refund_restock" }));

    expect(restocked).toEqual([expect.objectContaining({ productId, quantity: 3 })]);
    expect(await stockOf(db, "products", productId)).toBe(10);
  });

  it("pedido de overselling (nada foi debitado) não devolve nada", async () => {
    const db = getDB();
    const productId = await createProduct(db, "[TESTE] Restock Oversell", 1);
    const orderId = await createPaidOrder(db, [{ productId, quantity: 5, name: "[TESTE] Restock Oversell" }]);
    expect(await stockOf(db, "products", productId)).toBe(1); // overselling: nada saiu

    const restocked = await withTransaction((client) => restockOrderPhysicalItems(client, orderId, { reason: "refund_restock" }));

    expect(restocked).toEqual([]);
    expect(await stockOf(db, "products", productId)).toBe(1);
  });

  it("item digital já entregue nunca volta ao estoque", async () => {
    const db = getDB();
    const productId = await createProduct(db, "[TESTE] Restock Digital", 10, "digital");
    const orderId = await createPaidOrder(db, [{ productId, quantity: 2, name: "[TESTE] Restock Digital", type: "digital" }]);
    expect(await stockOf(db, "products", productId)).toBe(8);

    const restocked = await withTransaction((client) => restockOrderPhysicalItems(client, orderId, { reason: "refund_restock" }));

    expect(restocked).toEqual([]);
    expect(await stockOf(db, "products", productId)).toBe(8);
  });
});

describe("isShipmentShipped", () => {
  it("postado/em trânsito/entregue = enviado; preparando/cancelado/devolvido/sem envio = não", () => {
    expect(["posted", "in_transit", "delivered"].map(isShipmentShipped)).toEqual([true, true, true]);
    expect(["preparing", "cancelled", "returned", null, undefined].map(isShipmentShipped)).toEqual([false, false, false, false, false]);
  });
});
