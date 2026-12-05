import { MercadoPagoConfig, Payment, PaymentRefund } from "mercadopago";
import { config } from "@/config/configuration";
import { loadMercadoPagoCredentials } from "./mercadoPagoCredentials";
import type { PaymentProvider, ChargeRequest, ChargeResult } from "./PaymentProvider";

// Tradução dos motivos de recusa mais comuns do Mercado Pago
// (status_detail) pra uma mensagem que o cliente entende — sem isso ele só
// via "pagamento recusado" sem saber se é saldo, CVV errado, ou precisa
// ligar pro banco. Lista não exaustiva (cobre os motivos mais frequentes);
// o que não está mapeado cai num texto genérico.
const REJECTION_REASONS: Record<string, string> = {
  cc_rejected_insufficient_amount: "Saldo insuficiente no cartão.",
  cc_rejected_bad_filled_security_code: "Código de segurança (CVV) inválido.",
  cc_rejected_bad_filled_date: "Data de validade do cartão inválida.",
  cc_rejected_bad_filled_card_number: "Número do cartão inválido.",
  cc_rejected_bad_filled_other: "Dados do cartão inválidos.",
  cc_rejected_call_for_authorize: "O cartão precisa de autorização — contate seu banco.",
  cc_rejected_card_disabled: "Cartão desabilitado — contate seu banco.",
  cc_rejected_duplicated_payment: "Já existe um pagamento igual em processamento.",
  cc_rejected_high_risk: "Pagamento recusado por segurança. Tente outro cartão.",
  cc_rejected_max_attempts: "Muitas tentativas com esse cartão. Tente outro.",
  cc_rejected_invalid_installments: "Número de parcelas inválido pra esse cartão.",
  cc_rejected_other_reason: "Recusado pelo banco emissor. Tente outro cartão.",
};

function translateRejection(statusDetail: string | undefined): string | undefined {
  if (!statusDetail) return undefined;
  return REJECTION_REASONS[statusDetail] ?? "Pagamento recusado pelo banco emissor. Tente outro cartão ou método.";
}

// Integração real com o SDK v2 do Mercado Pago (`mercadopago` no npm) e o
// Payment Brick. O onSubmit do Brick já devolve o payload pronto pro
// formato da API de pagamentos (token de cartão, payment_method_id,
// parcelas, CPF...) — repasso quase sem alteração em vez de tentar
// reconstruir campo por campo.
export class MercadoPagoProvider implements PaymentProvider {
  readonly name = "mercadopago" as const;

  async createCharge(req: ChargeRequest): Promise<ChargeResult> {
    const creds = await loadMercadoPagoCredentials();
    if (!creds) {
      throw new Error("Mercado Pago não configurado — defina MERCADO_PAGO_ACCESS_TOKEN e MERCADO_PAGO_PUBLIC_KEY no .env do servidor.");
    }

    const client = new MercadoPagoConfig({ accessToken: creds.accessToken });
    const payment = new Payment(client);

    const result = await payment.create({
      body: {
        ...req.brickFormData,
        transaction_amount: req.amount,
        description: `Pedido #${req.orderId}`,
        external_reference: String(req.orderId),
        notification_url: `${config.WEBSITE_URL}/api/webhooks/mercadopago`,
      },
      requestOptions: { idempotencyKey: req.idempotencyKey },
    });

    const status: ChargeResult["status"] =
      result.status === "approved" ? "paid" : result.status === "rejected" ? "failed" : "pending";

    return {
      providerTxid: String(result.id),
      status,
      failureReason: status === "failed" ? translateRejection(result.status_detail) : undefined,
      pixCopyPaste: result.point_of_interaction?.transaction_data?.qr_code,
      pixQrCodeBase64: result.point_of_interaction?.transaction_data?.qr_code_base64,
      boletoUrl: result.transaction_details?.external_resource_url ?? undefined,
      boletoBarcode: (result as any).barcode?.content,
      raw: result,
    };
  }
}

// Chamado pelo webhook — nunca confia no payload que o Mercado Pago manda
// sozinho, sempre confirma direto com nossas próprias credenciais antes de
// liberar qualquer coisa.
export async function getMercadoPagoPaymentStatus(paymentId: string): Promise<{ paid: boolean; raw: unknown }> {
  const creds = await loadMercadoPagoCredentials();
  if (!creds) throw new Error("Mercado Pago não configurado.");

  const client = new MercadoPagoConfig({ accessToken: creds.accessToken });
  const payment = new Payment(client);
  const result = await payment.get({ id: paymentId });

  return { paid: result.status === "approved", raw: result };
}

// Cancela um pagamento ainda pendente/em processo (Pix não pago, por
// exemplo) — chamado quando um pedido pending_payment expira
// (lib/orders/expirePendingOrders.ts) ou quando o próprio cliente cancela
// o pedido (app/api/checkout/order/[id]/cancel/route.ts). O Mercado Pago só
// aceita cancelar pagamento que ainda não foi aprovado; falha aqui é só
// logada pelo chamador, nunca trava o fluxo (o Pix expira por conta
// própria do lado do Mercado Pago de qualquer forma).
export async function cancelMercadoPagoPayment(paymentId: string): Promise<void> {
  const creds = await loadMercadoPagoCredentials();
  if (!creds) throw new Error("Mercado Pago não configurado.");

  const client = new MercadoPagoConfig({ accessToken: creds.accessToken });
  const payment = new Payment(client);
  await payment.cancel({ id: paymentId });
}

// Limite da chamada de estorno. O SDK, por padrão, espera 60s por
// tentativa e repete até 3 vezes (com espera crescente) — no reembolso
// automático de overselling a trava do pedido fica presa durante essa
// chamada, então isso poderia segurá-la por minutos. Aqui: uma tentativa
// só, de no máximo 10s. Repetir não ajudaria: num timeout o resultado já
// é incerto e quem decide é o staff (ver isUncertainRefundError).
export const REFUND_TIMEOUT_MS = 10_000;

export type RefundResult =
  | { ok: true }
  // uncertain = true: timeout, erro de rede ou 5xx do Mercado Pago — o
  // pedido pode ter chegado lá e o estorno pode ter sido feito. false:
  // recusa clara (4xx), o estorno com certeza não aconteceu.
  // alreadyRefunded = true: o Mercado Pago disse que o pagamento JÁ foi
  // estornado (ex.: nova tentativa depois que a chave de idempotência
  // expirou). O dinheiro já voltou — falta só atualizar o pedido.
  | { ok: false; message: string; uncertain: boolean; alreadyRefunded?: boolean };

// Classifica pelo nome/campos (não instanceof) pra funcionar com qualquer
// cópia do SDK carregada e com erros crus do fetch.
export function isUncertainRefundError(error: unknown): boolean {
  const e = error as { name?: string; error?: string; status?: number } | null;
  if (!e) return false;
  if (e.name === "MPConnectionError" || e.error === "connection_error") return true;
  if (e.name === "MPServerError") return true;
  if (typeof e.status === "number" && e.status >= 500) return true;
  if (e.name === "AbortError" || e.name === "TimeoutError") return true;
  if (e.name === "TypeError" && /fetch failed|network/i.test(String((error as Error).message))) return true;
  return false;
}

// "Pagamento já estornado". A API de Orders do Mercado Pago documenta isso
// como HTTP 409 / order_already_refunded; a de pagamentos
// (/v1/payments/{id}/refunds, a que o SDK usa aqui) não documenta um código
// próprio — então reconhece por 409 ou pelo texto do erro/causas. Quando
// não reconhecer, a mensagem genérica de recusa no painel já traz a dica.
export function isAlreadyRefundedError(error: unknown): boolean {
  const e = error as { status?: number; error?: string; message?: string; causes?: unknown } | null;
  if (!e) return false;
  if (e.status === 409) return true;
  const text = [e.error, e.message, JSON.stringify(e.causes ?? "")].join(" ");
  return /already[_ ](been[_ ])?(fully[_ ])?refunded|ya fue (reembolsad|devuelt)|j[áa] foi (estornad|reembolsad)/i.test(text);
}

// Estorno real de um pagamento já aprovado — chamado pelo staff ao marcar
// um pedido como "reembolsado" (app/api/admin/orders/[id]/route.ts) e pelo
// reembolso automático de overselling (lib/payments/handleOversoldOrder.ts).
// Os dois passam a MESMA idempotencyKey fixa por pedido
// (lib/payments/refundIdempotency.ts): se a chamada for repetida, o
// Mercado Pago devolve o mesmo estorno em vez de estornar de novo.
// Diferente de cancelMercadoPagoPayment: aqui o dinheiro JÁ foi capturado,
// então é um estorno (refund), não um cancelamento.
export async function refundMercadoPagoPayment(
  paymentId: string,
  options?: { idempotencyKey?: string }
): Promise<RefundResult> {
  const creds = await loadMercadoPagoCredentials();
  if (!creds) return { ok: false, message: "Mercado Pago não configurado.", uncertain: false };

  try {
    const client = new MercadoPagoConfig({ accessToken: creds.accessToken });
    const refund = new PaymentRefund(client);
    await refund.total({
      payment_id: paymentId,
      requestOptions: {
        timeout: REFUND_TIMEOUT_MS,
        maxRetries: 0,
        ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      },
    });
    return { ok: true };
  } catch (error) {
    const message =
      (error as { cause?: { message?: string } })?.cause?.message ??
      (error instanceof Error ? error.message : "Erro desconhecido ao reembolsar no Mercado Pago.");
    return {
      ok: false,
      message,
      uncertain: isUncertainRefundError(error),
      alreadyRefunded: isAlreadyRefundedError(error),
    };
  }
}

// Chamado só pela dashboard /dev, em modo leitura — confirma que a
// credencial salva pela loja realmente autentica contra o Mercado Pago,
// sem nunca expor o token pros devs.
export async function testMercadoPagoConnection(): Promise<{ ok: boolean; accountEmail?: string; error?: string }> {
  const creds = await loadMercadoPagoCredentials();
  if (!creds) return { ok: false, error: "NOT_CONFIGURED" };

  try {
    const res = await fetch("https://api.mercadopago.com/users/me", {
      headers: { Authorization: `Bearer ${creds.accessToken}` },
    });
    if (!res.ok) return { ok: false, error: `HTTP_${res.status}` };
    const data = await res.json();
    return { ok: true, accountEmail: data.email };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "UNKNOWN_ERROR" };
  }
}
