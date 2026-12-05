import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { initApp } from "@/lib/database/init";
import { getDB } from "@/lib/database/db";
import { config } from "@/config/configuration";

const { POST } = await import("./route");

beforeAll(async () => {
  await initApp();
});

afterAll(async () => {
  await (getDB() as unknown as { end: () => Promise<void> }).end();
});

function cronRequest(headers: Record<string, string>) {
  return new Request("https://example.com/api/internal/cron/oversell-refunds", {
    method: "POST",
    headers,
  });
}

describe("POST /api/internal/cron/oversell-refunds — mesma proteção das outras crons", () => {
  it("recusa sem nenhum header", async () => {
    const res = await POST(cronRequest({}));
    expect(res.status).toBe(401);
  });

  it("recusa com x-cron-secret certo mas sem x-internal-orchestrator", async () => {
    const res = await POST(cronRequest({ "x-cron-secret": config.cron.secret ?? "" }));
    expect(res.status).toBe(401);
  });

  it("recusa com x-cron-secret errado", async () => {
    const res = await POST(cronRequest({
      "x-cron-secret": "segredo-claramente-errado",
      "x-internal-orchestrator": config.internalApi.orchestratorToken ?? "",
    }));
    expect(res.status).toBe(401);
  });

  it("aceita com os dois headers corretos e devolve o resultado por loja", async () => {
    const res = await POST(cronRequest({
      "x-cron-secret": config.cron.secret ?? "",
      "x-internal-orchestrator": config.internalApi.orchestratorToken ?? "",
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data[0]).toEqual(expect.objectContaining({ storeId: expect.any(Number), processed: expect.any(Array), errors: expect.any(Array) }));
  });
});
