import { getDB } from "@/lib/database/db";
import { loadMelhorEnvioCredentials } from "./melhorEnvioCredentials";
import type { ShippingProvider, QuoteRequest, ShippingQuote } from "./ShippingProvider";
import { applyShippingMarkup } from "./markup";

// Erros em que a cotação cai na tabela fixa (ver fallbackProvider.ts):
//   - MelhorEnvioTokenError: token recusado (401/403 — inválido, expirado
//     ou revogado) ou ilegível (descriptografia falhou);
//   - MelhorEnvioUnavailableError: Melhor Envio fora do ar (rede, timeout,
//     5xx, 429, resposta ilegível).
// Erros de DADO (CEP inválido → outros 4xx, origem não configurada)
// continuam subindo como erro de frete, sem fallback: a tabela fixa
// cotaria um CEP que nem existe.
export class MelhorEnvioTokenError extends Error {
  constructor(
    public readonly kind: "rejected" | "unreadable",
    public readonly httpStatus: number | null = null
  ) {
    super(
      kind === "rejected"
        ? `Melhor Envio recusou o token (HTTP ${httpStatus}) — inválido, expirado ou revogado.`
        : "Token do Melhor Envio salvo não pôde ser lido (descriptografia falhou)."
    );
    this.name = "MelhorEnvioTokenError";
  }
}

export class MelhorEnvioUnavailableError extends Error {
  constructor(
    public readonly kind: "timeout" | "network" | "http" | "bad_response",
    public readonly httpStatus: number | null = null
  ) {
    super(
      kind === "timeout"
        ? `Melhor Envio não respondeu em ${MELHOR_ENVIO_QUOTE_TIMEOUT_MS / 1000}s.`
        : kind === "network"
          ? "Falha de rede ao chamar o Melhor Envio."
          : kind === "http"
            ? `Melhor Envio indisponível (HTTP ${httpStatus}).`
            : "Melhor Envio devolveu uma resposta ilegível."
    );
    this.name = "MelhorEnvioUnavailableError";
  }
}

// Limite da cotação: o cliente está esperando na página de produto/
// checkout. Passou disso, cota pela tabela fixa.
export const MELHOR_ENVIO_QUOTE_TIMEOUT_MS = 8_000;

const SANDBOX_URL = "https://sandbox.melhorenvio.com.br";
const PRODUCTION_URL = "https://melhorenvio.com.br";

type MelhorEnvioQuote = {
  id: number;
  name: string;
  price: string | null;
  error?: string | null;
  delivery_time?: number;
  delivery_range?: { min: number; max: number };
  company?: { id: number; name: string };
};

// Integração real com o Melhor Envio — escrita a partir da documentação
// pública da API v2 (calculadora de frete), mas NUNCA testada contra uma
// conta de verdade. Quando o dono cadastrar o token sandbox, é bem
// provável que precise de um ajuste fino aqui (nome exato de algum campo,
// etc.) — não é algo que dê pra validar sem credencial.
export class MelhorEnvioShippingProvider implements ShippingProvider {
  async quote(req: QuoteRequest): Promise<ShippingQuote[]> {
    let credentials;
    try {
      credentials = await loadMelhorEnvioCredentials();
    } catch {
      throw new MelhorEnvioTokenError("unreadable");
    }
    if (!credentials) {
      throw new Error(
        "Melhor Envio não configurado — cadastre o token na aba Transportadoras."
      );
    }
    if (!req.originCep) {
      throw new Error("SHIPPING_ORIGIN_NOT_CONFIGURED");
    }

    // Simplificação: consolida os itens do carrinho num único "pacote"
    // (peso somado, maior comprimento/largura, alturas somadas) — não faz
    // bin-packing de verdade. Suficiente pra maioria dos casos, mas pode
    // superestimar o frete em carrinhos com itens físicos bem diferentes.
    const totalWeightKg = Math.max(
      req.packages.reduce((sum, p) => sum + (p.weightGrams * p.quantity) / 1000, 0),
      0.1
    );
    const length = Math.max(...req.packages.map((p) => p.lengthCm), 16);
    const width = Math.max(...req.packages.map((p) => p.widthCm), 11);
    const height = Math.min(
      req.packages.reduce((sum, p) => sum + p.heightCm * p.quantity, 0) || 2,
      100
    );

    const baseUrl = credentials.sandbox ? SANDBOX_URL : PRODUCTION_URL;

    let res: Response;
    try {
      res = await fetch(`${baseUrl}/api/v2/me/shipment/calculate`, {
      method: "POST",
      signal: AbortSignal.timeout(MELHOR_ENVIO_QUOTE_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${credentials.accessToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "SkyVault (contato@skyvault.local)",
      },
      body: JSON.stringify({
        from: { postal_code: req.originCep },
        to: { postal_code: req.destinationCep },
        package: {
          weight: totalWeightKg,
          width,
          height,
          length,
        },
      }),
      });
    } catch (fetchError) {
      const name = (fetchError as { name?: string })?.name;
      throw new MelhorEnvioUnavailableError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
    }

    if (res.status === 401 || res.status === 403) {
      throw new MelhorEnvioTokenError("rejected", res.status);
    }
    if (res.status >= 500 || res.status === 429) {
      throw new MelhorEnvioUnavailableError("http", res.status);
    }
    if (!res.ok) {
      // Outros 4xx = problema no DADO (ex.: CEP inválido) — sem fallback.
      throw new Error(`Melhor Envio respondeu ${res.status}`);
    }

    let data: MelhorEnvioQuote[];
    try {
      data = await res.json();
      if (!Array.isArray(data)) throw new Error("not an array");
    } catch {
      throw new MelhorEnvioUnavailableError("bad_response");
    }
    const validQuotes = data.filter((item) => !item.error && item.price);

    // Só entram no checkout as transportadoras/serviços que o dono
    // sincronizou e deixou ativos (carriers.active) — antes disso a API
    // devolvia TODAS as opções da conta sem filtro nenhum. Também é aqui
    // que traduzimos o id de serviço do Melhor Envio pro id local da
    // tabela carriers: shipping_quotes.carrier_id/shipments.carrier_id são
    // FK pra carriers(id), não pro id bruto da API — usar o id da API
    // direto quebraria essa referência.
    const db = getDB();
    const activeRes = await db.query<{ id: number; melhor_envio_service_id: number }>(
      `SELECT id, melhor_envio_service_id FROM carriers
       WHERE active = true AND melhor_envio_service_id IS NOT NULL`
    );
    const activeByServiceId = new Map(activeRes.rows.map((row) => [row.melhor_envio_service_id, row.id]));

    const activeQuotes = validQuotes.filter((item) => activeByServiceId.has(item.id));

    return Promise.all(
      activeQuotes.map(async (item) => ({
        carrierId: activeByServiceId.get(item.id) ?? null,
        carrierName: item.company?.name ?? "Transportadora",
        serviceName: item.name,
        price: await applyShippingMarkup(Number(item.price)),
        etaDays: item.delivery_range?.max ?? item.delivery_time ?? 7,
      }))
    );
  }
}
