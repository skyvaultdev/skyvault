"use server";

import { NextResponse } from "next/server";
import { config } from "@/config/configuration";
import { runWithStore } from "@/lib/tenant/tenantContext";
import { listActiveStoreIds } from "@/lib/tenant/listActiveStoreIds";
import { sendTokenExpiryReminderIfDue } from "@/lib/shipping/shippingAlerts";
import { timingSafeEqualString, verifyInternalOrchestratorHeader } from "@/lib/security/internalRequest";

// Lembrete por email de que o token do Melhor Envio vai expirar (aos 15 e
// aos 3 dias, uma vez cada — ver lib/shipping/shippingAlerts.ts). Mesma
// proteção das outras crons: x-cron-secret + x-internal-orchestrator.
// Cadência recomendada: a cada 6h (docs/deploy/squarecloud.md).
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
    try {
      const result = await runWithStore(storeId, () => sendTokenExpiryReminderIfDue());
      results.push({ storeId, ...result });
    } catch (err) {
      // Uma loja com problema não impede as outras.
      console.error(`[cron shipping-token-expiry] loja ${storeId}:`, err);
      results.push({ storeId, status: "error" });
    }
  }
  return NextResponse.json({ data: results });
}
