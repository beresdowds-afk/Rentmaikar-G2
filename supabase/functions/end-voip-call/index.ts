/**
 * Thin Supabase Edge Function shim for `end-voip-call`.
 *
 * All call termination logic is centralized in the authoritative Cloud Run
 * `CallTerminationGateway` (`/api/functions/end-voip-call`). This Edge Function
 * no longer maintains an independent termination implementation; it forwards
 * authenticated termination requests to the gateway and returns the gateway's
 * structured response directly.
 */

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { resolveGatewayBaseUrl } from "../_shared/call-termination-gateway-client.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-idempotency-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const jsonResponse = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ success: false, terminated: false, error: "Method not allowed" }, 405);
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return jsonResponse(
      {
        success: false,
        terminated: false,
        outcome: "termination_failed",
        error: "Authorization required",
      },
      401,
    );
  }

  let rawBody = "{}";
  try {
    rawBody = await req.text();
  } catch {
    return jsonResponse(
      { success: false, terminated: false, outcome: "termination_failed", error: "Invalid request body" },
      400,
    );
  }

  const targetUrl = `${resolveGatewayBaseUrl()}/api/functions/end-voip-call`;

  try {
    const forwardHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: authHeader,
    };

    const idempotencyHeader = req.headers.get("x-idempotency-key");
    if (idempotencyHeader) {
      forwardHeaders["x-idempotency-key"] = idempotencyHeader;
    }

    const upstream = await fetch(targetUrl, {
      method: "POST",
      headers: forwardHeaders,
      body: rawBody || "{}",
    });

    const payload = await upstream.text();
    return new Response(payload, {
      status: upstream.status,
      headers: {
        ...corsHeaders,
        "Content-Type": upstream.headers.get("Content-Type") || "application/json",
      },
    });
  } catch (err) {
    console.error("[end-voip-call] Failed to reach central CallTerminationGateway:", err);
    return jsonResponse(
      {
        success: false,
        terminated: false,
        outcome: "verification_unknown",
        error: "Central CallTerminationGateway is temporarily unreachable",
      },
      503,
    );
  }
});
