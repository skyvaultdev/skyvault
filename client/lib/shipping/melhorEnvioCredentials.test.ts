import { describe, it, expect } from "vitest";
import { readTokenExpiry } from "./melhorEnvioCredentials";

function jwtWithPayload(payload: unknown) {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.assinatura`;
}

describe("readTokenExpiry — validade do token do Melhor Envio (JWT)", () => {
  it("lê a data de expiração do claim exp", () => {
    expect(readTokenExpiry(jwtWithPayload({ exp: 1893456000 }))?.toISOString()).toBe("2030-01-01T00:00:00.000Z");
  });

  it("token que não é JWT, payload inválido ou sem exp → null (sem lançar)", () => {
    expect(readTokenExpiry("token-opaco-qualquer")).toBeNull();
    expect(readTokenExpiry("a.%%%.c")).toBeNull();
    expect(readTokenExpiry(jwtWithPayload({ sub: "123" }))).toBeNull();
  });
});
