import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  CallLifecycleReconciler,
  evaluateLifecycleTransition,
  type CallLifecycleStatus,
  type CallLifecycleStore,
  type StoredVoipCallRecord,
} from "../../../backend/src/services/callLifecycleReconciler";
import {
  isSyntheticOrTestSessionId,
  isValidTwilioCallSid,
  type TwilioHttpClient,
  type TwilioHttpResponse,
} from "../../../backend/src/services/callTerminationAdapters";
import {
  CallTerminationGateway,
  PERSISTENT_RINGING_RECORD_TARGET,
  type GatewayRepository,
  type TerminationAuditEvent,
} from "../../../backend/src/services/callTerminationGateway";

// -----------------------------------------------------------------
// In-Memory Test Harness (mirrors PostgreSQL monotonic constraints)
// -----------------------------------------------------------------

class InMemoryVoipStore implements GatewayRepository, CallLifecycleStore {
  public calls = new Map<string, StoredVoipCallRecord>();
  public participants = new Map<string, Set<string>>();
  public participantStates = new Map<string, string>();
  public auditEvents: TerminationAuditEvent[] = [];
  public failNextWrite = false;

  seedCall(record: StoredVoipCallRecord, participantUserIds: string[] = []): void {
    this.calls.set(record.id, { ...record });
    this.participants.set(record.id, new Set(participantUserIds));
  }

  async findCall(lookup: {
    callId?: string | null;
    callSid?: string | null;
  }): Promise<StoredVoipCallRecord | null> {
    if (lookup.callId && this.calls.has(lookup.callId)) {
      return { ...this.calls.get(lookup.callId)! };
    }
    if (lookup.callSid) {
      for (const row of this.calls.values()) {
        if (row.call_sid === lookup.callSid) return { ...row };
      }
    }
    return null;
  }

  async isCallParticipant(callId: string, userId: string): Promise<boolean> {
    return this.participants.get(callId)?.has(userId) ?? false;
  }

  async findNonTerminalCalls(limit: number): Promise<StoredVoipCallRecord[]> {
    const active = new Set(["pending", "queued", "ringing", "in-progress"]);
    return Array.from(this.calls.values())
      .filter((c) => active.has(c.status))
      .slice(0, limit)
      .map((c) => ({ ...c }));
  }

  async recordAuditEvent(event: TerminationAuditEvent): Promise<void> {
    this.auditEvents.push(event);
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
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error("Simulated PostgreSQL write failure");
    }

    const existing = this.calls.get(params.callId);
    if (!existing) return { updated: false, record: null };

    const terminal = new Set([
      "completed",
      "rejected",
      "canceled",
      "busy",
      "no-answer",
      "failed",
      "expired",
    ]);

    if (params.expectedNonTerminal && terminal.has(existing.status)) {
      return { updated: false, record: null };
    }

    const updated: StoredVoipCallRecord = {
      ...existing,
      status: params.nextStatus,
      // Invariant: ended_at is NEVER cleared once set
      ended_at: existing.ended_at ?? params.endedAt ?? null,
      duration_seconds: params.durationSeconds ?? existing.duration_seconds ?? 0,
      recording_url: params.recordingUrl ?? existing.recording_url ?? null,
      termination_reason: params.terminationReason ?? existing.termination_reason ?? null,
      termination_method: params.terminationMethod ?? existing.termination_method ?? null,
      termination_outcome: params.terminationOutcome ?? existing.termination_outcome ?? null,
      termination_requested_by: params.terminationRequestedBy ?? existing.termination_requested_by ?? null,
      termination_idempotency_key:
        params.terminationIdempotencyKey ?? existing.termination_idempotency_key ?? null,
      is_test_session: params.isTestSession ?? existing.is_test_session ?? false,
      reconciliation_metadata: {
        ...(existing.reconciliation_metadata || {}),
        ...(params.reconciliationMetadata || {}),
      },
      updated_at: new Date().toISOString(),
    };

    this.calls.set(params.callId, updated);
    return { updated: true, record: { ...updated } };
  }

  async syncParticipants(callId: string, status: CallLifecycleStatus): Promise<void> {
    this.participantStates.set(callId, status);
  }
}

const VALID_SID_1 = "CA11111111111111111111111111111111";
const VALID_SID_2 = "CA22222222222222222222222222222222";
const CHILD_SID_1 = "CA33333333333333333333333333333333";
const ADMIN_REQ = { type: "admin" as const, userId: "00000000-0000-0000-0000-000000000001", isAdmin: true };
const USER_INITIATOR = { type: "user" as const, userId: "11111111-1111-1111-1111-111111111111", isAdmin: false };
const USER_PARTICIPANT = { type: "user" as const, userId: "22222222-2222-2222-2222-222222222222", isAdmin: false };
const USER_STRANGER = { type: "user" as const, userId: "99999999-9999-9999-9999-999999999999", isAdmin: false };

function makeCallRecord(overrides: Partial<StoredVoipCallRecord> = {}): StoredVoipCallRecord {
  return {
    id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    call_sid: VALID_SID_1,
    status: "ringing",
    direction: "outbound",
    call_type: "individual",
    region: "USA",
    initiated_by: USER_INITIATOR.userId,
    receiver_id: null,
    answered_by: null,
    duration_seconds: 0,
    started_at: "2026-12-04T00:00:00.000Z",
    created_at: "2026-12-04T00:00:00.000Z",
    updated_at: "2026-12-04T00:00:00.000Z",
    ended_at: null,
    provider: "twilio",
    call_channel: "pstn",
    initiation_mechanism: "admin_outbound_pstn",
    originating_service: "voipService.handleInitiateVoipCall",
    is_test_session: false,
    ...overrides,
  };
}

describe("CallTerminationGateway — Full Platform Acceptance Suite (Tests 1–27)", () => {
  let store: InMemoryVoipStore;
  let reconciler: CallLifecycleReconciler;
  let twilioCalls: Array<{ path: string; method: string; body?: string }>;
  let twilioHandler: (path: string, init?: RequestInit) => Promise<TwilioHttpResponse>;
  let gateway: CallTerminationGateway;

  beforeEach(() => {
    store = new InMemoryVoipStore();
    reconciler = new CallLifecycleReconciler(store);
    twilioCalls = [];
    twilioHandler = async (reqPath, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (reqPath.includes("ParentCallSid=")) {
        return { ok: true, status: 200, data: { calls: [] } };
      }
      if (method === "GET") {
        return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "ringing", duration: "0" } };
      }
      const bodyStr = String(init?.body || "");
      const desired = new URLSearchParams(bodyStr).get("Status") || "completed";
      return { ok: true, status: 200, data: { sid: VALID_SID_1, status: desired } };
    };

    const twilioClient: TwilioHttpClient = async (reqPath, init) => {
      twilioCalls.push({
        path: reqPath,
        method: (init?.method || "GET").toUpperCase(),
        body: init?.body ? String(init.body) : undefined,
      });
      return twilioHandler(reqPath, init);
    };

    gateway = new CallTerminationGateway({
      repository: store,
      reconciler,
      twilioClient,
    });
  });

  // Test 1
  it("1. terminates an outbound PSTN ringing call with Twilio Status=canceled", async () => {
    store.seedCall(makeCallRecord({ status: "ringing", direction: "outbound" }));
    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });

    expect(res.terminated).toBe(true);
    expect(res.outcome).toBe("terminated");
    expect(res.status).toBe("canceled");
    expect(res.adapterUsed).toBe("twilio_pstn");
    const postReq = twilioCalls.find((c) => c.method === "POST");
    expect(postReq?.body).toContain("Status=canceled");
    expect((await store.findCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }))?.ended_at).toBeTruthy();
  });

  // Test 2
  it("2. terminates an outbound PSTN in-progress call with Twilio Status=completed", async () => {
    store.seedCall(makeCallRecord({ status: "in-progress", direction: "outbound" }));
    twilioHandler = async (reqPath, init) => {
      if (reqPath.includes("ParentCallSid=")) return { ok: true, status: 200, data: { calls: [] } };
      if ((init?.method || "GET") === "GET") {
        return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "in-progress", duration: "42" } };
      }
      return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "completed" } };
    };

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(true);
    expect(res.outcome).toBe("terminated");
    expect(res.status).toBe("completed");
    expect(twilioCalls.find((c) => c.method === "POST")?.body).toContain("Status=completed");
    expect((await store.findCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }))?.duration_seconds).toBe(42);
  });

  // Test 3
  it("3. terminates an inbound PSTN ringing call via TwilioPstnTerminationAdapter", async () => {
    store.seedCall(
      makeCallRecord({
        direction: "inbound",
        status: "ringing",
        initiation_mechanism: "inbound_pstn",
        originating_service: "voipService.handleIncomingCallForward",
      }),
    );
    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(true);
    expect(res.initiationMechanism).toBe("inbound_pstn");
    expect(res.status).toBe("canceled");
  });

  // Test 4
  it("4. terminates an inbound PSTN in-progress call cleanly", async () => {
    store.seedCall(makeCallRecord({ direction: "inbound", status: "in-progress", initiation_mechanism: "inbound_pstn" }));
    twilioHandler = async (reqPath, init) => {
      if (reqPath.includes("ParentCallSid=")) return { ok: true, status: 200, data: { calls: [] } };
      if ((init?.method || "GET") === "GET") {
        return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "in-progress", duration: "19" } };
      }
      return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "completed" } };
    };
    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(true);
    expect(res.status).toBe("completed");
  });

  // Test 5
  it("5. routes in-app Twilio WebRTC calls to TwilioWebRtcTerminationAdapter", async () => {
    store.seedCall(
      makeCallRecord({
        call_channel: "webrtc",
        initiation_mechanism: "webrtc_softphone",
        originating_service: "voipService.handleVoiceTwimlDial",
        status: "in-progress",
      }),
    );
    twilioHandler = async (reqPath, init) => {
      if (reqPath.includes("ParentCallSid=")) return { ok: true, status: 200, data: { calls: [] } };
      if ((init?.method || "GET") === "GET") {
        return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "in-progress" } };
      }
      return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "completed" } };
    };

    const res = await gateway.terminateCall({
      callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      requester: USER_INITIATOR,
      clientContext: { source: "useVoiceDevice.hangUp", localDisconnected: true },
    });

    expect(res.terminated).toBe(true);
    expect(res.adapterUsed).toBe("twilio_webrtc");
    expect(res.status).toBe("completed");
  });

  // Test 6
  it("6. cascades termination to active child legs on forwarded/bridged calls", async () => {
    store.seedCall(makeCallRecord({ call_channel: "forwarded", status: "in-progress" }));
    twilioHandler = async (reqPath, init) => {
      if (reqPath.includes("ParentCallSid=")) {
        return { ok: true, status: 200, data: { calls: [{ sid: CHILD_SID_1, status: "in-progress" }] } };
      }
      if ((init?.method || "GET") === "GET") {
        return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "in-progress" } };
      }
      return { ok: true, status: 200, data: { sid: reqPath.includes(CHILD_SID_1) ? CHILD_SID_1 : VALID_SID_1, status: "completed" } };
    };

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(true);
    const postedPaths = twilioCalls.filter((c) => c.method === "POST").map((c) => c.path);
    expect(postedPaths).toContain(`/Calls/${VALID_SID_1}.json`);
    expect(postedPaths).toContain(`/Calls/${CHILD_SID_1}.json`);
  });

  // Test 7
  it("7. terminates IVR-routed / voicemail sessions through CallTerminationGateway", async () => {
    store.seedCall(
      makeCallRecord({
        direction: "inbound",
        call_channel: "ivr",
        initiation_mechanism: "ivr_inbound_case",
        originating_service: "supabase/functions/voice-ivr-case",
        status: "in-progress",
      }),
    );
    twilioHandler = async (reqPath, init) => {
      if (reqPath.includes("ParentCallSid=")) return { ok: true, status: 200, data: { calls: [] } };
      if ((init?.method || "GET") === "GET") return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "in-progress" } };
      return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "completed" } };
    };
    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(true);
    expect(res.initiationMechanism).toBe("ivr_inbound_case");
  });

  // Test 8
  it("8. terminates automated alert / payment-default / marketing calls through CallTerminationGateway", async () => {
    store.seedCall(
      makeCallRecord({
        call_channel: "automated",
        initiation_mechanism: "marketing_outbound",
        originating_service: "marketing.TwilioAdapter",
        status: "ringing",
      }),
    );
    const res = await gateway.terminateCall({
      callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      reason: "marketing_campaign_stop",
      requester: { type: "system", isAdmin: true },
    });
    expect(res.terminated).toBe(true);
    expect(res.initiationMechanism).toBe("marketing_outbound");
    expect(res.status).toBe("canceled");
  });

  // Test 9
  it("9. recognizes already-terminated database records idempotently without calling Twilio", async () => {
    store.seedCall(
      makeCallRecord({
        status: "completed",
        ended_at: "2026-12-04T00:05:00.000Z",
      }),
    );
    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(true);
    expect(res.outcome).toBe("already_terminated");
    expect(res.providerCalled).toBe(false);
    expect(twilioCalls).toHaveLength(0);
  });

  // Test 10
  it("10. reconciles DB when Twilio confirms call already ended (e.g. no-answer)", async () => {
    store.seedCall(makeCallRecord({ status: "ringing" }));
    twilioHandler = async () => ({
      ok: true,
      status: 200,
      data: { sid: VALID_SID_1, status: "no-answer", duration: "0" },
    });

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(true);
    expect(res.outcome).toBe("already_terminated");
    expect(res.status).toBe("no-answer");
    expect(twilioCalls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect((await store.findCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }))?.status).toBe("no-answer");
  });

  // Test 11
  it("11. reconciles DB cleanly when Twilio returns 404 (nonexistent Call SID)", async () => {
    store.seedCall(makeCallRecord({ status: "ringing" }));
    twilioHandler = async () => ({ ok: false, status: 404, data: { message: "Not Found" } });

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(true);
    expect(res.outcome).toBe("not_found");
    expect((await store.findCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }))?.status).toBe("failed");
  });

  // Test 12
  it("12. reports verification_unknown and preserves DB state on provider timeout/outage", async () => {
    store.seedCall(makeCallRecord({ status: "in-progress" }));
    twilioHandler = async () => ({
      ok: false,
      status: 504,
      timedOut: true,
      networkError: "Twilio request timed out",
      data: { message: "Twilio request timed out" },
    });

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(false);
    expect(res.outcome).toBe("verification_unknown");
    expect(res.httpStatus).toBe(503);
    expect(res.databaseUpdated).toBe(false);
    expect((await store.findCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }))?.status).toBe("in-progress");
  });

  // Test 13
  it("13. reports termination_failed when provider refuses hangup while call remains live", async () => {
    store.seedCall(makeCallRecord({ status: "in-progress" }));
    twilioHandler = async (reqPath, init) => {
      if (reqPath.includes("ParentCallSid=")) return { ok: true, status: 200, data: { calls: [] } };
      if ((init?.method || "GET") === "GET") return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "in-progress" } };
      return { ok: false, status: 500, data: { message: "Internal Twilio error" } };
    };

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(false);
    expect(res.outcome).toBe("termination_failed");
    expect(res.databaseUpdated).toBe(false);
    expect((await store.findCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }))?.status).toBe("in-progress");
  });

  // Test 14
  it("14. distinguishes termination_pending when provider accepts request without immediate terminal state", async () => {
    store.seedCall(makeCallRecord({ status: "in-progress" }));
    twilioHandler = async (reqPath, init) => {
      if (reqPath.includes("ParentCallSid=")) return { ok: true, status: 200, data: { calls: [] } };
      if ((init?.method || "GET") === "GET") return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "in-progress" } };
      return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "in-progress" } };
    };

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(false);
    expect(res.outcome).toBe("termination_pending");
    expect(res.httpStatus).toBe(202);
    expect(res.databaseUpdated).toBe(false);
  });

  // Test 15
  it("15. routes Termii records to TermiiVoiceTerminationAdapter without fabricating any external call", async () => {
    store.seedCall(
      makeCallRecord({
        provider: "termii",
        call_sid: "termii_voice_12345",
        initiation_mechanism: "termii_otp_voice",
        status: "ringing",
      }),
    );

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.adapterUsed).toBe("termii_voice");
    expect(res.outcome).toBe("verification_unknown");
    expect(res.providerCalled).toBe(false);
    expect(twilioCalls).toHaveLength(0);
  });

  // Test 16
  it("16. closes simulated sandbox calls (CA_sim_*) via TestSessionTerminationAdapter with zero Twilio calls", async () => {
    store.seedCall(
      makeCallRecord({
        call_sid: "CA_sim_1730000000000",
        provider: "simulated",
        call_channel: "test_session",
        initiation_mechanism: "simulated_test",
        is_test_session: true,
        status: "ringing",
      }),
    );

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(true);
    expect(res.outcome).toBe("not_applicable_test_session");
    expect(res.adapterUsed).toBe("test_session_internal");
    expect(res.providerCalled).toBe(false);
    expect(twilioCalls).toHaveLength(0);
  });

  // Test 17 — DEDICATED PHASE 5 TARGET TEST
  it("17. resolves persistent ringing record f8642e31-4705-4d7f-bd79-82a7f3420684 (CA_inbound_test) internally and NEVER sends it to Twilio", async () => {
    const originalStartedAt = "2026-09-24T09:10:22.381836Z";
    const originalCreatedAt = "2026-09-24T09:10:22.381836Z";
    store.seedCall({
      id: PERSISTENT_RINGING_RECORD_TARGET.id,
      call_sid: PERSISTENT_RINGING_RECORD_TARGET.callSid,
      direction: "inbound",
      region: "USA",
      status: "ringing",
      started_at: originalStartedAt,
      created_at: originalCreatedAt,
      updated_at: "2026-09-24T09:11:16.432020Z",
      ended_at: null,
      duration_seconds: 0,
      call_type: "individual",
      provider: null,
      call_channel: null,
      initiation_mechanism: null,
      originating_service: null,
      is_test_session: false,
    });

    expect(isValidTwilioCallSid("CA_inbound_test")).toBe(false);
    expect(isSyntheticOrTestSessionId("CA_inbound_test")).toBe(true);

    const res = await gateway.remediatePersistentRingingRecord();

    // Proof: ZERO outbound HTTP calls to Twilio or any real provider
    expect(twilioCalls).toHaveLength(0);
    expect(res.providerCalled).toBe(false);
    expect(res.terminated).toBe(true);
    expect(res.outcome).toBe("not_applicable_test_session");
    expect(res.adapterUsed).toBe("test_session_internal");
    expect(res.status).toBe("expired");
    // Provenance is never invented when unrecorded
    expect(res.initiationMechanism).toBe("unknown");
    expect(res.originatingService).toBe("unknown");

    // Verify historical record preserved (not deleted) with original timestamps intact
    const saved = await store.findCall({ callId: PERSISTENT_RINGING_RECORD_TARGET.id });
    expect(saved).not.toBeNull();
    expect(saved?.call_sid).toBe("CA_inbound_test");
    expect(saved?.created_at).toBe(originalCreatedAt);
    expect(saved?.started_at).toBe(originalStartedAt);
    expect(saved?.status).toBe("expired");
    expect(saved?.ended_at).toBeTruthy();
    expect(saved?.termination_reason).toBe("stale_test_call_record_remediation");
    expect(saved?.is_test_session).toBe(true);
    expect(store.auditEvents.some((e) => e.callSid === "CA_inbound_test" && !e.providerCalled)).toBe(true);
  });

  // Test 18
  it("18. records unknown provenance honestly rather than inventing origin when unstored", async () => {
    store.seedCall(
      makeCallRecord({
        provider: null,
        call_channel: null,
        initiation_mechanism: null,
        originating_service: null,
      }),
    );

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.initiationMechanism).toBe("unknown");
    expect(res.originatingService).toBe("unknown");
    expect(res.provider).toBe("twilio"); // inferred solely from valid 34-char Twilio SID format
  });

  // Test 19
  it("19. rejects unauthorized callers with HTTP 403, zero provider calls, and writes security audit event", async () => {
    store.seedCall(makeCallRecord(), [USER_PARTICIPANT.userId]);
    const res = await gateway.terminateCall({
      callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      requester: USER_STRANGER,
    });

    expect(res.terminated).toBe(false);
    expect(res.httpStatus).toBe(403);
    expect(res.providerCalled).toBe(false);
    expect(twilioCalls).toHaveLength(0);
    expect(store.auditEvents[0]?.authorized).toBe(false);
  });

  // Test 20
  it("20. authorizes a verified call participant to terminate their call", async () => {
    store.seedCall(makeCallRecord(), [USER_PARTICIPANT.userId]);
    const res = await gateway.terminateCall({
      callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      requester: USER_PARTICIPANT,
    });
    expect(res.terminated).toBe(true);
    expect(res.httpStatus).toBe(200);
  });

  // Test 21
  it("21. rejects cross-region termination requests from non-admin users", async () => {
    store.seedCall(makeCallRecord({ region: "USA" }), [USER_PARTICIPANT.userId]);
    const res = await gateway.terminateCall({
      callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      claimedRegion: "Nigeria",
      requester: USER_PARTICIPANT,
    });
    expect(res.terminated).toBe(false);
    expect(res.httpStatus).toBe(403);
    expect(twilioCalls).toHaveLength(0);
  });

  // Test 22
  it("22. deduplicates replayed termination requests via idempotencyKey", async () => {
    store.seedCall(makeCallRecord());
    const first = await gateway.terminateCall({
      callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      idempotencyKey: "idem-key-001",
      requester: ADMIN_REQ,
    });
    const callsAfterFirst = twilioCalls.length;
    const second = await gateway.terminateCall({
      callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      idempotencyKey: "idem-key-001",
      requester: ADMIN_REQ,
    });

    expect(first.terminated).toBe(true);
    expect(second.terminated).toBe(true);
    expect(second.replayedFromIdempotency).toBe(true);
    expect(twilioCalls.length).toBe(callsAfterFirst);
  });

  // Test 23
  it("23. serializes concurrent termination requests against the same call safely", async () => {
    store.seedCall(makeCallRecord());
    twilioHandler = async (reqPath, init) => {
      await new Promise((r) => setTimeout(r, 25));
      if (reqPath.includes("ParentCallSid=")) return { ok: true, status: 200, data: { calls: [] } };
      if ((init?.method || "GET") === "GET") return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "ringing" } };
      return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "canceled" } };
    };

    const [r1, r2, r3] = await Promise.all([
      gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ }),
      gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ }),
      gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ }),
    ]);

    expect(r1.terminated).toBe(true);
    expect(r2.terminated).toBe(true);
    expect(r3.terminated).toBe(true);
    expect(twilioCalls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  // Test 24
  it("24. blocks late ringing/in-progress callbacks from resurrecting terminal calls or clearing ended_at", async () => {
    const originalEndedAt = "2026-12-04T00:02:00.000Z";
    store.seedCall(makeCallRecord({ status: "completed", ended_at: originalEndedAt }));

    const lateRinging = await reconciler.reconcile({
      callSid: VALID_SID_1,
      nextStatus: "ringing",
      source: "twilio_status_callback",
    });
    const lateInProgress = await reconciler.reconcile({
      callSid: VALID_SID_1,
      nextStatus: "in-progress",
      source: "provider_status_poll",
    });

    expect(lateRinging.blockedByMonotonicGuard).toBe(true);
    expect(lateInProgress.blockedByMonotonicGuard).toBe(true);

    const saved = await store.findCall({ callSid: VALID_SID_1 });
    expect(saved?.status).toBe("completed");
    expect(saved?.ended_at).toBe(originalEndedAt);
  });

  // Test 25
  it("25. handles duplicate and out-of-order non-terminal callbacks idempotently", async () => {
    store.seedCall(makeCallRecord({ status: "in-progress" }));

    expect(evaluateLifecycleTransition("in-progress", "ringing").allowed).toBe(false);
    expect(evaluateLifecycleTransition("in-progress", "in-progress").duplicate).toBe(true);

    const regression = await reconciler.reconcile({
      callSid: VALID_SID_1,
      nextStatus: "ringing",
      source: "twilio_status_callback",
      callbackSequence: "1",
    });
    expect(regression.blockedByMonotonicGuard).toBe(true);

    const firstComplete = await reconciler.reconcile({
      callSid: VALID_SID_1,
      nextStatus: "completed",
      source: "twilio_status_callback",
      callbackSequence: "2",
    });
    const dupComplete = await reconciler.reconcile({
      callSid: VALID_SID_1,
      nextStatus: "completed",
      source: "twilio_status_callback",
      callbackSequence: "2",
    });
    expect(firstComplete.updated).toBe(true);
    expect(dupComplete.duplicate).toBe(true);
    expect(dupComplete.updated).toBe(false);
  });

  // Test 26
  it("26. explicitly reports termination_failed (HTTP 500) if database persistence fails after provider hangup", async () => {
    store.seedCall(makeCallRecord({ status: "ringing" }));
    store.failNextWrite = true;

    const res = await gateway.terminateCall({ callId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", requester: ADMIN_REQ });
    expect(res.terminated).toBe(false);
    expect(res.outcome).toBe("termination_failed");
    expect(res.httpStatus).toBe(500);
    expect(res.databaseUpdated).toBe(false);
    expect(res.error).toContain("Simulated PostgreSQL write failure");
  });

  // Test 27
  it("27. abandoned-call reconciler preserves live verified calls, closes synthetic/dead records, and leaves unreachable calls untouched + verifies codebase gateway routing", async () => {
    const now = new Date("2026-12-04T12:00:00.000Z");

    // A) Old answered in-progress call (5 hours old) that Twilio confirms is STILL LIVE -> MUST BE KEPT LIVE!
    const liveId = "11111111-0000-0000-0000-000000000001";
    store.seedCall(
      makeCallRecord({
        id: liveId,
        call_sid: VALID_SID_1,
        status: "in-progress",
        updated_at: "2026-12-04T06:00:00.000Z",
      }),
    );

    // B) Recent answered in-progress call (30 mins old) -> MUST NOT even be queried (no short timeout for answered calls!)
    const recentLiveId = "11111111-0000-0000-0000-000000000002";
    store.seedCall(
      makeCallRecord({
        id: recentLiveId,
        call_sid: VALID_SID_2,
        status: "in-progress",
        updated_at: "2026-12-04T11:30:00.000Z",
      }),
    );

    // C) Stale synthetic test ringing call (`CA_inbound_test`) -> MUST BE CLOSED WITHOUT CALLING TWILIO!
    store.seedCall(
      makeCallRecord({
        id: PERSISTENT_RINGING_RECORD_TARGET.id,
        call_sid: "CA_inbound_test",
        status: "ringing",
        updated_at: "2026-09-24T09:11:16.432020Z",
      }),
    );

    // D) Stale ringing call whose provider is temporarily unreachable -> MUST STAY UNTOUCHED (`verification_unknown`)!
    const unreachableId = "11111111-0000-0000-0000-000000000004";
    const unreachableSid = "CA44444444444444444444444444444444";
    store.seedCall(
      makeCallRecord({
        id: unreachableId,
        call_sid: unreachableSid,
        status: "ringing",
        updated_at: "2026-12-04T11:00:00.000Z",
      }),
    );

    twilioHandler = async (reqPath) => {
      if (reqPath.includes("ParentCallSid=")) return { ok: true, status: 200, data: { calls: [] } };
      if (reqPath.includes(VALID_SID_1)) {
        return { ok: true, status: 200, data: { sid: VALID_SID_1, status: "in-progress" } };
      }
      if (reqPath.includes(unreachableSid)) {
        return { ok: false, status: 503, data: { message: "Twilio outage" } };
      }
      return { ok: false, status: 404, data: { message: "Not found" } };
    };

    const summary = await gateway.reconcileAbandonedCalls({ now });

    expect(summary.keptLive).toBe(1);
    expect(summary.closed).toBe(1);
    expect(summary.verificationUnknown).toBe(1);

    // Live call preserved
    expect((await store.findCall({ callId: liveId }))?.status).toBe("in-progress");
    // Recent answered call never queried
    expect(twilioCalls.some((c) => c.path.includes(VALID_SID_2))).toBe(false);
    // Synthetic test call closed internally without contacting Twilio
    expect(twilioCalls.some((c) => c.path.includes("CA_inbound_test"))).toBe(false);
    expect((await store.findCall({ callId: PERSISTENT_RINGING_RECORD_TARGET.id }))?.status).toBe("expired");
    // Unreachable provider call left untouched for retry
    expect((await store.findCall({ callId: unreachableId }))?.status).toBe("ringing");

    // Static architecture invariant check: confirm every termination path delegates to gateway
    const root = process.cwd();
    const edgeEndCall = fs.readFileSync(path.join(root, "supabase/functions/end-voip-call/index.ts"), "utf8");
    expect(edgeEndCall).not.toContain("/Calls/${");
    expect(edgeEndCall).toContain("/api/functions/end-voip-call");

    const voipService = fs.readFileSync(path.join(root, "backend/src/services/voipService.ts"), "utf8");
    expect(voipService).toContain("callTerminationGateway.terminateCall");
    expect(voipService).not.toContain("ended_at = NULL");

    const telephonyHook = fs.readFileSync(path.join(root, "src/hooks/useTelephonyControl.ts"), "utf8");
    expect(telephonyHook).not.toContain("await softphone.hangUp();\n          terminated = true;");

    const marketingAdapter = fs.readFileSync(path.join(root, "backend/src/marketing/twilioAdapter.ts"), "utf8");
    expect(marketingAdapter).toContain("callTerminationGateway.terminateCall");

    for (const rel of [
      "src/hooks/useVoIPCalls.ts",
      "src/hooks/useVoiceDevice.ts",
      "src/lib/telephony/adapters/SoftphoneAdapter.ts",
      "src/lib/telephony/adapters/ServerRestAdapter.ts",
      "src/lib/telephony/adapters/TwiMLAdapter.ts",
    ]) {
      const content = fs.readFileSync(path.join(root, rel), "utf8");
      expect(content).toContain("requestCallTermination");
    }
  });
});
