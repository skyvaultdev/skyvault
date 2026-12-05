import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { initApp } from "@/lib/database/init";
import { getDB } from "@/lib/database/db";

const sendMailMock = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/mail/transporter", () => ({
  getMailTransporter: () => ({ sendMail: (args: unknown) => sendMailMock(args) }),
}));

const { sendOrderConfirmedEmail } = await import("./sendOrderConfirmedEmail");

beforeAll(async () => {
  await initApp();
});

afterAll(async () => {
  await (getDB() as unknown as { end: () => Promise<void> }).end();
});

beforeEach(() => {
  sendMailMock.mockReset().mockResolvedValue(undefined);
});

describe("sendOrderConfirmedEmail", () => {
  it("pedido digital: mostra itens/valores e a mensagem de entrega automática, sem endereço", async () => {
    const db = getDB();
    const productRes = await db.query(
      `INSERT INTO products (name, price, product_type, stock_type, stock_content, stock_count, is_unlimited, active)
       VALUES ('[TESTE] Produto Email Confirmado', 49.9, 'digital', 'infinite', 'x', 10, false, true) RETURNING id`
    );
    const productId = productRes.rows[0].id;

    const orderRes = await db.query(
      `INSERT INTO orders (user_id, status, subtotal, discount, shipping_fee, total) VALUES (NULL,'delivered',49.9,0,0,49.9) RETURNING id`
    );
    const orderId = Number(orderRes.rows[0].id);
    await db.query(
      `INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, product_type) VALUES ($1,$2,'[TESTE] Produto Email Confirmado',1,49.9,'digital')`,
      [orderId, productId]
    );

    const result = await sendOrderConfirmedEmail({ orderId, to: "cliente-confirmado@teste.com" });
    expect(result).toBe(true);
    expect(sendMailMock).toHaveBeenCalledOnce();

    const call = sendMailMock.mock.calls[0][0] as { to: string; subject: string; html: string };
    expect(call.to).toBe("cliente-confirmado@teste.com");
    expect(call.subject).toContain("Pedido confirmado");
    expect(call.html).toContain("[TESTE] Produto Email Confirmado");
    expect(call.html).toContain("49,90");
    expect(call.html).toContain("entregue automaticamente");
    expect(call.html).not.toContain("Endereço de entrega");

    await db.query(`DELETE FROM order_items WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM orders WHERE id = $1`, [orderId]);
    await db.query(`DELETE FROM products WHERE id = $1`, [productId]);
  });

  it("pedido físico: mostra o endereço de entrega e avisa sobre o email de envio", async () => {
    const db = getDB();
    const userRes = await db.query(`INSERT INTO users (email, username) VALUES ($1,'E2E') RETURNING id`, [
      `teste-confirmado-${Date.now()}@teste.com`,
    ]);
    const userId = userRes.rows[0].id;

    const productRes = await db.query(
      `INSERT INTO products (name, price, product_type, stock_count, is_unlimited, active)
       VALUES ('[TESTE] Produto Físico Email', 80, 'physical', 10, false, true) RETURNING id`
    );
    const productId = productRes.rows[0].id;

    const addressRes = await db.query(
      `INSERT INTO shipping_addresses (user_id, recipient_name, cep, street, number, neighborhood, city, state)
       VALUES ($1,'Fulano de Tal','01310100','Av. Paulista','1000','Bela Vista','São Paulo','SP') RETURNING id`,
      [userId]
    );
    const addressId = addressRes.rows[0].id;

    const orderRes = await db.query(
      `INSERT INTO orders (user_id, status, subtotal, discount, shipping_fee, total, shipping_address_id)
       VALUES ($1,'paid',80,0,15,95,$2) RETURNING id`,
      [userId, addressId]
    );
    const orderId = Number(orderRes.rows[0].id);
    await db.query(
      `INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price, product_type) VALUES ($1,$2,'[TESTE] Produto Físico Email',1,80,'physical')`,
      [orderId, productId]
    );

    const result = await sendOrderConfirmedEmail({ orderId, to: "cliente-fisico@teste.com" });
    expect(result).toBe(true);

    const call = sendMailMock.mock.calls[0][0] as { html: string };
    expect(call.html).toContain("Endereço de entrega");
    expect(call.html).toContain("Av. Paulista");
    expect(call.html).toContain("15,00"); // frete
    expect(call.html).toContain("código de rastreio");

    await db.query(`DELETE FROM order_items WHERE order_id = $1`, [orderId]);
    await db.query(`DELETE FROM orders WHERE id = $1`, [orderId]);
    await db.query(`DELETE FROM shipping_addresses WHERE id = $1`, [addressId]);
    await db.query(`DELETE FROM products WHERE id = $1`, [productId]);
    await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });

  it("não lança e devolve false se o pedido não existir", async () => {
    const result = await sendOrderConfirmedEmail({ orderId: 999999999, to: "x@teste.com" });
    expect(result).toBe(false);
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it("não lança e devolve false quando o SMTP falha", async () => {
    const db = getDB();
    const orderRes = await db.query(
      `INSERT INTO orders (user_id, status, subtotal, discount, shipping_fee, total) VALUES (NULL,'delivered',10,0,0,10) RETURNING id`
    );
    const orderId = Number(orderRes.rows[0].id);
    sendMailMock.mockRejectedValueOnce(new Error("SMTP indisponível"));

    const result = await sendOrderConfirmedEmail({ orderId, to: "x@teste.com" });
    expect(result).toBe(false);

    await db.query(`DELETE FROM orders WHERE id = $1`, [orderId]);
  });
});
