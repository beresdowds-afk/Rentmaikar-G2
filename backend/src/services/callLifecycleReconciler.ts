/**
 * Central Call Lifecycle & Callback Reconciliation Service for Rentmaikar.
 *
 * Enforces the protected monotonic call state machine across all termination
 * requests, provider status callbacks, IVR completions, and abandoned-call
 * reconciliation sweeps.
 *
 * State-machine invariants:
 * 1. Terminal states are strictly monotonic and can never transition back to
 *    non-terminal states (`pending`, `queued`, `ringing`, `in-progress`).
 * 2. Late, duplicate, or out-of-order callbacks are handled idempotently.
 * 3. `ended_at` is NEVER cleared once set.
 * 4. Every database persistence failure is explicitly reported (never silently
 *    masked as a confirmed termination).
 */

import { getDbPool } from "./dbPool";

export type CallLifecycleStatus =
  | "pending"
  | "queued"
  | "ringing"
  | "in-progress"
  | "completed"
  | "rejected"
  | "canceled"
  | "busy"
  | "no-answer"
  | "failed"
  | "expired";

export type NonTerminalCallStatus = "pending" | "queued" | "ringing" | "in-progress";

export type TerminalCallStatus =
  | "completed"
  | "rejected"
  | "canceled"
  | "busy"
  | "no-answer"
  | "failed"
  | "expired";

export const TERMINAL_CALL_STATUSES: ReadonlySet<CallLifecycleStatus> = new Set<CallLifecycleStatus>([
  "completed",
  "rejected",
  "canceled",
  "busy",
  "no-answer",
  "failed",
  "expired",
]);

export const NON_TERMINAL_CALL_STATUSES: ReadonlySet<CallLifecycleStatus> =
  new Set<CallLifecycleStatus>(["pending", "queued", "ringing", "in-progress"]);

export const STATUS_PROGRESSION_RANK: Readonly<Record<NonTerminalCallStatus, number>> = {
  pending: 0,
  queued: 1,
  ringing: 2,
  "in-progress": 3,
};

export function normalizeCallLifecycleStatus(raw?: string | null): CallLifecycleStatus | null {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return null;
  switch (s) {
    case "pending":
    case "initiated":
      return "pending";
    case "queued":
      return "queued";
    case "ringing":
      return "ringing";
    case "in-progress":
    case "answered":
    case "connected":
      return "in-progress";
    case "completed":
      return "completed";
    case "rejected":
    case "declined":
      return "rejected";
    case "canceled":
    case "cancelled":
      return "canceled";
    case "busy":
      return "busy";
    case "no-answer":
    case "no_answer":
    case "unanswered":
      return "no-answer";
    case "failed":
      return "failed";
    case "expired":
    case "abandoned":
    case "timed_out":
      return "expired";
    default:
      return null;
  }
}

export function isTerminalLifecycleStatus(status?: string | null): boolean {
  const norm = normalizeCallLifecycleStatus(status);
  return norm !== null && TERMINAL_CALL_STATUSES.has(norm);
}

export function isNonTerminalLifecycleStatus(status?: string | null): boolean {
  const norm = normalizeCallLifecycleStatus(status);
  return norm !== null && NON_TERMINAL_CALL_STATUSES.has(norm);
}

export interface TransitionDecision {
  allowed: boolean;
  duplicate: boolean;
  rejectedReason?: string;
  effectiveStatus: CallLifecycleStatus;
}

/**
 * Pure monotonic state-machine guard.
 *
 * Rules:
 * - Same status -> idempotent no-op (`allowed: false, duplicate: true`).
 * - Current status is terminal -> NEVER transitions back to non-terminal or
 *   another terminal status (`allowed: false`, monotonic protection).
 * - Non-terminal -> non-terminal: only allows forward progression
 *   (`pending` -> `queued` -> `ringing` -> `in-progress`), rejecting out-of-order
 *   regressions (e.g., `in-progress` -> `ringing`).
 * - Non-terminal -> terminal: always allowed.
 */
export function evaluateLifecycleTransition(
  currentRaw: string | null | undefined,
  nextRaw: string | null | undefined,
): TransitionDecision {
  const current = normalizeCallLifecycleStatus(currentRaw) ?? "pending";
  const next = normalizeCallLifecycleStatus(nextRaw);

  if (!next) {
    return {
      allowed: false,
      duplicate: false,
      rejectedReason: `unrecognized_status:${String(nextRaw ?? "")}`,
      effectiveStatus: current,
    };
  }

  if (current === next) {
    return {
      allowed: false,
      duplicate: true,
      effectiveStatus: current,
    };
  }

  if (TERMINAL_CALL_STATUSES.has(current)) {
    return {
      allowed: false,
      duplicate: false,
      rejectedReason: TERMINAL_CALL_STATUSES.has(next)
        ? `already_terminal:${current}->${next}`
        : `terminal_resurrection_blocked:${current}->${next}`,
      effectiveStatus: current,
    };
  }

  if (TERMINAL_CALL_STATUSES.has(next)) {
    return {
      allowed: true,
      duplicate: false,
      effectiveStatus: next,
    };
  }

  // Both current and next are non-terminal: allow strictly forward progression.
  const currentRank = STATUS_PROGRESSION_RANK[current as NonTerminalCallStatus];
  const nextRank = STATUS_PROGRESSION_RANK[next as NonTerminalCallStatus];

  if (nextRank < currentRank) {
    return {
      allowed: false,
      duplicate: false,
      rejectedReason: `out_of_order_regression_blocked:${current}->${next}`,
      effectiveStatus: current,
    };
  }

  return {
    allowed: true,
    duplicate: false,
    effectiveStatus: next,
  };
}

export interface StoredVoipCallRecord {
  id: string;
  call_sid: string | null;
  status: string;
  direction: string;
  call_type?: string | null;
  region: string;
  initiated_by?: string | null;
  receiver_id?: string | null;
  answered_by?: string | null;
  duration_seconds?: number | null;
  started_at?: string | null;
  ended_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  recording_url?: string | null;
  // Provenance & termination audit columns (nullable for backward compatibility)
  provider?: string | null;
  call_channel?: string | null;
  initiation_mechanism?: string | null;
  originating_service?: string | null;
  parent_call_sid?: string | null;
  termination_reason?: string | null;
  termination_method?: string | null;
  termination_outcome?: string | null;
  termination_requested_by?: string | null;
  termination_requested_at?: string | null;
  termination_confirmed_at?: string | null;
  termination_idempotency_key?: string | null;
  is_test_session?: boolean | null;
  reconciliation_metadata?: Record<string, unknown> | null;
}

export interface LifecycleReconciliationInput {
  callId?: string;
  callSid?: string;
  nextStatus: string;
  source:
    | "gateway_termination"
    | "twilio_status_callback"
    | "provider_status_poll"
    | "twiml_hangup"
    | "ivr_completion"
    | "abandoned_reconciler"
    | "targeted_remediation";
  durationSeconds?: number | null;
  recordingUrl?: string | null;
  endedAt?: string | null;
  terminationReason?: string | null;
  terminationMethod?: string | null;
  terminationOutcome?: string | null;
  terminationRequestedBy?: string | null;
  terminationIdempotencyKey?: string | null;
  isTestSession?: boolean | null;
  callbackSequence?: string | null;
  metadata?: Record<string, unknown>;
}

export interface LifecycleReconciliationResult {
  ok: boolean;
  found: boolean;
  updated: boolean;
  duplicate: boolean;
  blockedByMonotonicGuard: boolean;
  blockedReason?: string;
  callId?: string;
  callSid?: string | null;
  previousStatus?: string;
  effectiveStatus?: CallLifecycleStatus;
  endedAt?: string | null;
  error?: string;
}

export interface CallLifecycleStore {
  findCall(lookup: { callId?: string; callSid?: string }): Promise<StoredVoipCallRecord | null>;
  applyLifecycleUpdate(params: {
    callId: string;
    expectedNonTerminal: boolean;
    nextStatus: CallLifecycleStatus;
    durationSeconds?: number | null;
    recordingUrl?: string | null;
    endedAt?: string | null;
    terminationReason?: string | null;
    terminationMethod?: string | null;
    terminationOutcome?: string | null;
    terminationRequestedBy?: string | null;
    terminationIdempotencyKey?: string | null;
    isTestSession?: boolean | null;
    reconciliationMetadata?: Record<string, unknown> | null;
  }): Promise<{ updated: boolean; record: StoredVoipCallRecord | null }>;
  syncParticipants(callId: string, status: CallLifecycleStatus, endedAt?: string | null): Promise<void>;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value?: string | null): boolean {
  return Boolean(value && UUID_REGEX.test(value.trim()));
}

/**
 * Default PostgreSQL store backed by `getDbPool()`.
 * Gracefully degrades if optional gateway columns have not yet been migrated.
 */
export class PgCallLifecycleStore implements CallLifecycleStore {
  async findCall(lookup: { callId?: string; callSid?: string }): Promise<StoredVoipCallRecord | null> {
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

  async applyLifecycleUpdate(params: {
    callId: string;
    expectedNonTerminal: boolean;
    nextStatus: CallLifecycleStatus;
    durationSeconds?: number | null;
    recordingUrl?: string | null;
    endedAt?: string | null;
    terminationReason?: string | null;
    terminationMethod?: string | null;
    terminationOutcome?: string | null;
    terminationRequestedBy?: string | null;
    terminationIdempotencyKey?: string | null;
    isTestSession?: boolean | null;
    reconciliationMetadata?: Record<string, unknown> | null;
  }): Promise<{ updated: boolean; record: StoredVoipCallRecord | null }> {
    const pool = getDbPool();
    if (!pool) {
      throw new Error("Database pool unavailable");
    }

    const isTerminal = TERMINAL_CALL_STATUSES.has(params.nextStatus);
    const effectiveEndedAt = isTerminal ? params.endedAt || new Date().toISOString() : null;
    const terminalClause = params.expectedNonTerminal
      ? `AND status NOT IN ('completed', 'rejected', 'canceled', 'busy', 'no-answer', 'failed', 'expired')`
      : "";

    // Try extended update with provenance/audit columns first.
    // Note: `ended_at = COALESCE(ended_at, $3)` guarantees `ended_at` is NEVER cleared once set.
    try {
      const result = await pool.query(
        `UPDATE public.voip_calls
            SET status = $2,
                ended_at = COALESCE(ended_at, $3::timestamptz),
                duration_seconds = COALESCE($4::integer, duration_seconds),
                recording_url = COALESCE($5::text, recording_url),
                termination_reason = COALESCE($6::text, termination_reason),
                termination_method = COALESCE($7::text, termination_method),
                termination_outcome = COALESCE($8::text, termination_outcome),
                termination_requested_by = COALESCE($9::text, termination_requested_by),
                termination_confirmed_at = CASE
                  WHEN $10::boolean THEN COALESCE(termination_confirmed_at, NOW())
                  ELSE termination_confirmed_at
                END,
                termination_idempotency_key = COALESCE($11::text, termination_idempotency_key),
                is_test_session = COALESCE($12::boolean, is_test_session),
                reconciliation_metadata = COALESCE(reconciliation_metadata, '{}'::jsonb) || COALESCE($13::jsonb, '{}'::jsonb),
                updated_at = NOW()
          WHERE id = $1::uuid
            ${terminalClause}
          RETURNING *`,
        [
          params.callId,
          params.nextStatus,
          effectiveEndedAt,
          params.durationSeconds ?? null,
          params.recordingUrl ?? null,
          params.terminationReason ?? null,
          params.terminationMethod ?? null,
          params.terminationOutcome ?? null,
          params.terminationRequestedBy ?? null,
          isTerminal,
          params.terminationIdempotencyKey ?? null,
          params.isTestSession ?? null,
          params.reconciliationMetadata ? JSON.stringify(params.reconciliationMetadata) : null,
        ],
      );

      const updatedRow = (result.rows?.[0] as StoredVoipCallRecord | undefined) ?? null;
      return { updated: Boolean(updatedRow), record: updatedRow };
    } catch (err: any) {
      // Fallback for pre-migration schemas that do not yet have extended audit columns
      // or where the status CHECK constraint does not yet include 'expired'/'rejected'/'queued'.
      const msg = String(err?.message || "");
      const isMissingCol = err?.code === "42703" || msg.includes("column") && msg.includes("does not exist");
      const isCheckViolation = err?.code === "23514" || msg.includes("voip_calls_status_check");

      if (!isMissingCol && !isCheckViolation) {
        throw err;
      }

      const fallbackStatus: CallLifecycleStatus = isCheckViolation
        ? params.nextStatus === "expired" || params.nextStatus === "rejected"
          ? "canceled"
          : params.nextStatus === "queued"
          ? "pending"
          : params.nextStatus
        : params.nextStatus;

      const fallbackResult = await pool.query(
        `UPDATE public.voip_calls
            SET status = $2,
                ended_at = COALESCE(ended_at, $3::timestamptz),
                duration_seconds = COALESCE($4::integer, duration_seconds),
                recording_url = COALESCE($5::text, recording_url),
                updated_at = NOW()
          WHERE id = $1::uuid
            ${terminalClause}
          RETURNING *`,
        [
          params.callId,
          fallbackStatus,
          effectiveEndedAt,
          params.durationSeconds ?? null,
          params.recordingUrl ?? null,
        ],
      );

      const updatedRow = (fallbackResult.rows?.[0] as StoredVoipCallRecord | undefined) ?? null;
      return { updated: Boolean(updatedRow), record: updatedRow };
    }
  }

  async syncParticipants(
    callId: string,
    status: CallLifecycleStatus,
    endedAt?: string | null,
  ): Promise<void> {
    const pool = getDbPool();
    if (!pool) return;

    const participantStatus =
      status === "in-progress"
        ? "connected"
        : status === "ringing"
        ? "ringing"
        : status === "failed"
        ? "failed"
        : TERMINAL_CALL_STATUSES.has(status)
        ? "disconnected"
        : null;

    if (!participantStatus) return;

    const isTerminal = TERMINAL_CALL_STATUSES.has(status);
    try {
      if (isTerminal) {
        await pool.query(
          `UPDATE public.voip_call_participants
              SET status = $2,
                  left_at = COALESCE(left_at, $3::timestamptz)
            WHERE call_id = $1::uuid
              AND status NOT IN ('disconnected', 'failed')`,
          [callId, participantStatus, endedAt || new Date().toISOString()],
        );
      } else {
        await pool.query(
          `UPDATE public.voip_call_participants
              SET status = $2,
                  joined_at = CASE WHEN $2 = 'connected' THEN COALESCE(joined_at, NOW()) ELSE joined_at END
            WHERE call_id = $1::uuid
              AND status NOT IN ('disconnected', 'failed')`,
          [callId, participantStatus],
        );
      }
    } catch (err: any) {
      console.warn("[CallLifecycleReconciler] Participant sync warning:", err?.message || err);
    }
  }
}

/**
 * Central Call Lifecycle Reconciler.
 *
 * Every provider status callback, termination confirmation, TwiML `<Hangup/>`
 * completion, and abandoned-call sweep MUST funnel through this service.
 */
export class CallLifecycleReconciler {
  private readonly store: CallLifecycleStore;
  private readonly processedCallbacks = new Map<string, number>();
  private readonly callbackTtlMs = 15 * 60 * 1000;

  constructor(store: CallLifecycleStore = new PgCallLifecycleStore()) {
    this.store = store;
  }

  private pruneCallbackCache(now: number): void {
    if (this.processedCallbacks.size < 500) return;
    for (const [key, ts] of this.processedCallbacks.entries()) {
      if (now - ts > this.callbackTtlMs) {
        this.processedCallbacks.delete(key);
      }
    }
  }

  async reconcile(input: LifecycleReconciliationInput): Promise<LifecycleReconciliationResult> {
    const normalizedNext = normalizeCallLifecycleStatus(input.nextStatus);
    if (!normalizedNext) {
      return {
        ok: false,
        found: false,
        updated: false,
        duplicate: false,
        blockedByMonotonicGuard: false,
        error: `Unsupported call lifecycle status: ${input.nextStatus}`,
      };
    }

    // Deduplicate identical callbacks (same call + status + sequence) within TTL window.
    if (input.callbackSequence && (input.callSid || input.callId)) {
      const now = Date.now();
      this.pruneCallbackCache(now);
      const dedupeKey = `${input.callId || input.callSid}:${normalizedNext}:${input.callbackSequence}`;
      if (this.processedCallbacks.has(dedupeKey)) {
        return {
          ok: true,
          found: true,
          updated: false,
          duplicate: true,
          blockedByMonotonicGuard: false,
          callId: input.callId,
          callSid: input.callSid ?? null,
          effectiveStatus: normalizedNext,
        };
      }
    }

    let existing: StoredVoipCallRecord | null = null;
    try {
      existing = await this.store.findCall({
        callId: input.callId,
        callSid: input.callSid,
      });
    } catch (err: any) {
      return {
        ok: false,
        found: false,
        updated: false,
        duplicate: false,
        blockedByMonotonicGuard: false,
        callId: input.callId,
        callSid: input.callSid ?? null,
        error: err?.message || "Failed to load call record for reconciliation",
      };
    }

    if (!existing) {
      return {
        ok: true,
        found: false,
        updated: false,
        duplicate: false,
        blockedByMonotonicGuard: false,
        callId: input.callId,
        callSid: input.callSid ?? null,
      };
    }

    const decision = evaluateLifecycleTransition(existing.status, normalizedNext);

    if (!decision.allowed) {
      // Allow recording URL or duration enrichment on an already-terminal call WITHOUT altering status or clearing ended_at.
      if (
        isTerminalLifecycleStatus(existing.status) &&
        ((input.recordingUrl && !existing.recording_url) ||
          (typeof input.durationSeconds === "number" &&
            input.durationSeconds > 0 &&
            (!existing.duration_seconds || existing.duration_seconds === 0)))
      ) {
        try {
          await this.store.applyLifecycleUpdate({
            callId: existing.id,
            expectedNonTerminal: false,
            nextStatus: decision.effectiveStatus,
            durationSeconds: input.durationSeconds ?? null,
            recordingUrl: input.recordingUrl ?? null,
            endedAt: existing.ended_at ?? new Date().toISOString(),
            reconciliationMetadata: {
              last_enrichment_source: input.source,
              last_enrichment_at: new Date().toISOString(),
              ...(input.metadata || {}),
            },
          });
        } catch (err: any) {
          return {
            ok: false,
            found: true,
            updated: false,
            duplicate: decision.duplicate,
            blockedByMonotonicGuard: !decision.duplicate,
            blockedReason: decision.rejectedReason,
            callId: existing.id,
            callSid: existing.call_sid,
            previousStatus: existing.status,
            effectiveStatus: decision.effectiveStatus,
            endedAt: existing.ended_at ?? null,
            error: err?.message || "Failed to enrich terminal call record",
          };
        }
      }

      return {
        ok: true,
        found: true,
        updated: false,
        duplicate: decision.duplicate,
        blockedByMonotonicGuard: !decision.duplicate,
        blockedReason: decision.rejectedReason,
        callId: existing.id,
        callSid: existing.call_sid,
        previousStatus: existing.status,
        effectiveStatus: decision.effectiveStatus,
        endedAt: existing.ended_at ?? null,
      };
    }

    const isTerminal = TERMINAL_CALL_STATUSES.has(decision.effectiveStatus);
    const endedAt = isTerminal ? existing.ended_at || input.endedAt || new Date().toISOString() : null;

    try {
      const writeResult = await this.store.applyLifecycleUpdate({
        callId: existing.id,
        expectedNonTerminal: true,
        nextStatus: decision.effectiveStatus,
        durationSeconds: input.durationSeconds ?? null,
        recordingUrl: input.recordingUrl ?? null,
        endedAt,
        terminationReason: input.terminationReason ?? null,
        terminationMethod: input.terminationMethod ?? null,
        terminationOutcome: input.terminationOutcome ?? null,
        terminationRequestedBy: input.terminationRequestedBy ?? null,
        terminationIdempotencyKey: input.terminationIdempotencyKey ?? null,
        isTestSession: input.isTestSession ?? null,
        reconciliationMetadata: {
          last_reconciled_source: input.source,
          last_reconciled_at: new Date().toISOString(),
          previous_status: existing.status,
          ...(input.metadata || {}),
        },
      });

      if (!writeResult.updated) {
        // Concurrent transition won the race — re-read authoritative state.
        const latest = await this.store.findCall({ callId: existing.id });
        const latestStatus = normalizeCallLifecycleStatus(latest?.status) ?? decision.effectiveStatus;
        return {
          ok: true,
          found: true,
          updated: false,
          duplicate: latestStatus === decision.effectiveStatus,
          blockedByMonotonicGuard: isTerminalLifecycleStatus(latest?.status) && !isTerminal,
          blockedReason: "concurrent_transition_preserved",
          callId: existing.id,
          callSid: existing.call_sid,
          previousStatus: existing.status,
          effectiveStatus: latestStatus,
          endedAt: latest?.ended_at ?? endedAt,
        };
      }

      if (input.callbackSequence && (input.callSid || input.callId)) {
        const dedupeKey = `${input.callId || input.callSid}:${decision.effectiveStatus}:${input.callbackSequence}`;
        this.processedCallbacks.set(dedupeKey, Date.now());
      }

      await this.store.syncParticipants(existing.id, decision.effectiveStatus, endedAt);

      return {
        ok: true,
        found: true,
        updated: true,
        duplicate: false,
        blockedByMonotonicGuard: false,
        callId: existing.id,
        callSid: existing.call_sid,
        previousStatus: existing.status,
        effectiveStatus:
          normalizeCallLifecycleStatus(writeResult.record?.status) ?? decision.effectiveStatus,
        endedAt: writeResult.record?.ended_at ?? endedAt,
      };
    } catch (err: any) {
      return {
        ok: false,
        found: true,
        updated: false,
        duplicate: false,
        blockedByMonotonicGuard: false,
        callId: existing.id,
        callSid: existing.call_sid,
        previousStatus: existing.status,
        effectiveStatus: normalizeCallLifecycleStatus(existing.status) ?? "pending",
        endedAt: existing.ended_at ?? null,
        error: err?.message || "Failed to persist reconciled call lifecycle status",
      };
    }
  }
}

export const callLifecycleReconciler = new CallLifecycleReconciler();
