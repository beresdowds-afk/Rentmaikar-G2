/**
 * Authoritative Frontend Client for Rentmaikar's Central CallTerminationGateway.
 *
 * Every frontend hook, softphone adapter, and UI component that terminates a
 * call MUST route its request through this module.
 *
 * Invariants:
 *  - Never treats local Twilio WebRTC SDK `.disconnect()` as confirmed
 *    provider/database termination.
 *  - Always attaches a stable idempotency key so duplicate button clicks or
 *    concurrent unload/UI hangup events coalesce safely on the server.
 *  - Never supplies browser-trusted provider credentials or forces terminal DB
 *    writes from the browser.
 */

import { backendBridge, generateBridgeCorrelationId } from "@/lib/backend-bridge";
import { supabase } from "@/integrations/supabase/client";

export type GatewayTerminationOutcome =
  | "termination_requested"
  | "terminated"
  | "already_terminated"
  | "termination_pending"
  | "verification_unknown"
  | "termination_failed"
  | "not_found"
  | "not_applicable_test_session";

export interface GatewayTerminationRequest {
  callId?: string | null;
  callSid?: string | null;
  reason?: string;
  idempotencyKey?: string;
  region?: string | null;
  source?: string;
  localDisconnected?: boolean;
}

export interface GatewayTerminationClientResult {
  success: boolean;
  terminated: boolean;
  outcome: GatewayTerminationOutcome;
  callId: string | null;
  callSid: string | null;
  status: string | null;
  providerStatus: string | null;
  databaseUpdated: boolean;
  idempotencyKey: string;
  message: string;
  error?: string;
}

const CONFIRMED_TERMINAL_OUTCOMES = new Set<GatewayTerminationOutcome>([
  "terminated",
  "already_terminated",
  "not_applicable_test_session",
]);

export async function requestCallTermination(
  request: GatewayTerminationRequest,
): Promise<GatewayTerminationClientResult> {
  const callId = request.callId?.trim() || null;
  const callSid = request.callSid?.trim() || null;
  const idempotencyKey =
    request.idempotencyKey?.trim() ||
    generateBridgeCorrelationId(`term-${callId || callSid || "call"}`);

  if (!callId && !callSid) {
    return {
      success: false,
      terminated: false,
      outcome: "not_found",
      callId: null,
      callSid: null,
      status: null,
      providerStatus: null,
      databaseUpdated: false,
      idempotencyKey,
      message: "No call identifier was available to send to CallTerminationGateway",
      error: "callId or callSid is required",
    };
  }

  try {
    const bridgeRes = await backendBridge.invokeEdgeFunction(
      "end-voip-call",
      {
        callId: callId ?? undefined,
        callSid: callSid ?? undefined,
        reason: request.reason || "user_requested_hangup",
        idempotencyKey,
        region: request.region ?? undefined,
        clientContext: {
          source: request.source || "frontend_client",
          localDisconnected: request.localDisconnected === true,
        },
      },
      {
        method: "POST",
        timeoutMs: 15000,
        skipRetry: true,
        idempotencyKey,
      },
    );

    const data: any = bridgeRes.data || {};
    if (bridgeRes.error && !data?.outcome) {
      return {
        success: false,
        terminated: false,
        outcome: "verification_unknown",
        callId,
        callSid,
        status: null,
        providerStatus: null,
        databaseUpdated: false,
        idempotencyKey,
        message:
          bridgeRes.error.message ||
          "Unable to confirm call termination with CallTerminationGateway",
        error: bridgeRes.error.message || "Gateway request failed",
      };
    }

    const outcome: GatewayTerminationOutcome =
      data.outcome ||
      (data.terminated || data.success ? "terminated" : "termination_failed");

    const confirmedTerminated =
      data.terminated === true ||
      (data.success === true && CONFIRMED_TERMINAL_OUTCOMES.has(outcome));

    return {
      success: data.success === true || confirmedTerminated,
      terminated: confirmedTerminated,
      outcome,
      callId: data.callId ?? callId,
      callSid: data.callSid ?? callSid,
      status: data.status ?? null,
      providerStatus: data.providerStatus ?? data.twilioStatus ?? null,
      databaseUpdated: data.databaseUpdated === true,
      idempotencyKey: data.idempotencyKey ?? idempotencyKey,
      message:
        data.message ||
        data.error ||
        (confirmedTerminated
          ? "Call termination confirmed by CallTerminationGateway"
          : "Call termination could not be confirmed"),
      error: confirmedTerminated ? undefined : data.error || data.message,
    };
  } catch (err: any) {
    return {
      success: false,
      terminated: false,
      outcome: "verification_unknown",
      callId,
      callSid,
      status: null,
      providerStatus: null,
      databaseUpdated: false,
      idempotencyKey,
      message: err?.message || "Network error contacting CallTerminationGateway",
      error: err?.message || "Network error contacting CallTerminationGateway",
    };
  }
}

/**
 * Best-effort keepalive termination for browser tab close / pagehide events.
 * Sends an authenticated `keepalive: true` POST directly to `/api/functions/end-voip-call`
 * so active WebRTC calls are never silently abandoned when a tab closes.
 */
export function requestCallTerminationKeepalive(
  request: GatewayTerminationRequest,
): void {
  const callId = request.callId?.trim() || null;
  const callSid = request.callSid?.trim() || null;
  if (!callId && !callSid) return;
  if (typeof fetch !== "function") return;

  const idempotencyKey =
    request.idempotencyKey?.trim() ||
    generateBridgeCorrelationId(`unload-${callId || callSid}`);

  void supabase.auth
    .getSession()
    .then(({ data }) => {
      const token = data?.session?.access_token;
      if (!token) return;
      const baseUrl =
        (typeof import.meta !== "undefined" &&
          (import.meta as any).env?.VITE_BACKEND_URL) ||
        "";
      const endpoint = `${String(baseUrl).replace(/\/+$/, "")}/api/functions/end-voip-call`;
      void fetch(endpoint, {
        method: "POST",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          callId: callId ?? undefined,
          callSid: callSid ?? undefined,
          reason: request.reason || "browser_unload_disconnect",
          idempotencyKey,
          clientContext: {
            source: request.source || "browser_unload",
            localDisconnected: true,
          },
        }),
      }).catch(() => {});
    })
    .catch(() => {});
}
