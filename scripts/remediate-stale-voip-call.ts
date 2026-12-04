#!/usr/bin/env tsx
/**
 * Targeted Persistent Ringing Record Remediation & Abandoned-Call Sweep CLI.
 *
 * Routes strictly through `CallTerminationGateway` so synthetic test identifiers
 * like `CA_inbound_test` (`f8642e31-4705-4d7f-bd79-82a7f3420684`) are closed via
 * `TestSessionTerminationAdapter` with ZERO external provider HTTP requests.
 *
 * Usage:
 *   DATABASE_URL=... npx tsx scripts/remediate-stale-voip-call.ts
 *   DATABASE_URL=... npx tsx scripts/remediate-stale-voip-call.ts --sweep-abandoned [--dry-run]
 */

import { getDbPool } from "../backend/src/services/dbPool";
import {
  callTerminationGateway,
  PERSISTENT_RINGING_RECORD_TARGET,
} from "../backend/src/services/callTerminationGateway";

async function main() {
  const args = process.argv.slice(2);
  const sweepAbandoned = args.includes("--sweep-abandoned");
  const dryRun = args.includes("--dry-run");

  const pool = getDbPool();
  if (!pool) {
    console.error(
      "[remediate-stale-voip-call] DATABASE_URL is not configured in this environment. " +
        "Provide DATABASE_URL (or apply supabase/migrations/20261204120000_call_termination_gateway.sql) " +
        "to execute remediation against PostgreSQL.",
    );
    process.exitCode = 1;
    return;
  }

  console.log("[remediate-stale-voip-call] Inspecting target record before remediation...");
  const before = await pool.query(
    `SELECT id, call_sid, direction, region, status, started_at, created_at, updated_at, ended_at, duration_seconds
       FROM public.voip_calls
      WHERE id = $1::uuid OR call_sid = $2
      LIMIT 1`,
    [PERSISTENT_RINGING_RECORD_TARGET.id, PERSISTENT_RINGING_RECORD_TARGET.callSid],
  );
  console.log("Before:", before.rows?.[0] ?? null);

  if (!dryRun) {
    const result = await callTerminationGateway.remediatePersistentRingingRecord({
      callId: PERSISTENT_RINGING_RECORD_TARGET.id,
      callSid: PERSISTENT_RINGING_RECORD_TARGET.callSid,
    });
    console.log("Gateway remediation result:", JSON.stringify(result, null, 2));

    const after = await pool.query(
      `SELECT id, call_sid, direction, region, status, started_at, created_at, updated_at, ended_at, duration_seconds,
              termination_reason, termination_method, termination_outcome, is_test_session
         FROM public.voip_calls
        WHERE id = $1::uuid OR call_sid = $2
        LIMIT 1`,
      [PERSISTENT_RINGING_RECORD_TARGET.id, PERSISTENT_RINGING_RECORD_TARGET.callSid],
    );
    console.log("After:", after.rows?.[0] ?? null);
  }

  if (sweepAbandoned) {
    console.log(`[remediate-stale-voip-call] Running abandoned-call reconciliation (dryRun=${dryRun})...`);
    const sweep = await callTerminationGateway.reconcileAbandonedCalls({ dryRun });
    console.log("Abandoned-call sweep summary:", JSON.stringify(sweep, null, 2));
  }

  await pool.end().catch(() => {});
}

main().catch((err) => {
  console.error("[remediate-stale-voip-call] Fatal error:", err);
  process.exitCode = 1;
});
