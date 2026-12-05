import { describe, it, expect, vi, beforeEach } from "vitest";

// Estorno do Mercado Pago: timeout de 10s, sem retry do SDK (a trava do
// pedido fica presa durante essa chamada no reembolso de overselling) e
// classificação de "resultado incerto" (timeout/rede/5xx) vs recusa clara.
// SDK e credenciais mockados — nenhuma chamada real sai daqui.

const totalMock = vi.fn();
vi.mock("mercadopago", () => ({
  MercadoPagoConfig: class {
    constructor(public opts: unknown) {}
  },
  Payment: class {},
  PaymentRefund: class {
    total(args: unknown) {
      return totalMock(args);
    }
  },
}));

vi.mock("./mercadoPagoCredentials", () => ({
  loadMercadoPagoCredentials: async () => ({ accessToken: "token-de-teste", publicKey: "pk-de-teste" }),
}));

const { refundMercadoPagoPayment, isUncertainRefundError, isAlreadyRefundedError, REFUND_TIMEOUT_MS } = await import("./mercadoPagoProvider");

function namedError(name: string, fields: Record<string, unknown> = {}) {
  const err = new Error(String(fields.message ?? name));
  err.name = name;
  Object.assign(err, fields);
  return err;
}

beforeEach(() => {
  totalMock.mockReset();
});

describe("refundMercadoPagoPayment — limites da chamada", () => {
  it("manda timeout de 10s, maxRetries 0 e a chave de idempotência pedida", async () => {
    totalMock.mockResolvedValue({ id: 1 });

    const result = await refundMercadoPagoPayment("pay-123", { idempotencyKey: "refund-order-42" });

    expect(result).toEqual({ ok: true });
    expect(REFUND_TIMEOUT_MS).toBe(10_000);
    expect(totalMock).toHaveBeenCalledWith({
      payment_id: "pay-123",
      requestOptions: { timeout: 10_000, maxRetries: 0, idempotencyKey: "refund-order-42" },
    });
  });

  it("sem idempotencyKey continua com timeout e sem retry", async () => {
    totalMock.mockResolvedValue({ id: 1 });
    await refundMercadoPagoPayment("pay-456");
    expect(totalMock).toHaveBeenCalledWith({ payment_id: "pay-456", requestOptions: { timeout: 10_000, maxRetries: 0 } });
  });
});

describe("refundMercadoPagoPayment — resultado incerto vs recusa clara", () => {
  it("timeout (MPConnectionError do SDK) → uncertain", async () => {
    totalMock.mockRejectedValue(namedError("MPConnectionError", { error: "connection_error", message: "This operation was aborted" }));
    expect(await refundMercadoPagoPayment("pay-1")).toEqual({
      ok: false, message: "This operation was aborted", uncertain: true, alreadyRefunded: false,
    });
  });

  it("5xx do Mercado Pago → uncertain", async () => {
    totalMock.mockRejectedValue(namedError("MPServerError", { status: 502, message: "bad gateway" }));
    expect(await refundMercadoPagoPayment("pay-2")).toMatchObject({ ok: false, uncertain: true });
  });

  it("recusa 4xx (ex.: pagamento já estornado) → NÃO é incerto", async () => {
    totalMock.mockRejectedValue(namedError("MPBadRequestError", { status: 400, message: "Payment already refunded" }));
    expect(await refundMercadoPagoPayment("pay-3")).toMatchObject({ ok: false, message: "Payment already refunded", uncertain: false });
  });

  it("pagamento já estornado é reconhecido (409, código ou texto) → alreadyRefunded", async () => {
    totalMock.mockRejectedValue(namedError("MPBadRequestError", { status: 400, message: "Payment already refunded" }));
    expect(await refundMercadoPagoPayment("pay-4")).toMatchObject({ ok: false, alreadyRefunded: true, uncertain: false });

    expect(isAlreadyRefundedError(namedError("MPConflictError", { status: 409, message: "conflict" }))).toBe(true);
    expect(isAlreadyRefundedError(namedError("MPBadRequestError", { status: 400, error: "order_already_refunded" }))).toBe(true);
    expect(isAlreadyRefundedError(namedError("MPBadRequestError", { status: 400, message: "The order has already been fully refunded." }))).toBe(true);
    expect(isAlreadyRefundedError(namedError("MPBadRequestError", { status: 400, message: "Pagamento já foi estornado" }))).toBe(true);
  });

  it("outras recusas NÃO são tratadas como já estornado", async () => {
    totalMock.mockRejectedValue(namedError("MPBadRequestError", { status: 400, message: "Invalid payment_id" }));
    expect(await refundMercadoPagoPayment("pay-5")).toMatchObject({ ok: false, alreadyRefunded: false });
    expect(isAlreadyRefundedError(namedError("MPAuthenticationError", { status: 401, message: "unauthorized" }))).toBe(false);
    expect(isAlreadyRefundedError(null)).toBe(false);
  });

  it("classifica erros crus de rede/abort como incertos", () => {
    expect(isUncertainRefundError(namedError("AbortError"))).toBe(true);
    expect(isUncertainRefundError(namedError("TimeoutError"))).toBe(true);
    expect(isUncertainRefundError(namedError("TypeError", { message: "fetch failed" }))).toBe(true);
    expect(isUncertainRefundError(namedError("MPAuthenticationError", { status: 401 }))).toBe(false);
    expect(isUncertainRefundError(null)).toBe(false);
  });
});
