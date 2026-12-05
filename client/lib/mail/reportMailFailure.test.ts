import { describe, it, expect, vi, beforeEach } from "vitest";

// Correção 6: falha de SMTP vai pro Sentry sem dado pessoal e sem o
// conteúdo do email.

const captureExceptionMock = vi.fn();
vi.mock("@/lib/observability/sentry", () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...args),
}));

const { reportMailFailure, sanitizeMailError, MailSendError } = await import("./reportMailFailure");

// Formato real de erro do nodemailer: mensagem/resposta do servidor com o
// endereço, mais rejected/envelope.
function nodemailerError() {
  const err = new Error("Can't send mail - all recipients were rejected: 550 5.1.1 <cliente.real@gmail.com>: Recipient address rejected") as Error & Record<string, unknown>;
  err.code = "EENVELOPE";
  err.responseCode = 550;
  err.command = "RCPT TO";
  err.response = "550 5.1.1 <cliente.real@gmail.com>: Recipient address rejected";
  err.rejected = ["cliente.real@gmail.com"];
  err.envelope = { from: "loja@gmail.com", to: ["cliente.real@gmail.com"] };
  return err;
}

beforeEach(() => captureExceptionMock.mockClear());

describe("reportMailFailure", () => {
  it("manda pro Sentry um erro NOVO, sem nenhum endereço de email, só com campos técnicos", () => {
    reportMailFailure(nodemailerError(), { stage: "sendOrderConfirmedEmail", orderId: 42 });

    expect(captureExceptionMock).toHaveBeenCalledOnce();
    const [sent, context] = captureExceptionMock.mock.calls[0];
    expect(sent).toBeInstanceOf(MailSendError);
    expect(sent.message).toContain("EENVELOPE 550");
    expect(sent.message).toContain("Recipient address rejected");
    expect(context).toEqual({ stage: "sendOrderConfirmedEmail", orderId: 42, code: "EENVELOPE", responseCode: 550, command: "RCPT TO" });

    // (o stack é só do reportMailFailure — caminhos de arquivo, nada do email)
    const everything = JSON.stringify({ message: sent.message, stack: sent.stack, context, keys: Object.keys(sent) });
    expect(JSON.stringify({ message: sent.message, context })).not.toMatch(/@/);
    expect(everything).not.toContain("cliente.real");
    expect(everything).not.toContain("loja@gmail.com");
  });

  it("autenticação do Gmail recusada (sem destinatário na mensagem) mantém o motivo", () => {
    const err = Object.assign(new Error("Invalid login: 535-5.7.8 Username and Password not accepted"), { code: "EAUTH", responseCode: 535, command: "AUTH PLAIN" });
    const { error, details } = sanitizeMailError(err);
    expect(error.message).toBe("Falha no envio de email (SMTP) [EAUTH 535]: Invalid login: 535-5.7.8 Username and Password not accepted");
    expect(details).toEqual({ code: "EAUTH", responseCode: 535, command: "AUTH PLAIN" });
  });

  it("timeout / erro sem campos do nodemailer / valor que nem é Error", () => {
    expect(sanitizeMailError(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" })).error.message)
      .toBe("Falha no envio de email (SMTP) [ETIMEDOUT]: Connection timeout");
    expect(sanitizeMailError("falhou para fulano@x.com").error.message).toBe("Falha no envio de email (SMTP): falhou para [email]");
    expect(sanitizeMailError(undefined).details).toEqual({ code: null, responseCode: null, command: null });
  });
});
