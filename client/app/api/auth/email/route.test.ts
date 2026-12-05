import { describe, it, expect, vi, beforeEach } from "vitest";

// Correção 6 na rota que gerou o SKYBASE-2/SKYBASE-3 (POST /api/auth/email):
//   - corpo vazio / não-JSON → 400 INVALID_JSON, sem tocar no banco nem
//     no Sentry (antes: 500 não tratado → Sentry);
//   - falha de SMTP → 502 EMAIL_SEND_FAILED + Sentry SEM o email do
//     cliente nem o código/conteúdo (antes: 500 com o erro cru).
// Banco, rate limit, SMTP e Sentry mockados.

const queryMock = vi.fn();
vi.mock("@/lib/database/db", () => ({ getDB: () => ({ query: queryMock }) }));
vi.mock("@/lib/security/rateLimit", () => ({ rateLimit: async () => true }));

const sendMailMock = vi.fn();
vi.mock("@/lib/mail/transporter", () => ({ getMailTransporter: () => ({ sendMail: sendMailMock }) }));

const captureExceptionMock = vi.fn();
vi.mock("@/lib/observability/sentry", () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...args),
}));

const { POST } = await import("./route");

function post(body?: string) {
  return new Request("https://loja.example.com/api/auth/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

beforeEach(() => {
  queryMock.mockReset();
  sendMailMock.mockReset();
  captureExceptionMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
  queryMock.mockImplementation(async (sql: string) =>
    /FROM store_settings/.test(sql) ? { rows: [{ store_name: "Loja Teste", logo_url: null }] } : { rows: [] }
  );
});

describe("POST /api/auth/email — corpo inválido", () => {
  it.each([
    ["vazio (SKYBASE-2)", undefined],
    ["string vazia", ""],
    ["não-JSON (SKYBASE-3)", "isso não é json"],
    ["JSON cortado", '{"email":"a@b.com"'],
  ])("corpo %s → 400 INVALID_JSON, sem banco e sem Sentry", async (_label, body) => {
    const res = await POST(post(body));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, data: null, error: "INVALID_JSON" });
    expect(queryMock).not.toHaveBeenCalled();
    expect(sendMailMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it("corpo válido continua funcionando (manda o código e grava o hash)", async () => {
    sendMailMock.mockResolvedValue({});
    const res = await POST(post(JSON.stringify({ email: "Cliente@Exemplo.com" })));

    expect(res.status).toBe(200);
    expect(sendMailMock).toHaveBeenCalledOnce();
    expect(sendMailMock.mock.calls[0][0].to).toBe("cliente@exemplo.com");
    expect(queryMock.mock.calls.some(([sql]) => /INSERT INTO email_verification/.test(sql))).toBe(true);
  });
});

describe("POST /api/auth/email — falha de SMTP", () => {
  it("502 EMAIL_SEND_FAILED, não grava código, e o Sentry recebe o erro sem email do cliente", async () => {
    sendMailMock.mockRejectedValue(
      Object.assign(new Error("550 5.1.1 <cliente@exemplo.com>: Recipient address rejected"), {
        code: "EENVELOPE", responseCode: 550, rejected: ["cliente@exemplo.com"],
      })
    );

    const res = await POST(post(JSON.stringify({ email: "cliente@exemplo.com" })));

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "EMAIL_SEND_FAILED" });
    expect(queryMock.mock.calls.some(([sql]) => /INSERT INTO email_verification/.test(sql))).toBe(false);

    expect(captureExceptionMock).toHaveBeenCalledOnce();
    const [sent, context] = captureExceptionMock.mock.calls[0];
    expect(context).toMatchObject({ stage: "sendLoginCodeEmail", code: "EENVELOPE", responseCode: 550 });
    const everything = JSON.stringify({ message: sent.message, context });
    expect(everything).not.toContain("cliente@exemplo.com");
    expect(everything).not.toMatch(/\b\d{6}\b/); // nem o código de acesso
  });
});
