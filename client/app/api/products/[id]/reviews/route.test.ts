import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { readdir, readFile, rm } from "fs/promises";
import path from "path";
import { initApp } from "@/lib/database/init";
import { getDB } from "@/lib/database/db";

// Correção 7: foto de avaliação validada pelo CONTEÚDO (sniffFile / magic
// bytes), igual aos outros uploads. Antes a extensão vinha do
// Content-Type do cliente e os bytes nunca eram olhados.
// Integração real no banco (comprador de verdade, avaliação gravada); só
// a sessão do cliente e o rate limit são mockados.

let currentUser: { userId: number; email: string } | null = null;
vi.mock("@/lib/auth/customer", () => ({
  requireCustomer: async () => ({ ...currentUser!, denied: null }),
}));
vi.mock("@/lib/security/rateLimit", () => ({ rateLimit: async () => true }));

const { POST } = await import("./route");

const REVIEWS_DIR = path.join(process.cwd(), "public", "uploads", "reviews");

// Assinaturas mínimas (≥ 12 bytes, que é o que sniffFile exige).
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(28, 2)]);
const HTML = Buffer.from("<html><script>alert(document.cookie)</script></html>");
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');

let userId: number;
let email: string;
let orderId: number;
const productIds: number[] = [];

async function createProduct(name: string) {
  const res = await getDB().query(
    `INSERT INTO products (name, price, product_type, stock_count, is_unlimited, active) VALUES ($1, 10, 'physical', 10, false, true) RETURNING id`,
    [name]
  );
  const id = Number(res.rows[0].id);
  productIds.push(id);
  await getDB().query(
    `INSERT INTO order_items (order_id, product_id, quantity, unit_price, product_type, product_name) VALUES ($1, $2, 1, 10, 'physical', $3)`,
    [orderId, id, name]
  );
  return id;
}

async function reviewDirFiles() {
  return readdir(REVIEWS_DIR).catch(() => [] as string[]);
}

function reviewRequest(productId: number, images: Array<{ bytes: Buffer; type: string; name: string }>) {
  const form = new FormData();
  form.set("rating", "5");
  form.set("comment", "Ótimo produto [TESTE]");
  for (const image of images) form.append("images", new File([new Uint8Array(image.bytes)], image.name, { type: image.type }));
  return POST(new Request(`https://loja.example.com/api/products/${productId}/reviews`, { method: "POST", body: form }), {
    params: Promise.resolve({ id: String(productId) }),
  });
}

async function reviewRow(productId: number) {
  const res = await getDB().query(`SELECT image_urls FROM product_reviews WHERE product_id = $1 AND user_id = $2`, [productId, userId]);
  return res.rows[0] ?? null;
}

beforeAll(async () => {
  await initApp();
  email = `teste-review-upload-${Date.now()}-${Math.random().toString(36).slice(2)}@teste.com`;
  const user = await getDB().query(`INSERT INTO users (email, username) VALUES ($1, 'Teste Review') RETURNING id`, [email]);
  userId = Number(user.rows[0].id);
  currentUser = { userId, email };
  const order = await getDB().query(
    `INSERT INTO orders (user_id, status, subtotal, total) VALUES ($1, 'paid', 10, 10) RETURNING id`,
    [userId]
  );
  orderId = Number(order.rows[0].id);
});

afterAll(async () => {
  const db = getDB();
  const rows = await db.query(`SELECT image_urls FROM product_reviews WHERE user_id = $1`, [userId]);
  for (const row of rows.rows) {
    for (const url of row.image_urls as string[]) await rm(path.join(process.cwd(), "public", url), { force: true });
  }
  await db.query(`DELETE FROM product_reviews WHERE user_id = $1`, [userId]);
  await db.query(`DELETE FROM order_items WHERE order_id = $1`, [orderId]);
  await db.query(`DELETE FROM orders WHERE id = $1`, [orderId]);
  for (const id of productIds) await db.query(`DELETE FROM products WHERE id = $1`, [id]);
  await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
  await (db as unknown as { end: () => Promise<void> }).end();
});

describe("POST /api/products/[id]/reviews — foto validada pelo conteúdo", () => {
  it.each([
    ["HTML disfarçado de PNG", HTML, "image/png", "foto.png"],
    ["SVG com script disfarçado de GIF", SVG, "image/gif", "foto.gif"],
    ["arquivo pequeno demais pra ter assinatura", Buffer.from("GIF8"), "image/gif", "foto.gif"],
  ])("%s → 400 INVALID_IMAGE_TYPE, nada gravado, nenhuma avaliação criada", async (_label, bytes, type, name) => {
    const productId = await createProduct(`[TESTE] Review falso ${name}`);
    const before = await reviewDirFiles();

    const res = await reviewRequest(productId, [{ bytes, type, name }]);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("INVALID_IMAGE_TYPE");
    expect(await reviewDirFiles()).toEqual(before);
    expect(await reviewRow(productId)).toBeNull();
  });

  it("uma foto boa + uma falsa: recusa tudo, sem gravar nem a boa", async () => {
    const productId = await createProduct("[TESTE] Review misto");
    const before = await reviewDirFiles();

    const res = await reviewRequest(productId, [
      { bytes: PNG, type: "image/png", name: "boa.png" },
      { bytes: HTML, type: "image/png", name: "ruim.png" },
    ]);

    expect(res.status).toBe(400);
    expect(await reviewDirFiles()).toEqual(before);
    expect(await reviewRow(productId)).toBeNull();
  });

  it("Content-Type fora da lista (image/svg+xml) continua recusado", async () => {
    const productId = await createProduct("[TESTE] Review svg declarado");
    const res = await reviewRequest(productId, [{ bytes: SVG, type: "image/svg+xml", name: "x.svg" }]);
    expect(res.status).toBe(400);
    expect(await reviewRow(productId)).toBeNull();
  });

  it("imagens reais são aceitas; a extensão vem do CONTEÚDO (JPEG declarado como PNG vira .jpg)", async () => {
    const productId = await createProduct("[TESTE] Review real");

    const res = await reviewRequest(productId, [
      { bytes: PNG, type: "image/png", name: "a.png" },
      { bytes: JPEG, type: "image/png", name: "b.png" },
    ]);

    expect(res.status).toBe(201);
    const row = await reviewRow(productId);
    expect(row.image_urls).toHaveLength(2);
    expect(row.image_urls[0]).toMatch(/^\/uploads\/reviews\/[0-9a-f-]{36}\.png$/);
    expect(row.image_urls[1]).toMatch(/^\/uploads\/reviews\/[0-9a-f-]{36}\.jpg$/);
    expect(await readFile(path.join(process.cwd(), "public", row.image_urls[0]))).toEqual(PNG);
    expect(await readFile(path.join(process.cwd(), "public", row.image_urls[1]))).toEqual(JPEG);
  });

  it("avaliação sem foto continua funcionando", async () => {
    const productId = await createProduct("[TESTE] Review sem foto");
    const res = await reviewRequest(productId, []);
    expect(res.status).toBe(201);
    expect((await reviewRow(productId)).image_urls).toEqual([]);
  });
});
