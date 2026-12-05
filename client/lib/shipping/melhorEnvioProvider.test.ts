import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Classificação dos erros do Melhor Envio: token recusado/ilegível →
// MelhorEnvioTokenError; fora do ar (timeout de 8s, rede, 5xx/429,
// resposta ilegível) → MelhorEnvioUnavailableError (os dois caem na tabela
// fixa); erro de dado (outros 4xx) → erro comum. fetch e credenciais
// mockados — nenhuma chamada real.

const loadCredentialsMock = vi.fn();
vi.mock("./melhorEnvioCredentials", () => ({
  loadMelhorEnvioCredentials: () => loadCredentialsMock(),
}));
vi.mock("@/lib/database/db", () => ({
  getDB: () => ({ query: async () => ({ rows: [{ id: 7, melhor_envio_service_id: 1 }] }) }),
}));
vi.mock("./markup", () => ({ applyShippingMarkup: async (price: number) => price }));

const { MelhorEnvioShippingProvider, MelhorEnvioTokenError, MelhorEnvioUnavailableError, MELHOR_ENVIO_QUOTE_TIMEOUT_MS } =
  await import("./melhorEnvioProvider");

const request = { originCep: "01001000", destinationCep: "20040002", packages: [{ weightGrams: 500, lengthCm: 20, widthCm: 15, heightCm: 5, quantity: 1 }] };

beforeEach(() => {
  loadCredentialsMock.mockReset().mockResolvedValue({ accessToken: "token-de-teste", sandbox: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MelhorEnvioShippingProvider — erros de token", () => {
  for (const status of [401, 403]) {
    it(`HTTP ${status} → MelhorEnvioTokenError("rejected")`, async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status })));
      const err = await new MelhorEnvioShippingProvider().quote(request).catch((e) => e);
      expect(err).toBeInstanceOf(MelhorEnvioTokenError);
      expect(err).toMatchObject({ kind: "rejected", httpStatus: status });
    });
  }

  it("token salvo ilegível → MelhorEnvioTokenError(\"unreadable\"), sem chamar a API", async () => {
    loadCredentialsMock.mockRejectedValue(new Error("bad decrypt"));
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const err = await new MelhorEnvioShippingProvider().quote(request).catch((e) => e);
    expect(err).toMatchObject({ name: "MelhorEnvioTokenError", kind: "unreadable" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  for (const status of [500, 502, 503, 429]) {
    it(`HTTP ${status} → MelhorEnvioUnavailableError("http")`, async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status })));
      const err = await new MelhorEnvioShippingProvider().quote(request).catch((e) => e);
      expect(err).toBeInstanceOf(MelhorEnvioUnavailableError);
      expect(err).toMatchObject({ kind: "http", httpStatus: status });
    });
  }

  it("manda um sinal de timeout de 8s; estourou → MelhorEnvioUnavailableError(\"timeout\")", async () => {
    expect(MELHOR_ENVIO_QUOTE_TIMEOUT_MS).toBe(8_000);
    const fetchSpy = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const err = await new MelhorEnvioShippingProvider().quote(request).catch((e) => e);
    expect(err).toBeInstanceOf(MelhorEnvioUnavailableError);
    expect(err.kind).toBe("timeout");
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("falha de rede → MelhorEnvioUnavailableError(\"network\")", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const err = await new MelhorEnvioShippingProvider().quote(request).catch((e) => e);
    expect(err).toMatchObject({ name: "MelhorEnvioUnavailableError", kind: "network" });
  });

  it("resposta 200 ilegível (HTML de manutenção) → MelhorEnvioUnavailableError(\"bad_response\")", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>manutenção</html>", { status: 200 })));
    const err = await new MelhorEnvioShippingProvider().quote(request).catch((e) => e);
    expect(err).toMatchObject({ name: "MelhorEnvioUnavailableError", kind: "bad_response" });
  });

  it("erro de dado (422, ex.: CEP inválido) continua erro comum — sem fallback", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 422 })));
    const err = await new MelhorEnvioShippingProvider().quote(request).catch((e) => e);
    expect(err).not.toBeInstanceOf(MelhorEnvioTokenError);
    expect(err).not.toBeInstanceOf(MelhorEnvioUnavailableError);
    expect(err.message).toBe("Melhor Envio respondeu 422");
  });

  it("token válido: devolve as cotações das transportadoras ativas", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify([
      { id: 1, name: "PAC", price: "31.50", delivery_range: { min: 3, max: 6 }, company: { id: 1, name: "Correios" } },
    ]), { status: 200 })));
    expect(await new MelhorEnvioShippingProvider().quote(request)).toEqual([
      { carrierId: 7, carrierName: "Correios", serviceName: "PAC", price: 31.5, etaDays: 6 },
    ]);
  });
});
