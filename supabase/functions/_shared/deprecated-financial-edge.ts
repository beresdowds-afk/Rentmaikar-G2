import { corsHeaders } from "./cors.ts";

const CLOUD_RUN_GATEWAY = "https://backend.rentmaikar.com/api/functions";

/**
 * Fail-closed deprecation handler for legacy Supabase Edge financial execution
 * routes. All financial mutations (checkout creation/capture/verification,
 * owner payouts, payout account setup, and subscription activation) now execute
 * exclusively through the authoritative Cloud Run financial gateway
 * (`rentmaikar-backend`), which enforces uniform authentication, AAL2 MFA,
 * phone verification, risk scoring, idempotency, and audit logging.
 */
export function serveDeprecatedFinancialEdge(functionName: string) {
  Deno.serve((req: Request) => {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }
    return new Response(
      JSON.stringify({
        ok: false,
        error: `Direct Supabase Edge execution of '${functionName}' has been decommissioned. Route all requests through the authoritative Cloud Run financial gateway.`,
        code: "deprecated_financial_edge_route",
        authority: "rentmaikar-backend",
        authoritative_endpoint: `${CLOUD_RUN_GATEWAY}/${functionName}`,
      }),
      {
        status: 410,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          "X-Financial-Authority": "rentmaikar-backend",
          Deprecation: "true",
        },
      },
    );
  });
}
