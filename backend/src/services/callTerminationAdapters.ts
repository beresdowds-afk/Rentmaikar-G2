/**
 * Provider-Specific Call Termination Adapters for Rentmaikar.
 *
 * Each adapter implements a consistent contract for:
 *  1. Session resolution
 *  2. Authoritative provider status retrieval
 *  3. Live-session detection
 *  4. Termination request dispatch
 *  5. Termination confirmation
 *  6. Already-terminated recognition
 *  7. Invalid/nonexistent session ID handling
 *  8. Timeout and provider-outage handling
 *  9. Structured termination result return
 *
 * CRITICAL SAFETY INVARIANT:
 * Synthetic or malformed test session identifiers (such as `CA_inbound_test`,
 * `CA_sim_*`, `sim_*`, `test_*`, or any string failing `/^CA[0-9a-fA-F]{32}$/`)
 * are NEVER dispatched to Twilio or any real telephony provider API.
 */

import {
  isTerminalLifecycleStatus,
  normalizeCallLifecycleStatus,
  type CallLifecycleStatus,
  type TerminalCallStatus,
} from "./callLifecycleReconciler";

export type CallProviderType = "twilio" | "termii" | "simulated" | "internal_test" | "unknown";

export type CallChannelType =
  | "pstn"
  | "webrtc"
  | "ivr"
  | "forwarded"
  | "voicemail"
  | "automated"
  | "conference"
  | "test_session"
  | "unknown";

export type CallTerminationOutcome =
  | "termination_requested"
  | "terminated"
  | "already_terminated"
  | "termination_pending"
  | "verification_unknown"
  | "termination_failed"
  | "not_found"
  | "not_applicable_test_session";

export interface CallProvenanceRecord {
  internalCallId: string | null;
  providerSessionId: string | null;
  provider: CallProviderType;
  callChannel: CallChannelType;
  direction: string;
  region: string;
  initiationMechanism: string;
  originatingService: string;
  currentStatus: string;
  parentCallSid: string | null;
  isTestSession: boolean;
  initiatedBy: string | null;
  receiverId: string | null;
  answeredBy: string | null;
  startedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  endedAt: string | null;
}

export interface AdapterSession {
  adapterName: string;
  provider: CallProviderType;
  channel: CallChannelType;
  internalCallId: string | null;
  providerSessionId: string | null;
  parentCallSid: string | null;
  validProviderSessionId: boolean;
  isSyntheticSession: boolean;
}

export interface ProviderStatusProbe {
  reachable: boolean;
  exists: boolean;
  providerStatus: string | null;
  normalizedStatus: CallLifecycleStatus | null;
  durationSeconds?: number | null;
  httpStatus?: number;
  errorCode?: string;
  errorMessage?: string;
  childCallSids?: string[];
}

export interface AdapterTerminationRequestResult {
  dispatched: boolean;
  confirmedImmediate: boolean;
  alreadyTerminated: boolean;
  notFound: boolean;
  providerStatus: string | null;
  normalizedStatus: CallLifecycleStatus | null;
  requestedAction: "canceled" | "completed" | "internal_close" | "none";
  childLegsTerminated?: string[];
  childLegsFailed?: string[];
  httpStatus?: number;
  errorMessage?: string;
}

export interface AdapterTerminationResult {
  adapterName: string;
  provider: CallProviderType;
  outcome: CallTerminationOutcome;
  confirmed: boolean;
  providerCalled: boolean;
  providerStatus: string | null;
  resolvedTerminalStatus: TerminalCallStatus | null;
  durationSeconds?: number | null;
  childLegsTerminated?: string[];
  childLegsFailed?: string[];
  message: string;
  httpStatus?: number;
  errorCode?: string;
  details?: Record<string, unknown>;
}

export interface CallTerminationAdapter {
  readonly name: string;
  readonly provider: CallProviderType;

  canHandle(provenance: CallProvenanceRecord): boolean;
  resolveSession(provenance: CallProvenanceRecord): AdapterSession;
  getAuthoritativeStatus(session: AdapterSession): Promise<ProviderStatusProbe>;
  isSessionLive(probe: ProviderStatusProbe): boolean;
  isAlreadyTerminated(probe: ProviderStatusProbe): boolean;
  requestTermination(
    session: AdapterSession,
    probe: ProviderStatusProbe,
    reason: string,
  ): Promise<AdapterTerminationRequestResult>;
  confirmTermination(
    session: AdapterSession,
    requestResult: AdapterTerminationRequestResult,
  ): Promise<ProviderStatusProbe | null>;
  handleInvalidOrMissingSession(
    session: AdapterSession,
    reason: string,
  ): AdapterTerminationResult;
  handleProviderError(
    error: unknown,
    session: AdapterSession,
  ): AdapterTerminationResult;
  terminate(
    provenance: CallProvenanceRecord,
    options: { reason: string; targetTerminalStatus?: TerminalCallStatus },
  ): Promise<AdapterTerminationResult>;
}

// -----------------------------------------------------------------
// Strict Identifier Classification
// -----------------------------------------------------------------

const TWILIO_CALL_SID_RE = /^CA[0-9a-fA-F]{32}$/;
const SYNTHETIC_SID_PREFIX_RE = /^(CA_inbound_test|CA_sim_|CA_test_|CA_mock_|sim_|test_|mock_|dev_|local_|synthetic_)/i;

/**
 * Real Twilio Call SIDs are always 34 characters: `CA` + 32 hex chars.
 */
export function isValidTwilioCallSid(sid?: string | null): boolean {
  if (!sid) return false;
  return TWILIO_CALL_SID_RE.test(sid.trim());
}

/**
 * Returns true when an identifier is unmistakably synthetic / test-only or
 * malformed relative to Twilio's SID format (e.g., `CA_inbound_test`, `CA_sim_*`).
 */
export function isSyntheticOrTestSessionId(sid?: string | null): boolean {
  if (!sid) return false;
  const trimmed = sid.trim();
  if (!trimmed) return false;
  if (SYNTHETIC_SID_PREFIX_RE.test(trimmed)) return true;
  if (trimmed.toLowerCase().includes("test") || trimmed.toLowerCase().includes("sim_")) {
    return true;
  }
  return false;
}

export function isTestProvenance(provenance: Pick<
  CallProvenanceRecord,
  "provider" | "callChannel" | "initiationMechanism" | "providerSessionId" | "isTestSession"
>): boolean {
  if (provenance.isTestSession) return true;
  if (provenance.provider === "simulated" || provenance.provider === "internal_test") return true;
  if (provenance.callChannel === "test_session") return true;
  const mech = String(provenance.initiationMechanism || "").toLowerCase();
  if (
    mech === "simulated_test" ||
    mech === "internal_test_record" ||
    mech === "synthetic_test"
  ) {
    return true;
  }
  if (isSyntheticOrTestSessionId(provenance.providerSessionId)) {
    return true;
  }
  return false;
}

// -----------------------------------------------------------------
// Injectable Twilio HTTP Transport
// -----------------------------------------------------------------

export interface TwilioHttpResponse {
  ok: boolean;
  status: number;
  data: any;
  timedOut?: boolean;
  networkError?: string;
}

export type TwilioHttpClient = (
  path: string,
  init?: RequestInit & { timeoutMs?: number },
) => Promise<TwilioHttpResponse>;

const DEFAULT_TWILIO_TIMEOUT_MS = 8_000;

export async function defaultTwilioHttpClient(
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<TwilioHttpResponse> {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const apiKeySid = process.env.TWILIO_API_KEY_SID || process.env.TWILIO_API_KEY;
  const apiKeySecret = process.env.TWILIO_API_KEY_SECRET || process.env.TWILIO_API_SECRET;

  if (!accountSid) {
    return {
      ok: false,
      status: 503,
      data: { message: "TWILIO_ACCOUNT_SID is not configured" },
    };
  }

  const credentials: Array<{ user: string; pass: string }> = [];
  if (apiKeySid && apiKeySecret && apiKeySid.startsWith("SK")) {
    credentials.push({ user: apiKeySid, pass: apiKeySecret });
  }
  if (accountSid && authToken) {
    credentials.push({ user: accountSid, pass: authToken });
  }

  if (!credentials.length) {
    return {
      ok: false,
      status: 503,
      data: { message: "Twilio credentials are not configured" },
    };
  }

  const timeoutMs = init.timeoutMs ?? DEFAULT_TWILIO_TIMEOUT_MS;
  let lastResponse: TwilioHttpResponse = {
    ok: false,
    status: 503,
    data: { message: "Twilio request failed" },
  };

  for (const cred of credentials) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${accountSid}${path}`,
        {
          ...init,
          signal: controller.signal,
          headers: {
            ...(init.headers || {}),
            Authorization: "Basic " + Buffer.from(`${cred.user}:${cred.pass}`).toString("base64"),
          },
        },
      );
      const data = await res.json().catch(() => ({}));
      lastResponse = { ok: res.ok, status: res.status, data };
      if (res.ok || (res.status !== 401 && res.status !== 403)) {
        return lastResponse;
      }
    } catch (err: any) {
      const isAbort = err?.name === "AbortError" || String(err?.message || "").includes("abort");
      lastResponse = {
        ok: false,
        status: isAbort ? 504 : 503,
        timedOut: isAbort,
        networkError: err?.message || "Network error contacting Twilio",
        data: { message: err?.message || "Network error contacting Twilio" },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return lastResponse;
}

// -----------------------------------------------------------------
// Shared Twilio Base Adapter (PSTN + WebRTC)
// -----------------------------------------------------------------

abstract class BaseTwilioTerminationAdapter implements CallTerminationAdapter {
  abstract readonly name: string;
  readonly provider: CallProviderType = "twilio";
  protected readonly twilioClient: TwilioHttpClient;

  constructor(twilioClient: TwilioHttpClient = defaultTwilioHttpClient) {
    this.twilioClient = twilioClient;
  }

  abstract canHandle(provenance: CallProvenanceRecord): boolean;

  resolveSession(provenance: CallProvenanceRecord): AdapterSession {
    const sid = provenance.providerSessionId?.trim() || null;
    const isSynthetic = isSyntheticOrTestSessionId(sid) || provenance.isTestSession;
    const validSid = Boolean(sid && isValidTwilioCallSid(sid) && !isSynthetic);
    return {
      adapterName: this.name,
      provider: "twilio",
      channel: provenance.callChannel,
      internalCallId: provenance.internalCallId,
      providerSessionId: sid,
      parentCallSid: provenance.parentCallSid,
      validProviderSessionId: validSid,
      isSyntheticSession: isSynthetic,
    };
  }

  async getAuthoritativeStatus(session: AdapterSession): Promise<ProviderStatusProbe> {
    if (!session.validProviderSessionId || !session.providerSessionId) {
      return {
        reachable: false,
        exists: false,
        providerStatus: null,
        normalizedStatus: null,
        errorCode: "INVALID_PROVIDER_SID",
        errorMessage: "Provider session ID is missing or not a valid Twilio Call SID",
      };
    }

    const res = await this.twilioClient(`/Calls/${session.providerSessionId}.json`, {
      method: "GET",
    });

    if (res.status === 404) {
      return {
        reachable: true,
        exists: false,
        providerStatus: "not-found",
        normalizedStatus: null,
        httpStatus: 404,
      };
    }

    if (!res.ok) {
      return {
        reachable: false,
        exists: false,
        providerStatus: null,
        normalizedStatus: null,
        httpStatus: res.status,
        errorCode: res.timedOut ? "PROVIDER_TIMEOUT" : `TWILIO_HTTP_${res.status}`,
        errorMessage:
          res.data?.message || res.networkError || `Twilio GET call status failed (${res.status})`,
      };
    }

    const rawStatus = String(res.data?.status || "").toLowerCase();
    const durationRaw = Number(res.data?.duration);
    const durationSeconds = Number.isFinite(durationRaw) && durationRaw >= 0 ? Math.floor(durationRaw) : null;

    // Discover active child legs for forwarded / bridged / IVR calls so parent
    // termination also tears down any active dialed legs.
    let childCallSids: string[] = [];
    if (!isTerminalLifecycleStatus(rawStatus)) {
      try {
        const childRes = await this.twilioClient(
          `/Calls.json?ParentCallSid=${encodeURIComponent(session.providerSessionId)}`,
          { method: "GET" },
        );
        if (childRes.ok && Array.isArray(childRes.data?.calls)) {
          childCallSids = childRes.data.calls
            .filter(
              (c: any) =>
                typeof c?.sid === "string" &&
                isValidTwilioCallSid(c.sid) &&
                !isTerminalLifecycleStatus(c?.status),
            )
            .map((c: any) => String(c.sid));
        }
      } catch {
        // Child-leg discovery is best-effort; parent termination proceeds.
      }
    }

    return {
      reachable: true,
      exists: true,
      providerStatus: rawStatus,
      normalizedStatus: normalizeCallLifecycleStatus(rawStatus),
      durationSeconds,
      httpStatus: res.status,
      childCallSids,
    };
  }

  isSessionLive(probe: ProviderStatusProbe): boolean {
    if (!probe.reachable || !probe.exists || !probe.normalizedStatus) return false;
    return !isTerminalLifecycleStatus(probe.normalizedStatus);
  }

  isAlreadyTerminated(probe: ProviderStatusProbe): boolean {
    if (!probe.reachable || !probe.exists || !probe.normalizedStatus) return false;
    return isTerminalLifecycleStatus(probe.normalizedStatus);
  }

  async requestTermination(
    session: AdapterSession,
    probe: ProviderStatusProbe,
    _reason: string,
  ): Promise<AdapterTerminationRequestResult> {
    if (!session.validProviderSessionId || !session.providerSessionId) {
      return {
        dispatched: false,
        confirmedImmediate: false,
        alreadyTerminated: false,
        notFound: true,
        providerStatus: null,
        normalizedStatus: null,
        requestedAction: "none",
        errorMessage: "Cannot send invalid Twilio SID to provider",
      };
    }

    // Twilio requires Status=canceled for queued/ringing/initiated calls and
    // Status=completed for in-progress calls.
    const desiredAction: "canceled" | "completed" =
      probe.normalizedStatus === "in-progress" ? "completed" : "canceled";

    const sendUpdate = async (
      sid: string,
      action: "canceled" | "completed",
    ): Promise<TwilioHttpResponse> =>
      this.twilioClient(`/Calls/${sid}.json`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ Status: action }).toString(),
      });

    let updateRes = await sendUpdate(session.providerSessionId, desiredAction);

    // Handle race where call moved from ringing -> in-progress between GET and POST
    // (Twilio error 21220: "Call is not in-progress. Cannot redirect" or invalid transition).
    if (!updateRes.ok && updateRes.status === 400 && desiredAction === "canceled") {
      updateRes = await sendUpdate(session.providerSessionId, "completed");
    }

    if (updateRes.status === 404) {
      return {
        dispatched: true,
        confirmedImmediate: false,
        alreadyTerminated: false,
        notFound: true,
        providerStatus: "not-found",
        normalizedStatus: null,
        requestedAction: desiredAction,
        httpStatus: 404,
      };
    }

    const childLegsTerminated: string[] = [];
    const childLegsFailed: string[] = [];

    if (probe.childCallSids && probe.childCallSids.length > 0) {
      for (const childSid of probe.childCallSids) {
        const childRes = await sendUpdate(childSid, "completed");
        if (childRes.ok || childRes.status === 404) {
          childLegsTerminated.push(childSid);
        } else {
          // Retry with canceled if child was still ringing
          const retryChild = await sendUpdate(childSid, "canceled");
          if (retryChild.ok || retryChild.status === 404) {
            childLegsTerminated.push(childSid);
          } else {
            childLegsFailed.push(childSid);
          }
        }
      }
    }

    if (!updateRes.ok) {
      return {
        dispatched: true,
        confirmedImmediate: false,
        alreadyTerminated: false,
        notFound: false,
        providerStatus: null,
        normalizedStatus: null,
        requestedAction: desiredAction,
        childLegsTerminated,
        childLegsFailed,
        httpStatus: updateRes.status,
        errorMessage:
          updateRes.data?.message ||
          updateRes.networkError ||
          `Twilio termination failed (HTTP ${updateRes.status})`,
      };
    }

    const returnedStatus = String(updateRes.data?.status || "").toLowerCase();
    const normalizedReturned = normalizeCallLifecycleStatus(returnedStatus);

    return {
      dispatched: true,
      confirmedImmediate: Boolean(normalizedReturned && isTerminalLifecycleStatus(normalizedReturned)),
      alreadyTerminated: false,
      notFound: false,
      providerStatus: returnedStatus || desiredAction,
      normalizedStatus: normalizedReturned,
      requestedAction: desiredAction,
      childLegsTerminated,
      childLegsFailed,
      httpStatus: updateRes.status,
    };
  }

  async confirmTermination(
    session: AdapterSession,
    requestResult: AdapterTerminationRequestResult,
  ): Promise<ProviderStatusProbe | null> {
    if (requestResult.confirmedImmediate) {
      return {
        reachable: true,
        exists: true,
        providerStatus: requestResult.providerStatus,
        normalizedStatus: requestResult.normalizedStatus,
        httpStatus: requestResult.httpStatus,
      };
    }
    if (!session.validProviderSessionId || !session.providerSessionId) return null;
    return this.getAuthoritativeStatus(session);
  }

  handleInvalidOrMissingSession(
    session: AdapterSession,
    _reason: string,
  ): AdapterTerminationResult {
    return {
      adapterName: this.name,
      provider: this.provider,
      outcome: "not_found",
      confirmed: false,
      providerCalled: false,
      providerStatus: null,
      resolvedTerminalStatus: null,
      message: session.providerSessionId
        ? `Invalid Twilio Call SID "${session.providerSessionId}" — refused to dispatch to Twilio API`
        : "No valid Twilio Call SID is associated with this call",
      errorCode: "INVALID_TWILIO_SID",
    };
  }

  handleProviderError(error: unknown, session: AdapterSession): AdapterTerminationResult {
    const message = error instanceof Error ? error.message : String(error || "Provider unavailable");
    return {
      adapterName: this.name,
      provider: this.provider,
      outcome: "verification_unknown",
      confirmed: false,
      providerCalled: true,
      providerStatus: null,
      resolvedTerminalStatus: null,
      message: `Unable to verify or terminate Twilio session ${session.providerSessionId ?? "unknown"}: ${message}`,
      errorCode: "PROVIDER_ERROR",
    };
  }

  async terminate(
    provenance: CallProvenanceRecord,
    options: { reason: string; targetTerminalStatus?: TerminalCallStatus },
  ): Promise<AdapterTerminationResult> {
    const session = this.resolveSession(provenance);

    // Hard safety guard: never send synthetic or invalid SIDs to Twilio.
    if (session.isSyntheticSession || !session.validProviderSessionId) {
      return this.handleInvalidOrMissingSession(session, options.reason);
    }

    try {
      const probe = await this.getAuthoritativeStatus(session);

      if (!probe.reachable) {
        return {
          adapterName: this.name,
          provider: this.provider,
          outcome: "verification_unknown",
          confirmed: false,
          providerCalled: true,
          providerStatus: null,
          resolvedTerminalStatus: null,
          httpStatus: probe.httpStatus,
          errorCode: probe.errorCode || "PROVIDER_UNREACHABLE",
          message: probe.errorMessage || "Twilio is currently unreachable; live call state is unknown",
        };
      }

      if (!probe.exists) {
        return {
          adapterName: this.name,
          provider: this.provider,
          outcome: "not_found",
          confirmed: true,
          providerCalled: true,
          providerStatus: "not-found",
          resolvedTerminalStatus: options.targetTerminalStatus ?? "failed",
          httpStatus: 404,
          message: "Twilio confirmed this Call SID no longer exists on the account",
        };
      }

      if (this.isAlreadyTerminated(probe)) {
        const terminalStatus = (probe.normalizedStatus as TerminalCallStatus) || "completed";
        return {
          adapterName: this.name,
          provider: this.provider,
          outcome: "already_terminated",
          confirmed: true,
          providerCalled: true,
          providerStatus: probe.providerStatus,
          resolvedTerminalStatus: terminalStatus,
          durationSeconds: probe.durationSeconds ?? null,
          httpStatus: probe.httpStatus,
          message: `Twilio confirmed call was already terminated (${probe.providerStatus})`,
        };
      }

      const reqResult = await this.requestTermination(session, probe, options.reason);

      if (reqResult.notFound) {
        return {
          adapterName: this.name,
          provider: this.provider,
          outcome: "not_found",
          confirmed: true,
          providerCalled: true,
          providerStatus: "not-found",
          resolvedTerminalStatus: options.targetTerminalStatus ?? "failed",
          httpStatus: 404,
          message: "Twilio reported Call SID not found during termination",
        };
      }

      if (!reqResult.dispatched || (reqResult.httpStatus && reqResult.httpStatus >= 400)) {
        // Re-check provider status: call may have ended naturally right before our POST.
        const postErrProbe = await this.getAuthoritativeStatus(session);
        if (postErrProbe.reachable && this.isAlreadyTerminated(postErrProbe)) {
          return {
            adapterName: this.name,
            provider: this.provider,
            outcome: "already_terminated",
            confirmed: true,
            providerCalled: true,
            providerStatus: postErrProbe.providerStatus,
            resolvedTerminalStatus: (postErrProbe.normalizedStatus as TerminalCallStatus) || "completed",
            durationSeconds: postErrProbe.durationSeconds ?? null,
            childLegsTerminated: reqResult.childLegsTerminated,
            childLegsFailed: reqResult.childLegsFailed,
            message: `Call had already ended at provider (${postErrProbe.providerStatus})`,
          };
        }

        return {
          adapterName: this.name,
          provider: this.provider,
          outcome:
            reqResult.httpStatus === 503 || reqResult.httpStatus === 504
              ? "verification_unknown"
              : "termination_failed",
          confirmed: false,
          providerCalled: true,
          providerStatus: postErrProbe.providerStatus ?? probe.providerStatus,
          resolvedTerminalStatus: null,
          childLegsTerminated: reqResult.childLegsTerminated,
          childLegsFailed: reqResult.childLegsFailed,
          httpStatus: reqResult.httpStatus,
          errorCode: `TWILIO_TERMINATION_${reqResult.httpStatus ?? "ERROR"}`,
          message: reqResult.errorMessage || "Twilio refused or failed to terminate the live call",
        };
      }

      if (reqResult.confirmedImmediate && reqResult.normalizedStatus) {
        return {
          adapterName: this.name,
          provider: this.provider,
          outcome: "terminated",
          confirmed: true,
          providerCalled: true,
          providerStatus: reqResult.providerStatus,
          resolvedTerminalStatus: reqResult.normalizedStatus as TerminalCallStatus,
          durationSeconds: probe.durationSeconds ?? null,
          childLegsTerminated: reqResult.childLegsTerminated,
          childLegsFailed: reqResult.childLegsFailed,
          httpStatus: reqResult.httpStatus,
          message: `Twilio confirmed call termination (${reqResult.providerStatus})`,
        };
      }

      // Perform confirmation read when POST returned a non-terminal transitional state.
      const confirmation = await this.confirmTermination(session, reqResult);
      if (confirmation?.reachable && confirmation.exists && this.isAlreadyTerminated(confirmation)) {
        return {
          adapterName: this.name,
          provider: this.provider,
          outcome: "terminated",
          confirmed: true,
          providerCalled: true,
          providerStatus: confirmation.providerStatus,
          resolvedTerminalStatus: (confirmation.normalizedStatus as TerminalCallStatus) || "completed",
          durationSeconds: confirmation.durationSeconds ?? probe.durationSeconds ?? null,
          childLegsTerminated: reqResult.childLegsTerminated,
          childLegsFailed: reqResult.childLegsFailed,
          httpStatus: confirmation.httpStatus,
          message: `Twilio confirmed call termination on verification (${confirmation.providerStatus})`,
        };
      }

      return {
        adapterName: this.name,
        provider: this.provider,
        outcome: "termination_pending",
        confirmed: false,
        providerCalled: true,
        providerStatus: confirmation?.providerStatus ?? reqResult.providerStatus,
        resolvedTerminalStatus: null,
        childLegsTerminated: reqResult.childLegsTerminated,
        childLegsFailed: reqResult.childLegsFailed,
        httpStatus: reqResult.httpStatus,
        message: "Termination was requested at Twilio and is awaiting final provider confirmation",
      };
    } catch (err) {
      return this.handleProviderError(err, session);
    }
  }
}

// -----------------------------------------------------------------
// 1. Twilio PSTN Adapter (Outbound, Inbound, IVR, Forwarded, Automated, Marketing)
// -----------------------------------------------------------------

export class TwilioPstnTerminationAdapter extends BaseTwilioTerminationAdapter {
  readonly name = "twilio_pstn";

  canHandle(provenance: CallProvenanceRecord): boolean {
    if (isTestProvenance(provenance)) return false;
    if (provenance.provider !== "twilio" && provenance.provider !== "unknown") return false;
    if (provenance.callChannel === "webrtc") return false;
    return isValidTwilioCallSid(provenance.providerSessionId);
  }
}

// -----------------------------------------------------------------
// 2. Twilio WebRTC Adapter (Browser Softphone & In-App Voice Device)
// -----------------------------------------------------------------

export class TwilioWebRtcTerminationAdapter extends BaseTwilioTerminationAdapter {
  readonly name = "twilio_webrtc";

  canHandle(provenance: CallProvenanceRecord): boolean {
    if (isTestProvenance(provenance)) return false;
    if (provenance.provider !== "twilio" && provenance.provider !== "unknown") return false;
    const isWebRtc =
      provenance.callChannel === "webrtc" ||
      provenance.initiationMechanism === "webrtc_softphone" ||
      provenance.initiationMechanism === "in_app_voice_device";
    return isWebRtc && isValidTwilioCallSid(provenance.providerSessionId);
  }

  override async terminate(
    provenance: CallProvenanceRecord,
    options: { reason: string; targetTerminalStatus?: TerminalCallStatus },
  ): Promise<AdapterTerminationResult> {
    const result = await super.terminate(provenance, options);
    return {
      ...result,
      details: {
        ...(result.details || {}),
        channel: "webrtc",
        localDisconnectIsNonAuthoritative: true,
      },
    };
  }
}

// -----------------------------------------------------------------
// 3. Termii Voice Adapter (Honest Unsupported Voice Termination Guard)
// -----------------------------------------------------------------

/**
 * Rentmaikar uses Termii exclusively for SMS/OTP messaging — Termii does not
 * expose a dialable PSTN/VoIP call-leg termination API in this codebase.
 * This adapter explicitly identifies `provider === "termii"` records and returns
 * a structured, honest unverified/unsupported outcome without fabricating any
 * external API call.
 */
export class TermiiVoiceTerminationAdapter implements CallTerminationAdapter {
  readonly name = "termii_voice";
  readonly provider: CallProviderType = "termii";

  canHandle(provenance: CallProvenanceRecord): boolean {
    return !isTestProvenance(provenance) && provenance.provider === "termii";
  }

  resolveSession(provenance: CallProvenanceRecord): AdapterSession {
    return {
      adapterName: this.name,
      provider: "termii",
      channel: provenance.callChannel,
      internalCallId: provenance.internalCallId,
      providerSessionId: provenance.providerSessionId,
      parentCallSid: provenance.parentCallSid,
      validProviderSessionId: Boolean(provenance.providerSessionId),
      isSyntheticSession: false,
    };
  }

  async getAuthoritativeStatus(_session: AdapterSession): Promise<ProviderStatusProbe> {
    return {
      reachable: false,
      exists: false,
      providerStatus: null,
      normalizedStatus: null,
      errorCode: "TERMII_VOICE_TERMINATION_UNSUPPORTED",
      errorMessage:
        "Termii is configured for SMS/OTP only in Rentmaikar and does not expose a live voice call-leg termination endpoint",
    };
  }

  isSessionLive(_probe: ProviderStatusProbe): boolean {
    return false;
  }

  isAlreadyTerminated(_probe: ProviderStatusProbe): boolean {
    return false;
  }

  async requestTermination(): Promise<AdapterTerminationRequestResult> {
    return {
      dispatched: false,
      confirmedImmediate: false,
      alreadyTerminated: false,
      notFound: false,
      providerStatus: null,
      normalizedStatus: null,
      requestedAction: "none",
      errorMessage: "Termii does not provide an authoritative voice session termination API",
    };
  }

  async confirmTermination(): Promise<ProviderStatusProbe | null> {
    return null;
  }

  handleInvalidOrMissingSession(session: AdapterSession): AdapterTerminationResult {
    return {
      adapterName: this.name,
      provider: "termii",
      outcome: "verification_unknown",
      confirmed: false,
      providerCalled: false,
      providerStatus: null,
      resolvedTerminalStatus: null,
      errorCode: "TERMII_VOICE_TERMINATION_UNSUPPORTED",
      message: `Termii voice session ${session.providerSessionId ?? "unknown"} cannot be terminated or verified via Termii REST API`,
    };
  }

  handleProviderError(error: unknown, session: AdapterSession): AdapterTerminationResult {
    return this.handleInvalidOrMissingSession(session);
  }

  async terminate(provenance: CallProvenanceRecord): Promise<AdapterTerminationResult> {
    const session = this.resolveSession(provenance);
    return this.handleInvalidOrMissingSession(session);
  }
}

// -----------------------------------------------------------------
// 4. Test / Simulated Session Adapter (Strictly Internal — NEVER Calls Twilio)
// -----------------------------------------------------------------

export class TestSessionTerminationAdapter implements CallTerminationAdapter {
  readonly name = "test_session_internal";
  readonly provider: CallProviderType = "internal_test";

  canHandle(provenance: CallProvenanceRecord): boolean {
    return isTestProvenance(provenance);
  }

  resolveSession(provenance: CallProvenanceRecord): AdapterSession {
    return {
      adapterName: this.name,
      provider: provenance.provider === "simulated" ? "simulated" : "internal_test",
      channel: "test_session",
      internalCallId: provenance.internalCallId,
      providerSessionId: provenance.providerSessionId,
      parentCallSid: provenance.parentCallSid,
      validProviderSessionId: false,
      isSyntheticSession: true,
    };
  }

  async getAuthoritativeStatus(session: AdapterSession): Promise<ProviderStatusProbe> {
    return {
      reachable: true,
      exists: true,
      providerStatus: "synthetic_internal_session",
      normalizedStatus: null,
      errorCode: "SYNTHETIC_SESSION",
      errorMessage: `Session ${session.providerSessionId ?? session.internalCallId ?? "unknown"} is an internal/synthetic test record and has no external provider leg`,
    };
  }

  isSessionLive(): boolean {
    return false;
  }

  isAlreadyTerminated(): boolean {
    return false;
  }

  async requestTermination(): Promise<AdapterTerminationRequestResult> {
    return {
      dispatched: false,
      confirmedImmediate: true,
      alreadyTerminated: false,
      notFound: false,
      providerStatus: "synthetic_internal_closed",
      normalizedStatus: "expired",
      requestedAction: "internal_close",
    };
  }

  async confirmTermination(): Promise<ProviderStatusProbe | null> {
    return null;
  }

  handleInvalidOrMissingSession(session: AdapterSession): AdapterTerminationResult {
    return {
      adapterName: this.name,
      provider: session.provider,
      outcome: "not_applicable_test_session",
      confirmed: true,
      providerCalled: false,
      providerStatus: "synthetic_internal_closed",
      resolvedTerminalStatus: "expired",
      message: `Internal test/synthetic call session (${session.providerSessionId ?? session.internalCallId ?? "unknown"}) closed internally without contacting any telephony provider`,
    };
  }

  handleProviderError(_error: unknown, session: AdapterSession): AdapterTerminationResult {
    return this.handleInvalidOrMissingSession(session);
  }

  async terminate(
    provenance: CallProvenanceRecord,
    options: { reason: string; targetTerminalStatus?: TerminalCallStatus },
  ): Promise<AdapterTerminationResult> {
    const session = this.resolveSession(provenance);
    const resolvedStatus: TerminalCallStatus =
      options.targetTerminalStatus ??
      (options.reason === "stale_test_call_record_remediation" ||
      options.reason === "abandoned_call_reconciliation"
        ? "expired"
        : "canceled");

    // ZERO external HTTP calls — purely internal closure.
    return {
      adapterName: this.name,
      provider: session.provider,
      outcome: "not_applicable_test_session",
      confirmed: true,
      providerCalled: false,
      providerStatus: "synthetic_internal_closed",
      resolvedTerminalStatus: resolvedStatus,
      message: `Synthetic/test session (${session.providerSessionId ?? session.internalCallId ?? "unknown"}) closed internally as '${resolvedStatus}' without calling external providers`,
      details: {
        syntheticSessionId: session.providerSessionId,
        reason: options.reason,
        externalProviderContacted: false,
      },
    };
  }
}
