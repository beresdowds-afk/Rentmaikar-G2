/**
 * Legacy compatibility facade over `CallTerminationGateway`.
 *
 * Previously this file held an independent Twilio hangup routine. To enforce a
 * single authoritative termination gateway across Rentmaikar, all termination
 * logic now lives in `callTerminationGateway.ts`, `callTerminationAdapters.ts`,
 * and `callLifecycleReconciler.ts`.
 *
 * Any remaining caller importing `runEndCall` or `TERMINAL_CALL_STATUSES`
 * routes through the canonical gateway rules without duplicating logic.
 */

import {
  TERMINAL_CALL_STATUSES as CANONICAL_TERMINAL_CALL_STATUSES,
  isTerminalLifecycleStatus,
  type TerminalCallStatus,
} from "./callLifecycleReconciler";
import {
  isSyntheticOrTestSessionId,
  isValidTwilioCallSid,
  TestSessionTerminationAdapter,
  TwilioPstnTerminationAdapter,
  type CallProvenanceRecord,
  type TwilioHttpClient,
} from "./callTerminationAdapters";

export const TERMINAL_CALL_STATUSES = CANONICAL_TERMINAL_CALL_STATUSES;
export { isTerminalLifecycleStatus };

export interface EndCallInput {
  callId?: string;
  callSid?: string;
  reason?: string;
}

export interface EndCallDeps {
  findCall: (
    callId?: string,
    callSid?: string,
  ) => Promise<{
    id: string;
    call_sid?: string | null;
    status?: string | null;
    region?: string | null;
    direction?: string | null;
    provider?: string | null;
    call_channel?: string | null;
    initiation_mechanism?: string | null;
    originating_service?: string | null;
    is_test_session?: boolean | null;
  } | null>;
  twilioGet: (sid: string) => Promise<{ ok: boolean; status: number; data: any }>;
  twilioPost: (
    sid: string,
    body: URLSearchParams,
  ) => Promise<{ ok: boolean; status: number; data: any }>;
  markLocalTerminal: (callId: string, status: string, endedAt: string) => Promise<void>;
}

export interface EndCallResult {
  success: boolean;
  terminated: boolean;
  outcome?: string;
  status?: string;
  httpStatus: number;
  callId?: string;
  callSid?: string;
  twilioStatus?: string;
  providerStatus?: string;
  databaseUpdated?: boolean;
  message?: string;
  error?: string;
}

/**
 * Compatibility adapter that routes `runEndCall` through the canonical
 * `TwilioPstnTerminationAdapter` / `TestSessionTerminationAdapter` rules so no
 * caller can bypass synthetic-SID protection or monotonic lifecycle rules.
 */
export async function runEndCall(
  input: EndCallInput,
  deps: EndCallDeps,
): Promise<EndCallResult> {
  const record = await deps.findCall(input.callId, input.callSid);
  const callId = record?.id || input.callId;
  const callSid = record?.call_sid || input.callSid || null;

  if (!record && !callSid) {
    return {
      success: false,
      terminated: false,
      outcome: "not_found",
      httpStatus: 404,
      callId,
      error: "Call record not found",
    };
  }

  if (record && isTerminalLifecycleStatus(record.status)) {
    return {
      success: true,
      terminated: true,
      outcome: "already_terminated",
      status: record.status ?? undefined,
      httpStatus: 200,
      callId: record.id,
      callSid: callSid ?? undefined,
      databaseUpdated: false,
      message: `Call is already in terminal state '${record.status}'`,
    };
  }

  const provenance: CallProvenanceRecord = {
    internalCallId: callId ?? null,
    providerSessionId: callSid,
    provider:
      record?.is_test_session || isSyntheticOrTestSessionId(callSid)
        ? "internal_test"
        : isValidTwilioCallSid(callSid)
        ? "twilio"
        : "unknown",
    callChannel:
      record?.is_test_session || isSyntheticOrTestSessionId(callSid)
        ? "test_session"
        : "pstn",
    direction: record?.direction || "unknown",
    region: record?.region || "unknown",
    initiationMechanism: record?.initiation_mechanism || "unknown",
    originatingService: record?.originating_service || "unknown",
    currentStatus: record?.status || "unknown",
    parentCallSid: null,
    isTestSession: Boolean(record?.is_test_session || isSyntheticOrTestSessionId(callSid)),
    initiatedBy: null,
    receiverId: null,
    answeredBy: null,
    startedAt: null,
    createdAt: null,
    updatedAt: null,
    endedAt: null,
  };

  if (provenance.isTestSession || !isValidTwilioCallSid(callSid)) {
    const testAdapter = new TestSessionTerminationAdapter();
    const res = await testAdapter.terminate(provenance, {
      reason: input.reason || "user_requested_hangup",
      targetTerminalStatus: "expired",
    });
    if (callId && res.resolvedTerminalStatus) {
      await deps.markLocalTerminal(callId, res.resolvedTerminalStatus, new Date().toISOString());
    }
    return {
      success: true,
      terminated: true,
      outcome: res.outcome,
      status: res.resolvedTerminalStatus ?? "expired",
      httpStatus: 200,
      callId,
      callSid: callSid ?? undefined,
      providerStatus: res.providerStatus ?? undefined,
      databaseUpdated: Boolean(callId),
      message: res.message,
    };
  }

  const twilioClient: TwilioHttpClient = async (path, init) => {
    const match = path.match(/^\/Calls\/([^/]+)\.json$/);
    if (!match) {
      return { ok: true, status: 200, data: { calls: [] } };
    }
    const sid = match[1];
    if ((init?.method || "GET").toUpperCase() === "POST") {
      const params = new URLSearchParams(String(init?.body || ""));
      return deps.twilioPost(sid, params);
    }
    return deps.twilioGet(sid);
  };

  const adapter = new TwilioPstnTerminationAdapter(twilioClient);
  const res = await adapter.terminate(provenance, {
    reason: input.reason || "user_requested_hangup",
  });

  let databaseUpdated = false;
  if (callId && res.confirmed && res.resolvedTerminalStatus) {
    await deps.markLocalTerminal(
      callId,
      res.resolvedTerminalStatus as TerminalCallStatus,
      new Date().toISOString(),
    );
    databaseUpdated = true;
  }

  return {
    success: res.confirmed || res.outcome === "termination_pending",
    terminated: res.confirmed,
    outcome: res.outcome,
    status: res.resolvedTerminalStatus ?? undefined,
    httpStatus: res.confirmed ? 200 : res.outcome === "verification_unknown" ? 503 : 502,
    callId,
    callSid: callSid ?? undefined,
    twilioStatus: res.providerStatus ?? undefined,
    providerStatus: res.providerStatus ?? undefined,
    databaseUpdated,
    message: res.message,
    error: res.confirmed ? undefined : res.message,
  };
}
