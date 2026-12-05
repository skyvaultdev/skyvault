import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { initApp } from "@/lib/database/init";
import { getDB } from "@/lib/database/db";
import { config } from "@/config/configuration";

// O lembrete em si é testado em lib/shipping/shippingAlerts.test.ts; aqui
// só a proteção da rota. notifyAdmin mockado: no banco de teste pode haver
// um token de verdade perto de expirar, e a rota não deve mandar email.
vi.mock("@/lib/notifications/notifyAdmin", () => ({ notifyAdmin: vi.fn().mockResolvedValue(undefined) }));

const { POST } = await import("./route");

beforeAll(async () => {
  await initApp();
});

afterAll(async () => {
  await (getDB() as unknown as { end: () => Promise<void> }).end();
});

function cronRequest(headers: Record<string, string>) {
  return new Request("https://example.com/api/internal/cron/shipping-token-expiry", { method: "POST", headers });
}

describe("POST /api/internal/cron/shipping-token-expiry — mesma proteção das outras crons", () => {
  it("recusa sem nenhum header", async () => {
    expect((await POST(cronRequest({}))).status).toBe(401);
  });

  it("recusa com x-cron-secret certo mas sem x-internal-orchestrator", async () => {
    expect((await POST(cronRequest({ "x-cron-secret": config.cron.secret ?? "" }))).status).toBe(401);
  });

  it("aceita com os dois headers corretos e devolve o resultado por loja", async () => {
    const res = await POST(cronRequest({
      "x-cron-secret": config.cron.secret ?? "",
      "x-internal-orchestrator": config.internalApi.orchestratorToken ?? "",
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toEqual(expect.objectContaining({ storeId: expect.any(Number), status: expect.any(String) }));
  });
});
