import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../..");

function walkFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "test") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

describe("P0 Financial Execution Consolidation Invariants", () => {
  it("routes all financial operations through Cloud Run PAYMENT_AUTHORITY_FUNCTIONS without simulation fallback", () => {
    const clientSource = fs.readFileSync(
      path.join(ROOT, "src/integrations/supabase/client.ts"),
      "utf8",
    );

    const requiredAuthorityFunctions = [
      "create-paypal-order",
      "capture-paypal-order",
      "create-paystack-transaction",
      "verify-paystack-transaction",
      "create-opay-order",
      "verify-opay-order",
      "create-paystack-recipient",
      "manage-payout-accounts",
      "owner-withdrawal-data",
      "initiate-owner-withdrawal",
      "initiate-paypal-payout",
      "initiate-paystack-transfer",
      "process-owner-payouts",
      "reconcile-owner-payout",
      "withdrawal-authorizations",
      "wallet-summary",
      "payment-preflight",
      "subscribe-to-plan",
      "activate-subscription",
      "billing-portal",
      "billing-reconciliation",
      "proxy-consent-manager",
      "get-psp-config",
      "get-paypal-config",
      "check-payment-health",
      "notify-withdrawal",
      "process-refund",
      "admin-financials",
    ];

    for (const fn of requiredAuthorityFunctions) {
      expect(clientSource, `client.ts must route '${fn}' through Cloud Run`).toContain(`"${fn}"`);
    }

    // Ensure PSP configs cannot fall back to client-side simulation
    const simBlockMatch = clientSource.match(
      /NON_CRITICAL_SIMULATION_FALLBACK_FUNCTIONS\s*=\s*new Set(?:<[^>]+>)?\(\[([\s\S]*?)\]\)/,
    );
    expect(simBlockMatch).toBeTruthy();
    const simBlock = simBlockMatch?.[1] ?? "";
    expect(simBlock).not.toContain("get-psp-config");
    expect(simBlock).not.toContain("get-paypal-config");
  });

  it("contains zero direct browser writes to protected financial tables or revoked financial RPCs", () => {
    const srcFiles = walkFiles(path.join(ROOT, "src"), [".ts", ".tsx"]);
    const forbiddenRpcNames = [
      "get_owner_available_balance",
      "get_ledger_balance",
      "get_my_wallet_summary",
      "run_payment_preflight",
      "request_withdrawal_authorization",
      "admin_decide_withdrawal_authorization",
      "admin_list_withdrawal_authorizations",
      "evaluate_withdrawal_risk",
      "admin_reconcile_payment_ledger",
      "admin_scan_ledger_mismatches",
      "admin_list_owner_withdrawals",
      "admin_list_disputes",
      "admin_resolve_dispute",
      "admin_cancel_subscription",
      "admin_provider_billing_summary",
      "admin_revoke_proxy_billing",
      "admin_review_proxy_billing",
      "provider_write_credentials",
      "provider_revoke_credentials",
    ];
    const forbiddenWriteTables = [
      "owner_payout_accounts",
      "owner_payouts",
      "withdrawal_authorizations",
      "wallet_accounts",
      "wallet_ledger_entries",
      "owner_earnings",
      "payment_disputes",
      "reconciliation_alerts",
      "provider_billing_events",
      "subscription_plans",
      "paypal_transactions",
      "paystack_transactions",
      "opay_transactions",
    ];

    const violations: string[] = [];
    for (const file of srcFiles) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(ROOT, file);

      for (const rpc of forbiddenRpcNames) {
        const rpcPattern = new RegExp(`\\.rpc\\(\\s*["'\`]${rpc}["'\`]`);
        if (rpcPattern.test(content)) {
          violations.push(`${rel}: direct supabase.rpc("${rpc}")`);
        }
      }

      for (const tbl of forbiddenWriteTables) {
        const writePattern = new RegExp(
          `\\.from\\(\\s*["'\`]${tbl}["'\`][\\s\\S]{0,120}\\.(insert|update|delete|upsert)\\(`,
        );
        if (writePattern.test(content)) {
          violations.push(`${rel}: direct browser write to ${tbl}`);
        }
      }

      if (/functions\/v1\/billing-portal/.test(content)) {
        violations.push(`${rel}: direct Supabase Edge URL call to billing-portal`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("removes mock refunds from payment-gateway.ts and routes PDFs through backendBridge", () => {
    const gwSource = fs.readFileSync(path.join(ROOT, "src/lib/payment-gateway.ts"), "utf8");
    expect(gwSource).not.toContain("mockRefundId");
    expect(gwSource).toContain("process-refund");

    const pdfSource = fs.readFileSync(path.join(ROOT, "src/lib/document-pdf.ts"), "utf8");
    expect(pdfSource).toContain("backendBridge.invokeRawEdgeFunction");
    expect(pdfSource).not.toContain("/functions/v1/billing-portal");
  });

  it("decommissions all 11 legacy browser-facing financial Edge Functions with fail-closed 410 Gone", () => {
    const deprecated = [
      "create-paypal-order",
      "capture-paypal-order",
      "create-paystack-transaction",
      "verify-paystack-transaction",
      "create-opay-order",
      "verify-opay-order",
      "initiate-paypal-payout",
      "initiate-paystack-transfer",
      "create-paystack-recipient",
      "subscribe-to-plan",
      "activate-subscription",
    ];

    for (const fn of deprecated) {
      const src = fs.readFileSync(path.join(ROOT, "supabase/functions", fn, "index.ts"), "utf8");
      expect(src, `${fn} must call serveDeprecatedFinancialEdge`).toContain(
        `serveDeprecatedFinancialEdge("${fn}")`,
      );
    }

    const helper = fs.readFileSync(
      path.join(ROOT, "supabase/functions/_shared/deprecated-financial-edge.ts"),
      "utf8",
    );
    expect(helper).toContain("status: 410");
  });

  it("hardens financial webhook and cron Edge Functions to fail closed", () => {
    const paypalWh = fs.readFileSync(
      path.join(ROOT, "supabase/functions/paypal-webhook/index.ts"),
      "utf8",
    );
    expect(paypalWh).not.toContain("status: 202");
    expect(paypalWh).toContain("status: unconfigured ? 503 : 401");

    const paystackWh = fs.readFileSync(
      path.join(ROOT, "supabase/functions/paystack-webhook/index.ts"),
      "utf8",
    );
    expect(paystackWh).toContain('rpc("finalize_owner_payout"');

    const reconcile = fs.readFileSync(
      path.join(ROOT, "supabase/functions/reconcile-payments/index.ts"),
      "utf8",
    );
    expect(reconcile).toContain("requireCronSecretAsync(req)");
    expect(reconcile).not.toContain('searchParams.get("secret")');
  });

  it("revokes direct table writes and restricted financial RPCs in the consolidation migration", () => {
    const sql = fs.readFileSync(
      path.join(ROOT, "supabase/migrations/20261122000000_financial_execution_consolidation.sql"),
      "utf8",
    );
    expect(sql).toContain("REVOKE INSERT, UPDATE, DELETE ON");
    expect(sql).toContain("public.finalize_owner_payout");
    expect(sql).toContain("public.get_ledger_balance(uuid, text, text, boolean)");
    expect(sql).toContain("public.provider_revoke_credentials(text, text)");
  });
});
