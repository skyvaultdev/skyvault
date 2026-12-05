import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { initApp } from "@/lib/database/init";
import { getDB } from "@/lib/database/db";
import { signJWT } from "@/lib/jwt/init";
import { ensureAdminNotificationsTable } from "@/lib/notifications/ensureAdminNotificationsTable";

let cookieValue: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "auth_token" && cookieValue ? { value: cookieValue } : undefined) }),
  headers: async () => new Headers({ host: "localhost:3000" }),
}));

// Os 3 testes abaixo ficam no MESMO arquivo de propósito, não um por rota
// (padrão normal do projeto) — admin_notifications é uma tabela
// compartilhada pela loja inteira, sem escopo por linha de teste, e
// mark-all-read afeta TODAS as linhas não lidas. Em arquivos separados,
// vitest roda cada arquivo em paralelo e um teste marca como lida a linha
// que o outro acabou de inserir. Dentro de um único arquivo os testes
// rodam em sequência, então isso nunca corre.
const { GET } = await import("./route");
const { GET: unreadCountGET } = await import("./unread-count/route");
const { POST: markAllReadPOST } = await import("./mark-all-read/route");

beforeAll(async () => {
  await initApp();
  await ensureAdminNotificationsTable();
});

afterAll(async () => {
  await (getDB() as unknown as { end: () => Promise<void> }).end();
});

afterEach(() => {
  cookieValue = undefined;
});

describe("GET /api/admin/notifications", () => {
  it("recusa sem a permissão orders.manage", async () => {
    cookieValue = await signJWT({ email: "teste-sem-permissao@teste.com", sid: 1, permissions: [] });
    const res = await GET(new Request("https://example.com/api/admin/notifications"));
    expect(res.status).not.toBe(200);
  });

  it("lista notificações existentes com total/unread corretos", async () => {
    const title = `[TESTE] listagem ${Date.now()}`;
    await getDB().query(`INSERT INTO admin_notifications (type, title) VALUES ('new_paid_order', $1)`, [title]);

    cookieValue = await signJWT({ email: "teste-staff@teste.com", sid: 1, permissions: ["orders.manage"] });
    const res = await GET(new Request("https://example.com/api/admin/notifications"));
    expect(res.status).toBe(200);
    const json = await res.json();
    // Escopado pela própria linha, não pelo total global — a tabela é
    // compartilhada pela loja inteira.
    const mine = json.data.items.find((n: { title: string }) => n.title === title);
    expect(mine).toBeDefined();
    expect(mine.read_at).toBeNull();

    await getDB().query(`DELETE FROM admin_notifications WHERE title = $1`, [title]);
  });
});

describe("GET /api/admin/notifications/unread-count", () => {
  it("conta a não lida que acabou de ser criada (delta, não valor absoluto)", async () => {
    cookieValue = await signJWT({ email: "teste-staff@teste.com", sid: 1, permissions: ["orders.manage"] });

    const before = await unreadCountGET();
    const baseline = (await before.json()).data.count as number;

    const title = `[TESTE] unread-count ${Date.now()}`;
    await getDB().query(`INSERT INTO admin_notifications (type, title) VALUES ('new_paid_order', $1)`, [title]);

    const after = await unreadCountGET();
    const afterJson = await after.json();
    expect(afterJson.data.count).toBe(baseline + 1);

    await getDB().query(`DELETE FROM admin_notifications WHERE title = $1`, [title]);
  });
});

describe("POST /api/admin/notifications/mark-all-read", () => {
  it("marca todas as não lidas como lidas", async () => {
    const title = `[TESTE] mark-all-read ${Date.now()}`;
    await getDB().query(`INSERT INTO admin_notifications (type, title) VALUES ('new_paid_order', $1)`, [title]);

    cookieValue = await signJWT({ email: "teste-staff@teste.com", sid: 1, permissions: ["orders.manage"] });
    const res = await markAllReadPOST();
    expect(res.status).toBe(200);

    const row = await getDB().query(`SELECT read_at FROM admin_notifications WHERE title = $1`, [title]);
    expect(row.rows[0].read_at).not.toBeNull();

    await getDB().query(`DELETE FROM admin_notifications WHERE title = $1`, [title]);
  });
});
