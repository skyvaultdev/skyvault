"use server";

import { NextResponse } from "next/server";
import { config } from "@/config/configuration";
import { runWithStore } from "@/lib/tenant/tenantContext";
import { listActiveStoreIds } from "@/lib/tenant/listActiveStoreIds";
import { retryStuckOversellRefunds } from "@/lib/payments/retryStuckOversellRefunds";
import { timingSafeEqualString, verifyInternalOrchestratorHeader } from "@/lib/security/internalRequest";

// Retoma reembolsos automáticos de overselling que ficaram presos em
// 'pending' (ver lib/payments/retryStuckOversellRefunds.ts). Mesma
// proteção das outras crons: x-cron-secret + x-internal-orchestrator.
// Cadência recomendada: a cada 10 minutos (docs/deploy/squarecloud.md).
export async function POST(req: Request) {
  if (!config.cron.secret) {
    return NextResponse.json({ error: "CRON_SECRET_NOT_CONFIGURED" }, { status: 500 });
  }
  const provided = req.headers.get("x-cron-secret");
  if (!provided || !timingSafeEqualString(provided, config.cron.secret)) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }
  if (!verifyInternalOrchestratorHeader(req)) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const storeIds = await listActiveStoreIds();

  const results = [];
  for (const storeId of storeIds) {
    const result = await runWithStore(storeId, () => retryStuckOversellRefunds());
    results.push({ storeId, ...result });
  }

  return NextResponse.json({ data: results });
}
