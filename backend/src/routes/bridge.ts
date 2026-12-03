import { Router, Request, Response, NextFunction } from "express";
import { exec } from "child_process";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import { bridgeManager, BridgeEventPacket } from "../services/bridgeManager";
import { platformHealthService } from "../services/platformHealth";
import { supabaseBackendService } from "../services/supabaseService";
import { requireAdminRole, requirePortalAuth } from "./portal";
import { authenticateCaller } from "../services/fileUploadService";
import {
  auditFunctionOutcome,
  enforceFunctionAccess,
  AccessDenied,
} from "../services/functionAccessPolicy";
import { limitJsonPayload, rateLimit } from "../services/requestGuards";
import type { AuthContext } from "../services/fileUploadService";
import { getDbPool } from "../services/dbPool";
import {
  AUTHORITATIVE_BACKEND_FUNCTIONS,
  dispatchAuthoritativeFinancialFunction,
} from "./functions";

export const bridgeRouter = Router();

function requireBridgeSession(req: Request, res: Response, next: NextFunction): void {
  authenticateCaller(String(req.headers.authorization || ""))
    .then((caller) => {
      const requiresMfa = (caller.roles ?? [caller.role]).some(
        (role) => role === "admin" || role === "owner",
      );
      if (requiresMfa && caller.assuranceLevel !== "aal2") {
        auditFunctionOutcome(
          `bridge:${req.path}`,
          "deny",
          "aal2_required",
          caller.userId,
          String(req.headers["x-correlation-id"] || req.headers["x-request-id"] || crypto.randomUUID()),
        );
        res.status(403).json({ ok: false, error: "AAL2 authentication is required" });
        return;
      }
      (req as any).bridgeCaller = caller;
      const correlationId = String(
        req.headers["x-correlation-id"] || req.headers["x-request-id"] || crypto.randomUUID(),
      );
      req.once("finish", () => {
        auditFunctionOutcome(
          `bridge:${req.path}`,
          "allow",
          `http_${res.statusCode}`,
          caller.userId,
          correlationId,
        );
      });
      next();
    })
    .catch((error: any) => {
      auditFunctionOutcome(
        `bridge:${req.path}`,
        "deny",
        "authentication_failed",
        "unauthenticated",
        String(req.headers["x-correlation-id"] || req.headers["x-request-id"] || crypto.randomUUID()),
      );
      res.status(error?.statusCode === 503 ? 503 : 401).json({
        ok: false,
        error: error?.statusCode === 503 ? "Authentication service unavailable" : "Authentication required",
      });
    });
}

function requireAdminForDiagnostics(req: Request, res: Response, next: NextFunction): void {
  if (!["diagnostics", "status", "get_status", "supabase_health"].includes(req.body?.action)) {
    next();
    return;
  }

  const caller = (req as any).bridgeCaller as AuthContext | undefined;
  if (!caller?.isAdmin) {
    auditFunctionOutcome(
      `bridge:${String(req.body?.action)}`,
      "deny",
      "role_not_authorized",
      caller?.userId || "unauthenticated",
      String(req.headers["x-correlation-id"] || req.headers["x-request-id"] || crypto.randomUUID()),
    );
    res.status(403).json({ ok: false, error: "Administrator authorization required" });
    return;
  }
  next();
}

/**
 * 1. CALL:
 * General-purpose RPC endpoint allowing frontend files to invoke backend
 * actions through staging.rentmaikar.com when direct contact is severed.
 */
bridgeRouter.post(
  "/call",
  rateLimit(60, 60_000),
  limitJsonPayload(1024 * 1024),
  requireBridgeSession,
  requireAdminForDiagnostics,
  async (req: Request, res: Response) => {
  const startTime = Date.now();
  const incomingCorrelationId =
    (req.headers["x-correlation-id"] as string) ||
    req.body?.correlationId ||
    `call-${Date.now().toString(36)}-${crypto.randomUUID()}`;

  const {
    action,
    payload = {},
    correlationId = incomingCorrelationId,
    clientTimestamp,
  } = req.body || {};
  if (
    (action !== undefined && typeof action !== "string") ||
    (correlationId !== undefined &&
      (typeof correlationId !== "string" || correlationId.length > 200))
  ) {
    return res.status(400).json({ ok: false, error: "Invalid bridge request" });
  }

  const channel = req.headers["x-rentmaikar-fallback"] === "staging" ? "staging_fallback" : "direct";

  // Actions allowed to be processed via the fallback bridge when direct link is disconnected
  const BRIDGE_RESILIENT_ACTIONS = new Set([
    "toggle",
    "reconnect",
    "invoke_function",
    "invoke_edge_function",
    "edge_function",
    "list_edge_functions",
    "get_edge_functions",
    "supabase_health",
    "health",
    "check_health",
    "ping",
    "domains",
    "get_domains",
    "status",
    "get_status",
    "diagnostics",
    "email_lifecycle_test",
    "test_email_lifecycle",
    "cpaas_simulate",
    "custom",
    "reconcile",
  ]);

  // Check if direct connection has been disconnected by administrator switch
  // If caller is specifically hitting the fallback bridge or using resilient actions, proceed via fallback bridge
  if (
    !bridgeManager.isDirectConnectionEnabled() &&
    channel === "direct" &&
    !BRIDGE_RESILIENT_ACTIONS.has(action)
  ) {
    return res.status(503).json({
      status: "disconnected",
      success: false,
      error: "DIRECT_LINK_DISCONNECTED",
      message: "Direct communication between front end files and backend has been switched OFF by administrator. Use fallback bridge.",
      direct_connection_enabled: false,
      staging_fallback_url: "https://staging.rentmaikar.com/api",
    });
  }

  try {
    let result: any = null;

    switch (action) {
      case "health":
      case "check_health": {
        const bridge = bridgeManager.getConfig();
        result = {
          service: "rentmaikar-backend-gateway",
          status: "healthy",
          uptime: process.uptime(),
          timestamp: new Date().toISOString(),
          backendUrl: bridge.backendUrl,
          directConnectionEnabled: bridge.enabled,
        };
        break;
      }

      case "domains":
      case "get_domains": {
        const bridge = bridgeManager.getConfig();
        result = {
          frontendDomain: bridge.frontendDomain,
          frontendOrigin: bridge.frontendOrigin,
          backendDomain: bridge.backendDomain,
          backendUrl: bridge.backendUrl,
          incomingMailDomain: "backend.rentmaikar.com",
          outgoingMailDomain: "notify.rentmaikar.com",
        };
        break;
      }

      case "ping": {
        result = {
          pong: true,
          serverTimestamp: new Date().toISOString(),
          clientTimestamp,
        };
        break;
      }

      case "cpaas_simulate": {
        result = {
          success: false,
          simulated: true,
          status: "simulation",
          message: "No external messaging provider transaction was performed",
        };
        break;
      }

      case "diagnostics": {
        const report = await platformHealthService.getLatestReport();
        result = report;
        break;
      }

      case "invoke_function":
      case "invoke_edge_function":
      case "edge_function": {
        const invocationPayload =
          payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
        const rawTargetFunction =
          invocationPayload.functionName ||
          invocationPayload.function ||
          req.body.functionName ||
          "";
        const targetFunction =
          typeof rawTargetFunction === "string" ? rawTargetFunction.trim() : "";
        const functionBody =
          invocationPayload.body !== undefined &&
          typeof invocationPayload.body === "object" &&
          invocationPayload.body !== null
            ? invocationPayload.body
            : invocationPayload.params &&
                typeof invocationPayload.params === "object" &&
                invocationPayload.params !== null
              ? invocationPayload.params
              : invocationPayload;
        const clientAuth = (req.headers["authorization"] || req.headers["Authorization"]) as string | undefined;

        if (!targetFunction) {
          return res.status(400).json({
            status: "error",
            success: false,
            error: "functionName is required for bridge edge function invocation",
            correlationId,
          });
        }

        let functionDecision;
        try {
          functionDecision = await enforceFunctionAccess(
            targetFunction,
            req.headers as Record<string, unknown>,
          );
        } catch (error: any) {
          if (error instanceof AccessDenied) {
            return res.status(error.statusCode).json({
              status: "error",
              success: false,
              error: error.message,
              correlationId,
            });
          }
          return res.status(401).json({
            status: "error",
            success: false,
            error: "Function authorization failed",
            correlationId,
          });
        }

        // Authoritative Cloud Run execution for Email functions:
        // Eliminates 404s from un-deployed Supabase edge functions and ensures direct Resend delivery
        if (targetFunction === "send-outbound-email" || targetFunction === "send-transactional-email") {
          let caller;
          try {
            caller = await authenticateCaller(clientAuth);
          } catch {
            return res.status(401).json({
              status: "error",
              success: false,
              error: "Authentication required for email dispatch",
              correlationId,
            });
          }
          if (!caller.isAdmin) {
            return res.status(403).json({
              status: "error",
              success: false,
              error: "Administrator authorization required for email dispatch",
              correlationId,
            });
          }
          try {
            const { handleSendOutboundEmail } = await import("../services/emailService");
            const emailRes = await handleSendOutboundEmail(functionBody);
            result = {
              success: emailRes.ok,
              status: emailRes.ok ? 200 : 502,
              functionName: targetFunction,
              data: emailRes,
              error: emailRes.error,
              provider: "cloud_run_authoritative",
              latencyMs: 1,
            };
            break;
          } catch (emailErr: any) {
            result = {
              success: false,
              status: 502,
              functionName: targetFunction,
              error: emailErr.message || "Authoritative email dispatch failed",
              provider: "cloud_run_authoritative",
              latencyMs: 1,
            };
            break;
          }
        }

        const financialResult = await dispatchAuthoritativeFinancialFunction({
          functionName: targetFunction,
          method: req.method,
          body: functionBody,
          headers: req.headers as Record<string, any>,
          query: req.query as Record<string, any>,
          rawBody: (req as any).rawBody,
          gatedCaller: functionDecision.caller,
        });
        if (financialResult !== null) {
          const ok = financialResult.status >= 200 && financialResult.status < 400;
          result = {
            success: ok,
            status: financialResult.status,
            functionName: targetFunction,
            data: financialResult.body,
            error: !ok ? financialResult.body?.error || `HTTP ${financialResult.status}` : undefined,
            provider: "cloud_run_authoritative",
            latencyMs: Date.now() - startTime,
          };
          if (!ok) {
            return res.status(financialResult.status).json({
              status: "error",
              success: false,
              action,
              correlationId,
              channel,
              error: result.error,
              data: result,
            });
          }
          break;
        }

        if (AUTHORITATIVE_BACKEND_FUNCTIONS.has(targetFunction)) {
          return res.status(501).json({
            status: "error",
            success: false,
            error: `Authoritative Cloud Run function '${targetFunction}' must be invoked via /api/functions/${targetFunction}`,
            correlationId,
          });
        }

        const edgeResult = await supabaseBackendService.invokeEdgeFunction(targetFunction, functionBody, {
          userToken: clientAuth,
          allowAnonymous: functionDecision.via === "public",
          internalService: functionDecision.via === "service",
          method: "POST",
          headers: {
            "x-invoked-via": "rentmaikar-link-bridge",
            "x-correlation-id": correlationId,
          },
        });

        result = {
          success: edgeResult.ok || edgeResult.status < 400,
          status: edgeResult.status,
          functionName: targetFunction,
          data: edgeResult.data,
          error: edgeResult.error,
          provider: edgeResult.provider,
          latencyMs: edgeResult.latencyMs,
        };
        break;
      }

      case "list_edge_functions":
      case "get_edge_functions": {
        const caller = (req as any).bridgeCaller as AuthContext;
        if (!caller.isAdmin) {
          return res.status(403).json({ ok: false, error: "Administrator authorization required" });
        }
        result = {
          success: true,
          count: supabaseBackendService.getAllFunctions().length,
          functions: supabaseBackendService.getAllFunctions(),
        };
        break;
      }

      case "supabase_health": {
        const health = await supabaseBackendService.checkSupabaseHealth();
        result = health;
        break;
      }

      case "email_lifecycle_test":
      case "test_email_lifecycle": {
        const caller = (req as any).bridgeCaller as AuthContext;
        if (!caller.isAdmin) {
          return res.status(403).json({ ok: false, error: "Administrator authorization required" });
        }
        const { runEmailProductionLifecycleTest } = await import("../services/emailLifecycleTest");
        result = await runEmailProductionLifecycleTest({
          ...(typeof payload === "object" ? payload : {}),
          origin: (req.headers.origin as string) || (req.headers.referer as string) || "https://rentmaikar.com",
        });
        break;
      }

      case "custom":
      default: {
        result = {
          acknowledged: true,
          action: action || "echo",
          echo: payload,
          note: "Processed via RentMaikar Staging Gateway bridge",
        };
        break;
      }
    }

    if (
      (result?.functionName === "send-outbound-email" ||
        result?.functionName === "send-transactional-email") &&
      result?.success === false
    ) {
      return res.status(result.status || 502).json({
        status: "error",
        success: false,
        action,
        correlationId,
        channel,
        data: result,
      });
    }

    const latencyMs = Date.now() - startTime;
    const operationSucceeded =
      result?.success !== false && result?.ok !== false && result?.simulated !== true;

    // Record response telemetry
    bridgeManager.logFrontendResponse({
      correlationId,
      eventType: `call_${action || "custom"}`,
      status: operationSucceeded ? "success" : "error",
      clientTimestamp,
      clientOrigin: (req.headers.origin as string) || (req.headers.referer as string) || "rentmaikar.com",
      clientIp: req.ip,
      communicationChannel: channel,
      latencyMs,
      payload: { action, resultSummary: typeof result === "object" ? Object.keys(result) : "value" },
    });
    res.json({
      status: result?.simulated ? "simulation" : operationSucceeded ? "ok" : "error",
      success: operationSucceeded,
      action,
      correlationId,
      channel,
      processedBy: "staging.rentmaikar.com",
      latencyMs,
      data: result,
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(500).json({
      status: "error",
      success: false,
      correlationId,
      channel,
      error: "Failed to execute backend call",
      processedBy: "staging.rentmaikar.com",
      },
    );
  }
});

/**
 * 2. LISTEN:
 * Real-time Server-Sent Events (SSE) stream allowing frontend files to continuously
 * listen to backend state, heartbeats, and broadcast messages from staging.rentmaikar.com.
 */
bridgeRouter.get("/events", (req: Request, res: Response) => {
  // Set SSE HTTP response headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  const rawOrigin = req.headers.origin as string | undefined;
  const origin = typeof rawOrigin === "string" ? rawOrigin.trim().replace(/\/+$/, "") : undefined;
  if (origin && bridgeManager.isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  } else if (!origin) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.removeHeader("Access-Control-Allow-Credentials");
  } else {
    res.removeHeader("Access-Control-Allow-Origin");
    res.removeHeader("Access-Control-Allow-Credentials");
  }

  res.flushHeaders?.();

  bridgeManager.incrementListeners();
  const config = bridgeManager.getConfig();

  // Send initial connection packet
  const connectPacket: BridgeEventPacket = {
    id: `evt-conn-${Date.now()}`,
    type: "connected",
    timestamp: new Date().toISOString(),
    source: "staging.rentmaikar.com",
    targetDomain: "rentmaikar.com",
    data: {
      message: "Connected to RentMaikar Staging Event Stream",
      backendDomain: config.backendDomain,
      backendUrl: config.backendUrl,
      directConnectionEnabled: config.enabled,
      mode: config.mode,
      activeListeners: bridgeManager.getActiveListenersCount(),
    },
  };

  res.write(`event: connected\ndata: ${JSON.stringify(connectPacket)}\n\n`);

  // Listener for dynamic bridge events emitted by backend services
  const onBridgeEvent = (packet: BridgeEventPacket) => {
    res.write(`event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`);
  };

  bridgeManager.on("bridge_event", onBridgeEvent);

  // Send regular heartbeat every 15 seconds to keep connection alive and verify link
  const heartbeatInterval = setInterval(() => {
    const memory = process.memoryUsage();
    const heartbeatPacket: BridgeEventPacket = {
      id: `hb-${Date.now()}`,
      type: "heartbeat",
      timestamp: new Date().toISOString(),
      source: "staging.rentmaikar.com",
      targetDomain: "rentmaikar.com",
      data: {
        serverTimestamp: new Date().toISOString(),
        uptimeSeconds: Math.floor(process.uptime()),
        memoryRssMb: Math.round(memory.rss / (1024 * 1024)),
        directConnectionActive: bridgeManager.isDirectConnectionEnabled(),
        activeListeners: bridgeManager.getActiveListenersCount(),
        channel: "staging.rentmaikar.com",
      },
    };

    res.write(`event: heartbeat\ndata: ${JSON.stringify(heartbeatPacket)}\n\n`);
  }, 15000);

  // Clean up when client disconnects
  req.on("close", () => {
    clearInterval(heartbeatInterval);
    bridgeManager.off("bridge_event", onBridgeEvent);
    bridgeManager.decrementListeners();
  });
});

/**
 * LISTEN Fallback: Polling endpoint for clients that cannot use SSE.
 */
bridgeRouter.get("/poll", (req: Request, res: Response) => {
  const since = (req.query.since as string) || "";
  const recentEvents = bridgeManager.getRecentEvents(20);
  const filtered = since
    ? recentEvents.filter((evt) => new Date(evt.timestamp).getTime() > new Date(since).getTime())
    : recentEvents;

  res.json({
    status: "ok",
    backendDomain: "staging.rentmaikar.com",
    serverTimestamp: new Date().toISOString(),
    directConnectionEnabled: bridgeManager.isDirectConnectionEnabled(),
    events: filtered,
  });
});

/**
 * 3. RESPOND:
 * Endpoint for frontend files to respond to backend queries, status transitions,
 * loss-of-contact notifications, or telemetry acknowledgments.
 */
bridgeRouter.post("/respond", (req: Request, res: Response) => {
  const {
    correlationId = `resp-${Date.now()}`,
    eventType = "client_acknowledgment",
    status = "ok",
    clientTimestamp,
    latencyMs,
    payload = {},
    error,
  } = req.body || {};

  const channel = req.headers["x-rentmaikar-fallback"] === "staging" ? "staging_fallback" : "direct";

  const record = bridgeManager.logFrontendResponse({
    correlationId,
    eventType,
    status: error ? "error" : status,
    clientTimestamp,
    clientOrigin: (req.headers.origin as string) || (req.headers.referer as string) || "rentmaikar.com",
    clientIp: req.ip,
    communicationChannel: channel,
    latencyMs,
    payload: {
      ...payload,
      error,
    },
  });

  // Broadcast acknowledgment to backend admin telemetry
  bridgeManager.broadcastEvent({
    id: `evt-frontend-ack-${Date.now()}`,
    type: "frontend_response_received",
    timestamp: new Date().toISOString(),
    source: "rentmaikar.com",
    targetDomain: "staging.rentmaikar.com",
    data: record,
  });

  res.json({
    status: "ok",
    acknowledged: true,
    correlationId,
    receivedAt: record.serverTimestamp,
    channel,
    note: "Frontend response successfully logged and acknowledged by staging.rentmaikar.com",
  });
});

/**
 * 4. RECONCILIATION:
 * Authoritative state recovery endpoint when frontend client loses contact
 * after submitting a mutation (payment, rental, KYC, or email dispatch).
 * Queries authoritative backend database by idempotencyKey, correlationId, or recordId.
 */
bridgeRouter.post(
  "/reconcile",
  rateLimit(30, 60_000),
  limitJsonPayload(64 * 1024),
  requireBridgeSession,
  async (req: Request, res: Response) => {
  const caller = (req as any).bridgeCaller as AuthContext;
  if (!caller.isAdmin) {
    return res.status(403).json({ reconciled: false, error: "Administrator authorization required" });
  }
  const { correlationId, idempotencyKey, recordType, recordId } = req.body || {};
  const queryId =
    (req.headers["x-correlation-id"] as string) ||
    correlationId ||
    `recon-${Date.now().toString(36)}-${crypto.randomUUID()}`;

  try {
    const pool = getDbPool();
    let recordFound: any = null;

    if (idempotencyKey && recordType === "payment") {
      const { rows } = await pool.query(
        `SELECT id, status, amount, currency, created_at, transaction_id AS reference, idempotency_key
         FROM public.payments
         WHERE idempotency_key = $1
         LIMIT 1`,
        [String(idempotencyKey)],
      );
      recordFound = rows[0] || null;
    } else if (recordId && recordType === "payment") {
      const { rows } = await pool.query(
        `SELECT id, status, amount, currency, created_at, transaction_id AS reference, idempotency_key
         FROM public.payments
         WHERE id = $1
         LIMIT 1`,
        [String(recordId)],
      );
      recordFound = rows[0] || null;
    } else if (idempotencyKey && recordType === "payout") {
      const { rows } = await pool.query(
        `SELECT id, status, amount, currency, created_at, transfer_reference AS reference, idempotency_key
         FROM public.owner_payouts
         WHERE idempotency_key = $1
         LIMIT 1`,
        [String(idempotencyKey)],
      );
      recordFound = rows[0] || null;
    } else if (recordId && recordType === "payout") {
      const { rows } = await pool.query(
        `SELECT id, status, amount, currency, created_at, transfer_reference AS reference, idempotency_key
         FROM public.owner_payouts
         WHERE id = $1
         LIMIT 1`,
        [String(recordId)],
      );
      recordFound = rows[0] || null;
    } else if (idempotencyKey) {
      const supabase = supabaseBackendService.getClient();
      const { data } = await supabase
        .from("marketing_webhooks")
        .select("id, processing_status, created_at")
        .eq("provider_event_id", idempotencyKey)
        .maybeSingle();
      recordFound = data;
    }

    if (recordFound) {
      return res.status(200).json({
        reconciled: true,
        status: "completed",
        correlationId: queryId,
        data: recordFound,
        },
      );
    }

    return res.status(200).json({
      reconciled: false,
      status: "not_found",
      correlationId: queryId,
      message: "No authoritative completed operation found for given identifier",
    });
  } catch {
    return res.status(500).json({
      reconciled: false,
      status: "failed",
      correlationId: queryId,
      error: "Failed to reconcile state with backend",
    });
  }
});

/**
 * Round-trip fast Ping-Pong Probe
 */
bridgeRouter.post("/ping", (req: Request, res: Response) => {
  const clientSentAt = req.body?.clientSentAt || req.body?.clientTimestamp;
  const serverReceivedAt = Date.now();
  const config = bridgeManager.getConfig();

  res.json({
    status: "ok",
    pong: true,
    serverTimestamp: new Date().toISOString(),
    clientSentAt,
    backendHost: "staging.rentmaikar.com",
    directConnectionEnabled: config.enabled,
    mode: config.mode,
  });
});

/**
 * Get Bridge Health Status
 */
bridgeRouter.get("/health", (req: Request, res: Response) => {
  const config = bridgeManager.getConfig();
  const rawOrigin = req.headers.origin;
  const origin = typeof rawOrigin === "string" ? rawOrigin.trim().replace(/\/+$/, "") : undefined;

  if (origin && bridgeManager.isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }

  res.status(200).json({
    status: "healthy",
    ok: true,
    service: "rentmaikar-backend-bridge",
    frontend_domain: config.frontendDomain,
    backend_domain: config.backendDomain,
    direct_connection_enabled: config.enabled,
    mode: config.mode,
    auto_disconnect_enabled: config.autoDisconnectOnFrontendTraffic,
    active_listeners: bridgeManager.getActiveListenersCount(),
    uptime_seconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

/**
 * Get Bridge Status & Telemetry
 */
bridgeRouter.get("/status", requirePortalAuth, requireAdminRole, (req: Request, res: Response) => {
  const config = bridgeManager.getConfig();
  res.json({
    status: "ok",
    direct_connection_enabled: config.enabled,
    mode: config.mode,
    frontend_domain: config.frontendDomain,
    backend_domain: config.backendDomain,
    backend_url: config.backendUrl,
    allowed_origins: config.allowedOrigins,
    active_listeners: bridgeManager.getActiveListenersCount(),
    last_toggled_at: config.lastToggledAt,
    last_toggled_by: config.lastToggledBy,
    recent_responses_count: bridgeManager.getResponseHistory().length,
  });
});

/**
 * Telemetry endpoint for recent frontend responses
 */
bridgeRouter.get("/telemetry", requirePortalAuth, requireAdminRole, (req: Request, res: Response) => {
  res.json({
    status: "ok",
    activeListeners: bridgeManager.getActiveListenersCount(),
    recentEvents: bridgeManager.getRecentEvents(15),
    responseHistory: bridgeManager.getResponseHistory(25),
  });
});

/**
 * Broadcast event from backend to all listening frontend files
 */
bridgeRouter.post("/broadcast", requirePortalAuth, requireAdminRole, (req: Request, res: Response) => {
  const { type = "backend_notice", message, data = {} } = req.body || {};

  const packet: BridgeEventPacket = {
    id: `bc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    type,
    timestamp: new Date().toISOString(),
    source: "staging.rentmaikar.com",
    targetDomain: "rentmaikar.com",
    data: {
      message: message || "Notice from staging.rentmaikar.com backend",
      ...data,
    },
  };

  bridgeManager.broadcastEvent(packet);

  res.json({
    status: "ok",
    broadcast: packet,
    listenersCount: bridgeManager.getActiveListenersCount(),
  });
});

/**
 * 4. DIRECT CONNECTION TOGGLE SWITCH:
 * Allows the Admin Dashboard to connect or disconnect the front end files
 * from the backend files.
 */
bridgeRouter.post("/toggle", requirePortalAuth, requireAdminRole, (req: Request, res: Response) => {
  const { enabled, reason, toggledBy, mode } = req.body || {};
  if (typeof enabled !== "boolean") {
    res.status(400).json({ error: "Field 'enabled' (boolean) is required" });
    return;
  }

  const operator = toggledBy || "Admin Dashboard Switch";
  const disconnectReason =
    reason ||
    (enabled
      ? "Reconnected direct frontend-to-backend communication"
      : "Front end files disconnected from backend files via Admin Dashboard switch");

  const updated = bridgeManager.setConnectionState(
    enabled,
    operator,
    disconnectReason,
    mode || (enabled ? "active" : "disabled")
  );

  // Broadcast toggle event to any connected listeners
  bridgeManager.broadcastEvent({
    id: `evt-toggle-${Date.now()}`,
    type: "connection_switch_toggled",
    timestamp: new Date().toISOString(),
    source: "staging.rentmaikar.com",
    targetDomain: "rentmaikar.com",
    data: {
      directConnectionEnabled: updated.enabled,
      mode: updated.mode,
      toggledBy: updated.lastToggledBy,
      reason: disconnectReason,
    },
  });

  res.json({
    status: "ok",
    message: `Frontend-to-backend direct connection is now ${enabled ? "CONNECTED" : "DISCONNECTED"}`,
    direct_connection_enabled: updated.enabled,
    mode: updated.mode,
    last_toggled_at: updated.lastToggledAt,
    last_toggled_by: updated.lastToggledBy,
  });
});

/**
 * 5. REGENERATE FRONTEND DOWNLOADABLE ZIP FILES:
 * Executes scripts/package-frontend-zip.py to regenerate all frontend archives
 * on demand.
 */
bridgeRouter.post("/package-frontend", requirePortalAuth, requireAdminRole, (req: Request, res: Response) => {
  const scriptPath = path.resolve(process.cwd(), "..", "scripts", "package-frontend-zip.py");
  const localScriptPath = path.resolve(process.cwd(), "scripts", "package-frontend-zip.py");
  const pathToRun = fs.existsSync(scriptPath) ? scriptPath : localScriptPath;

  exec(`python3 "${pathToRun}"`, (error, stdout, stderr) => {
    if (error) {
      console.error("[BridgeRouter] Package script error:", error, stderr);
      res.status(500).json({
        status: "error",
        error: error.message,
        details: stderr,
      });
      return;
    }

    res.json({
      status: "ok",
      message: "Downloadable frontend zip files successfully regenerated",
      packages: {
        source: "/downloads/rentmaikar-frontend.zip",
        productionBuild: "/downloads/rentmaikar-frontend-production-build.zip",
        complete: "/downloads/rentmaikar-frontend-complete.zip",
      },
      output: stdout.trim(),
      timestamp: new Date().toISOString(),
    });
  });
});

/**
 * 6. AUTO-DISCONNECT SWITCH ON FRONTEND TRAFFIC:
 * Enables the switch to disconnect the frontend files from the backend files
 * immediately when calls are detected from the rentmaikar.com frontend,
 * making the fallback bridge active.
 */
bridgeRouter.get("/auto-disconnect", requirePortalAuth, requireAdminRole, (req: Request, res: Response) => {
  const config = bridgeManager.getConfig();
  res.json({
    status: "ok",
    auto_disconnect_enabled: config.autoDisconnectOnFrontendTraffic,
    trigger_count: config.autoDisconnectTriggerCount,
    last_trigger: config.lastAutoDisconnectTrigger,
    direct_connection_enabled: config.enabled,
    bridge_active: !config.enabled,
    backend_domain: config.backendDomain,
    frontend_domain: config.frontendDomain,
  });
});

bridgeRouter.post("/auto-disconnect", requirePortalAuth, requireAdminRole, (req: Request, res: Response) => {
  const { enabled, toggledBy } = req.body || {};
  if (typeof enabled !== "boolean") {
    const config = bridgeManager.getConfig();
    return res.json({
      status: "ok",
      auto_disconnect_enabled: config.autoDisconnectOnFrontendTraffic,
      trigger_count: config.autoDisconnectTriggerCount,
      last_trigger: config.lastAutoDisconnectTrigger,
      direct_connection_enabled: config.enabled,
      bridge_active: !config.enabled,
    });
  }

  const updated = bridgeManager.setAutoDisconnectOnFrontendTraffic(
    enabled,
    toggledBy || "Admin Dashboard Switch"
  );

  res.json({
    status: "ok",
    message: `Auto-disconnect on rentmaikar.com frontend calls is now ${enabled ? "ARMED/ENABLED" : "DISARMED/DISABLED"}`,
    auto_disconnect_enabled: updated.autoDisconnectOnFrontendTraffic,
    trigger_count: updated.autoDisconnectTriggerCount,
    last_trigger: updated.lastAutoDisconnectTrigger,
    direct_connection_enabled: updated.enabled,
    bridge_active: !updated.enabled,
  });
});

/**
 * 7. SIMULATE FRONTEND CALL FROM rentmaikar.com:
 * Allows administrators to trigger the auto-disconnect immediately to verify
 * that calls from rentmaikar.com sever direct contact and activate the bridge.
 */
bridgeRouter.post("/simulate-frontend-call", requirePortalAuth, requireAdminRole, (req: Request, res: Response) => {
  const {
    origin = "https://rentmaikar.com",
    path = "/api/vehicles",
    method = "GET",
  } = req.body || {};

  const triggerResult = bridgeManager.triggerAutoDisconnectOnFrontendCall({
    origin,
    referer: `${origin}/`,
    path,
    method,
    ip: (req.headers["x-forwarded-for"] as string) || req.ip || "127.0.0.1",
    userAgent: (req.headers["user-agent"] as string) || "Mozilla/5.0 (Simulated rentmaikar.com Front End)",
  });

  res.json({
    status: "ok",
    simulated: true,
    action: "DISCONNECTED_FRONTEND_FILES",
    bridge_active: triggerResult.bridgeActive,
    direct_connection_enabled: false,
    trigger_count: triggerResult.triggerCount,
    origin,
    path,
    method,
    message: triggerResult.message,
    fallback_url: "https://staging.rentmaikar.com/api/bridge/call",
  });
});
