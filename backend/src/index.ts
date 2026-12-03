import express, { Request, Response, NextFunction } from "express";
import http from "http";
import path from "path";
import fs from "fs";
import helmet from "helmet";
import morgan from "morgan";
import dotenv from "dotenv";
import { healthRouter } from "./routes/health";
import { cpaasRouter } from "./routes/cpaas";
import { functionsRouter } from "./routes/functions";
import { webhooksRouter } from "./routes/webhooks";
import { portalApiRouter } from "./routes/portal";
import { bridgeRouter } from "./routes/bridge";
import { marketingRouter } from "./routes/marketing";
import { regionalDocumentsRouter } from "./routes/regionalDocuments";
import { renderPortalHtml } from "./portal/portalHtml";
import { bridgeManager } from "./services/bridgeManager";
import { rateLimit } from "./services/requestGuards";
import { platformHealthService } from "./services/platformHealth";
import { generateServerSitemap } from "./services/sitemapGenerator";
import {
  verifyResendWebhookSignature,
  verifyStandardWebhookSignature,
} from "./services/resendReceivingService";
import {
  handleAuthEmailHook,
  handleResendWebhookEvent,
  closeEmailDatabasePool,
} from "./services/emailService";
import { portalAuthService } from "./services/portalAuth";
import { authenticateCaller } from "./services/fileUploadService";
import { closeDbPool } from "./services/dbPool";
import { closeSarekonDatabasePool } from "./services/sarekonService";
import { closeIotDatabasePool } from "./services/iotService";
import { closeLeadServiceDatabaseClients } from "./marketing/leadService";
import { stopActiveLicenceRecognitionProcesses } from "./services/licenceExpiryRecognition";
import { createGracefulShutdownCoordinator } from "./services/gracefulShutdown";
import { DatabaseShutdownError, databaseLifecycle } from "./services/databaseLifecycle";
import { createAggregateError } from "./services/errorUtils";
import {
  RENTMAIKAR_LOGO_BUFFER,
  RENTMAIKAR_FAVICON_PNG_BUFFER,
  RENTMAIKAR_FAVICON_ICO_BUFFER,
  RENTMAIKAR_APPLE_ICON_BUFFER,
} from "./assets/logo";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8080;
let isShuttingDown = false;

app.use((_req: Request, res: Response, next: NextFunction) => {
  if (isShuttingDown || databaseLifecycle.isShuttingDown()) {
    return res.status(503).json({ error: "Service shutting down" });
  }

  let releaseRequest: (() => void) | undefined;
  try {
    releaseRequest = databaseLifecycle.runRequestScope(
      `${_req.method} ${_req.path}`,
      () => {
        res.once("finish", () => releaseRequest?.());
        res.once("close", () => releaseRequest?.());
        next();
      },
    );
  } catch (error) {
    if (error instanceof DatabaseShutdownError) {
      return res.status(503).json({ error: error.message });
    }
    return next(error);
  }
});

/** Canonical public backend base URL (API host). */
const PUBLIC_BACKEND_URL = process.env.PUBLIC_BACKEND_URL || "https://staging.rentmaikar.com";

/**
 * Platform Domain Mapping:
 * - Frontend domain: rentmaikar.com
 * - Backend domain: staging.rentmaikar.com
 * - Incoming mail domain: backend.rentmaikar.com
 * - Outgoing mail domain: notify.rentmaikar.com
 */
export const DOMAIN_MAPPING = {
  frontendDomain: "rentmaikar.com",
  frontendOrigin: "https://rentmaikar.com",
  backendDomain: "staging.rentmaikar.com",
  backendUrl: PUBLIC_BACKEND_URL,
  incomingMailDomain: "backend.rentmaikar.com",
  outgoingMailDomain: "notify.rentmaikar.com",
} as const;

function isStagingPortalHost(req: Request): boolean {
  return req.hostname.toLowerCase() === DOMAIN_MAPPING.backendDomain;
}

/** Exact host match (rentmaikar.com or a subdomain) - never a substring match. */
function isRentmaikarUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === "rentmaikar.com" || host.endsWith(".rentmaikar.com");
  } catch {
    return false;
  }
}

// 1. Security Headers configured for both API and embedded Admin Portal
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: ["'self'", "https://rentmaikar.com", "https://www.rentmaikar.com", "https://staging.rentmaikar.com", "https://*.supabase.co"],
      },
    },
    crossOriginEmbedderPolicy: false,
  })
);

// 2. Direct Connection Gatekeeper & Dynamic CORS Middleware
// Controls whether staging.rentmaikar.com listens to and responds to rentmaikar.com
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin as string | undefined;
  const referer = req.headers.referer as string | undefined;
  const path = req.path;

  // Always allow API routes, portal management routes, bridge fallback routes, core health checks, and brand assets
  const isManagementOrBridgeRoute =
    path.startsWith("/portal") ||
    path.startsWith("/admin") ||
    path.startsWith("/api/portal") ||
    path.startsWith("/api/bridge") ||
    path.startsWith("/api/functions") ||
    path.startsWith("/api/cpaas") ||
    path.startsWith("/api/webhooks") ||
    path.startsWith("/api/marketing") ||
    path.startsWith("/api/regional-documents") ||
    path === "/api/health" ||
    path === "/api/health/diagnostics" ||
    path === "/api/domains" ||
    path === "/favicon.ico" ||
    path === "/favicon.png" ||
    path === "/apple-touch-icon.png" ||
    path === "/apple-touch-icon-precomposed.png" ||
    path === "/rentmaikar-logo.jpg" ||
    path === "/logo.jpg" ||
    path === "/logo.png" ||
    path === "/icon.svg" ||
    path === "/robots.txt" ||
    path === "/sitemap.xml" ||
    path === "/sitemap" ||
    path === "/api/sitemap" ||
    path === "/";

  const config = bridgeManager.getConfig();

  // Detect if request specifies explicit staging fallback channel
  const isStagingFallbackRequest =
    req.headers["x-rentmaikar-fallback"] === "staging" ||
    req.query.fallback === "staging";

  // Detect if request originates from the frontend (rentmaikar.com)
  const isFrontendTraffic =
    (origin && config.allowedOrigins.some((o) => origin.toLowerCase().startsWith(o.toLowerCase()))) ||
    (origin && isRentmaikarUrl(origin)) ||
    (referer && isRentmaikarUrl(referer)) ||
    req.headers["x-rentmaikar-client"] === "frontend" ||
    req.headers["x-rentmaikar-client"] === "rentmaikar.com";

  // If auto-disconnect switch is enabled and frontend call is detected from rentmaikar.com:
  // Disconnect frontend files immediately from backend files so the bridge becomes active!
  if (isFrontendTraffic && bridgeManager.isAutoDisconnectOnFrontendTrafficEnabled()) {
    if (bridgeManager.isDirectConnectionEnabled()) {
      bridgeManager.triggerAutoDisconnectOnFrontendCall({
        origin,
        referer,
        path: req.path,
        method: req.method,
        ip: (req.headers["x-forwarded-for"] as string) || req.ip,
        userAgent: req.headers["user-agent"],
      });
    }
  }

  const isDirectConnectionActive = bridgeManager.isDirectConnectionEnabled();

  // If traffic is from frontend and direct connection is disconnected:
  // Allow if it is a management route, bridge route, or explicit fallback communication via staging.rentmaikar.com
  if (isFrontendTraffic && !isDirectConnectionActive && !isManagementOrBridgeRoute && !isStagingFallbackRequest) {
    res.setHeader("X-RentMaikar-Bridge-Status", "bridge-active");
    res.setHeader("X-RentMaikar-Fallback-Active", "true");
    res.setHeader("X-RentMaikar-Direct-Connection", "disconnected");

    // Allow CORS headers so browser client can read 503 fallback routing instructions
    if (origin && bridgeManager.isOriginAllowed(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    res.status(503).json({
      error: "DirectConnectionDisconnected",
      code: "BRIDGE_ACTIVE_FALLBACK_ENGAGED",
      message: "Direct link between frontend files and backend disconnected immediately upon detecting call from rentmaikar.com. Staging fallback bridge is now ACTIVE.",
      bridge_active: true,
      direct_connection_enabled: false,
      fallback_channel: "staging_fallback",
      frontend: config.frontendDomain,
      backend: config.backendDomain,
      timestamp: new Date().toISOString(),
      fallbackAvailable: true,
      fallbackUrl: `${config.backendUrl}/api/bridge/call`,
    });
    return;
  }

  // Dynamic CORS Handling when Bridge is ENABLED or request is permissible
  if (origin && bridgeManager.isOriginAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD"
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, apikey, x-client-info, X-Requested-With, X-RentMaikar-Client, X-RentMaikar-Fallback, X-Correlation-ID, X-Client-Timestamp, X-Portal-Token, Accept, Prefer, Origin, Idempotency-Key, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version, x-test-role, x-test-user-id"
    );
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Content-Length, Content-Range, Content-Type, X-Entity-Ref-ID, Message-ID, Date, X-RentMaikar-Bridge-Status, X-RentMaikar-Fallback-Active, X-RentMaikar-Direct-Connection, X-RentMaikar-Channel"
    );
    res.setHeader("Access-Control-Max-Age", "86400");
  } else if (!origin) {
    // Direct or server-to-server calls
    res.removeHeader("Access-Control-Allow-Origin");
    res.removeHeader("Access-Control-Allow-Credentials");
  }

  res.setHeader(
    "X-RentMaikar-Bridge-Status",
    isDirectConnectionActive ? "active" : "disabled"
  );
  if (isStagingFallbackRequest) {
    res.setHeader("X-RentMaikar-Channel", "staging_fallback");
  }

  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }

  next();
});

app.use(
  express.urlencoded({
    extended: true,
    limit: "1mb",
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(morgan("combined"));

const apiFunctionRateLimit = rateLimit(90, 60_000);
const bridgeApiRateLimit = rateLimit(120, 60_000);
app.use(["/api/functions", "/functions", "/functions/v1"], apiFunctionRateLimit);
app.use("/api/bridge", bridgeApiRateLimit);
app.use(
  ["/api/functions", "/functions", "/functions/v1", "/api/bridge"],
  express.json({
    limit: "1mb",
    verify: (req: any, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  }),
);

// Webhooks raw body capture (for /api/webhooks and all provider endpoints)
app.use("/api/webhooks", express.raw({ type: "application/json" }), webhooksRouter);
app.use(
  express.json({
    limit: "25mb",
    verify: (req: any, _res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  })
);

// -----------------------------------------------------------------
// 2.5 Brand Assets & Favicons (for browsers on staging.rentmaikar.com)
// -----------------------------------------------------------------

// Static asset serving if public directory exists
const publicDir = path.join(__dirname, "../public");
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir, { maxAge: "1d" }));
}

// Guaranteed in-memory fallback handlers for zero-failure container resilience
app.get(["/favicon.ico"], (req: Request, res: Response) => {
  res.setHeader("Content-Type", "image/x-icon");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(RENTMAIKAR_FAVICON_ICO_BUFFER);
});

app.get(["/favicon.png"], (req: Request, res: Response) => {
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(RENTMAIKAR_FAVICON_PNG_BUFFER);
});

app.get(["/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"], (req: Request, res: Response) => {
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(RENTMAIKAR_APPLE_ICON_BUFFER);
});

app.get(["/rentmaikar-logo.jpg", "/logo.jpg"], (req: Request, res: Response) => {
  res.setHeader("Content-Type", "image/jpeg");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(RENTMAIKAR_LOGO_BUFFER);
});

app.get(["/logo.png"], (req: Request, res: Response) => {
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(RENTMAIKAR_FAVICON_PNG_BUFFER);
});

// -----------------------------------------------------------------
// 2.7 Server-Side XML Sitemap Generator (for search engines & SEO)
// -----------------------------------------------------------------
app.get(["/sitemap.xml", "/sitemap", "/api/sitemap"], async (req: Request, res: Response) => {
  try {
    const forceFresh = req.query.fresh === "true" || req.query.fresh === "1";
    const { xml, count, cached } = await generateServerSitemap(forceFresh);
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=86400");
    res.setHeader("X-Sitemap-Entries", String(count));
    res.setHeader("X-Sitemap-Cached", String(cached));
    res.send(xml);
  } catch (err: any) {
    console.error("[Sitemap] Generation error:", err);
    res.status(500).setHeader("Content-Type", "text/plain").send("Failed to generate sitemap");
  }
});

// Root handler for staging.rentmaikar.com
app.get("/", (req: Request, res: Response) => {
  if (!isStagingPortalHost(req)) {
    return res.status(404).json({ error: "NOT_FOUND" });
  }

  if (req.accepts("html") && !req.xhr) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(renderPortalHtml());
  }
  res.json({
    status: "ok",
    service: "RentMaikar Backend API Gateway & Microservices",
    domain: DOMAIN_MAPPING.backendDomain,
    portal: `${DOMAIN_MAPPING.backendUrl}/portal`,
    health: `${DOMAIN_MAPPING.backendUrl}/api/health`,
    bridge_active: bridgeManager.isDirectConnectionEnabled(),
  });
});

// -----------------------------------------------------------------
// 3. Dedicated Backend Admin & Platform Portal (Domiciled in Backend)
// -----------------------------------------------------------------

// Visual Portal UI (Accessible via /portal or /admin on staging.rentmaikar.com)
app.get(["/portal", "/portal/*", "/admin", "/admin/*"], (req: Request, res: Response) => {
  if (!isStagingPortalHost(req)) {
    return res.status(404).json({ error: "NOT_FOUND" });
  }

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderPortalHtml());
});

// Portal API for Auth, Bridge Toggle, Subsystem Monitoring, and Invitations
app.use("/api/portal", portalApiRouter);

// -----------------------------------------------------------------
// 4. API Endpoints
// -----------------------------------------------------------------

app.use("/api/health", healthRouter);
app.use("/api/cpaas", cpaasRouter);
app.use(["/api/functions", "/functions", "/functions/v1"], functionsRouter);
app.use("/api/marketing", marketingRouter);
app.use("/api/regional-documents", regionalDocumentsRouter);

// Bridge endpoints for Call, Listen (SSE), Respond, Polling, Telemetry, and Handshake
app.use("/api/bridge", bridgeRouter);
app.post("/api/bridge/handshake", async (req: Request, res: Response) => {
  const result = await platformHealthService.testBridgeHandshake();
  res.json({
    status: "ok",
    handshake: result,
  });
});

app.get("/api/domains", (req: Request, res: Response) => {
  res.json({
    status: "ok",
    domains: DOMAIN_MAPPING,
    bridge_active: bridgeManager.isDirectConnectionEnabled(),
  });
});

async function requireWebhookAdminAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const portalHeader = (req.headers["x-portal-token"] as string) || "";
  const authHeader = (req.headers.authorization as string) || "";
  const cookieMatch = req.headers.cookie?.match(/rm_portal_token=([^;]+)/);
  const portalCandidate =
    portalHeader.trim() ||
    (authHeader.startsWith("Bearer rm_portal.") ? authHeader.slice(7).trim() : "") ||
    (authHeader.startsWith("rm_portal.") ? authHeader.trim() : "") ||
    (cookieMatch ? cookieMatch[1] : "");

  if (portalCandidate) {
    const session = portalAuthService.verifySessionToken(portalCandidate);
    if (session && session.role === "admin") {
      (req as any).portalSession = session;
      next();
      return;
    }
  }

  if (authHeader.startsWith("Bearer ") && !authHeader.startsWith("Bearer rm_portal.")) {
    try {
      const caller = await authenticateCaller(authHeader);
      if (caller.isAdmin) {
        (req as any).authCaller = caller;
        next();
        return;
      }
      res.status(403).json({
        ok: false,
        error: "FORBIDDEN",
        message: "Administrative privileges required.",
      });
      return;
    } catch (err: any) {
      res.status(err?.statusCode || 401).json({
        ok: false,
        error: "UNAUTHORIZED",
        message: err?.message || "Invalid authentication session",
      });
      return;
    }
  }

  res.status(401).json({
    ok: false,
    error: "UNAUTHORIZED",
    message: "Admin authentication required.",
  });
}

// Email webhook & production checkpoint observer routes (admin-protected)
app.get(["/api/email/webhooks/events", "/api/email/webhooks"], requireWebhookAdminAuth, async (req: Request, res: Response) => {
  try {
    const { resendWebhookStore } = await import("./services/resendWebhookStore");
    const events = resendWebhookStore.getEvents({
      type: req.query.type as string,
      status: req.query.status as string,
      search: req.query.search as string,
      emailId: req.query.emailId as string,
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : 50,
    });
    const stats = resendWebhookStore.getStats();
    res.json({ ok: true, stats, count: events.length, events });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/email/webhooks/stats", requireWebhookAdminAuth, async (_req: Request, res: Response) => {
  try {
    const { resendWebhookStore } = await import("./services/resendWebhookStore");
    res.json({ ok: true, stats: resendWebhookStore.getStats() });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/email/webhooks/stream", requireWebhookAdminAuth, async (req: Request, res: Response) => {
  try {
    const { resendWebhookStore } = await import("./services/resendWebhookStore");
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ type: "stream_connected", timestamp: new Date().toISOString() })}\n\n`);

    const unsubscribe = resendWebhookStore.subscribe((event) => {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        unsubscribe();
      }
    });

    req.on("close", () => {
      unsubscribe();
    });
  } catch {
    res.status(500).end();
  }
});

app.post(
  ["/api/webhooks/resend", "/api/email/webhook"],
  async (req: Request, res: Response) => {
    try {
      const rawBody =
        Buffer.isBuffer((req as any).rawBody)
          ? (req as any).rawBody
          : Buffer.isBuffer(req.body)
            ? req.body
            : null;

      if (!rawBody) {
        console.error(
          "[Webhook][Resend] Raw request body unavailable",
        );

        return res.status(400).json({
          received: false,
          error:
            "Raw request body unavailable for webhook verification",
        });
      }

      const verification =
        verifyResendWebhookSignature(
          rawBody,
          req.headers as Record<
            string,
            string | string[] | undefined
          >,
        );

      if (!verification.ok) {
        console.error(
          "[Webhook][Resend] Signature verification failed:",
          verification.reason,
        );

        return res.status(401).json({
          received: false,
          error: "Invalid Resend webhook signature",
        });
      }

      let payload: any;

      try {
        payload = JSON.parse(
          rawBody.toString("utf8"),
        );
      } catch {
        return res.status(400).json({
          received: false,
          error: "Invalid JSON",
        });
      }

      const eventType = String(
        payload?.type || "",
      );

      console.log(
        `[Webhook][Resend] Event received type=${eventType} emailId=${
          payload?.data?.email_id || "unknown"
        }`,
      );

      const result =
        await handleResendWebhookEvent(
          payload,
          req.headers as Record<string, string>,
        );

      if (!result?.ok) {
        console.error(
          "[Webhook][Resend] Event processing failed:",
          result,
        );

        return res.status(500).json({
          received: false,
          error:
            result?.error ||
            "Resend webhook processing failed",
        });
      }

      return res.status(200).json({
        received: true,
        event: eventType,
        status: result.status || "processed",
      });
    } catch (error: any) {
      console.error(
        "[Webhook][Resend] Handler error:",
        error?.message || error,
      );

      return res.status(500).json({
        received: false,
        error:
          error?.message ||
          "Resend webhook processing failed",
      });
    }
  },
);

app.post(
  "/api/webhooks/supabase-auth-email",
  async (req: Request, res: Response) => {
    try {
      const rawBody =
        Buffer.isBuffer((req as any).rawBody)
          ? (req as any).rawBody
          : Buffer.isBuffer(req.body)
            ? req.body
            : null;

      if (!rawBody) {
        return res.status(400).json({
          ok: false,
          error: "Raw request body unavailable for Supabase auth hook verification",
        });
      }

      const verification = verifyStandardWebhookSignature(
        rawBody,
        req.headers as Record<string, string | string[] | undefined>,
        [
          process.env.SUPABASE_AUTH_HOOK_SECRET,
          process.env.SEND_EMAIL_HOOK_SECRET,
          process.env.HOOK_SECRET,
        ],
        "SupabaseAuth",
      );

      if (!verification.ok) {
        console.error("[Webhook][SupabaseAuth] Signature verification failed:", verification.reason);
        return res.status(401).json({
          ok: false,
          error: verification.reason || "Invalid Supabase Auth hook signature",
        });
      }

      let payload: any;
      try {
        payload = JSON.parse(rawBody.toString("utf8"));
      } catch {
        return res.status(400).json({ ok: false, error: "Invalid JSON" });
      }

      const result = await handleAuthEmailHook(payload);
      if (!result?.ok) {
        return res.status(502).json({
          ok: false,
          error: (result as any)?.error || "Failed to deliver Supabase auth email via Resend",
        });
      }

      return res.status(200).json({ ok: true, delivered: true, provider: "resend" });
    } catch (error: any) {
      console.error("[Webhook][SupabaseAuth] Handler error:", error?.message || error);
      return res.status(500).json({
        ok: false,
        error: error?.message || "Supabase Auth email hook failed",
      });
    }
  },
);

app.post("/api/email/webhooks/simulate-event", requireWebhookAdminAuth, async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_EMAIL_WEBHOOK_SIMULATION !== "true") {
    return res.status(403).json({
      ok: false,
      error: "Webhook simulation is disabled in production.",
    });
  }
  try {
    const { resendWebhookStore } = await import("./services/resendWebhookStore");
    const type = req.body?.type || "email.delivered";
    const emailId = req.body?.emailId || `msg_sim_${Date.now()}`;
    const recipient = req.body?.recipient || "support@rentmaikar.com";
    const subject = req.body?.subject || "Simulated Delivery Verification";

    const event = resendWebhookStore.recordEvent({
      type,
      simulated: true,
      created_at: new Date().toISOString(),
      data: {
        id: emailId,
        email_id: emailId,
        simulated: true,
        from: "RentMaikar Support <support@notify.rentmaikar.com>",
        to: [recipient],
        subject,
        ...(req.body?.data || {}),
      },
    });

    res.status(200).json({ ok: true, simulated: true, event });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post("/api/email/webhooks/clear", requireWebhookAdminAuth, async (_req: Request, res: Response) => {
  try {
    const { resendWebhookStore } = await import("./services/resendWebhookStore");
    resendWebhookStore.clear();
    res.json({ ok: true, cleared: true });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Global 404 Handler
app.use((req: Request, res: Response) => {
  res.status(404).json({
    error: "Not Found",
    message: `Route ${req.method} ${req.originalUrl} does not exist on Rentmaikar API Gateway`,
  });
});

const h1Server = http.createServer(app);
const activeEventStreams = new Set<http.ServerResponse>();

h1Server.on("request", (_req, res) => {
  const contentType = res.getHeader("content-type");
  if (typeof contentType !== "string" || !contentType.toLowerCase().startsWith("text/event-stream")) return;
  activeEventStreams.add(res);
  const remove = () => activeEventStreams.delete(res);
  res.once("finish", remove);
  res.once("close", remove);
});

// Align keep-alive timeouts with Google Cloud Run & Cloud Load Balancer (Envoy timeout is 600s)
h1Server.keepAliveTimeout = 650000;
h1Server.headersTimeout = 660000;

// Graceful client error handling avoids abrupt socket teardown before headers
h1Server.on("clientError", (err: any, socket: any) => {
  if (err.code === "ECONNRESET" || !socket.writable) return;
  socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
});

// Preserve socket error logging for accepted HTTP/1.1 connections.
h1Server.on("connection", (socket) => {
  socket.on("error", (err: any) => {
    if (err.code === "ECONNRESET" || err.code === "EPIPE") return;
    console.warn("[Gateway Socket Error]", err.message);
  });
});

const serverPort = Number(PORT) || 8080;
h1Server.listen(serverPort, "0.0.0.0", () => {
  console.log(`🚀 Rentmaikar Backend API Gateway running on port ${serverPort} (0.0.0.0 HTTP/1.1)`);
  console.log(`🌐 Public backend URL: ${PUBLIC_BACKEND_URL}`);
  console.log(`🛡️ Dedicated Backend Admin Portal: ${PUBLIC_BACKEND_URL}/portal & ${PUBLIC_BACKEND_URL}/admin`);
  console.log(
    `⚡ Direct Connection Switch: ${
      bridgeManager.isDirectConnectionEnabled() ? "ENABLED (Listening to rentmaikar.com)" : "DISABLED"
    }`
  );
  console.log(`📡 Environment: ${process.env.NODE_ENV || "development"}`);
});

const shutdownCoordinator = createGracefulShutdownCoordinator({
  server: h1Server,
  markShuttingDown: () => {
    databaseLifecycle.beginShutdown();
    isShuttingDown = true;
  },
  closeEventStreams: () => {
    const errors: unknown[] = [];
    for (const response of activeEventStreams) {
      if (response.destroyed || response.writableEnded) continue;
      try {
        response.end();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw createAggregateError(errors, "Failed to end active SSE responses");
  },
  stopBackgroundWork: stopActiveLicenceRecognitionProcesses,
  resources: [
    { name: "application database pool", close: closeDbPool },
    { name: "email database pool", close: closeEmailDatabasePool },
    { name: "Sarekon database pool", close: closeSarekonDatabasePool },
    { name: "IoT database pool", close: closeIotDatabasePool },
    { name: "lead service database clients", close: closeLeadServiceDatabaseClients },
  ],
});
shutdownCoordinator.installSignalHandlers();
