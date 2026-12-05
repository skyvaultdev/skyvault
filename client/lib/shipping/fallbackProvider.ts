import type { ShippingProvider, QuoteRequest, ShippingQuote } from "./ShippingProvider";
import { MelhorEnvioShippingProvider, MelhorEnvioTokenError, MelhorEnvioUnavailableError } from "./melhorEnvioProvider";
import { StandardFixedShippingProvider } from "./fixedTableProvider";
import { reportShippingFallback } from "./shippingAlerts";
import { captureException } from "@/lib/observability/sentry";

// Correção 5: problema no Melhor Envio não pode derrubar o frete (sem
// frete não tem checkout de produto físico). Cai numa única opção "Frete
// padrão" da tabela fixa quando:
//   - o token é recusado/ilegível (MelhorEnvioTokenError), ou
//   - o Melhor Envio está fora do ar: rede, timeout de 8s, 5xx/429,
//     resposta ilegível (MelhorEnvioUnavailableError);
// e avisa o dono (Sentry + email + painel, no máximo 1 a cada 6h por
// tipo). Erros de DADO (CEP inválido, origem não configurada) continuam
// subindo como erro de frete — a tabela fixa cotaria um CEP que nem existe.
//
// O aviso é disparado sem await: SMTP lento não pode atrasar a cotação do
// cliente. lastAlert fica exposto só pros testes conseguirem esperar.
export class MelhorEnvioWithFallbackProvider implements ShippingProvider {
  public lastAlert: Promise<unknown> | null = null;

  constructor(
    private readonly primary: ShippingProvider = new MelhorEnvioShippingProvider(),
    private readonly fallback: ShippingProvider = new StandardFixedShippingProvider()
  ) {}

  async quote(req: QuoteRequest): Promise<ShippingQuote[]> {
    try {
      return await this.primary.quote(req);
    } catch (error) {
      if (!(error instanceof MelhorEnvioTokenError) && !(error instanceof MelhorEnvioUnavailableError)) throw error;

      console.error(`[shipping] ${error.message} Cotando "Frete padrão" pela tabela fixa.`);
      this.lastAlert = reportShippingFallback(error).catch((alertError) => {
        // O aviso falhou (ex.: banco), mas a cotação segue — e o problema
        // original ainda chega ao Sentry por aqui.
        console.error("[shipping] falha ao registrar alerta de fallback de frete:", alertError);
        captureException(error, { stage: "shippingFallback.alertFailed" });
      });
      return this.fallback.quote(req);
    }
  }
}
