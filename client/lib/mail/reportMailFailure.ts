import { captureException } from "@/lib/observability/sentry";

// Falha de SMTP → Sentry, SEM dado pessoal e sem o conteúdo do email.
//
// O erro cru do nodemailer não pode ir direto: a mensagem/resposta do
// servidor SMTP costuma trazer o endereço do destinatário ("550 5.1.1
// <cliente@x.com>: Recipient address rejected"), e o objeto carrega
// `rejected`/`envelope` com os endereços. Aqui só passam campos técnicos
// (code, responseCode, command) e a mensagem com qualquer endereço de
// email trocado por [email]. Assunto, corpo, destinatário e anexos nunca
// são lidos.
//
// `context` é pra identificadores (stage, orderId, userId, tipo do aviso)
// — nunca passe `to`, assunto ou html aqui.

const EMAIL_PATTERN = /[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g;
const MAX_MESSAGE_LENGTH = 300;

export type MailFailureContext = {
  stage: string;
  orderId?: number | string | null;
  userId?: number | string | null;
  [key: string]: string | number | boolean | null | undefined;
};

export class MailSendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailSendError";
  }
}

export function sanitizeMailError(error: unknown): {
  error: MailSendError;
  details: { code: string | null; responseCode: number | null; command: string | null };
} {
  const raw = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
  const code = typeof raw.code === "string" ? raw.code : null;
  const responseCode = typeof raw.responseCode === "number" ? raw.responseCode : null;
  const command = typeof raw.command === "string" ? raw.command : null;
  const rawMessage = error instanceof Error ? error.message : typeof error === "string" ? error : "erro desconhecido";
  const message = rawMessage.replace(EMAIL_PATTERN, "[email]").slice(0, MAX_MESSAGE_LENGTH);

  const prefix = [code, responseCode].filter((v) => v != null).join(" ");
  const sanitized = new MailSendError(`Falha no envio de email (SMTP)${prefix ? ` [${prefix}]` : ""}: ${message}`);
  return { error: sanitized, details: { code, responseCode, command } };
}

export function reportMailFailure(error: unknown, context: MailFailureContext): void {
  const { error: sanitized, details } = sanitizeMailError(error);
  captureException(sanitized, { ...context, ...details });
}
