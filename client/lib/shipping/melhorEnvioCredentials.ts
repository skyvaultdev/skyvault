import { getDB } from "@/lib/database/db";
import { decryptToken } from "@/lib/security/tokenCrypto";

export type MelhorEnvioCredentials = {
  accessToken: string;
  sandbox: boolean;
};

// Token é do dono da loja (aba Transportadoras), não dos devs — mesmo
// padrão de lib/payments/mercadoPagoCredentials.ts: criptografado no banco,
// só descriptografado em memória na hora de chamar a API do Melhor Envio.
export async function loadMelhorEnvioCredentials(): Promise<MelhorEnvioCredentials | null> {
  const db = getDB();
  const result = await db.query(`SELECT * FROM melhor_envio_credentials ORDER BY id DESC LIMIT 1`);
  const row = result.rows[0];

  if (!row || !row.access_token_encrypted) {
    return null;
  }

  return {
    accessToken: decryptToken(row.access_token_encrypted),
    sandbox: row.sandbox !== false,
  };
}

// Só verifica se existe token salvo — NÃO descriptografa. Antes isso
// chamava loadMelhorEnvioCredentials(): se o token salvo não pudesse ser
// lido (ex.: chave de criptografia trocada), a própria escolha do provider
// lançava erro e o checkout inteiro ficava sem frete. Agora quem descobre
// isso é a cotação, que cai na tabela fixa (ver fallbackProvider.ts).
export async function isMelhorEnvioConfigured(): Promise<boolean> {
  const result = await getDB().query(
    `SELECT access_token_encrypted IS NOT NULL AS has_token FROM melhor_envio_credentials ORDER BY id DESC LIMIT 1`
  );
  return result.rows[0]?.has_token === true;
}

// Validade do token, quando dá pra saber sem chamar a API: os tokens do
// Melhor Envio são JWT e trazem a data de expiração no próprio token (claim
// "exp"). A API não tem um endpoint pra consultar validade — o único jeito
// de saber se está revogado é tentar usar (401). Só decodifica o payload
// (sem validar assinatura): serve pra mostrar a data no painel, nunca pra
// decidir autorização. Token que não for JWT → null.
export function readTokenExpiry(token: string): Date | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const exp = Number(payload?.exp);
    return Number.isFinite(exp) && exp > 0 ? new Date(exp * 1000) : null;
  } catch {
    return null;
  }
}
