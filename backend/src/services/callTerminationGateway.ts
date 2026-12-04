/**
 * Centralised Call Termination Gateway for Rentmaikar.
 *
 * Single authoritative application-level entry point for terminating ANY call
 * anywhere in the Rentmaikar platform:
 *   - Outbound & Inbound PSTN calls
 *   - In-app Twilio WebRTC / browser softphone calls
 *   - IVR-initiated and IVR-routed calls
 *   - Forwarded and voicemail call sessions
 *   - Automated vehicle, expiry, return, shutdown, and payment-default calls
 *   - Marketing outbound voice calls
 *   - Administrative & support calls
 *   - Simulated, synthetic, and internal test call records
 *
 * Enforces:
 *   1. Server-side provenance resolution (never trusts browser-claimed SIDs/providers)
 *   2. Caller authentication & authorization (participant, initiator, admin/support, or internal/cron)
 *   3. Region & provider consistency checks
 *   4. Per-call concurrency lock + idempotency key deduplication
 *   5. Origin-aware provider adapter routing (Twilio PSTN, Twilio WebRTC, Termii, TestSession)
 *   6. Central monotonic lifecycle reconciliation (never resurrects terminal calls or clears ended_at)
 *   7. Structured termination audit persistence (`voip_call_termination_events`)
 *   8. Safe abandoned-call detection & reconciliation (verifies live provider state first)
 *   9. Targeted remediation of persistent stale ringing records (e.g. `CA_inbound_test`)
 */

import crypto from "crypto";
import { getDbPool } from "./dbPool";
import {
  callLifecycleReconciler,
  CallLifecycleReconciler,
  isTerminalLifecycleStatus,
  isUuid,
  normalizeCallLifecycleStatus,
  type StoredVoipCallRecord,
  type TerminalCallStatus,
} from "./callLifecycleReconciler";
import {
  isSyntheticOrTestSessionId,
  isTestProvenance,
  isValidTwilioCallSid,
  TermiiVoiceTerminationAdapter,
  TestSessionTerminationAdapter,
  TwilioPstnTerminationAdapter,
  TwilioWebRtcTerminationAdapter,
  type AdapterTerminationResult,
  type CallChannelType,
  type CallProvenanceRecord,
  type CallProviderType,
  type CallTerminationAdapter,
  type CallTerminationOutcome,
  type TwilioHttpClient,
} from "./callTerminationAdapters";

export type {
  CallChannelType,
  CallProvenanceRecord,
  CallProviderType,
  CallTerminationOutcome,
};

export interface TerminationRequester {
  type: "user" | "admin" | "support" | "system" | "cron" | "webhook";
  userId?: string | null;
  roles?: string[];
  isAdmin?: boolean;
  region?: string | null;
}

export interface TerminateCallRequest {
  callId?: string | null;
  callSid?: string | null;
  reason?: string | null;
  idempotencyKey?: string | null;
  requester: TerminationRequester;
  /** Optional hint for synthetic/abandoned remediation terminal status. */
  targetTerminalStatus?: TerminalCallStatus;
  /** Optional caller-claimed region checked for consistency against DB record. */
  claimedRegion?: string | null;
  /** Optional browser-side context for audit telemetry only (never trusted for routing). */
  clientContext?: {
    source?: string;
    localDisconnected?: boolean;
  };
}

export interface TerminationAuditEvent {
  id: string;
  callId: string | null;
  callSid: string | null;
  provider: CallProviderType;
  callChannel: CallChannelType;
  initiationMechanism: string;
  originatingService: string;
  adapterUsed: string;
  requesterType: TerminationRequester["type"];
  requesterUserId: string | null;
  terminationReason: string;
  idempotencyKey: string;
  previousStatus: string | null;
  resultingStatus: string | null;
  outcome: CallTerminationOutcome;
  providerCalled: boolean;
  providerStatus: string | null;
  authorized: boolean;
  errorMessage: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface TerminateCallResponse {
  success: boolean;
  terminated: boolean;
  outcome: CallTerminationOutcome;
  httpStatus: number;
  callId: string | null;
  callSid: string | null;
  provider: CallProviderType;
  callChannel: CallChannelType;
  initiationMechanism: string;
  originatingService: string;
  adapterUsed: string;
  previousStatus: string | null;
  status: string | null;
  providerStatus: string | null;
  providerCalled: boolean;
  databaseUpdated: boolean;
  idempotencyKey: string;
  replayedFromIdempotency: boolean;
  message: string;
  error?: string;
  auditEventId: string;
  provenance: CallProvenanceRecord | null;
}

export interface AbandonedCallThresholds {
  pendingMaxAgeSeconds: number;
  queuedMaxAgeSeconds: number;
  ringingPstnMaxAgeSeconds: number;
  ringingWebRtcMaxAgeSeconds: number;
  ringingAutomatedOrIvrMaxAgeSeconds: number;
  /**
   * High safety ceiling for answered `in-progress` calls.
   * NEVER a short timeout; provider state is ALWAYS verified before taking action.
   */
  inProgressVerificationAgeSeconds: number;
  syntheticTestMaxAgeSeconds: number;
}

export const DEFAULT_ABANDONED_CALL_THRESHOLDS: Readonly<AbandonedCallThresholds> = Object.freeze({
  pendingMaxAgeSeconds: 90,
  queuedMaxAgeSeconds: 120,
  ringingPstnMaxAgeSeconds: 120,
  ringingWebRtcMaxAgeSeconds: 90,
  ringingAutomatedOrIvrMaxAgeSeconds: 180,
  inProgressVerificationAgeSeconds: 4 * 60 * 60, // 4 hours — never short-timeout live calls
  syntheticTestMaxAgeSeconds: 60,
});

export interface AbandonedCallReconciliationOptions {
  thresholds?: Partial<AbandonedCallThresholds>;
  dryRun?: boolean;
  limit?: number;
  now?: Date;
  requester?: TerminationRequester;
}

export interface AbandonedCallReconciliationItem {
  callId: string;
  callSid: string | null;
  previousStatus: string;
  initiationMechanism: string;
  action: "closed" | "kept_live" | "verification_unknown" | "failed" | "dry_run_candidate";
  outcome: CallTerminationOutcome | "live_verified";
  message: string;
}

export interface AbandonedCallReconciliationSummary {
  scanned: number;
  closed: number;
  keptLive: number;
  verificationUnknown: number;
  failed: number;
  dryRun: boolean;
  items: AbandonedCallReconciliationItem[];
}

export interface GatewayRepository {
  findCall(lookup: { callId?: string | null; callSid?: string | null }): Promise<StoredVoipCallRecord | null>;
  isCallParticipant(callId: string, userId: string): Promise<boolean>;
  findNonTerminalCalls(limit: number): Promise<StoredVoipCallRecord[]>;
  recordAuditEvent(event: TerminationAuditEvent): Promise<void>;
}

// -----------------------------------------------------------------
// PostgreSQL Repository Implementation
// -----------------------------------------------------------------

export class PgGatewayRepository implements GatewayRepository {
  async findCall(lookup: {
    callId?: string | null;
    callSid?: string | null;
  }): Promise<StoredVoipCallRecord | null> {
    const pool = getDbPool();
    if (!pool) {
      throw new Error("Database pool unavailable");
    }
    const callId = isUuid(lookup.callId) ? lookup.callId!.trim() : null;
    const callSid = lookup.callSid?.trim() || null;
    if (!callId && !callSid) return null;

    const result = await pool.query(
      `SELECT *
         FROM public.voip_calls
        WHERE ($1::uuid IS NOT NULL AND id = $1::uuid)
           OR ($2::text IS NOT NULL AND call_sid = $2::text)
        ORDER BY created_at DESC
        LIMIT 1`,
      [callId, callSid],
    );
    return (result.rows?.[0] as StoredVoipCallRecord | undefined) ?? null;
  }

  async isCallParticipant(callId: string, userId: string): Promise<boolean> {
    const pool = getDbPool();
    if (!pool || !isUuid(callId) || !isUuid(userId)) return false;

    const result = await pool.query(
      `SELECT 1
         FROM public.voip_call_participants
        WHERE call_id = $1::uuid
          AND user_id = $2::uuid
        LIMIT 1`,
      [callId, userId],
    );
    return (result.rows?.length ?? 0) > 0;
  }

  async findNonTerminalCalls(limit: number): Promise<StoredVoipCallRecord[]> {
    const pool = getDbPool();
    if (!pool) {
      throw new Error("Database pool unavailable");
    }
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const result = await pool.query(
      `SELECT *
         FROM public.voip_calls
        WHERE status IN ('pending', 'queued', 'ringing', 'in-progress')
        ORDER BY created_at ASC
        LIMIT $1`,
      [safeLimit],
    );
    return (result.rows as StoredVoipCallRecord[]) ?? [];
  }

  async recordAuditEvent(event: TerminationAuditEvent): Promise<void> {
    console.info(
      JSON.stringify({
        type: "voip_call_termination_audit",
        ...event,
      }),
    );

    const pool = getDbPool();
    if (!pool) return;

    try {
      await pool.query(
        `INSERT INTO public.voip_call_termination_events (
           id,
           call_id,
           call_sid,
           provider,
           call_channel,
           initiation_mechanism,
           originating_service,
           adapter_used,
           requester_type,
           requester_user_id,
           termination_reason,
           idempotency_key,
           previous_status,
           resulting_status,
           outcome,
           provider_called,
           provider_status,
           authorized,
           error_message,
           metadata,
           created_at
         ) VALUES (
           $1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10::uuid, $11, $12,
           $13, $14, $15, $16, $17, $18, $19, $20::jsonb, $21::timestamptz
         )`,
        [
          event.id,
          isUuid(event.callId) ? event.callId : null,
          event.callSid,
          event.provider,
          event.callChannel,
          event.initiationMechanism,
          event.originatingService,
          event.adapterUsed,
          event.requesterType,
          isUuid(event.requesterUserId) ? event.requesterUserId : null,
          event.terminationReason,
          event.idempotencyKey,
          event.previousStatus,
          event.resultingStatus,
          event.outcome,
          event.providerCalled,
          event.providerStatus,
          event.authorized,
          event.errorMessage,
          JSON.stringify(event.metadata || {}),
          event.createdAt,
        ],
      );
    } catch (err: any) {
      // Do not fail termination if audit table migration has not been applied yet;
      // structured JSON audit log above is always emitted.
      if (err?.code !== "42P01") {
        console.warn(
          "[CallTerminationGateway] Audit table insert warning:",
          err?.message || err,
        );
      }
    }
  }
}

// -----------------------------------------------------------------
// Provenance Resolution (Strict — Never Invents Missing Origin)
// -----------------------------------------------------------------

export function resolveCallProvenance(record: StoredVoipCallRecord): CallProvenanceRecord {
  const sid = record.call_sid?.trim() || null;
  const syntheticSid = isSyntheticOrTestSessionId(sid);
  const explicitTestFlag = record.is_test_session === true;

  // Determine provider strictly from stored provenance or verified SID format.
  let provider: CallProviderType = "unknown";
  const rawProvider = String(record.provider || "").trim().toLowerCase();
  if (
    rawProvider === "twilio" ||
    rawProvider === "termii" ||
    rawProvider === "simulated" ||
    rawProvider === "internal_test"
  ) {
    provider = rawProvider;
  } else if (explicitTestFlag || syntheticSid) {
    provider = sid?.toLowerCase().startsWith("ca_sim_") ? "simulated" : "internal_test";
  } else if (isValidTwilioCallSid(sid)) {
    provider = "twilio";
  }

  const rawChannel = String(record.call_channel || "").trim().toLowerCase();
  const validChannels: CallChannelType[] = [
    "pstn",
    "webrtc",
    "ivr",
    "forwarded",
    "voicemail",
    "automated",
    "conference",
    "test_session",
  ];
  let callChannel: CallChannelType = validChannels.includes(rawChannel as CallChannelType)
    ? (rawChannel as CallChannelType)
    : "unknown";

  if (callChannel === "unknown") {
    if (explicitTestFlag || syntheticSid || provider === "simulated" || provider === "internal_test") {
      callChannel = "test_session";
    } else if (record.call_type === "group") {
      callChannel = "conference";
    } else if (isValidTwilioCallSid(sid)) {
      callChannel = "pstn";
    }
  }

  // Never invent original initiation mechanism if not explicitly persisted.
  const initiationMechanism = record.initiation_mechanism?.trim() || "unknown";
  const originatingService = record.originating_service?.trim() || "unknown";

  return {
    internalCallId: record.id,
    providerSessionId: sid,
    provider,
    callChannel,
    direction: record.direction || "unknown",
    region: record.region || "unknown",
    initiationMechanism,
    originatingService,
    currentStatus: record.status || "unknown",
    parentCallSid: record.parent_call_sid?.trim() || null,
    isTestSession: explicitTestFlag || syntheticSid || provider === "simulated" || provider === "internal_test",
    initiatedBy: record.initiated_by ?? null,
    receiverId: record.receiver_id ?? null,
    answeredBy: record.answered_by ?? null,
    startedAt: record.started_at ?? null,
    createdAt: record.created_at ?? null,
    updatedAt: record.updated_at ?? null,
    endedAt: record.ended_at ?? null,
  };
}

// -----------------------------------------------------------------
// Target Persistent Stale Record Constants (Phase 5)
// -----------------------------------------------------------------

export const PERSISTENT_RINGING_RECORD_TARGET = Object.freeze({
  id: "f8642e31-4705-4d7f-bd79-82a7f3420684",
  callSid: "CA_inbound_test",
  region: "USA",
  direction: "inbound",
  remediationReason: "stale_test_call_record_remediation",
  targetTerminalStatus: "expired" as TerminalCallStatus,
});

// -----------------------------------------------------------------
// CallTerminationGateway Service
// -----------------------------------------------------------------

export interface CallTerminationGatewayDeps {
  repository?: GatewayRepository;
  reconciler?: CallLifecycleReconciler;
  adapters?: CallTerminationAdapter[];
  twilioClient?: TwilioHttpClient;
}

export class CallTerminationGateway {
  private readonly repository: GatewayRepository;
  private readonly reconciler: CallLifecycleReconciler;
  private readonly adapters: CallTerminationAdapter[];
  private readonly inFlightLocks = new Map<string, Promise<TerminateCallResponse>>();
  private readonly idempotencyResults = new Map<string, { response: TerminateCallResponse; expiresAt: number }>();
  private readonly idempotencyTtlMs = 10 * 60 * 1000;

  constructor(deps: CallTerminationGatewayDeps = {}) {
    this.repository = deps.repository ?? new PgGatewayRepository();
    this.reconciler = deps.reconciler ?? callLifecycleReconciler;
    this.adapters = deps.adapters ?? [
      new TestSessionTerminationAdapter(),
      new TermiiVoiceTerminationAdapter(),
      new TwilioWebRtcTerminationAdapter(deps.twilioClient),
      new TwilioPstnTerminationAdapter(deps.twilioClient),
    ];
  }

  private selectAdapter(provenance: CallProvenanceRecord): CallTerminationAdapter | null {
    for (const adapter of this.adapters) {
      if (adapter.canHandle(provenance)) {
        return adapter;
      }
    }
    return null;
  }

  private pruneIdempotencyCache(now: number): void {
    if (this.idempotencyResults.size < 250) return;
    for (const [k, v] of this.idempotencyResults.entries()) {
      if (v.expiresAt <= now) this.idempotencyResults.delete(k);
    }
  }

  private async authorizeRequester(
    requester: TerminationRequester,
    record: StoredVoipCallRecord,
  ): Promise<{ authorized: boolean; reason?: string }> {
    if (
      requester.type === "system" ||
      requester.type === "cron" ||
      requester.type === "webhook" ||
      requester.type === "admin" ||
      requester.isAdmin === true
    ) {
      return { authorized: true };
    }

    const roles = (requester.roles || []).map((r) => r.toLowerCase());
    if (roles.includes("admin") || roles.includes("super_admin") || roles.includes("support")) {
      return { authorized: true };
    }

    const userId = requester.userId?.trim();
    if (!userId) {
      return { authorized: false, reason: "Unauthenticated caller cannot terminate calls" };
    }

    if (
      record.initiated_by === userId ||
      record.receiver_id === userId ||
      record.answered_by === userId
    ) {
      return { authorized: true };
    }

    const isParticipant = await this.repository.isCallParticipant(record.id, userId);
    if (isParticipant) {
      return { authorized: true };
    }

    return {
      authorized: false,
      reason: "Caller is neither a participant, initiator, nor authorized admin/support staff for this call",
    };
  }

  private buildAuditEvent(params: {
    provenance: CallProvenanceRecord | null;
    callId: string | null;
    callSid: string | null;
    adapterUsed: string;
    requester: TerminationRequester;
    reason: string;
    idempotencyKey: string;
    previousStatus: string | null;
    resultingStatus: string | null;
    outcome: CallTerminationOutcome;
    providerCalled: boolean;
    providerStatus: string | null;
    authorized: boolean;
    errorMessage: string | null;
    metadata?: Record<string, unknown>;
  }): TerminationAuditEvent {
    return {
      id: crypto.randomUUID(),
      callId: params.callId,
      callSid: params.callSid,
      provider: params.provenance?.provider ?? "unknown",
      callChannel: params.provenance?.callChannel ?? "unknown",
      initiationMechanism: params.provenance?.initiationMechanism ?? "unknown",
      originatingService: params.provenance?.originatingService ?? "unknown",
      adapterUsed: params.adapterUsed,
      requesterType: params.requester.type,
      requesterUserId: params.requester.userId ?? null,
      terminationReason: params.reason,
      idempotencyKey: params.idempotencyKey,
      previousStatus: params.previousStatus,
      resultingStatus: params.resultingStatus,
      outcome: params.outcome,
      providerCalled: params.providerCalled,
      providerStatus: params.providerStatus,
      authorized: params.authorized,
      errorMessage: params.errorMessage,
      metadata: params.metadata || {},
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Sole authoritative termination method.
   * Serializes concurrent calls targeting the same call record and enforces
   * idempotency keys.
   */
  async terminateCall(request: TerminateCallRequest): Promise<TerminateCallResponse> {
    const cleanCallId = request.callId?.trim() || null;
    const cleanCallSid = request.callSid?.trim() || null;
    const reason = request.reason?.trim() || "user_requested_hangup";
    const idempotencyKey =
      request.idempotencyKey?.trim() ||
      `term:${cleanCallId || cleanCallSid || "none"}:${reason}:${crypto.randomUUID()}`;

    const now = Date.now();
    this.pruneIdempotencyCache(now);

    if (request.idempotencyKey?.trim()) {
      const cached = this.idempotencyResults.get(request.idempotencyKey.trim());
      if (cached && cached.expiresAt > now) {
        return {
          ...cached.response,
          replayedFromIdempotency: true,
        };
      }
    }

    const lockKey = cleanCallId || cleanCallSid || idempotencyKey;
    const existingInFlight = this.inFlightLocks.get(lockKey);
    if (existingInFlight) {
      const res = await existingInFlight;
      return {
        ...res,
        replayedFromIdempotency: true,
      };
    }

    const execution = this.executeTermination({
      ...request,
      callId: cleanCallId,
      callSid: cleanCallSid,
      reason,
      idempotencyKey,
    });

    this.inFlightLocks.set(lockKey, execution);
    try {
      const result = await execution;
      if (request.idempotencyKey?.trim() && result.httpStatus < 500) {
        this.idempotencyResults.set(request.idempotencyKey.trim(), {
          response: result,
          expiresAt: Date.now() + this.idempotencyTtlMs,
        });
      }
      return result;
    } finally {
      this.inFlightLocks.delete(lockKey);
    }
  }

  private async executeTermination(
    request: TerminateCallRequest & {
      callId: string | null;
      callSid: string | null;
      reason: string;
      idempotencyKey: string;
    },
  ): Promise<TerminateCallResponse> {
    if (!request.callId && !request.callSid) {
      const auditEvent = this.buildAuditEvent({
        provenance: null,
        callId: null,
        callSid: null,
        adapterUsed: "none",
        requester: request.requester,
        reason: request.reason,
        idempotencyKey: request.idempotencyKey,
        previousStatus: null,
        resultingStatus: null,
        outcome: "not_found",
        providerCalled: false,
        providerStatus: null,
        authorized: false,
        errorMessage: "callId or callSid is required",
      });
      await this.repository.recordAuditEvent(auditEvent);
      return {
        success: false,
        terminated: false,
        outcome: "not_found",
        httpStatus: 400,
        callId: null,
        callSid: null,
        provider: "unknown",
        callChannel: "unknown",
        initiationMechanism: "unknown",
        originatingService: "unknown",
        adapterUsed: "none",
        previousStatus: null,
        status: null,
        providerStatus: null,
        providerCalled: false,
        databaseUpdated: false,
        idempotencyKey: request.idempotencyKey,
        replayedFromIdempotency: false,
        message: "callId or callSid is required",
        error: "callId or callSid is required",
        auditEventId: auditEvent.id,
        provenance: null,
      };
    }

    // 1. Server-side record & provenance lookup (never trust client-claimed SID/provider)
    let record: StoredVoipCallRecord | null = null;
    try {
      record = await this.repository.findCall({
        callId: request.callId,
        callSid: request.callSid,
      });
    } catch (err: any) {
      const msg = err?.message || "Database error looking up call record";
      const auditEvent = this.buildAuditEvent({
        provenance: null,
        callId: request.callId,
        callSid: request.callSid,
        adapterUsed: "none",
        requester: request.requester,
        reason: request.reason,
        idempotencyKey: request.idempotencyKey,
        previousStatus: null,
        resultingStatus: null,
        outcome: "termination_failed",
        providerCalled: false,
        providerStatus: null,
        authorized: true,
        errorMessage: msg,
      });
      await this.repository.recordAuditEvent(auditEvent);
      return {
        success: false,
        terminated: false,
        outcome: "termination_failed",
        httpStatus: 503,
        callId: request.callId,
        callSid: request.callSid,
        provider: "unknown",
        callChannel: "unknown",
        initiationMechanism: "unknown",
        originatingService: "unknown",
        adapterUsed: "none",
        previousStatus: null,
        status: null,
        providerStatus: null,
        providerCalled: false,
        databaseUpdated: false,
        idempotencyKey: request.idempotencyKey,
        replayedFromIdempotency: false,
        message: msg,
        error: msg,
        auditEventId: auditEvent.id,
        provenance: null,
      };
    }

    // Handle call not present in database
    if (!record) {
      // Never allow non-admin users to blindly terminate arbitrary provider SIDs
      // that do not exist in voip_calls (prevents IDOR / spoofed SID attacks).
      const isPrivileged =
        request.requester.type === "system" ||
        request.requester.type === "cron" ||
        request.requester.type === "admin" ||
        request.requester.isAdmin === true;

      const auditEvent = this.buildAuditEvent({
        provenance: null,
        callId: request.callId,
        callSid: request.callSid,
        adapterUsed: "none",
        requester: request.requester,
        reason: request.reason,
        idempotencyKey: request.idempotencyKey,
        previousStatus: null,
        resultingStatus: null,
        outcome: "not_found",
        providerCalled: false,
        providerStatus: null,
        authorized: isPrivileged,
        errorMessage: "Call record not found in voip_calls",
      });
      await this.repository.recordAuditEvent(auditEvent);

      return {
        success: false,
        terminated: false,
        outcome: "not_found",
        httpStatus: 404,
        callId: request.callId,
        callSid: request.callSid,
        provider: "unknown",
        callChannel: "unknown",
        initiationMechanism: "unknown",
        originatingService: "unknown",
        adapterUsed: "none",
        previousStatus: null,
        status: null,
        providerStatus: null,
        providerCalled: false,
        databaseUpdated: false,
        idempotencyKey: request.idempotencyKey,
        replayedFromIdempotency: false,
        message: "Call record not found",
        error: "Call record not found",
        auditEventId: auditEvent.id,
        provenance: null,
      };
    }

    const provenance = resolveCallProvenance(record);

    // 2. Authorization check
    const authDecision = await this.authorizeRequester(request.requester, record);
    if (!authDecision.authorized) {
      const auditEvent = this.buildAuditEvent({
        provenance,
        callId: record.id,
        callSid: record.call_sid,
        adapterUsed: "none",
        requester: request.requester,
        reason: request.reason,
        idempotencyKey: request.idempotencyKey,
        previousStatus: record.status,
        resultingStatus: record.status,
        outcome: "termination_failed",
        providerCalled: false,
        providerStatus: null,
        authorized: false,
        errorMessage: authDecision.reason || "Forbidden",
      });
      await this.repository.recordAuditEvent(auditEvent);

      return {
        success: false,
        terminated: false,
        outcome: "termination_failed",
        httpStatus: 403,
        callId: record.id,
        callSid: record.call_sid,
        provider: provenance.provider,
        callChannel: provenance.callChannel,
        initiationMechanism: provenance.initiationMechanism,
        originatingService: provenance.originatingService,
        adapterUsed: "none",
        previousStatus: record.status,
        status: record.status,
        providerStatus: null,
        providerCalled: false,
        databaseUpdated: false,
        idempotencyKey: request.idempotencyKey,
        replayedFromIdempotency: false,
        message: authDecision.reason || "Forbidden",
        error: authDecision.reason || "Forbidden",
        auditEventId: auditEvent.id,
        provenance,
      };
    }

    // 3. Region consistency check (non-privileged callers cannot cross regions)
    if (
      request.claimedRegion &&
      record.region &&
      request.claimedRegion.trim().toLowerCase() !== record.region.trim().toLowerCase() &&
      request.requester.type === "user" &&
      !request.requester.isAdmin
    ) {
      const errMsg = `Region mismatch: call belongs to ${record.region}, not ${request.claimedRegion}`;
      const auditEvent = this.buildAuditEvent({
        provenance,
        callId: record.id,
        callSid: record.call_sid,
        adapterUsed: "none",
        requester: request.requester,
        reason: request.reason,
        idempotencyKey: request.idempotencyKey,
        previousStatus: record.status,
        resultingStatus: record.status,
        outcome: "termination_failed",
        providerCalled: false,
        providerStatus: null,
        authorized: false,
        errorMessage: errMsg,
      });
      await this.repository.recordAuditEvent(auditEvent);

      return {
        success: false,
        terminated: false,
        outcome: "termination_failed",
        httpStatus: 403,
        callId: record.id,
        callSid: record.call_sid,
        provider: provenance.provider,
        callChannel: provenance.callChannel,
        initiationMechanism: provenance.initiationMechanism,
        originatingService: provenance.originatingService,
        adapterUsed: "none",
        previousStatus: record.status,
        status: record.status,
        providerStatus: null,
        providerCalled: false,
        databaseUpdated: false,
        idempotencyKey: request.idempotencyKey,
        replayedFromIdempotency: false,
        message: errMsg,
        error: errMsg,
        auditEventId: auditEvent.id,
        provenance,
      };
    }

    // 4. Idempotent DB-level check for already-terminal records
    if (isTerminalLifecycleStatus(record.status)) {
      const auditEvent = this.buildAuditEvent({
        provenance,
        callId: record.id,
        callSid: record.call_sid,
        adapterUsed: "lifecycle_short_circuit",
        requester: request.requester,
        reason: request.reason,
        idempotencyKey: request.idempotencyKey,
        previousStatus: record.status,
        resultingStatus: record.status,
        outcome: "already_terminated",
        providerCalled: false,
        providerStatus: null,
        authorized: true,
        errorMessage: null,
      });
      await this.repository.recordAuditEvent(auditEvent);

      return {
        success: true,
        terminated: true,
        outcome: "already_terminated",
        httpStatus: 200,
        callId: record.id,
        callSid: record.call_sid,
        provider: provenance.provider,
        callChannel: provenance.callChannel,
        initiationMechanism: provenance.initiationMechanism,
        originatingService: provenance.originatingService,
        adapterUsed: "lifecycle_short_circuit",
        previousStatus: record.status,
        status: record.status,
        providerStatus: null,
        providerCalled: false,
        databaseUpdated: false,
        idempotencyKey: request.idempotencyKey,
        replayedFromIdempotency: false,
        message: `Call is already in terminal state '${record.status}'`,
        auditEventId: auditEvent.id,
        provenance,
      };
    }

    // 5. Select appropriate provider adapter (or handle missing/malformed SID)
    const adapter = this.selectAdapter(provenance);
    let adapterResult: AdapterTerminationResult;

    if (!adapter) {
      // Call record has no valid provider session ID and is not flagged as a
      // recognized provider leg. Never send invalid IDs to Twilio.
      if (!provenance.providerSessionId) {
        // Call never obtained a provider session ID (e.g., failed pre-dial or pending init).
        const resolvedStatus: TerminalCallStatus =
          request.targetTerminalStatus ?? "canceled";
        adapterResult = {
          adapterName: "unbacked_pending_record",
          provider: provenance.provider,
          outcome: "terminated",
          confirmed: true,
          providerCalled: false,
          providerStatus: "no_provider_session",
          resolvedTerminalStatus: resolvedStatus,
          message: "Call had no active provider session ID; closed locally without contacting external providers",
        };
      } else {
        // Unrecognized / malformed non-Twilio SID -> route safely through TestSessionAdapter
        // so it NEVER leaks to an external provider.
        const testAdapter = new TestSessionTerminationAdapter();
        adapterResult = await testAdapter.terminate(
          { ...provenance, isTestSession: true, callChannel: "test_session" },
          {
            reason: request.reason,
            targetTerminalStatus: request.targetTerminalStatus ?? "expired",
          },
        );
      }
    } else {
      adapterResult = await adapter.terminate(provenance, {
        reason: request.reason,
        targetTerminalStatus: request.targetTerminalStatus,
      });
    }

    // 6. Persist confirmed lifecycle transition via central monotonic reconciler
    let databaseUpdated = false;
    let effectiveStatus: string | null = record.status;
    let dbError: string | null = null;

    if (adapterResult.confirmed && adapterResult.resolvedTerminalStatus) {
      const recon = await this.reconciler.reconcile({
        callId: record.id,
        callSid: record.call_sid ?? undefined,
        nextStatus: adapterResult.resolvedTerminalStatus,
        source:
          request.reason === PERSISTENT_RINGING_RECORD_TARGET.remediationReason
            ? "targeted_remediation"
            : request.reason === "abandoned_call_reconciliation"
            ? "abandoned_reconciler"
            : "gateway_termination",
        durationSeconds: adapterResult.durationSeconds ?? null,
        terminationReason: request.reason,
        terminationMethod: adapterResult.adapterName,
        terminationOutcome: adapterResult.outcome,
        terminationRequestedBy: request.requester.userId || request.requester.type,
        terminationIdempotencyKey: request.idempotencyKey,
        isTestSession: provenance.isTestSession || adapterResult.outcome === "not_applicable_test_session",
        metadata: {
          adapter: adapterResult.adapterName,
          provider_called: adapterResult.providerCalled,
          provider_status: adapterResult.providerStatus,
          client_context: request.clientContext ?? null,
          child_legs_terminated: adapterResult.childLegsTerminated ?? [],
          child_legs_failed: adapterResult.childLegsFailed ?? [],
        },
      });

      if (!recon.ok) {
        dbError = recon.error || "Database persistence failed after provider termination";
      } else {
        databaseUpdated = recon.updated;
        effectiveStatus = recon.effectiveStatus ?? adapterResult.resolvedTerminalStatus;
      }
    }

    // Determine final structured outcome & HTTP status.
    // Never falsely claim confirmed termination if DB write failed or provider state is unknown.
    const finalOutcome: CallTerminationOutcome = dbError
      ? "termination_failed"
      : adapterResult.outcome;

    const confirmedTerminated =
      !dbError &&
      (finalOutcome === "terminated" ||
        finalOutcome === "already_terminated" ||
        finalOutcome === "not_applicable_test_session" ||
        (finalOutcome === "not_found" && adapterResult.confirmed));

    const httpStatus = dbError
      ? 500
      : confirmedTerminated
      ? 200
      : finalOutcome === "termination_pending" || finalOutcome === "termination_requested"
      ? 202
      : finalOutcome === "verification_unknown"
      ? 503
      : finalOutcome === "not_found"
      ? 404
      : 502;

    const finalMessage = dbError
      ? `Provider step completed (${adapterResult.outcome}), but database reconciliation failed: ${dbError}`
      : adapterResult.message;

    const auditEvent = this.buildAuditEvent({
      provenance,
      callId: record.id,
      callSid: record.call_sid,
      adapterUsed: adapterResult.adapterName,
      requester: request.requester,
      reason: request.reason,
      idempotencyKey: request.idempotencyKey,
      previousStatus: record.status,
      resultingStatus: effectiveStatus,
      outcome: finalOutcome,
      providerCalled: adapterResult.providerCalled,
      providerStatus: adapterResult.providerStatus,
      authorized: true,
      errorMessage: dbError || (!confirmedTerminated ? adapterResult.message : null),
      metadata: {
        database_updated: databaseUpdated,
        client_context: request.clientContext ?? null,
        adapter_details: adapterResult.details ?? null,
      },
    });
    await this.repository.recordAuditEvent(auditEvent);

    return {
      success: confirmedTerminated || finalOutcome === "termination_pending",
      terminated: confirmedTerminated,
      outcome: finalOutcome,
      httpStatus,
      callId: record.id,
      callSid: record.call_sid,
      provider: provenance.provider,
      callChannel: provenance.callChannel,
      initiationMechanism: provenance.initiationMechanism,
      originatingService: provenance.originatingService,
      adapterUsed: adapterResult.adapterName,
      previousStatus: record.status,
      status: effectiveStatus,
      providerStatus: adapterResult.providerStatus,
      providerCalled: adapterResult.providerCalled,
      databaseUpdated,
      idempotencyKey: request.idempotencyKey,
      replayedFromIdempotency: false,
      message: finalMessage,
      error: !confirmedTerminated && finalOutcome !== "termination_pending" ? finalMessage : undefined,
      auditEventId: auditEvent.id,
      provenance,
    };
  }

  /**
   * Phase 6 — Abandoned & Stale Call Reconciliation.
   *
   * Rules:
   * - Applies call-type-appropriate thresholds (never short-timeouts answered
   *   `in-progress` calls).
   * - NEVER terminates a potentially live call solely because its record is old:
   *   for valid provider SIDs, checks authoritative provider status first.
   * - If provider confirms the call is still live (`in-progress` / `ringing`),
   *   preserves it as live and logs verification.
   * - If provider confirms terminal / 404, reconciles DB cleanly.
   * - If record is synthetic/test or unbacked and past threshold, closes via
   *   `terminateCall` (TestSessionAdapter -> `expired`).
   */
  async reconcileAbandonedCalls(
    options: AbandonedCallReconciliationOptions = {},
  ): Promise<AbandonedCallReconciliationSummary> {
    const thresholds: AbandonedCallThresholds = {
      ...DEFAULT_ABANDONED_CALL_THRESHOLDS,
      ...(options.thresholds || {}),
    };
    const now = options.now ?? new Date();
    const dryRun = options.dryRun === true;
    const limit = options.limit ?? 100;
    const requester: TerminationRequester = options.requester ?? {
      type: "cron",
      userId: null,
      isAdmin: true,
    };

    const records = await this.repository.findNonTerminalCalls(limit);
    const summary: AbandonedCallReconciliationSummary = {
      scanned: records.length,
      closed: 0,
      keptLive: 0,
      verificationUnknown: 0,
      failed: 0,
      dryRun,
      items: [],
    };

    for (const record of records) {
      const provenance = resolveCallProvenance(record);
      const status = normalizeCallLifecycleStatus(record.status) ?? "pending";
      const referenceIso = record.updated_at || record.started_at || record.created_at;
      const ageSeconds = referenceIso
        ? Math.max(0, Math.floor((now.getTime() - new Date(referenceIso).getTime()) / 1000))
        : Number.MAX_SAFE_INTEGER;

      const thresholdSeconds = this.resolveExpiryThresholdSeconds(provenance, status, thresholds);
      if (ageSeconds < thresholdSeconds) {
        continue;
      }

      if (dryRun) {
        summary.items.push({
          callId: record.id,
          callSid: record.call_sid,
          previousStatus: record.status,
          initiationMechanism: provenance.initiationMechanism,
          action: "dry_run_candidate",
          outcome: "termination_pending",
          message: `Record age ${ageSeconds}s exceeds threshold ${thresholdSeconds}s (dry run)`,
        });
        continue;
      }

      // Case A: Synthetic/test or unbacked record -> close safely via gateway without calling provider.
      if (isTestProvenance(provenance) || !isValidTwilioCallSid(provenance.providerSessionId)) {
        const res = await this.terminateCall({
          callId: record.id,
          reason:
            record.id === PERSISTENT_RINGING_RECORD_TARGET.id ||
            record.call_sid === PERSISTENT_RINGING_RECORD_TARGET.callSid
              ? PERSISTENT_RINGING_RECORD_TARGET.remediationReason
              : "abandoned_call_reconciliation",
          targetTerminalStatus: "expired",
          idempotencyKey: `abandoned:${record.id}:${record.status}`,
          requester,
        });

        if (res.terminated) {
          summary.closed += 1;
          summary.items.push({
            callId: record.id,
            callSid: record.call_sid,
            previousStatus: record.status,
            initiationMechanism: provenance.initiationMechanism,
            action: "closed",
            outcome: res.outcome,
            message: res.message,
          });
        } else {
          summary.failed += 1;
          summary.items.push({
            callId: record.id,
            callSid: record.call_sid,
            previousStatus: record.status,
            initiationMechanism: provenance.initiationMechanism,
            action: "failed",
            outcome: res.outcome,
            message: res.message,
          });
        }
        continue;
      }

      // Case B: Valid provider SID -> ALWAYS verify authoritative provider status FIRST.
      const adapter = this.selectAdapter(provenance);
      if (!adapter) {
        summary.verificationUnknown += 1;
        summary.items.push({
          callId: record.id,
          callSid: record.call_sid,
          previousStatus: record.status,
          initiationMechanism: provenance.initiationMechanism,
          action: "verification_unknown",
          outcome: "verification_unknown",
          message: `No provider adapter registered for provider '${provenance.provider}'`,
        });
        continue;
      }

      const session = adapter.resolveSession(provenance);
      const probe = await adapter.getAuthoritativeStatus(session);

      if (!probe.reachable) {
        // Provider unreachable -> DO NOT close potentially live call. Record unknown & retry next sweep.
        summary.verificationUnknown += 1;
        summary.items.push({
          callId: record.id,
          callSid: record.call_sid,
          previousStatus: record.status,
          initiationMechanism: provenance.initiationMechanism,
          action: "verification_unknown",
          outcome: "verification_unknown",
          message: probe.errorMessage || "Provider unreachable during abandoned-call verification",
        });
        continue;
      }

      if (probe.exists && adapter.isSessionLive(probe)) {
        // Provider confirms call is genuinely LIVE -> NEVER terminate it just because the DB row is old!
        summary.keptLive += 1;
        summary.items.push({
          callId: record.id,
          callSid: record.call_sid,
          previousStatus: record.status,
          initiationMechanism: provenance.initiationMechanism,
          action: "kept_live",
          outcome: "live_verified",
          message: `Provider confirmed call is still active (${probe.providerStatus}); preserved as live`,
        });
        continue;
      }

      // Provider confirmed call is already terminal or 404 (not-found) -> reconcile cleanly via gateway.
      const res = await this.terminateCall({
        callId: record.id,
        reason: "abandoned_call_reconciliation",
        targetTerminalStatus: probe.exists
          ? ((probe.normalizedStatus as TerminalCallStatus) || "expired")
          : "expired",
        idempotencyKey: `abandoned:${record.id}:${probe.providerStatus ?? "missing"}`,
        requester,
      });

      if (res.terminated) {
        summary.closed += 1;
        summary.items.push({
          callId: record.id,
          callSid: record.call_sid,
          previousStatus: record.status,
          initiationMechanism: provenance.initiationMechanism,
          action: "closed",
          outcome: res.outcome,
          message: res.message,
        });
      } else if (res.outcome === "verification_unknown") {
        summary.verificationUnknown += 1;
        summary.items.push({
          callId: record.id,
          callSid: record.call_sid,
          previousStatus: record.status,
          initiationMechanism: provenance.initiationMechanism,
          action: "verification_unknown",
          outcome: res.outcome,
          message: res.message,
        });
      } else {
        summary.failed += 1;
        summary.items.push({
          callId: record.id,
          callSid: record.call_sid,
          previousStatus: record.status,
          initiationMechanism: provenance.initiationMechanism,
          action: "failed",
          outcome: res.outcome,
          message: res.message,
        });
      }
    }

    return summary;
  }

  private resolveExpiryThresholdSeconds(
    provenance: CallProvenanceRecord,
    status: string,
    thresholds: AbandonedCallThresholds,
  ): number {
    if (isTestProvenance(provenance)) {
      return thresholds.syntheticTestMaxAgeSeconds;
    }
    if (status === "in-progress") {
      return thresholds.inProgressVerificationAgeSeconds;
    }
    if (status === "pending") {
      return thresholds.pendingMaxAgeSeconds;
    }
    if (status === "queued") {
      return thresholds.queuedMaxAgeSeconds;
    }
    if (provenance.callChannel === "webrtc") {
      return thresholds.ringingWebRtcMaxAgeSeconds;
    }
    if (provenance.callChannel === "ivr" || provenance.callChannel === "automated") {
      return thresholds.ringingAutomatedOrIvrMaxAgeSeconds;
    }
    return thresholds.ringingPstnMaxAgeSeconds;
  }

  /**
   * Phase 5 — Targeted remediation for persistent stale ringing record
   * (`f8642e31-4705-4d7f-bd79-82a7f3420684` / `CA_inbound_test`).
   *
   * Routes strictly through `CallTerminationGateway.terminateCall(...)` using
   * `TestSessionTerminationAdapter`, NEVER sending `CA_inbound_test` to Twilio.
   */
  async remediatePersistentRingingRecord(
    options: {
      callId?: string;
      callSid?: string;
      requester?: TerminationRequester;
    } = {},
  ): Promise<TerminateCallResponse> {
    const callId = options.callId ?? PERSISTENT_RINGING_RECORD_TARGET.id;
    const callSid = options.callSid ?? PERSISTENT_RINGING_RECORD_TARGET.callSid;

    return this.terminateCall({
      callId,
      callSid,
      reason: PERSISTENT_RINGING_RECORD_TARGET.remediationReason,
      targetTerminalStatus: PERSISTENT_RINGING_RECORD_TARGET.targetTerminalStatus,
      idempotencyKey: `remediate:${callId}:${callSid}`,
      requester: options.requester ?? {
        type: "system",
        userId: null,
        isAdmin: true,
      },
    });
  }
}

export const callTerminationGateway = new CallTerminationGateway();
