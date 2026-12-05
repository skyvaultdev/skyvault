import type { NextResponse } from "next/server";
import { fail } from "@/lib/api/response";

// Leitura do corpo JSON das rotas de /api — um lugar só.
//
// `await req.json()` cru lança SyntaxError com corpo vazio ou que não é
// JSON ("Unexpected end of JSON input", "Unexpected token 'i'"...). Isso
// virava 500 + evento no Sentry (SKYBASE-2/SKYBASE-3 em /api/auth/email)
// por erro de quem chamou, não do servidor. Aqui vira 400
// {error:"INVALID_JSON"} sem lançar nada — nenhum try/catch da rota pega,
// então nada vai pro Sentry.
//
// Também recusa JSON válido que não é objeto/array (`null`, `123`,
// `"texto"`): as rotas fazem `body.campo`, e `null.campo` seria outro 500.
//
// `allowEmpty`: só pra rota em que corpo vazio é legítimo (ex.: webhook do
// Mercado Pago, que às vezes manda tudo na query string). Corpo vazio vira
// `{}`; corpo não-vazio e inválido continua sendo 400.
//
// Uso:
//   const bodyResult = await readJsonBody(req);
//   if (!bodyResult.ok) return bodyResult.response;
//   const body = bodyResult.body;
export const INVALID_JSON = "INVALID_JSON";

export type ReadJsonBodyResult<T> =
  | { ok: true; body: T }
  | { ok: false; response: NextResponse };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mesmo tipo que req.json() devolvia; cada rota valida os campos
export async function readJsonBody<T = any>(
  req: Request,
  options: { allowEmpty?: boolean } = {}
): Promise<ReadJsonBodyResult<T>> {
  let text: string;
  try {
    text = await req.text();
  } catch {
    // Conexão abortada no meio do upload / corpo já consumido.
    return invalid();
  }

  if (text.trim() === "") {
    return options.allowEmpty ? { ok: true, body: {} as T } : invalid();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return invalid();
  }

  if (parsed === null || typeof parsed !== "object") return invalid();
  return { ok: true, body: parsed as T };
}

function invalid(): { ok: false; response: NextResponse } {
  return { ok: false, response: fail(INVALID_JSON, 400) };
}
