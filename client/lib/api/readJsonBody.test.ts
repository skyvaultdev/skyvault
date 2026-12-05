import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import path from "path";
import { readJsonBody } from "./readJsonBody";

// Correção 6: corpo vazio / não-JSON numa rota de /api virava 500 +
// Sentry (SKYBASE-2 "Unexpected end of JSON input", SKYBASE-3
// "Unexpected token 'i'"). readJsonBody devolve 400 {error:"INVALID_JSON"}
// sem lançar.

function post(body?: string, headers: Record<string, string> = { "Content-Type": "application/json" }) {
  return new Request("https://loja.example.com/api/qualquer", { method: "POST", headers, body });
}

async function expectInvalidJson(result: Awaited<ReturnType<typeof readJsonBody>>) {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.response.status).toBe(400);
  expect(await result.response.json()).toEqual({ ok: false, data: null, error: "INVALID_JSON" });
}

describe("readJsonBody — corpo inválido vira 400 INVALID_JSON", () => {
  it("corpo vazio (o SKYBASE-2)", async () => {
    await expectInvalidJson(await readJsonBody(post()));
    await expectInvalidJson(await readJsonBody(post("")));
    await expectInvalidJson(await readJsonBody(post("   \n ")));
  });

  it("corpo que não é JSON (o SKYBASE-3: começa com 'i')", async () => {
    await expectInvalidJson(await readJsonBody(post("isso não é json")));
    await expectInvalidJson(await readJsonBody(post("email=a@b.com", { "Content-Type": "application/x-www-form-urlencoded" })));
    await expectInvalidJson(await readJsonBody(post('{"email": "a@b.com"')));
  });

  it("JSON válido mas que não é objeto/array (null, número, string) — a rota faria body.campo", async () => {
    for (const raw of ["null", "123", '"texto"', "true"]) {
      await expectInvalidJson(await readJsonBody(post(raw)));
    }
  });

  it("corpo que não dá pra ler (já consumido / conexão abortada) também é 400, não exceção", async () => {
    const req = post('{"a":1}');
    await req.text();
    await expectInvalidJson(await readJsonBody(req));
  });
});

describe("readJsonBody — corpo válido", () => {
  it("objeto e array passam inteiros", async () => {
    expect(await readJsonBody(post('{"email":"a@b.com","n":1}'))).toEqual({ ok: true, body: { email: "a@b.com", n: 1 } });
    expect(await readJsonBody(post('[{"id":1,"position":0}]'))).toEqual({ ok: true, body: [{ id: 1, position: 0 }] });
  });

  it("lê pelo conteúdo, não pelo Content-Type (relatório de CSP vem como application/csp-report)", async () => {
    const result = await readJsonBody(post('{"csp-report":{"violated-directive":"img-src"}}', { "Content-Type": "application/csp-report" }));
    expect(result).toEqual({ ok: true, body: { "csp-report": { "violated-directive": "img-src" } } });
  });
});

describe("readJsonBody — allowEmpty (webhook do Mercado Pago, page-views)", () => {
  it("corpo vazio vira {}", async () => {
    expect(await readJsonBody(post(), { allowEmpty: true })).toEqual({ ok: true, body: {} });
    expect(await readJsonBody(post("  "), { allowEmpty: true })).toEqual({ ok: true, body: {} });
  });

  it("corpo não-vazio e quebrado continua 400", async () => {
    await expectInvalidJson(await readJsonBody(post("isso não é json"), { allowEmpty: true }));
    await expectInvalidJson(await readJsonBody(post("null"), { allowEmpty: true }));
  });
});

// Trava de regressão: nenhuma rota de /api volta a chamar req.json() cru.
describe("rotas de /api", () => {
  function routeFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return routeFiles(full);
      return name === "route.ts" ? [full] : [];
    });
  }

  it("nenhuma usa req.json()/request.json() — todas passam por readJsonBody", () => {
    const apiDir = path.join(process.cwd(), "app", "api");
    const files = routeFiles(apiDir);
    expect(files.length).toBeGreaterThan(50);

    const offenders = files.filter((f) => /\b(req|request)\.json\(\)/.test(readFileSync(f, "utf8")));
    expect(offenders.map((f) => path.relative(apiDir, f))).toEqual([]);

    const usingHelper = files.filter((f) => readFileSync(f, "utf8").includes("readJsonBody("));
    expect(usingHelper.length).toBe(63);
  });
});
