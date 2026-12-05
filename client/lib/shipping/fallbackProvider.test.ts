import { describe, it, expect, vi, beforeEach } from "vitest";

// Correção 5: token do Melhor Envio recusado OU Melhor Envio indisponível
// → frete pela tabela fixa + alerta; erro de dado continua erro.
// Unitário: providers de mentira e alerta mockado (o alerta em si é
// testado contra o banco em shippingAlerts.test.ts).

const reportMock = vi.fn();
vi.mock("./shippingAlerts", () => ({
  reportShippingFallback: (...args: unknown[]) => reportMock(...args),
}));
vi.mock("./markup", () => ({ applyShippingMarkup: async (price: number) => price }));
const captureExceptionMock = vi.fn();
vi.mock("@/lib/observability/sentry", () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...args),
}));

const { MelhorEnvioWithFallbackProvider } = await import("./fallbackProvider");
const { MelhorEnvioTokenError, MelhorEnvioUnavailableError } = await import("./melhorEnvioProvider");

const request = { originCep: "01001000", destinationCep: "20040002", packages: [] };
const meQuotes = [{ carrierId: 1, carrierName: "Correios", serviceName: "PAC", price: 30, etaDays: 5 }];
const tableQuotes = [{ carrierId: 1, carrierName: "Correios", serviceName: "Padrão", price: 25, etaDays: 7 }];

function providers(primaryImpl: () => Promise<unknown>) {
  const primary = { quote: vi.fn(primaryImpl) };
  const fallback = { quote: vi.fn(async () => tableQuotes) };
  return { primary, fallback, wrapper: new MelhorEnvioWithFallbackProvider(primary as never, fallback as never) };
}

beforeEach(() => {
  reportMock.mockReset().mockResolvedValue("alerted");
  captureExceptionMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("MelhorEnvioWithFallbackProvider", () => {
  it("token funcionando: usa o Melhor Envio, não toca na tabela fixa nem alerta", async () => {
    const { wrapper, fallback } = providers(async () => meQuotes);
    expect(await wrapper.quote(request)).toEqual(meQuotes);
    expect(fallback.quote).not.toHaveBeenCalled();
    expect(reportMock).not.toHaveBeenCalled();
  });

  it("token recusado (401): cota pela tabela fixa com a MESMA requisição e dispara o alerta", async () => {
    const tokenError = new MelhorEnvioTokenError("rejected", 401);
    const { wrapper, fallback } = providers(async () => { throw tokenError; });

    expect(await wrapper.quote(request)).toEqual(tableQuotes);
    expect(fallback.quote).toHaveBeenCalledWith(request);
    await wrapper.lastAlert;
    expect(reportMock).toHaveBeenCalledWith(tokenError);
  });

  it("token ilegível (descriptografia falhou): também cai na tabela fixa", async () => {
    const { wrapper } = providers(async () => { throw new MelhorEnvioTokenError("unreadable"); });
    expect(await wrapper.quote(request)).toEqual(tableQuotes);
  });

  it("Melhor Envio indisponível (timeout, rede, 5xx, resposta ilegível): também cai na tabela fixa e alerta", async () => {
    for (const err of [
      new MelhorEnvioUnavailableError("timeout"),
      new MelhorEnvioUnavailableError("network"),
      new MelhorEnvioUnavailableError("http", 503),
      new MelhorEnvioUnavailableError("bad_response"),
    ]) {
      reportMock.mockClear();
      const { wrapper, fallback } = providers(async () => { throw err; });
      expect(await wrapper.quote(request)).toEqual(tableQuotes);
      expect(fallback.quote).toHaveBeenCalledWith(request);
      await wrapper.lastAlert;
      expect(reportMock).toHaveBeenCalledWith(err);
    }
  });

  it("erros de DADO (CEP inválido → 4xx, origem não configurada) continuam subindo — sem fallback nem alerta", async () => {
    for (const err of [new Error("Melhor Envio respondeu 422"), new Error("SHIPPING_ORIGIN_NOT_CONFIGURED")]) {
      const { wrapper, fallback } = providers(async () => { throw err; });
      await expect(wrapper.quote(request)).rejects.toBe(err);
      expect(fallback.quote).not.toHaveBeenCalled();
    }
    expect(reportMock).not.toHaveBeenCalled();
  });

  it("se o próprio alerta falhar, a cotação pela tabela fixa segue e o erro original vai pro Sentry", async () => {
    reportMock.mockRejectedValue(new Error("banco fora"));
    const tokenError = new MelhorEnvioTokenError("rejected", 401);
    const { wrapper } = providers(async () => { throw tokenError; });

    expect(await wrapper.quote(request)).toEqual(tableQuotes);
    await wrapper.lastAlert;
    expect(captureExceptionMock).toHaveBeenCalledWith(tokenError, { stage: "shippingFallback.alertFailed" });
  });

  it("sem fallback injetado, oferece UMA única opção \"Frete padrão\" com preço e prazo da tabela fixa", async () => {
    const wrapper = new MelhorEnvioWithFallbackProvider({ quote: async () => { throw new MelhorEnvioUnavailableError("timeout"); } });
    const quotes = await wrapper.quote({
      ...request,
      packages: [{ weightGrams: 800, lengthCm: 20, widthCm: 15, heightCm: 10, quantity: 1 }],
    });
    // 800 g → faixa até 1 kg da tabela fixa (R$ 25), prazo padrão de 7 dias.
    expect(quotes).toEqual([{ carrierId: null, carrierName: "Frete padrão", serviceName: "Padrão", price: 25, etaDays: 7 }]);
  });
});
