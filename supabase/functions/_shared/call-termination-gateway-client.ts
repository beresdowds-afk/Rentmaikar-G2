/**
 * Shared Call Termination Gateway Client & Monotonic Lifecycle Helpers
 * for Supabase Edge Functions.
 *
 * Ensures NO Edge Function maintains an independent provider termination path
 * and all callback/IVR/forwarding functions enforce monotonic terminal-state
 * invariants.
 */

export const TERMINAL_CALL_STATUSES = new Set<string>([
  "completed",
  "rejected",
  "canceled",
  "busy",
  "no-answer",
  "failed",
  "expired",
]);

const TWILIO_CALL_SID_RE = /^CA[0-9a-fA-F]{32}$/;
const SYNTHETIC_SID_RE = /^(CA_inbound_test|CA_sim_|CA_test_|CA_mock_|sim_|test_|mock_|dev_|local_|synthetic_)/i;

export function isTerminalCallStatus(status?: string | null): boolean {
  return TERMINAL_CALL_STATUSES.has(String(status || "").trim().toLowerCase());
}

export function isValidTwilioCallSid(sid?: string | null): boolean {
  return Boolean(sid && TWILIO_CALL_SID_RE.test(sid.trim()));
}

export function isSyntheticTestSid(sid?: string | null): boolean {
  if (!sid) return false;
  const trimmed = sid.trim();
  return (
    SYNTHETIC_SID_RE.test(trimmed) ||
    trimmed.toLowerCase().includes("test") ||
    trimmed.toLowerCase().includes("sim_")
  );
}

/**
 * Resolves the authoritative Cloud Run backend URL hosting CallTerminationGateway.
 */
export function resolveGatewayBaseUrl(): string {
  return (
    Deno.env.get("CLOUD_RUN_BACKEND_URL") ||
    Deno.env.get("BACKEND_URL") ||
    Deno.env.get("PUBLIC_BACKEND_URL") ||
    "https://staging.rentmaikar.com"
  ).replace(/\/+$/, "");
}

/**
 * Delegates any call termination request from an Edge Function directly to
 * the central `CallTerminationGateway` at `/api/functions/end-voip-call`.
 */
export async function delegateCallTermination(params: {
  callId?: string | null;
  callSid?: string | null;
  reason: string;
  idempotencyKey?: string;
  authorizationHeader?: string | null;
  clientContext?: Record<string, unknown>;
}): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const gatewayUrl = `${resolveGatewayBaseUrl()}/api/functions/end-voip-call`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (params.authorizationHeader) {
    headers["Authorization"] = params.authorizationHeader;
  }
  const internalSecret = Deno.env.get("RENTMAIKAR_INTERNAL_SERVICE_SECRET");
  if (internalSecret) {
    headers["x-rentmaikar-internal-secret"] = internalSecret;
  }

  const res = await fetch(gatewayUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      callId: params.callId ?? undefined,
      callSid: params.callSid ?? undefined,
      reason: params.reason,
      idempotencyKey: params.idempotencyKey,
      clientContext: params.clientContext,
    }),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, data };
}

/**
 * Monotonic database update helper for Edge Function webhooks/IVRs.
 * Never overwrites an already-terminal call and never clears `ended_at`.
 */
export async function reconcileVoipCallMonotonic(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    callSid: string;
    nextStatus: string;
    durationSeconds?: number | null;
    recordingUrl?: string | null;
    terminationReason?: string | null;
  },
): Promise<{ updated: boolean; effectiveStatus: string | null }> {
  const { callSid, nextStatus, durationSeconds, recordingUrl, terminationReason } = params;
  if (!callSid) return { updated: false, effectiveStatus: null };

  const { data: existing } = await supabase
    .from("voip_calls")
    .select("id, status, ended_at, duration_seconds, recording_url")
    .eq("call_sid", callSid)
    .maybeSingle();

  if (!existing) {
    return { updated: false, effectiveStatus: null };
  }

  const currentStatus = String(existing.status || "").toLowerCase();
  const nextNormalized = String(nextStatus || "").toLowerCase();

  // Monotonic guard: terminal calls NEVER transition back to non-terminal states.
  if (isTerminalCallStatus(currentStatus)) {
    // Allow non-destructive metadata enrichment (recording_url / duration) without changing status or ended_at.
    const enrich: Record<string, unknown> = {};
    if (recordingUrl && !existing.recording_url) enrich.recording_url = recordingUrl;
    if (
      typeof durationSeconds === "number" &&
      durationSeconds > 0 &&
      (!existing.duration_seconds || existing.duration_seconds === 0)
    ) {
      enrich.duration_seconds = durationSeconds;
    }
    if (Object.keys(enrich).length > 0) {
      await supabase.from("voip_calls").update(enrich).eq("id", existing.id);
    }
    return { updated: false, effectiveStatus: currentStatus };
  }

  // Prevent out-of-order non-terminal regression (e.g. in-progress -> ringing)
  const rank: Record<string, number> = {
    pending: 0,
    queued: 1,
    ringing: 2,
    "in-progress": 3,
  };
  if (
    !isTerminalCallStatus(nextNormalized) &&
    currentStatus in rank &&
    nextNormalized in rank &&
    rank[nextNormalized] < rank[currentStatus]
  ) {
    return { updated: false, effectiveStatus: currentStatus };
  }

  const updateData: Record<string, unknown> = {
    status: nextNormalized,
    updated_at: new Date().toISOString(),
  };

  if (isTerminalCallStatus(nextNormalized)) {
    // Preserve existing ended_at if already set.
    updateData.ended_at = existing.ended_at || new Date().toISOString();
    if (typeof durationSeconds === "number" && Number.isFinite(durationSeconds)) {
      updateData.duration_seconds = durationSeconds;
    }
    if (terminationReason) {
      updateData.termination_reason = terminationReason;
    }
  }

  if (recordingUrl) {
    updateData.recording_url = recordingUrl;
  }

  const { error } = await supabase
    .from("voip_calls")
    .update(updateData)
    .eq("id", existing.id)
    .not("status", "in", "(completed,rejected,canceled,busy,no-answer,failed,expired)");

  if (error) {
    // Fallback if termination_reason column isn't migrated yet
    if (updateData.termination_reason) {
      delete updateData.termination_reason;
      await supabase
        .from("voip_calls")
        .update(updateData)
        .eq("id", existing.id)
        .not("status", "in", "(completed,rejected,canceled,busy,no-answer,failed,expired)");
    } else {
      console.error("[reconcileVoipCallMonotonic] update error:", error.message);
      return { updated: false, effectiveStatus: currentStatus };
    }
  }

  return { updated: true, effectiveStatus: nextNormalized };
}
