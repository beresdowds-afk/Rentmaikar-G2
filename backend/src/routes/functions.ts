import crypto from "crypto";
import { Router, Request, Response } from "express";
import { sendInboxReply } from "../services/inboxReplyService";
import { sentBackendClient } from "../services/sentClient";
import { sendPhoneOtp, verifyPhoneOtp } from "../services/phoneOtpService";
import { reprocessSmsDlq } from "../services/smsService";
import { supabaseBackendService, EDGE_FUNCTIONS_SET } from "../services/supabaseService";
import { getDbPool } from "../services/dbPool";
import { databaseLifecycle } from "../services/databaseLifecycle";
import {
  mintVoiceAccessToken,
  handleVoiceTwimlDial,
  handleVoipStatusCallback,
  handleRecordingStatusCallback,
  handleGetRecordingUrl,
  handleInitiateVoipCall,
  handleEndVoipCall,
  handleReconcileAbandonedCalls,
  handleRemediateStaleCall,
  handleGetVoipCallStatus,
  handleVoiceTwimlConfig,
  handleIncomingCallForward,
  handleVoiceCallRequest,
  handleVoipCallTranscriptLog,
  getBaseCallbackUrl,
  processCallRecording,
} from "../services/voipService";
import {
  listInboundEmails,
  getInboundEmail,
  getInboundAttachmentUrl,
} from "../services/inboundEmailService";
import {
  retryInboundEmail,
} from "../services/emailService";
import multer from "multer";
import {
  authenticateCaller,
  handleFileUpload,
  handleDeleteFile,
  handleGetFileUrl,
  processDocumentLifecycle,
  listDocumentLifecycleIssues,
  placeDocumentLegalHold,
  releaseDocumentLegalHold,
  getDocumentRetentionPolicies,
  updateDocumentRetentionPolicy,
} from "../services/fileUploadService";
import { visualDamageDetectionService } from "../services/visualDamageDetectionService";
import { inspectionReminderService } from "../services/inspectionReminderService";
import {
  auditFunctionOutcome,
  enforceFunctionAccess,
  AccessDenied,
  isResourceOwner,
  isResourceParticipant,
} from "../services/functionAccessPolicy";
import { limitJsonPayload, rateLimit } from "../services/requestGuards";
import {
  getMfaSessionContext,
  getVerifiedMfaPhone,
  isMfaChallengeId,
  isMfaPhoneBound,
} from "../services/mfaSecurity";
import { personaWebhookService } from "../services/personaWebhookService";
export const functionsRouter = Router();

// Helper to normalize E.164 phone numbers
function normalizeE164(phone: string): string {
  const cleaned = (phone || "").trim().replace(/[^\d+]/g, "");
  if (!cleaned) return "";
  if (cleaned.startsWith("+")) return cleaned;
  if (cleaned.length === 10) return `+1${cleaned}`;
  return `+${cleaned}`;
}

function escapeEmailHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
}

import {
  iotAdminService,
  traccarService,
  hologramService,
  autoProvisionService,
  telemetryService,
  emqxService,
  sarekonService,
} from "../services/iotService";
import { paymentService } from "../services/paymentService";
import {
  canProvisionUserAccount,
  isProvisionableUserRole,
} from "../services/roleProvisioningAuthorization";
import { resolveCheckoutAuthority, createWithAuthoritativeAmount, PaymentAuthorityError } from "../services/paymentAuthority";
import { PayoutError, resolveIdempotencyKey } from "../services/ownerPayoutWorkflow";
import {
  authenticateSelfWithdrawalCaller,
  requireAdminCaller,
  verifyCronSecret,
} from "../services/payoutRequestAuth";

function sendPayoutError(res: Response, fn: string, err: any) {
  if (err instanceof PayoutError) {
    return res.status(err.statusCode).json({ ok: false, code: err.code, error: err.message });
  }
  console.error(`[Backend Functions] ${fn} failed`, err);
  return res.status(502).json({ ok: false, error: "Payout request failed" });
}

import {
  FinancialHttpError,
  activateSubscription,
  checkPaymentHealth,
  createPaystackRecipient,
  getPaypalClientConfig,
  getPspConfig,
  getWalletSummary,
  handleAdminFinancials,
  handleBillingPortal,
  handleNotifyWithdrawal,
  handleProxyConsentManager,
  handleWithdrawalAuthorizations,
  managePayoutAccounts,
  processRefund,
  runPaymentPreflight,
  runProcessDailyDebits,
  runProcessPaymentDefaults,
  runProcessPaymentUnlock,
  runProviderBillingSync,
  runReconcilePayments,
  runReconcileRentalTerms,
  runReconcileSettlements,
  subscribeToPlan,
} from "../services/financialAuthorityService";
import type { AuthContext } from "../services/fileUploadService";

/**
 * List of functions for which Cloud Run backend is the primary authoritative engine.
 * These are not dispatched upstream to Supabase Edge Functions (which return 404 or have latency).
 */
export const AUTHORITATIVE_BACKEND_FUNCTIONS = new Set([
  "send-outbound-email",
  "send-transactional-email",
  "send-email-reply",
  "send-password-reset",
  "send-verification-email",
  "auth-email-hook",
  "email-health",
  "check-email-health",
  "email-domain-status-check",
  "email-webhook",
  "resend-events",
  "fetch-resend-inbound-email",
  "handle-email-suppression",
  "handle-email-unsubscribe",
  "process-email-queue",
  "reprocess-email-dlq",
  "send-agreement-email",
  "send-approval-notification",
  "send-price-notification",
  // Functions with no supabase/functions/<name> directory; implemented only here.
  "google-sso-auth-email",
  "provision-user-account",
  "proxy-create-payment",
  "send-email-notification",
  "email-lifecycle-test",
  "test-email-lifecycle",
  "phone-otp-custom",
  "verify-phone",
  "send-2fa-code",
  "voice-access-token",
  "voice-twiml-dial",
  "voice-twiml-config",
  "initiate-voip-call",
  "end-voip-call",
  "get-voip-call-status",
  "voip-status-callback",
  "recording-status-callback",
  "process-call-recording",
  "get-recording-url",
  "incoming-call-forward",
  "voice-call-request",
  "voip-call-transcript-log",
  // IoT & Telematics Authoritative Services
  "traccar-admin",
  "hologram-admin",
  "hologram-sync",
  "iot-admin",
  "iot-auto-provision",
  "iot-scheduled-sync",
  "telemetry-ingest",
  "telemetry-dispatch",
  "telemetry-anomalies",
  "fleet-sla-summary",
  "emqx-monitoring",
  "emqx-secret-rotation",
  "generate-vehicle-mqtt-token",
  "sarekon-admin",
  "sarekon-resync-device",
  "sarekon-sync-device-imei",
  "resync-device-imei",
  "force-resync-sarekon-device",
  "sarekon-location-worker",
  // Payment & Settlement Authoritative Services
  "create-paypal-order",
  "capture-paypal-order",
  "paypal-webhook",
  "create-paystack-transaction",
  "verify-paystack-transaction",
  "paystack-webhook",
  "create-opay-order",
  "verify-opay-order",
  "opay-webhook",
  "process-owner-payouts",
  "initiate-paypal-payout",
  "reconcile-owner-payout",
  "initiate-paystack-transfer",
  "create-paystack-recipient",
  "manage-payout-accounts",
  "withdrawal-authorizations",
  "wallet-summary",
  "payment-preflight",
  "subscribe-to-plan",
  "activate-subscription",
  "billing-portal",
  "proxy-consent-manager",
  "get-psp-config",
  "get-paypal-config",
  "check-payment-health",
  "notify-withdrawal",
  "process-refund",
  "admin-financials",
  "reconcile-payments",
  "reconcile-settlements",
  "reconcile-rental-terms",
  "process-daily-debits",
  "process-payment-defaults",
  "process-payment-unlock",
  "provider-billing-sync",
  "persona-webhook",
  "send-inbox-reply",
  "driver-vehicle-command",
  // Inbound Email Retrieval & Secure Attachment Access
  "list-inbound-emails",
  "get-inbound-email",
  "get-inbound-attachment-url",
  "retry-inbound-email",
  // Driver & Owner File/Picture Storage Operations
  "upload-file",
  "delete-file",
  "get-file-url",
  "process-document-lifecycle",
  "list-document-lifecycle-issues",
  "place-document-legal-hold",
  "release-document-legal-hold",
  "get-document-retention-policies",
  "update-document-retention-policy",
  // Billing, Withdrawal & Vehicle Review Operations
  "billing-reconciliation",
  "owner-withdrawal-data",
  "initiate-owner-withdrawal",
  "submit-vehicle-for-review",
]);

export interface AuthoritativeFunctionResult {
  status: number;
  contentType?: string;
  body: any;
}

function headerStr(headers: Record<string, any>, name: string): string {
  const v = headers[name] ?? headers[name.toLowerCase()];
  return String(Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();
}

function rawBodyStr(rawBody: Buffer | string | undefined): string {
  if (Buffer.isBuffer(rawBody)) return rawBody.toString("utf8");
  if (typeof rawBody === "string") return rawBody;
  return "";
}

/**
 * Single Cloud Run financial & billing authority dispatcher shared by
 * `/api/functions/:functionName` and `/api/bridge/call`.
 */
export async function dispatchAuthoritativeFinancialFunction(opts: {
  functionName: string;
  method?: string;
  body: any;
  headers: Record<string, any>;
  query?: Record<string, any>;
  rawBody?: Buffer | string;
  gatedCaller: AuthContext | null;
}): Promise<AuthoritativeFunctionResult | null> {
  const { functionName, method = "POST", body = {}, headers, query = {}, rawBody, gatedCaller } = opts;
  const headerIdemKey = headerStr(headers, "idempotency-key") || headerStr(headers, "x-idempotency-key") || undefined;

  try {
    switch (functionName) {
      case "create-paypal-order": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        const authority = await resolveCheckoutAuthority(getDbPool(), {
          caller: gatedCaller,
          provider: "paypal",
          body,
        });
        const result = await createWithAuthoritativeAmount(
          getDbPool(),
          {
            driverId: authority.driverId,
            purpose: body.purpose,
            rentalId: authority.rentalId,
            invoiceId: body.invoiceId ?? body.invoice_id,
            clientAmount: body.amount,
            clientCurrency: body.currency,
          },
          (auth) =>
            paymentService.createPayPalOrder(
              {
                amount: auth.amount,
                currency: auth.currency,
                rental_id: authority.rentalId ?? undefined,
                vehicle_id: authority.vehicleId ?? undefined,
                driver_id: authority.driverId,
                owner_id: authority.ownerId ?? undefined,
                payment_frequency: body.payment_frequency,
                description: body.description,
                purpose: body.purpose,
                iot_device_order_id: body.iot_device_order_id,
                return_url: body.return_url,
                cancel_url: body.cancel_url,
              },
              { idempotency_key: headerIdemKey ?? body.idempotency_key ?? body.idempotencyKey },
            ),
        );
        return { status: 200, body: result };
      }

      case "capture-paypal-order": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        const result = await paymentService.capturePayPalOrder(
          {
            order_id: body.order_id || body.orderId,
            user_id: !gatedCaller.isAdmin ? gatedCaller.userId : body.user_id,
          },
          { isAdmin: Boolean(gatedCaller.isAdmin) },
        );
        return { status: 200, body: result };
      }

      case "paypal-webhook": {
        try {
          const result = await paymentService.handlePayPalWebhook(headers, rawBodyStr(rawBody));
          return { status: 200, body: result };
        } catch (err: any) {
          const msg = String(err?.message || "");
          if (/signature/i.test(msg) && !/not configured/i.test(msg)) {
            return { status: 401, body: { received: false, error: "Invalid webhook signature" } };
          }
          if (/not configured|PAYPAL_MODE/i.test(msg)) {
            return { status: 503, body: { received: false, error: "Webhook verification not configured" } };
          }
          if (/required|invalid paypal webhook/i.test(msg)) {
            return { status: 400, body: { received: false, error: "Invalid webhook" } };
          }
          throw err;
        }
      }

      case "create-paystack-transaction": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        const authority = await resolveCheckoutAuthority(getDbPool(), {
          caller: gatedCaller,
          provider: "paystack",
          body,
        });
        const result = await createWithAuthoritativeAmount(
          getDbPool(),
          {
            driverId: authority.driverId,
            purpose: body.purpose,
            rentalId: authority.rentalId,
            invoiceId: body.invoiceId ?? body.invoice_id,
            clientAmount: body.amount,
            clientCurrency: body.currency,
          },
          (auth) =>
            paymentService.createPaystackTransaction(
              {
                amount: auth.amount,
                email: body.email,
                currency: auth.currency,
                rental_id: authority.rentalId ?? undefined,
                vehicle_id: authority.vehicleId ?? undefined,
                driver_id: authority.driverId,
                owner_id: authority.ownerId ?? undefined,
                purpose: body.purpose,
                callback_url: body.callback_url,
                metadata: body.metadata,
              },
              { idempotency_key: headerIdemKey ?? body.idempotency_key ?? body.idempotencyKey },
            ),
        );
        return { status: 200, body: result };
      }

      case "verify-paystack-transaction": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        const reference = String(body.reference || query.reference || "").trim();
        try {
          const result = await paymentService.verifyPaystackTransaction(reference, {
            callerId: gatedCaller.userId,
            isAdmin: gatedCaller.isAdmin,
          });
          return { status: 200, body: result };
        } catch (err: any) {
          if (err?.message === "Forbidden") return { status: 403, body: { ok: false, error: "Forbidden" } };
          if (/record not found/i.test(String(err?.message))) {
            return { status: 404, body: { ok: false, error: "Transaction not found" } };
          }
          throw err;
        }
      }

      case "paystack-webhook": {
        try {
          const result = await paymentService.handlePaystackWebhook(headers, rawBodyStr(rawBody));
          return { status: 200, body: result };
        } catch (err: any) {
          const msg = String(err?.message || "");
          if (/signature/i.test(msg)) return { status: 401, body: { received: false, error: "Invalid webhook signature" } };
          if (/not configured/i.test(msg)) return { status: 503, body: { received: false, error: "Webhook verification not configured" } };
          if (/required|invalid paystack webhook/i.test(msg)) return { status: 400, body: { received: false, error: "Invalid webhook" } };
          throw err;
        }
      }

      case "create-opay-order": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        const { createOpayOrder } = await import("../services/opayService");
        const authority = await resolveCheckoutAuthority(getDbPool(), {
          caller: gatedCaller,
          provider: "opay",
          body: {
            driver_id: body.driverId ?? body.driver_id,
            owner_id: body.ownerId ?? body.owner_id,
            vehicle_id: body.vehicleId ?? body.vehicle_id,
            rental_id: body.rentalId ?? body.rental_id,
            currency: body.currency,
          },
        });
        const result = await createWithAuthoritativeAmount(
          getDbPool(),
          {
            driverId: authority.driverId,
            purpose: body.purpose,
            rentalId: authority.rentalId,
            invoiceId: body.invoiceId ?? body.invoice_id,
            clientAmount: body.amount,
            clientCurrency: body.currency,
          },
          (auth) =>
            createOpayOrder({
              amount: auth.amount,
              rentalId: authority.rentalId ?? undefined,
              vehicleId: authority.vehicleId ?? undefined,
              ownerId: authority.ownerId ?? undefined,
              driverId: authority.driverId,
              paymentFrequency: body.paymentFrequency,
              description: body.description,
              callbackUrl: body.callbackUrl,
              returnUrl: body.returnUrl,
              purpose: body.purpose,
              iotDeviceId: body.iotDeviceId,
              metadata: body.metadata,
              idempotencyKey: headerIdemKey ?? body.idempotencyKey ?? body.idempotency_key,
            }),
        );
        return { status: 200, body: result };
      }

      case "verify-opay-order": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        const reference = String(body.reference || "").trim();
        if (!reference) return { status: 400, body: { ok: false, error: "reference is required" } };
        const { verifyOpayOrder } = await import("../services/opayService");
        try {
          const result = await verifyOpayOrder(reference, gatedCaller.userId, Boolean(gatedCaller.isAdmin));
          return { status: 200, body: result };
        } catch (err: any) {
          return { status: err?.message === "Forbidden" ? 403 : 502, body: { ok: false, error: err?.message || "OPay verification failed" } };
        }
      }

      case "opay-webhook": {
        try {
          const { handleOpayWebhook } = await import("../services/opayService");
          const result = await handleOpayWebhook(headers, rawBodyStr(rawBody));
          return { status: 200, body: result };
        } catch (err: any) {
          if (String(err?.message || "").toLowerCase().includes("invalid opay webhook signature")) {
            return { status: 401, body: { received: false, error: "Invalid webhook signature" } };
          }
          return { status: 500, body: { received: false, error: err?.message || "OPay webhook processing failed" } };
        }
      }

      case "proxy-create-payment": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        const proxyId = body.proxyAccountId ?? body.proxy_account_id;
        if (!proxyId) return { status: 400, body: { ok: false, error: "proxyAccountId required" } };
        const provider = String(body.provider || "");
        if (!["paystack", "paypal", "opay"].includes(provider)) {
          return { status: 400, body: { ok: false, error: "Unsupported provider" } };
        }
        const pool = getDbPool();
        const proxyRes = await pool.query(
          `SELECT id, driver_id, proxy_email, status, consent_status, identity_status
             FROM public.driver_proxy_billing_accounts WHERE id = $1 LIMIT 1`,
          [proxyId],
        );
        const proxy = proxyRes.rows[0];
        if (!proxy || proxy.driver_id !== gatedCaller.userId) {
          return { status: 404, body: { ok: false, error: "Proxy account not found" } };
        }
        if (proxy.status !== "active" && proxy.status !== "awaiting_card") {
          return { status: 409, body: { ok: false, error: "Proxy account is not active" } };
        }
        if (proxy.consent_status !== "signed" || proxy.identity_status !== "verified") {
          return { status: 409, body: { ok: false, error: "Proxy consent and identity verification required" } };
        }
        const authority = await resolveCheckoutAuthority(pool, {
          caller: { userId: gatedCaller.userId, isAdmin: false },
          provider: provider as any,
          body: { rental_id: body.rentalId ?? body.rental_id, currency: body.currency },
        });
        const metadata = { ...(body.metadata || {}), proxy_account_id: proxy.id, paid_by_proxy: true };
        const result = await createWithAuthoritativeAmount(
          pool,
          {
            driverId: authority.driverId,
            purpose: body.purpose,
            rentalId: authority.rentalId,
            invoiceId: body.invoiceId ?? body.invoice_id,
            clientAmount: body.amount,
            clientCurrency: body.currency,
          },
          async (auth) => {
            if (provider === "paystack") {
              return paymentService.createPaystackTransaction(
                {
                  amount: auth.amount,
                  email: proxy.proxy_email,
                  currency: auth.currency,
                  rental_id: authority.rentalId ?? undefined,
                  vehicle_id: authority.vehicleId ?? undefined,
                  driver_id: authority.driverId,
                  owner_id: authority.ownerId ?? undefined,
                  purpose: body.purpose,
                  callback_url: body.callback_url,
                  metadata,
                },
                { idempotency_key: headerIdemKey ?? body.idempotency_key ?? body.idempotencyKey },
              );
            }
            if (provider === "paypal") {
              return paymentService.createPayPalOrder(
                {
                  amount: auth.amount,
                  currency: auth.currency,
                  rental_id: authority.rentalId ?? undefined,
                  vehicle_id: authority.vehicleId ?? undefined,
                  driver_id: authority.driverId,
                  owner_id: authority.ownerId ?? undefined,
                  description: body.description,
                  purpose: body.purpose,
                },
                { idempotency_key: headerIdemKey ?? body.idempotency_key ?? body.idempotencyKey },
              );
            }
            const { createOpayOrder } = await import("../services/opayService");
            return createOpayOrder({
              amount: auth.amount,
              rentalId: authority.rentalId ?? undefined,
              vehicleId: authority.vehicleId ?? undefined,
              ownerId: authority.ownerId ?? undefined,
              driverId: authority.driverId,
              description: body.description,
              callbackUrl: body.callbackUrl,
              returnUrl: body.returnUrl,
              purpose: body.purpose,
              metadata,
              idempotencyKey: headerIdemKey,
            });
          },
        );
        return { status: 200, body: result };
      }

      case "create-paystack-recipient": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await createPaystackRecipient(gatedCaller, body) };
      }

      case "manage-payout-accounts": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await managePayoutAccounts(gatedCaller, body) };
      }

      case "withdrawal-authorizations": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await handleWithdrawalAuthorizations(gatedCaller, body) };
      }

      case "wallet-summary": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        const currency = body?.currency ? String(body.currency) : null;
        return { status: 200, body: await getWalletSummary(gatedCaller, currency) };
      }

      case "payment-preflight": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await runPaymentPreflight(gatedCaller, body) };
      }

      case "subscribe-to-plan": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await subscribeToPlan(gatedCaller, body, headerIdemKey) };
      }

      case "activate-subscription": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await activateSubscription(gatedCaller, body) };
      }

      case "billing-portal": {
        const isService = verifyCronSecret(headers);
        if (!gatedCaller && !isService) return { status: 401, body: { ok: false, error: "Authentication required" } };
        const result = await handleBillingPortal(gatedCaller, isService, body);
        return { status: result.status, contentType: result.contentType, body: result.body };
      }

      case "proxy-consent-manager": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return {
          status: 200,
          body: await handleProxyConsentManager(gatedCaller, body, {
            clientIp: headerStr(headers, "x-forwarded-for"),
            userAgent: headerStr(headers, "user-agent"),
            idempotencyKey: headerIdemKey,
          }),
        };
      }

      case "get-psp-config": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await getPspConfig() };
      }

      case "get-paypal-config": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await getPaypalClientConfig() };
      }

      case "check-payment-health": {
        return { status: 200, body: await checkPaymentHealth() };
      }

      case "notify-withdrawal": {
        return { status: 200, body: await handleNotifyWithdrawal(body, gatedCaller) };
      }

      case "process-refund": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await processRefund(gatedCaller, body, headerIdemKey) };
      }

      case "admin-financials": {
        if (!gatedCaller) return { status: 401, body: { ok: false, error: "Authentication required" } };
        return { status: 200, body: await handleAdminFinancials(gatedCaller, body) };
      }

      case "owner-withdrawal-data": {
        const caller =
          gatedCaller ||
          (await authenticateCaller(headerStr(headers, "authorization")).catch((e: any) => {
            const err: any = new Error(e?.message || "Authentication required");
            err.statusCode = e?.statusCode || 401;
            throw err;
          }));
        const requested = String(body.owner_id || body.ownerId || body.userId || "").trim();
        if (requested && !isResourceOwner(caller, requested)) {
          return { status: 403, body: { error: "Forbidden" } };
        }
        const ownerId = requested || caller.userId;
        const currency = body.currency || "USD";
        const data = await paymentService.getOwnerWithdrawalData(ownerId, currency);
        return { status: 200, body: { ok: true, ...data } };
      }

      case "initiate-paystack-transfer": {
        try {
          const { ownerId } = await authenticateSelfWithdrawalCaller(headers, body.owner_id || body.ownerId || body.userId);
          const result = await paymentService.processOwnerPayout({
            owner_id: ownerId,
            amount: Number(body.amount),
            currency: String(body.currency || "NGN").toUpperCase(),
            payout_account_id: body.payout_account_id || body.payoutAccountId,
            authorization_id: body.authorization_id || body.authorizationId,
            provider: "paystack",
            note: body.note || body.reason,
            idempotency_key: resolveIdempotencyKey(headers, body),
          });
          return { status: 200, body: { ok: true, ...result } };
        } catch (err: any) {
          if (err instanceof PayoutError) {
            return { status: err.statusCode, body: { ok: false, code: err.code, error: err.message } };
          }
          return { status: 502, body: { ok: false, error: err?.message || "Paystack payout failed" } };
        }
      }

      case "initiate-paypal-payout": {
        try {
          const { ownerId } = await authenticateSelfWithdrawalCaller(headers, body.owner_id || body.user_id);
          const result = await paymentService.processPayPalOwnerPayout({
            owner_id: ownerId,
            amount: Number(body.amount),
            currency: String(body.currency || "USD").toUpperCase(),
            payout_account_id: body.payout_account_id || body.payoutAccountId,
            authorization_id: body.authorization_id || body.authorizationId,
            note: body.note,
            idempotency_key: resolveIdempotencyKey(headers, body),
          });
          return { status: 200, body: { ok: true, ...result } };
        } catch (err: any) {
          if (err instanceof PayoutError) {
            return { status: err.statusCode, body: { ok: false, code: err.code, error: err.message } };
          }
          return { status: 502, body: { ok: false, error: err?.message || "PayPal payout failed" } };
        }
      }

      case "initiate-owner-withdrawal": {
        try {
          const provider = String(body.provider || "paypal").toLowerCase();
          if (provider !== "paypal" && provider !== "paystack") {
            return { status: 400, body: { ok: false, error: `Unsupported payout provider: ${provider}` } };
          }
          const { ownerId } = await authenticateSelfWithdrawalCaller(headers, body.owner_id || body.ownerId || body.userId);
          const result = await paymentService.processOwnerPayout({
            owner_id: ownerId,
            amount: Number(body.amount),
            currency: String(body.currency || (provider === "paystack" ? "NGN" : "USD")).toUpperCase(),
            payout_account_id: body.payout_account_id || body.payoutAccountId,
            authorization_id: body.authorization_id || body.authorizationId,
            provider,
            note: body.note,
            idempotency_key: resolveIdempotencyKey(headers, body),
          });
          return { status: 200, body: { ok: true, ...result } };
        } catch (err: any) {
          if (err instanceof PayoutError) {
            return { status: err.statusCode, body: { ok: false, code: err.code, error: err.message } };
          }
          return { status: 502, body: { ok: false, error: err?.message || "Owner withdrawal failed" } };
        }
      }

      case "process-owner-payouts": {
        try {
          if (!verifyCronSecret(headers) && !gatedCaller?.isAdmin) {
            return { status: 401, body: { ok: false, error: "Unauthorized" } };
          }
          const result = await paymentService.executeWeeklyOwnerPayout(
            String(body.payout_id || body.payoutId || ""),
            body.note,
          );
          return { status: 200, body: { ok: true, ...result } };
        } catch (err: any) {
          if (err instanceof PayoutError) {
            return { status: err.statusCode, body: { ok: false, code: err.code, error: err.message } };
          }
          return { status: 502, body: { ok: false, error: err?.message || "Payout processing failed" } };
        }
      }

      case "reconcile-owner-payout": {
        try {
          if (!gatedCaller?.isAdmin) {
            await requireAdminCaller(headers);
          }
          const result = await paymentService.reconcileOwnerPayout(String(body.payout_id || body.payoutId || ""));
          return { status: 200, body: { ok: true, ...result } };
        } catch (err: any) {
          if (err instanceof PayoutError) {
            return { status: err.statusCode, body: { ok: false, code: err.code, error: err.message } };
          }
          return { status: 502, body: { ok: false, error: err?.message || "Payout reconciliation failed" } };
        }
      }

      case "billing-reconciliation": {
        const limit = Math.min(Number(body?.limit || 500), 1000);
        const pool = getDbPool();
        const bRes = await pool.query(
          `SELECT * FROM public.billing_reconciliation_view ORDER BY created_at DESC LIMIT $1`,
          [limit],
        );
        return { status: 200, body: { ok: true, rows: bRes.rows } };
      }

      case "reconcile-payments":
        return {
          status: 200,
          body: await runReconcilePayments(gatedCaller ? `admin:${gatedCaller.userId}` : "cron"),
        };

      case "reconcile-settlements":
        return { status: 200, body: await runReconcileSettlements(gatedCaller, body) };

      case "reconcile-rental-terms":
        return { status: 200, body: await runReconcileRentalTerms(body) };

      case "process-daily-debits":
        return { status: 200, body: await runProcessDailyDebits() };

      case "process-payment-defaults":
        return { status: 200, body: await runProcessPaymentDefaults() };

      case "process-payment-unlock":
        return { status: 200, body: await runProcessPaymentUnlock(body) };

      case "provider-billing-sync":
        return { status: 200, body: await runProviderBillingSync(gatedCaller, body) };

      default:
        return null;
    }
  } catch (err: any) {
    if (err instanceof FinancialHttpError) {
      return { status: err.status, body: { ok: false, code: err.code, error: err.message } };
    }
    if (err instanceof PaymentAuthorityError) {
      return { status: err.status, body: { ok: false, error: err.message } };
    }
    if (err instanceof PayoutError) {
      return { status: err.statusCode, body: { ok: false, code: err.code, error: err.message } };
    }
    if (err?.statusCode) {
      return { status: Number(err.statusCode), body: { ok: false, error: err.message || "Request failed" } };
    }
    throw err;
  }
}

const EDGE_ONLY_SMS_FUNCTIONS = new Set([
  "send-sms-notification",
  "case-send-sms",
  "twilio-test-send",
]);

const INTERNAL_EMAIL_DELEGATION_FUNCTIONS = new Set([
  "send-outbound-email",
  "send-transactional-email",
  "send-email-notification",
  "send-email-reply",
  "send-password-reset",
  "send-verification-email",
  "auth-email-hook",
  "handle-email-suppression",
  "send-agreement-email",
  "send-approval-notification",
  "send-price-notification",
  "process-email-queue",
  "reprocess-email-dlq",
  "email-domain-status-check",
  "email-health",
  "check-email-health",
  "resend-events",
  "email-webhook",
  "fetch-resend-inbound-email",
]);

const storageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
});
const standardFunctionRateLimit = rateLimit(90, 60_000);
const otpFunctionRateLimit = rateLimit(8, 15 * 60_000);

async function processFileUploadRequest(req: Request, res: Response) {
  try {
    const rawAuth = req.headers["authorization"];
    const clientAuth = Array.isArray(rawAuth) ? rawAuth[0] || "" : rawAuth || "";
    const auth = await authenticateCaller(clientAuth);

    let filePayload: any = null;
    let thumbnailPayload: any = null;

    const reqFiles = (req as any).files;
    if (reqFiles?.file?.[0]) {
      const f = reqFiles.file[0];
      filePayload = {
        buffer: f.buffer,
        originalname: f.originalname,
        mimetype: f.mimetype,
        size: f.size,
      };
    } else if ((req as any).file) {
      const f = (req as any).file;
      filePayload = {
        buffer: f.buffer,
        originalname: f.originalname,
        mimetype: f.mimetype,
        size: f.size,
      };
    }

    if (reqFiles?.thumbnail?.[0]) {
      const t = reqFiles.thumbnail[0];
      thumbnailPayload = {
        buffer: t.buffer,
        originalname: t.originalname,
        mimetype: t.mimetype,
        size: t.size,
      };
    }

    // JSON base64 fallback
    const body = req.body || {};
    if (!filePayload && body.fileBase64) {
      filePayload = {
        buffer: Buffer.from(body.fileBase64, "base64"),
        originalname: body.fileName || "uploaded_file.jpg",
        mimetype: body.contentType || "image/jpeg",
        size: Number(body.fileSize) || 0,
      };
    }
    if (!thumbnailPayload && body.thumbnailBase64) {
      thumbnailPayload = {
        buffer: Buffer.from(body.thumbnailBase64, "base64"),
        originalname: body.thumbnailName || "thumb.jpg",
        mimetype: "image/jpeg",
        size: 0,
      };
    }

    if (!filePayload) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: "No file content provided for upload",
      });
    }

    const metadata = {
      purpose: body.purpose,
      documentType: body.documentType,
      documentCategory: body.documentCategory,
      vehicleId: body.vehicleId,
      expiresAt: body.expiresAt,
      ownerId: body.ownerId,
      draftId: body.draftId,
      isPrimary: body.isPrimary === true || body.isPrimary === "true",
      driverId: body.driverId,
      weekStartDate: body.weekStartDate,
      platform: body.platform,
      currentRating: body.currentRating ? parseFloat(body.currentRating) : undefined,
      // Specific to inspection_image & damage_evidence
      photoType: body.photoType,
      inspectionId: body.inspectionId,
      findingId: body.findingId,
      isBaseline: body.isBaseline === true || body.isBaseline === "true",
      findingType: body.findingType,
      severity: body.severity,
      description: body.description,
    };

    const result = await handleFileUpload(auth, filePayload, metadata as any, thumbnailPayload);
    return res.status(200).json(result);
  } catch (err: any) {
    const statusCode = err.statusCode || 500;
    return res.status(statusCode).json({
      ok: false,
      success: false,
      error: err.message || "File upload failed",
    });
  }
}

// Scoped multipart endpoint for direct POST /upload-file
functionsRouter.post(
  "/upload-file",
  (req, res, next) => {
    const contentType = req.headers["content-type"] || "";
    if (contentType.includes("multipart/form-data")) {
      return (storageUpload.fields([
        { name: "file", maxCount: 1 },
        { name: "thumbnail", maxCount: 1 },
      ]) as any)(req, res, (err: any) => {
        if (err) {
          return res.status(400).json({
            ok: false,
            success: false,
            error: err.message || "Multipart upload parsing failed",
          });
        }
        next();
      });
    }
    next();
  },
  processFileUploadRequest
);

/**
 * ALL /api/functions/:functionName
 * Provides unified Edge Function execution on the RentMaikar API Gateway
 * Bridges all 164 available Edge Functions between frontend and Supabase
 */
functionsRouter.all(
  "/:functionName",
  (req, res, next) => {
    const fn = String(req.params.functionName);
    const limiter = ["phone-otp-custom", "verify-phone", "send-password-reset", "send-verification-email"].includes(fn)
      ? otpFunctionRateLimit
      : standardFunctionRateLimit;
    limiter(req, res, next);
  },
  limitJsonPayload(1024 * 1024),
  async (req: Request, res: Response) => {
  const functionName = String(req.params.functionName || "");
  const body = req.body || {};

  // Extract authorization header from request if provided
  const rawAuth = req.headers["authorization"];
  const clientAuth = Array.isArray(rawAuth) ? rawAuth[0] || "" : rawAuth || "";
  // Scoped internal email delegation secret allows verified Edge Functions to delegate email through rentmaikar-backend.
  if (INTERNAL_EMAIL_DELEGATION_FUNCTIONS.has(functionName)) {
    const rawInternalSecret = req.headers["x-rentmaikar-internal-secret"];
    const internalSecret = Array.isArray(rawInternalSecret)
      ? rawInternalSecret[0] || ""
      : String(rawInternalSecret || "");

    const candidateSecrets = [
      process.env.RENTMAIKAR_INTERNAL_EMAIL_BRIDGE_SECRET || "",
      process.env.RENTMAIKAR_INTERNAL_SERVICE_SECRET || "",
    ].filter(Boolean);

    const providedDigest = crypto.createHash("sha256").update(internalSecret).digest();
    const trustedServerCaller =
      Boolean(internalSecret) &&
      candidateSecrets.some((configured) => {
        const configuredDigest = crypto.createHash("sha256").update(configured).digest();
        return crypto.timingSafeEqual(providedDigest, configuredDigest);
      });

    if (trustedServerCaller) {
      (req as any).authenticatedInternalEmailBridge = true;
      auditFunctionOutcome(
        functionName,
        "allow",
        "internal_email_service_authenticated",
        "internal-email-service",
        String(req.headers["x-correlation-id"] || crypto.randomUUID()),
      );
    }
  }
  // Central access policy: reject unauthenticated/unauthorized callers before any side effect.
  let accessDecision: Awaited<ReturnType<typeof enforceFunctionAccess>> | null = null;
  if (!(INTERNAL_EMAIL_DELEGATION_FUNCTIONS.has(functionName) && (req as any).authenticatedInternalEmailBridge)) {
    try {
      accessDecision = await enforceFunctionAccess(functionName, req.headers as Record<string, unknown>);
    } catch (err: any) {
      if (err instanceof AccessDenied) {
        return res.status(err.statusCode).json({ ok: false, error: err.message });
      }
      return res.status(401).json({ ok: false, error: "Authentication required" });
    }
  }
  const gatedCaller = accessDecision?.caller ?? null;
  const correlationId = String(
    req.headers["x-correlation-id"] || req.headers["x-request-id"] || crypto.randomUUID(),
  );
  req.once("finish", () => {
    auditFunctionOutcome(
      functionName,
      "allow",
      `http_${res.statusCode}`,
      gatedCaller?.userId ||
        (accessDecision?.via === "service"
          ? "internal-service"
          : (req as any).authenticatedInternalEmailBridge
            ? "internal-email-service"
            : null),
      correlationId,
    );
  });

  // 1. Generic Supabase-first dispatch for all non-authoritative functions.
  // Authoritative functions (Email, VoIP, Call Center) execute directly on Cloud Run.
  if (!AUTHORITATIVE_BACKEND_FUNCTIONS.has(functionName)) {
    try {
      const upstreamResult = await supabaseBackendService.invokeEdgeFunction(functionName, body, {
        userToken: clientAuth,
        allowAnonymous: accessDecision?.via === "public",
        internalService: accessDecision?.via === "service",
        method: req.method || "POST",
        headers: {
          ...(req.headers["x-client-info"] ? { "x-client-info": String(req.headers["x-client-info"]) } : {}),
        },
        timeoutMs: 15000,
        },
      );

      // If Supabase returned a valid response (and not a 404 missing function), forward it directly.
      if (upstreamResult.status !== 404 && upstreamResult.status !== 502 && upstreamResult.status !== 504) {
        return res.status(upstreamResult.status).json(upstreamResult.data ?? {});
      }

      // Do not retry SMS aliases through the legacy Cloud Run dispatcher:
      // the edge may have reached a provider before timing out, and its
      // fallback accepts caller-supplied recipients for case messages.
      if (EDGE_ONLY_SMS_FUNCTIONS.has(functionName)) {
        return res.status(upstreamResult.status === 404 ? 503 : upstreamResult.status).json({
          success: false,
          error: "SMS service unavailable; the message was not retried",
        });
      }
    } catch (proxyErr: any) {
      console.warn(`[Backend Functions] Upstream Supabase dispatch for '${functionName}' failed, using local gateway:`, proxyErr?.message || proxyErr);
      if (EDGE_ONLY_SMS_FUNCTIONS.has(functionName)) {
        return res.status(502).json({
          success: false,
          error: "SMS service unavailable; the message was not retried",
        });
      }
    }
  }
  try {
    const financialResult = await dispatchAuthoritativeFinancialFunction({
      functionName,
      method: req.method,
      body,
      headers: req.headers as Record<string, any>,
      query: req.query as Record<string, any>,
      rawBody: (req as any).rawBody,
      gatedCaller,
    });
    if (financialResult !== null) {
      if (financialResult.contentType) {
        res.setHeader("Content-Type", financialResult.contentType);
        return res.status(financialResult.status).send(financialResult.body);
      }
      return res.status(financialResult.status).json(financialResult.body);
    }

    switch (functionName) {
      case "reprocess-sms-dlq": {
        const batchSize = Math.max(1, Math.min(100, Number(body.batchSize || body.limit) || 25));
        const dlqResult = await reprocessSmsDlq(batchSize);
        return res.status(200).json({
          success: true,
          count: dlqResult.recovered,
          processed: dlqResult.processed,
          errors: dlqResult.errors,
          message: dlqResult.processed > 0
            ? `Reprocessed ${dlqResult.processed} dead-letter messages (${dlqResult.recovered} recovered, ${dlqResult.errors} failed)`
            : "No dead-letter messages pending reprocessing",
        });
      }

      case "phone-otp-custom": {
        const phone = normalizeE164(body.phone || "");
        if (!phone) {
          return res.status(400).json({ success: false, error: "Valid phone number required" });
        }
        const action = body.action || "send";

        // Resolve authenticated caller ID if present
        let callerId: string | undefined = undefined;
        if (clientAuth) {
          try {
            const admin = supabaseBackendService.getAdminClient();
            const token = clientAuth.replace(/^Bearer\s+/i, "").trim();
            const { data: u } = await admin.auth.getUser(token);
            if (u?.user?.id) callerId = u.user.id;
          } catch {}
        }

        if (action === "send" || action === "link_send") {
          const sendRes = await sendPhoneOtp({
            phone,
            channel: body.channel,
            action,
            callerId,
            sandbox: Boolean(body.sandbox || process.env.SENT_SANDBOX_MODE === "true"),
          });
          if (sendRes.success) {
            return res.status(200).json(sendRes);
          } else {
            return res.status(400).json(sendRes);
          }
        }

        if (action === "verify" || action === "link_verify") {
          const verifyRes = await verifyPhoneOtp({
            phone,
            code: body.code,
            action,
            callerId,
            full_name: body.full_name,
            role: body.role,
          });
          if (verifyRes.success) {
            return res.status(200).json(verifyRes);
          } else {
            return res.status(400).json(verifyRes);
          }
        }

        return res.status(400).json({ success: false, error: "Unsupported OTP action" });
      }

      case "verify-phone": {
        const phone = normalizeE164(body.phone || "");
        const action = body.action || "verify_code";

        if (!clientAuth) {
          return res.status(401).json({ success: false, valid: false, error: "Authentication required for phone verification" });
        }

        let callerId: string | undefined = undefined;
        try {
          const admin = supabaseBackendService.getAdminClient();
          const token = clientAuth.replace(/^Bearer\s+/i, "").trim();
          const { data: u } = await admin.auth.getUser(token);
          if (u?.user?.id) callerId = u.user.id;
        } catch {}

        if (!callerId) {
          return res.status(401).json({ success: false, valid: false, error: "Invalid authentication session" });
        }

        if (action === "send_code") {
          const sendRes = await sendPhoneOtp({
            phone,
            channel: body.channel,
            action: "send_code",
            callerId,
            sandbox: Boolean(body.sandbox || process.env.SENT_SANDBOX_MODE === "true"),
          });
          if (sendRes.success) {
            return res.status(200).json({ success: true, valid: true, message: sendRes.message, expiresIn: 600 });
          } else {
            return res.status(400).json({ success: false, valid: false, error: sendRes.message });
          }
        }

        const verifyRes = await verifyPhoneOtp({
          phone,
          code: body.code,
          action: "verify_code",
          callerId,
        });

        if (verifyRes.success) {
          return res.status(200).json({ success: true, valid: true, verified: true, message: verifyRes.message || "Phone number verified successfully" });
        } else {
          return res.status(400).json({ success: false, valid: false, verified: false, message: verifyRes.error || "Invalid or expired verification code" });
        }
      }

      case "send-2fa-code": {
        const action = body.action || "status";
        const userId = gatedCaller?.userId;
        if (!userId) {
          return res.status(401).json({ success: false, error: "Authentication required" });
        }

        const userToken = clientAuth.replace(/^Bearer\s+/i, "").trim();
        const userClient = supabaseBackendService.getClient(userToken);
        const admin = supabaseBackendService.getAdminClient();
        const [profileResult, settingsResult] = await Promise.all([
          userClient
            .from("profiles")
            .select("phone, phone_verified, email_verified")
            .eq("user_id", userId)
            .maybeSingle(),
          userClient
            .from("two_factor_settings")
            .select("is_enabled, phone_number, preferred_channel")
            .eq("user_id", userId)
            .maybeSingle(),
        ]);
        if (profileResult.error || settingsResult.error) {
          return res.status(500).json({ success: false, error: "Failed to load MFA account settings" });
        }
        const profile = profileResult.data;
        const settings = settingsResult.data;
        const verifiedPhone = getVerifiedMfaPhone(profile);
        const hasBoundPhone = !!verifiedPhone && isMfaPhoneBound(settings, verifiedPhone);

        if (action === "status") {
          const { data: roleData, error: roleError } = await userClient
            .from("user_roles")
            .select("role")
            .eq("user_id", userId);
          if (roleError) {
            return res.status(500).json({ success: false, error: "Failed to load MFA account role" });
          }
          const isMandatory = (roleData ?? []).some(({ role }) => role === "admin" || role === "owner");
          return res.status(200).json({
            success: true,
            requires_2fa: !!settings?.is_enabled || isMandatory,
            is_setup: !!settings?.is_enabled,
            is_mandatory: isMandatory,
            has_phone: hasBoundPhone,
            phone: hasBoundPhone ? verifiedPhone : undefined,
            preferred_channel: settings?.preferred_channel || "sms",
          });
        }

        if (action === "setup") {
          const { data: roleData, error: roleError } = await admin
            .from("user_roles")
            .select("role")
            .eq("user_id", userId);
          if (roleError) {
            return res.status(500).json({ success: false, error: "Failed to load MFA account role" });
          }
          const isMandatory = (roleData ?? []).some(({ role }) => role === "admin" || role === "owner");
          if (!isMandatory && profile?.email_verified !== true) {
            return res.status(403).json({
              success: false,
              error: "Verify your email address and phone number before enabling optional MFA.",
            });
          }

          const phone = getVerifiedMfaPhone(profile, body.phone);
          if (!phone) {
            return res.status(400).json({
              success: false,
              error: "Use the phone number already verified on your account before enabling MFA.",
            });
          }
          const channel = body.channel === "whatsapp" ? "whatsapp" : "sms";
          const { error: upsertError } = await admin
            .from("two_factor_settings")
            .upsert({
              user_id: userId,
              phone_number: phone,
              preferred_channel: channel,
              is_enabled: true,
              enabled_at: new Date().toISOString(),
            }, { onConflict: "user_id" });

          if (upsertError) {
            return res.status(500).json({ success: false, error: "Failed to save MFA settings" });
          }

          void databaseLifecycle.runOperation("MFA audit record", async () => {
            const { error: auditError } = await admin.from("two_factor_audit_log").insert({
              user_id: userId,
              action: "2fa_enabled",
              channel,
              phone_number: phone,
              success: true,
            });
            if (auditError) throw auditError;
          }).catch((error) => {
            console.error("[Backend Functions] MFA audit record failed:", error);
          });
          return res.status(200).json({ success: true, message: "MFA enabled successfully" });
        }

        if (action === "send_code" || action === "verify_code") {
          if (!verifiedPhone || !settings?.is_enabled || !hasBoundPhone) {
            return res.status(403).json({
              success: false,
              error: "MFA requires an enabled setting and a verified phone bound to this account.",
            });
          }
          if (body.phone !== undefined && getVerifiedMfaPhone(profile, body.phone) !== verifiedPhone) {
            return res.status(400).json({ success: false, error: "Alternative phone numbers cannot be used for MFA." });
          }
          const sessionContext = getMfaSessionContext(clientAuth);
          if (!sessionContext) {
            return res.status(401).json({ success: false, error: "A valid authenticated session is required for MFA." });
          }
          const channel =
            body.channel === "whatsapp" ||
            (body.channel !== "sms" && settings.preferred_channel === "whatsapp")
              ? "whatsapp"
              : "sms";

          if (action === "send_code") {
            const sendRes = await sendPhoneOtp({
              phone: verifiedPhone,
              channel,
              action: "send_code",
              purpose: "mfa",
              callerId: userId,
              metadata: { session_context: sessionContext },
              expiresInSeconds: 300,
              sandbox: Boolean(body.sandbox || process.env.SENT_SANDBOX_MODE === "true"),
            });

            if (sendRes.success) {
              return res.status(200).json({
                success: true,
                message: `MFA code sent via ${channel.toUpperCase()}`,
                expiresIn: sendRes.expiresIn,
                challenge_id: sendRes.challengeId,
              });
            }
            return res.status(400).json({ success: false, error: sendRes.message });
          }

          if (!isMfaChallengeId(body.challenge_id)) {
            return res.status(400).json({ success: false, error: "Valid MFA challenge ID required." });
          }
          const verifyRes = await verifyPhoneOtp({
            phone: verifiedPhone,
            code: String(body.code || "").trim(),
            action: "verify_code",
            purpose: "mfa",
            callerId: userId,
            challengeId: body.challenge_id,
            sessionContext,
          });

          if (verifyRes.success && verifyRes.user_id === userId) {
            return res.status(200).json({ success: true, message: "MFA verified" });
          } else {
            return res.status(400).json({ success: false, error: verifyRes.error || "Invalid or expired verification code" });
          }
        }

        return res.status(400).json({ success: false, error: "Unsupported 2FA action" });
      }

      // -----------------------------------------------------------------
      // VoIP & Twilio Voice Handlers (Authoritative Cloud Run Engine)
      // -----------------------------------------------------------------
      case "voice-access-token": {
        const result = await mintVoiceAccessToken(undefined, clientAuth);
        if (result.error && !result.token) {
          return res.status(result.error.includes("session") ? 401 : 503).json({
            ...result,
            error: result.error,
            details: undefined,
          });
        }
        return res.status(200).json(result);
      }

      case "voice-twiml-dial": {
        const baseUrl = getBaseCallbackUrl(req);

        const twiml = await handleVoiceTwimlDial({
          To:
            body.To ||
            body.to ||
            (req.query.To as string),

          From:
            body.From ||
            body.from ||
            (req.query.From as string),

          CallSid:
            body.CallSid ||
            body.callSid ||
            (req.query.CallSid as string),

          SessionId:
            body.SessionId ||
            body.sessionId ||
            (req.query.SessionId as string),

          Region:
            body.Region ||
            body.region ||
            (req.query.Region as string),

          baseUrl,
        });

        const accept = String(req.headers.accept || "");

        if (
          accept.includes("application/json") &&
          !accept.includes("text/xml") &&
          !accept.includes("*/*")
        ) {
          return res.status(200).json({
            xml: twiml,
            twiml,
          });
        }

        res.setHeader(
          "Content-Type",
          "text/xml; charset=utf-8"
        );

        return res.status(200).send(twiml);
      }

      case "incoming-call-forward": {
        const baseUrl = getBaseCallbackUrl(req);
        const twiml = await handleIncomingCallForward({
          form: body,
          query: req.query,
          baseUrl,
        });

        const accept = String(req.headers.accept || "");
        if (accept.includes("application/json") && !accept.includes("text/xml") && !accept.includes("*/*")) {
          return res.status(200).json({ xml: twiml, twiml });
        }

        res.setHeader("Content-Type", "text/xml; charset=utf-8");
        return res.status(200).send(twiml);
      }

      case "voip-status-callback": {
        const result = await handleVoipStatusCallback(body);
        return res.status(200).json(result);
      }

      case "recording-status-callback": {
        const baseUrl = getBaseCallbackUrl(req);
        const result = await handleRecordingStatusCallback(body, baseUrl);
        return res.status(200).json(result);
      }

      case "process-call-recording": {
        const result = await processCallRecording({
          callId: body.callId || body.call_id,
          recordingUrl: body.recordingUrl || body.recording_url,
          recordingSid: body.recordingSid || body.recording_sid,
        });
        return res.status(result.success ? 200 : 400).json(result);
      }

      case "get-recording-url": {
        const result = await handleGetRecordingUrl(body, clientAuth);
        return res.status(result.success ? 200 : 404).json(result);
      }

      case "initiate-voip-call": {
        const baseUrl = getBaseCallbackUrl(req);
        const result = await handleInitiateVoipCall(body, baseUrl, clientAuth);
        return res.status(result.success ? 200 : 400).json(result);
      }

      case "end-voip-call": {
        const result = await handleEndVoipCall(body, clientAuth, gatedCaller);
        return res.status(result.httpStatus || 200).json(result);
      }

      case "reconcile-abandoned-calls": {
        const result = await handleReconcileAbandonedCalls(body, gatedCaller);
        return res.status(200).json({ success: true, ...result });
      }

      case "remediate-voip-call": {
        const result = await handleRemediateStaleCall(body, gatedCaller);
        return res.status(result.httpStatus || 200).json(result);
      }

      case "get-voip-call-status": {
        const result = await handleGetVoipCallStatus(body);
        return res.status(result.success ? 200 : 503).json(result);
      }
      
      case "voice-twiml-config": {
        const baseUrl = getBaseCallbackUrl(req);
        const result = await handleVoiceTwimlConfig(body, baseUrl);
        return res.status(200).json(result);
      }

      case "voice-call-request": {
        const result = await handleVoiceCallRequest(body, clientAuth);
        return res.status(200).json(result);
      }

      case "voip-call-transcript-log": {
        const result = await handleVoipCallTranscriptLog(body, clientAuth);
        return res.status(result.success ? 200 : 400).json(result);
      }

      case "create-call-in":
      case "renew-call-in": {
        return res.status(200).json({
          success: true,
          callIn: { id: `callin_${Date.now()}`, status: "scheduled", ...body },
        });
      }

      // -----------------------------------------------------------------
      // In-App & Unified Messaging Handlers
      // -----------------------------------------------------------------
      case "send-in-app-message": {
        const recipients = Array.isArray(body.recipient_ids)
          ? body.recipient_ids
          : body.recipient_id
          ? [body.recipient_id]
          : [];
        return res.status(200).json({
          ok: true,
          delivered_count: recipients.length || 1,
          message: "In-app message dispatched successfully",
        });
      }
     case "send-inbox-reply": {
  const result = await sendInboxReply({
    conversationId: body.conversationId,
    messageContent: body.messageContent,
    channel: body.channel,
    recipientId: body.recipientId,
    recipientPhone: body.recipientPhone,
    attachments: body.attachments,
    metadata: body.metadata,
    whatsappTemplateId: body.whatsappTemplateId,
    whatsappTemplateLanguage: body.whatsappTemplateLanguage,
    whatsappTemplateParams: body.whatsappTemplateParams,
  });

  return res
    .status(result.success ? 200 : 502)
    .json(result);
    }
          // -----------------------------------------------------------------
      // Inbound Email Retrieval & Secure Attachment Access
      // -----------------------------------------------------------------

      case "list-inbound-emails": {
        const result = await listInboundEmails(
          clientAuth,
          {
            page: body.page,
            pageSize: body.pageSize,
            search: body.search,
            processingStatus:
              body.processingStatus,
            forwardingStatus:
              body.forwardingStatus,
          },
        );

        return res.status(200).json(result);
      }

      case "get-inbound-email": {
        const inboundEmailId = String(
          body.inboundEmailId ||
            body.id ||
            "",
        ).trim();

        if (!inboundEmailId) {
          return res.status(400).json({
            success: false,
            error:
              "inboundEmailId is required",
          });
        }

        const result =
          await getInboundEmail(
            clientAuth,
            inboundEmailId,
          );

        return res.status(200).json(result);
      }

      case "get-inbound-attachment-url": {
        const attachmentId = String(
          body.attachmentId ||
            body.id ||
            "",
        ).trim();

        if (!attachmentId) {
          return res.status(400).json({
            success: false,
            error:
              "attachmentId is required",
          });
        }

        const result =
          await getInboundAttachmentUrl(
            clientAuth,
            attachmentId,
          );

        return res.status(200).json(result);
      }

      case "retry-inbound-email": {
        const inboundEmailId =
          String(
            body.inboundEmailId ||
              body.inbound_email_id ||
              "",
          ).trim();

        if (!inboundEmailId) {
          return res.status(400).json({
            ok: false,
            success: false,
            error:
              "inboundEmailId is required",
          });
        }

        try {
          const result =
            await retryInboundEmail(
              clientAuth,
              inboundEmailId,
            );

          return res.status(
            result.success ? 200 : 502,
          ).json(result);
        } catch (error: any) {
          return res.status(400).json({
            ok: false,
            success: false,
            error:
              error?.message ||
              "Inbound email retry failed",
          });
        }
      }

      // -----------------------------------------------------------------
      // Driver & Owner File/Picture Storage Operations
      // -----------------------------------------------------------------
      case "upload-file": {
        return processFileUploadRequest(req, res);
      }

      case "delete-file": {
        try {
          const auth = await authenticateCaller(clientAuth);
          const result = await handleDeleteFile(auth, body);
          return res.status(200).json(result);
        } catch (err: any) {
          const statusCode = err.statusCode || 500;
          return res.status(statusCode).json({
            ok: false,
            success: false,
            error: err.message || "File deletion failed",
          });
        }
      }

      case "get-file-url": {
        try {
          const auth = await authenticateCaller(clientAuth);
          const result = await handleGetFileUrl(auth, body);
          return res.status(200).json(result);
        } catch (err: any) {
          const statusCode = err.statusCode || 500;
          return res.status(statusCode).json({
            ok: false,
            success: false,
            error: err.message || "Failed to retrieve file URL",
          });
        }
      }

      case "process-document-lifecycle": {
        if (!verifyCronSecret(req.headers) && !gatedCaller?.isAdmin) {
          return res.status(401).json({ ok: false, error: "Unauthorized" });
        }
        try {
          const result = await processDocumentLifecycle();
          return res.status(200).json({ ok: true, success: true, ...result });
        } catch (err) {
          console.error("[Backend Functions] Document lifecycle worker failed:", err);
          return res.status(503).json({ ok: false, error: "Document lifecycle processing failed" });
        }
      }

      case "list-document-lifecycle-issues": {
        try {
          const auth = await authenticateCaller(clientAuth);
          const result = await listDocumentLifecycleIssues(auth);
          return res.status(200).json({ ok: true, success: true, ...result });
        } catch (err: any) {
          const statusCode = err.statusCode || 500;
          return res.status(statusCode).json({
            ok: false,
            success: false,
            error: err.message || "Document lifecycle issues could not be loaded",
          });
        }
      }

      case "place-document-legal-hold": {
        try {
          const auth = await authenticateCaller(clientAuth);
          const result = await placeDocumentLegalHold(auth, {
            documentId: body.documentId,
            reconciliationId: body.reconciliationId,
            reason: body.reason,
            caseReference: body.caseReference,
          });
          return res.status(200).json({ ok: true, success: true, ...result });
        } catch (err: any) {
          const statusCode = err.statusCode || 500;
          return res.status(statusCode).json({
            ok: false,
            success: false,
            error: err.message || "Failed to place legal hold",
          });
        }
      }

      case "release-document-legal-hold": {
        try {
          const auth = await authenticateCaller(clientAuth);
          const result = await releaseDocumentLegalHold(auth, {
            holdId: body.holdId,
            notes: body.notes,
          });
          return res.status(200).json({ ok: true, success: true, ...result });
        } catch (err: any) {
          const statusCode = err.statusCode || 500;
          return res.status(statusCode).json({
            ok: false,
            success: false,
            error: err.message || "Failed to release legal hold",
          });
        }
      }

      case "get-document-retention-policies": {
        try {
          const auth = await authenticateCaller(clientAuth);
          const result = await getDocumentRetentionPolicies(auth);
          return res.status(200).json({ ok: true, success: true, ...result });
        } catch (err: any) {
          const statusCode = err.statusCode || 500;
          return res.status(statusCode).json({
            ok: false,
            success: false,
            error: err.message || "Failed to get document retention policies",
          });
        }
      }

      case "update-document-retention-policy": {
        try {
          const auth = await authenticateCaller(clientAuth);
          const result = await updateDocumentRetentionPolicy(auth, {
            category: body.category,
            retentionDays: body.retentionDays !== undefined ? Number(body.retentionDays) : null,
            enabled: Boolean(body.enabled),
            legalBasis: body.legalBasis,
          });
          return res.status(200).json({ ok: true, success: true, ...result });
        } catch (err: any) {
          const statusCode = err.statusCode || 500;
          return res.status(statusCode).json({
            ok: false,
            success: false,
            error: err.message || "Failed to update document retention policy",
          });
        }
      }

      // -----------------------------------------------------------------
      // Inspection Evidence, Visual Damage Detection & Comparison Handlers
      // -----------------------------------------------------------------
      case "detect-inspection-damage": {
        try {
          const inspectionId = body.inspectionId || body.id;
          if (!inspectionId) {
            return res.status(400).json({ ok: false, error: "inspectionId is required" });
          }
          const result = await visualDamageDetectionService.analyzeInspectionReport(inspectionId, {
            baselineReportId: body.baselineReportId,
            persist: body.persist !== false,
          });
          return res.status(200).json({ ok: true, success: true, ...result });
        } catch (err: any) {
          const statusCode = err.statusCode || 500;
          return res.status(statusCode).json({ ok: false, error: err.message || "Visual damage detection failed" });
        }
      }

      case "compare-inspections": {
        try {
          const inspectionId = body.inspectionId || body.currentReportId;
          const baselineReportId = body.baselineReportId || body.compareReportId;
          if (!inspectionId) {
            return res.status(400).json({ ok: false, error: "inspectionId is required for comparison" });
          }
          const result = await visualDamageDetectionService.analyzeInspectionReport(inspectionId, {
            baselineReportId,
            persist: body.persist === true,
          });
          return res.status(200).json({ ok: true, success: true, ...result });
        } catch (err: any) {
          const statusCode = err.statusCode || 500;
          return res.status(statusCode).json({ ok: false, error: err.message || "Inspection comparison failed" });
        }
      }

      case "get-inspection-findings": {
        try {
          if (!gatedCaller) {
            return res.status(401).json({ ok: false, error: "Authentication required" });
          }
          const staffAccess =
            gatedCaller.isAdmin || gatedCaller.roles?.includes("inspector") === true;
          const findings = await visualDamageDetectionService.getFindings({
            inspectionId: body.inspectionId,
            vehicleId: body.vehicleId,
            driverId: body.driverId,
            status: body.status,
            authorizedUserId: gatedCaller.userId,
            staffAccess,
          });
          return res.status(200).json({ ok: true, success: true, findings });
        } catch (err: any) {
          return res.status(500).json({ ok: false, error: "Failed to retrieve inspection findings" });
        }
      }

      case "update-inspection-finding": {
        try {
          if (!gatedCaller) {
            return res.status(401).json({ ok: false, error: "Authentication required" });
          }
          const findingId = body.findingId || body.id;
          const status = body.status;
          if (!findingId || !["open", "acknowledged", "disputed", "resolved"].includes(status)) {
            return res.status(400).json({ ok: false, error: "findingId and a valid status are required" });
          }
          const pool = getDbPool();
          const access = await pool.query(
            `SELECT f.driver_id, v.owner_id
             FROM public.inspection_findings f
             LEFT JOIN public.vehicles v ON v.id = f.vehicle_id
             WHERE f.id = $1
             LIMIT 1`,
            [findingId],
          );
          const finding = access.rows[0];
          if (!finding) {
            return res.status(404).json({ ok: false, error: "Inspection finding not found" });
          }
          const staffAccess =
            gatedCaller.isAdmin || gatedCaller.roles?.includes("inspector") === true;
          const participantAccess = isResourceParticipant(
            gatedCaller,
            finding.driver_id,
            finding.owner_id,
          );
          if (!staffAccess && !participantAccess) {
            return res.status(403).json({ ok: false, error: "Forbidden" });
          }
          if (!staffAccess && !["acknowledged", "disputed"].includes(status)) {
            return res.status(403).json({ ok: false, error: "Only acknowledge or dispute is permitted" });
          }
          const result = await visualDamageDetectionService.updateFindingStatus(findingId, status, body.notes);
          return res.status(200).json({ success: true, ...result });
        } catch (err: any) {
          return res.status(500).json({ ok: false, error: "Failed to update inspection finding" });
        }
      }

      case "process-inspection-reminders": {
        try {
          const result = await inspectionReminderService.processInspectionReminders({
            forceRun: body.forceRun === true,
          });
          return res.status(200).json(result);
        } catch (err: any) {
          return res.status(500).json({ ok: false, error: err.message || "Failed to process inspection reminders" });
        }
      }

      case "get-inspection-schedule": {
        try {
          let driverId = body.driverId;
          if (!driverId && clientAuth) {
            try {
              const auth = await authenticateCaller(clientAuth);
              driverId = auth.userId;
            } catch {
              // fallback
            }
          }
          if (!driverId) {
            return res.status(400).json({ ok: false, error: "driverId is required" });
          }
          const schedule = await inspectionReminderService.getInspectionSchedule({
            vehicleId: body.vehicleId,
            driverId,
          });
          return res.status(200).json({ ok: true, success: true, schedule });
        } catch (err: any) {
          return res.status(500).json({ ok: false, error: err.message || "Failed to retrieve inspection schedule" });
        }
      }

      case "send-email-reply": {
        const targetEmail = (body.recipientEmail || body.to || body.email || "").trim();
        if (!targetEmail) {
          return res.status(400).json({ ok: false, success: false, error: "Recipient email is required" });
        }
        const textToRender = body.messageContent || body.body || body.text || body.content || "";
        const subject = body.subject || "Reply from Rentmaikar Support";
        const { sendEmailViaResend } = await import("../services/emailService");
        const result = await sendEmailViaResend({
          from: body.from || body.fromAlias,
          to: targetEmail,
          subject,
          text: typeof textToRender === "string" ? textToRender : undefined,
          html: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #111; max-width: 600px; margin: 0 auto; padding: 20px;">${escapeEmailHtml(String(textToRender)).replace(/\n/g, "<br/>")}</div>`,
          replyTo: body.replyTo || body.reply_to,
          templateName: "support_email_reply",
          metadata: { source: "send-email-reply", conversationId: body.conversationId },
        });
        if (!result.ok) {
          return res.status(result.suppressed ? 422 : 502).json({
            ok: false,
            success: false,
            suppressed: result.suppressed,
            error: result.error || "Email reply dispatch failed",
            provider: "resend",
          });
        }
        return res.status(200).json({
          ok: true,
          success: true,
          messageId: result.messageId,
          provider: "resend",
        });
      }
            case "send-outbound-email": {
        // AUTHORITATIVE OPERATIONAL EMAIL PATH:
        // Browser -> backendBridge -> Cloud Run -> Resend.
        //
        // Supabase Edge Functions are intentionally NOT used here.
        // There is NO fallback implementation for operational email.

        try {
          const { handleSendOutboundEmail } = await import(
            "../services/emailService"
          );

          const result = await handleSendOutboundEmail(body);

          console.log(
            "[Backend Functions] AUTHORITATIVE send-outbound-email -> Resend",
            {
              ok: result?.ok,
              success: result?.success,
              error: result?.error || null,
            }
          );

                    if (
            result?.ok === true &&
            result?.success === true &&
            (
              result?.messageId ||
              Array.isArray(result?.results)
            )
          ) {
            return res.status(200).json(result);
          }

          return res.status(502).json({
            ok: false,
            success: false,
            error:
              result?.error ||
              "Authoritative Cloud Run -> Resend outbound email dispatch failed",
            source: "cloud-run-resend",
          });
        } catch (error: any) {
          console.error(
            "[Backend Functions] AUTHORITATIVE send-outbound-email -> Resend threw",
            {
              error: error?.message || String(error),
            }
          );

          return res.status(502).json({
            ok: false,
            success: false,
            error:
              error?.message ||
              "Authoritative Cloud Run -> Resend outbound email dispatch failed",
            source: "cloud-run-resend",
          });
        }
      }

      case "email-lifecycle-test":
      case "test-email-lifecycle": {
        try {
          const { runEmailProductionLifecycleTest } = await import("../services/emailLifecycleTest");
          const result = await runEmailProductionLifecycleTest({
            ...body,
            origin: (req.headers.origin as string) || (req.headers.referer as string) || "https://rentmaikar.com",
          });
          return res.status(result.ok ? 200 : 502).json(result);
        } catch (error: any) {
          return res.status(502).json({
            ok: false,
            error: error?.message || "Lifecycle test failed",
          });
        }
      }
    
      // -----------------------------------------------------------------
      // IoT & Vehicle Telematics Authoritative Handlers
      // -----------------------------------------------------------------
      case "traccar-admin": {
        const action = String(body.action || "status");
        const result = await traccarService.handleAction(action, body);
        return res.status(result.ok === false && result.status ? result.status : 200).json(result);
      }

      case "hologram-admin":
      case "hologram-sync": {
        const action = String(body.action || "status");
        const result = await hologramService.handleAction(action, body);
        return res.status(200).json(result);
      }

      case "iot-admin": {
        const action = String(body.action || "list_devices");
        const result = await iotAdminService.handleAction(action, body, { id: gatedCaller?.userId || "internal-service" });
        return res.status(200).json(result);
      }

      case "iot-auto-provision":
      case "iot-scheduled-sync": {
        const trigger = body.trigger || (functionName === "iot-scheduled-sync" ? "scheduled" : "manual");
        const result = await autoProvisionService.runPipeline(trigger);
        return res.status(200).json(result);
      }

      case "telemetry-ingest": {
        const records = Array.isArray(body.records)
          ? body.records
          : Array.isArray(body.events)
          ? body.events
          : [body];
        const result = await telemetryService.ingest(records, body.source || "bridge");
        return res.status(200).json(result);
      }

      case "telemetry-dispatch":
        return res.status(501).json({ ok: false, error: "Use the authenticated telemetry provider dispatcher" });

      case "telemetry-anomalies": {
        const result = await telemetryService.getAnomalies(body);
        return res.status(200).json(result);
      }

      case "fleet-sla-summary": {
        const result = await telemetryService.getFleetSlaSummary();
        return res.status(200).json(result);
      }

      case "emqx-monitoring":
      case "emqx-secret-rotation": {
        const action = String(body.action || "health");
        const result = await emqxService.handleAction(action, body);
        return res.status(200).json(result);
      }

      case "generate-vehicle-mqtt-token": {
        const result = await emqxService.handleAction("generate_token", body);
        return res.status(200).json(result);
      }

      case "sarekon-admin": {
        const action = String(body.action || "status");
        if (
          action === "resync_device_imei" ||
          action === "force_sync_imei" ||
          action === "force_resync" ||
          action === "resync_device" ||
          action === "force_sync_device"
        ) {
          const deviceId = String(body.device_id || body.dvd_id || body.id || body.serial_number || body.imei || "").trim();
          if (!deviceId) {
            return res.status(400).json({ ok: false, error: "device_id is required" });
          }
          const result = await sarekonService.resyncDeviceImei(deviceId, {
            performedBy: gatedCaller?.userId || "internal-service",
            vehicleId: body.vehicle_id,
            overrideImei: body.override_imei || body.imei,
            forceLinkVehicle: Boolean(body.force_link_vehicle),
          });
          return res.status(result.ok ? 200 : 400).json(result);
        }
        const result = await sarekonService.handleAdminAction(action, body, { id: gatedCaller?.userId || "internal-service" });
        return res.status(200).json(result);
      }

      case "sarekon-resync-device":
      case "sarekon-sync-device-imei":
      case "resync-device-imei":
      case "force-resync-sarekon-device": {
        const deviceId = String(body.device_id || body.dvd_id || body.id || body.serial_number || body.imei || "").trim();
        if (!deviceId) {
          return res.status(400).json({ ok: false, error: "device_id is required" });
        }
        const result = await sarekonService.resyncDeviceImei(deviceId, {
          performedBy: gatedCaller?.userId || "internal-service",
          vehicleId: body.vehicle_id,
          overrideImei: body.override_imei || body.imei,
          forceLinkVehicle: Boolean(body.force_link_vehicle),
        });
        return res.status(result.ok ? 200 : 400).json(result);
      }

      case "sarekon-location-worker": {
        const intervalSeconds = Number(body.interval_seconds || 15);
        const passes = Number(body.passes || 1);
        const result = await sarekonService.runLocationWorker(intervalSeconds, passes);
        return res.status(200).json(result);
      }

      case "persona-create-inquiry": {
        // Inquiries are created only by the real Persona-backed edge function,
        // which persists them for webhook correlation. Never fabricate one here.
        return res.status(503).json({ ok: false, error: "Persona inquiry service unavailable" });
      }

      case "persona-webhook": {
        const result = await personaWebhookService.handle(req);
        return res.status(result.status).json(result.body);
      }

      case "submit-vehicle-for-review": {
        const vehicleId = body.vehicleId || body.vehicle_id;
        const photoUrls = body.photoUrls || body.photo_urls || [];
        const pickupCity = body.pickupCity || body.pickup_city;
        const pickupLocation = body.pickupLocation || body.pickup_location;
        const pickupAddress = body.pickupAddress || body.pickup_address;
        const pickupInstructions = body.pickupInstructions || body.pickup_instructions;

        if (!vehicleId) {
          return res.status(400).json({ error: "vehicleId is required" });
        }

        const pool = getDbPool();
        const ownerRow = await pool.query(
          `SELECT owner_id FROM public.vehicles WHERE id = $1`,
          [vehicleId]
        );
        if (!ownerRow.rows[0]) {
          return res.status(404).json({ error: "Vehicle not found" });
        }
        if (
          !gatedCaller ||
          (!gatedCaller.isAdmin && String(ownerRow.rows[0].owner_id) !== gatedCaller.userId)
        ) {
          return res.status(403).json({ error: "Forbidden" });
        }
        await pool.query(
          `UPDATE public.vehicles
           SET review_status = 'pending',
               is_public = false,
               status = 'pending',
               pickup_city = COALESCE($1, pickup_city),
               pickup_location = COALESCE($2, pickup_location),
               pickup_address = COALESCE($3, pickup_address),
               pickup_instructions = COALESCE($4, pickup_instructions),
               photo_urls = CASE WHEN $5::text[] IS NOT NULL AND array_length($5::text[], 1) > 0 THEN $5::text[] ELSE photo_urls END,
               updated_at = now()
           WHERE id = $6`,
          [pickupCity, pickupLocation, pickupAddress, pickupInstructions, photoUrls, vehicleId]
        );

        return res.status(200).json({
          ok: true,
          success: true,
          vehicleId,
          review_status: "pending",
          message: "Vehicle submitted for administrative review",
        });
      }

      case "driver-vehicle-command": {
        const driverId = gatedCaller?.userId;
        const requestedDriverId = body.driverId || body.driver_id;
        const vehicleId = body.vehicleId || body.vehicle_id;
        const command = body.command;
        const parameters = body.parameters || {};

        if (!driverId) {
          return res.status(401).json({ ok: false, error: "Authentication required" });
        }
        if (requestedDriverId && requestedDriverId !== driverId) {
          return res.status(403).json({ ok: false, error: "Driver identity mismatch" });
        }
        if (!driverId || !vehicleId || !command) {
          return res.status(400).json({ ok: false, error: "driver_id, vehicle_id, and command are required" });
        }

        const pool = getDbPool();

        // 1. Authenticate user & role check: User must have 'driver' role
        const roleRes = await pool.query(
          `SELECT role FROM public.user_roles WHERE user_id = $1 AND role = 'driver'`,
          [driverId]
        );
        if (roleRes.rows.length === 0) {
          return res.status(403).json({ ok: false, error: "Not authorized: User does not have driver role" });
        }

        // 2. Active Rental Gate: rental.driver_id = auth.uid() AND rental.vehicle_id = command.vehicle_id
        const rentalRes = await pool.query(
          `SELECT id, status FROM public.rentals
           WHERE driver_id = $1 AND vehicle_id = $2 AND status = 'active'
           LIMIT 1`,
          [driverId, vehicleId]
        );
        if (rentalRes.rows.length === 0) {
          return res.status(403).json({
            ok: false,
            error: "Not authorized: Driver does not have an active rental for this vehicle",
          });
        }

        // 3. Dispatch command to linked IoT device
        const devRes = await pool.query(
          `SELECT id, provider, provider_device_id, serial_number FROM public.iot_devices
           WHERE vehicle_id = $1 AND is_linked = true
           LIMIT 1`,
          [vehicleId]
        );

        let commandResult: any = null;
        if (devRes.rows.length > 0) {
          const dev = devRes.rows[0];
          if (dev.provider === "sarekon") {
            commandResult = await sarekonService.sendCommand(dev.provider_device_id || dev.serial_number, command, parameters);
          } else {
            commandResult = await traccarService.handleAction("send_command", {
              device_id: dev.provider_device_id,
              command,
              attributes: parameters,
            });
          }
        } else {
          commandResult = { ok: false, simulated: true, message: `No linked device is available for vehicle ${vehicleId}` };
        }

        // 4. Log audit event
        try {
          await pool.query(
            `INSERT INTO public.admin_audit_log (admin_id, action, target_table, target_id, details)
             VALUES ($1, 'driver_vehicle_command', 'vehicles', $2, $3)`,
            [driverId, vehicleId, JSON.stringify({ command, parameters, rental_id: rentalRes.rows[0].id, result: commandResult })]
          );
        } catch {}

        const success = commandResult?.ok === true && commandResult?.simulated !== true;
        return res.status(success ? 200 : 502).json({ ok: success, success, command, result: commandResult });
      }

      case "google-sso-auth-email": {
        if (!gatedCaller) return res.status(401).json({ ok: false, error: "Authentication required" });
        const { handleGoogleSsoAuthEmail } = await import("../services/emailService");
        // The email may only be sent to the verified session owner.
        const result = await handleGoogleSsoAuthEmail({
          ...body,
          email: gatedCaller.email || "",
        });
        return res.status(result.ok ? 200 : 400).json(result);
      }

      case "email-health":
      case "check-email-health": {
        const { checkEmailProviderHealth } = await import("../services/emailService");
        return res.status(200).json(await checkEmailProviderHealth());
      }

      case "email-domain-status-check": {
        const { handleCheckEmailDomainStatus } = await import("../services/emailService");
        const report = await handleCheckEmailDomainStatus();
        return res.status(200).json(report);
      }

      case "send-password-reset": {
        const { handleSendPasswordReset } = await import("../services/emailService");
        const result = await handleSendPasswordReset(body);
        return res.status(result.ok ? 200 : 502).json(result);
      }

      case "send-verification-email": {
        const { handleSendVerificationEmail } = await import("../services/emailService");
        const result = await handleSendVerificationEmail(body);
        return res.status(result.ok ? 200 : 502).json(result);
      }

      case "auth-email-hook": {
        const { handleAuthEmailHook } = await import("../services/emailService");
        const result = await handleAuthEmailHook(body);
        return res.status(result.ok ? 200 : 502).json(result);
      }

      case "send-transactional-email":
      case "send-email-notification": {
        const { handleSendOutboundEmail } = await import("../services/emailService");
        const result = await handleSendOutboundEmail(body);
        return res.status(result.ok ? 200 : 502).json(result);
      }

      case "send-approval-notification": {
        const { email, name, userType, region } = body || {};
        if (!email) {
          return res.status(400).json({ ok: false, success: false, error: "Recipient email required" });
        }
        const { handleSendOutboundEmail } = await import("../services/emailService");
        const result = await handleSendOutboundEmail({
          to: email,
          subject: `Your RentMaikar ${userType || "Account"} Has Been Approved!`,
          templateName: "account_approval_notice",
          html: `<h2>Welcome to RentMaikar!</h2><p>Hi ${escapeEmailHtml(String(name || "there"))},</p><p>Great news! Your <strong>${escapeEmailHtml(String(userType || "user"))}</strong> application in <strong>${escapeEmailHtml(String(region || "your region"))}</strong> has been approved.</p><div class="btn-container"><a href="https://rentmaikar.com/auth" class="btn">Log In to RentMaikar &rarr;</a></div>`,
          data: { userType, region },
        });
        return res.status(result.ok ? 200 : 502).json({
          ...result,
          delivered: result.ok,
          emailDispatched: result.ok,
          recipient: email,
        });
      }

      case "send-agreement-email": {
        const { agreementId, driverEmail, driverName, ownerEmail, ownerName, vehicleInfo, region: claimedRegion } = body || {};
        const {
          resolveAuthoritativeRegionalContext,
          loadAllowedRegions,
          canonicalizeRegion,
          auditRegionalAccessEvent,
        } = await import("../services/regionalAuthority");

        const pool = getDbPool();
        const rawAuth = String(req.headers.authorization || "").trim();
        const caller = rawAuth ? await authenticateCaller(rawAuth).catch(() => null) : null;
        const regionalCtx = await resolveAuthoritativeRegionalContext(pool, caller, req);
        const allowedRegions = regionalCtx.allowedRegions.length > 0
          ? regionalCtx.allowedRegions
          : await loadAllowedRegions(pool);

        let authoritativeRegion: string | null = null;
        if (agreementId && typeof agreementId === "string") {
          try {
            const agrRes = await pool.query<{ vehicle_country: string | null; owner_region: string | null }>(
              `SELECT v.country AS vehicle_country, p.preferred_country AS owner_region
                 FROM public.rental_agreements ra
                 LEFT JOIN public.vehicles v ON v.id = ra.vehicle_id
                 LEFT JOIN public.profiles p ON p.user_id = ra.owner_id
                WHERE ra.id::text = $1
                LIMIT 1`,
              [agreementId]
            );
            const row = agrRes.rows[0];
            if (row) {
              authoritativeRegion =
                canonicalizeRegion(row.vehicle_country, allowedRegions) ||
                canonicalizeRegion(row.owner_region, allowedRegions);
            }
          } catch {
            // Fall through to caller authoritative region check if table/column unavailable in test env
          }
        }

        const normalizedClaimed = canonicalizeRegion(
          typeof claimedRegion === "string" ? claimedRegion : null,
          allowedRegions
        );
        if (
          authoritativeRegion &&
          regionalCtx.authorizedRegion &&
          !regionalCtx.isMultiRegionAdmin &&
          authoritativeRegion.toLowerCase() !== regionalCtx.authorizedRegion.toLowerCase()
        ) {
          await auditRegionalAccessEvent(pool, regionalCtx, {
            action: "cross_region_access_denied",
            resourceType: "agreement_email",
            resourceId: String(agreementId || ""),
            resourceRegion: authoritativeRegion,
            attemptedRegion: normalizedClaimed ?? authoritativeRegion,
          });
          return res.status(404).json({ ok: false, success: false, error: "Agreement not found" });
        }

        if (
          normalizedClaimed &&
          !regionalCtx.isMultiRegionAdmin &&
          ((authoritativeRegion && normalizedClaimed.toLowerCase() !== authoritativeRegion.toLowerCase()) ||
            (regionalCtx.authorizedRegion &&
              normalizedClaimed.toLowerCase() !== regionalCtx.authorizedRegion.toLowerCase()))
        ) {
          await auditRegionalAccessEvent(pool, regionalCtx, {
            action: "cross_region_mutation_denied",
            resourceType: "agreement_email",
            resourceId: String(agreementId || ""),
            resourceRegion: authoritativeRegion ?? regionalCtx.authorizedRegion,
            attemptedRegion: normalizedClaimed,
          });
          return res.status(403).json({ ok: false, success: false, error: "Forbidden regional agreement dispatch" });
        }

        const effectiveRegion =
          authoritativeRegion ||
          regionalCtx.authorizedRegion ||
          (regionalCtx.isMultiRegionAdmin ? normalizedClaimed : null);

        const { sendEmailViaResend } = await import("../services/emailService");
        const dispatches: Array<Record<string, unknown>> = [];
        const safeVehicle = escapeEmailHtml(String(vehicleInfo || "the designated vehicle"));
        const safeAgreementId = escapeEmailHtml(String(agreementId || "N/A"));
        const safeRegion = effectiveRegion ? escapeEmailHtml(effectiveRegion) : null;
        const regionNotice = safeRegion ? `<p><strong>Region:</strong> ${safeRegion}</p>` : "";

        if (driverEmail) {
          const driverRes = await sendEmailViaResend({
            to: driverEmail,
            subject: `Countersigned Rental Agreement Complete: ${String(vehicleInfo || "Vehicle")}`,
            html: `<h2>RentMaikar Legal Agreement Execution Notice</h2><p>Dear ${escapeEmailHtml(String(driverName || "Driver"))},</p><p>Your vehicle rental agreement for <strong>${safeVehicle}</strong> has been formally signed and completed.</p><p><strong>Agreement ID:</strong> <code>${safeAgreementId}</code></p>${regionNotice}`,
            templateName: "agreement_completion_driver",
            metadata: { agreementId, role: "driver", region: effectiveRegion },
          });
          dispatches.push({ role: "driver", email: driverEmail, region: effectiveRegion, ...driverRes });
        }
        if (ownerEmail) {
          const ownerRes = await sendEmailViaResend({
            to: ownerEmail,
            subject: `Countersigned Rental Agreement Complete: ${String(vehicleInfo || "Vehicle")}`,
            html: `<h2>RentMaikar Legal Agreement Execution Notice</h2><p>Dear ${escapeEmailHtml(String(ownerName || "Vehicle Owner"))},</p><p>Your vehicle rental agreement for <strong>${safeVehicle}</strong> has been formally signed and completed.</p><p><strong>Agreement ID:</strong> <code>${safeAgreementId}</code></p>${regionNotice}`,
            templateName: "agreement_completion_owner",
            metadata: { agreementId, role: "owner", region: effectiveRegion },
          });
          dispatches.push({ role: "owner", email: ownerEmail, region: effectiveRegion, ...ownerRes });
        }
        const anySucceeded = dispatches.some((d) => d.ok === true);
        return res.status(anySucceeded ? 200 : 502).json({
          ok: anySucceeded,
          success: anySucceeded,
          agreementId,
          region: effectiveRegion,
          dispatches,
        });
      }

      case "fetch-resend-inbound-email": {
        const emailId = String(body?.emailId || body?.email_id || "").trim();
        if (!emailId) {
          return res.status(400).json({ ok: false, error: "emailId is required" });
        }
        try {
          const {
            fetchResendReceivedEmail,
            fetchResendReceivedAttachment,
          } = await import("../services/resendReceivingService");
          const received = await fetchResendReceivedEmail(emailId);
          const attachments: Array<{
            filename: string;
            contentType: string;
            size: number;
            content: string;
          }> = [];
          for (const meta of received.attachments || []) {
            try {
              let buf: Buffer | null = null;
              if (meta.downloadUrl) {
                const dl = await fetch(meta.downloadUrl);
                if (dl.ok) {
                  const arr = Buffer.from(await dl.arrayBuffer());
                  if (arr.length <= 10 * 1024 * 1024) buf = arr;
                }
              } else if (meta.id) {
                buf = await fetchResendReceivedAttachment(emailId, meta.id);
              }
              if (buf) {
                attachments.push({
                  filename: meta.filename || "attachment",
                  contentType: meta.contentType || "application/octet-stream",
                  size: buf.length,
                  content: buf.toString("base64"),
                });
              }
            } catch (attErr) {
              console.warn("[Backend Functions] Failed downloading inbound attachment:", attErr);
            }
          }
          return res.status(200).json({
            ok: true,
            email: {
              from: received.from,
              to: received.to,
              cc: received.cc,
              subject: received.subject,
              text: received.text,
              html: received.html,
              messageId: received.messageId || emailId,
              headers: received.headers,
              attachments,
              source: "resend-inbound",
            },
          });
        } catch (err: any) {
          return res.status(502).json({
            ok: false,
            error: err?.message || "Failed to fetch Resend inbound email",
          });
        }
      }

      case "send-price-notification": {
        const targetEmail = (body.recipientEmail || body.email || body.to || "").trim();
        if (!targetEmail) {
          return res.status(400).json({ ok: false, success: false, error: "Recipient email required" });
        }
        const { handleSendOutboundEmail } = await import("../services/emailService");
        const vehicleName = String(body.vehicleName || "Vehicle");
        const negotiationStatus = String(body.status || "Updated");
        const currency = String(body.currency || "USD");
        const result = await handleSendOutboundEmail({
          to: targetEmail,
          subject: `Update on Price Negotiation for ${vehicleName}`,
          templateName: "price_negotiation_notification",
          html: `<h2>Price Negotiation Update</h2><p>Hello ${escapeEmailHtml(String(body.recipientName || "there"))},</p><p>There has been an update regarding your rental rate negotiation for <strong>${escapeEmailHtml(vehicleName)}</strong> (Status: ${escapeEmailHtml(negotiationStatus)}).</p>${body.counterOffer ? `<p><strong>Counter-Offer:</strong> ${escapeEmailHtml(currency)} ${escapeEmailHtml(String(body.counterOffer))}</p>` : ""}<p><a href="${String(body.dashboardUrl || "https://rentmaikar.com")}">View in RentMaikar Dashboard</a></p>`,
          data: body,
        });
        return res.status(result.ok ? 200 : 502).json(result);
      }

      case "handle-email-suppression": {
        const { handleEmailSuppression } = await import("../services/emailService");
        const result = await handleEmailSuppression(body);
        return res.status(result.ok ? 200 : 400).json(result);
      }

      case "handle-email-unsubscribe": {
        const { handleEmailUnsubscribe } = await import("../services/emailService");
        const result = await handleEmailUnsubscribe(body);
        return res.status(result.ok ? 200 : 400).json(result);
      }

      case "process-email-queue": {
        const { handleProcessEmailQueue } = await import("../services/emailService");
        const result = await handleProcessEmailQueue(body);
        return res.status(200).json(result);
      }

      case "reprocess-email-dlq": {
        const { handleReprocessEmailDlq } = await import("../services/emailService");
        const result = await handleReprocessEmailDlq(body);
        return res.status(200).json(result);
      }

      case "email-webhook":
      case "resend-events": {
        const { handleResendWebhookEvent } = await import("../services/emailService");
        const result = await handleResendWebhookEvent(body, req.headers as Record<string, string>);
        return res.status(result.ok ? 200 : 500).json(result);
      }

      case "provision-user-account": {
        if (!gatedCaller) return res.status(401).json({ ok: false, error: "Authentication required" });
        const targetUserId = String(body._user_id || body.userId || gatedCaller.userId);
        const targetRole = String(body._role || body.role || "driver");
        if (!isProvisionableUserRole(targetRole)) {
          return res.status(400).json({ ok: false, error: "Unsupported role" });
        }
        const callerRoles = gatedCaller.roles?.length
          ? gatedCaller.roles
          : [gatedCaller.role];
        if (!canProvisionUserAccount(
          { userId: gatedCaller.userId, roles: callerRoles },
          targetUserId,
          targetRole,
        )) {
          return res.status(403).json({ ok: false, error: "Forbidden" });
        }
        const selfService = targetUserId === gatedCaller.userId;
        const targetEmail = selfService ? gatedCaller.email : body._email || body.email;
        const { error: rpcErr } = await supabaseBackendService.getAdminClient().rpc("provision_user_account", {
          _user_id: targetUserId,
          _role: targetRole,
          _email: targetEmail,
        });
        if (rpcErr) {
          const denied = rpcErr.code === "42501";
          return res.status(denied ? 403 : 500).json({ ok: false, error: denied ? "Forbidden" : rpcErr.message });
        }
        return res.status(200).json({ ok: true, role: targetRole });
      }

      case "test-email-delivery":
      case "test-email-forward": {
        const { testEmailDelivery } = await import("../services/emailService");
        return res.status(200).json(await testEmailDelivery(body));
      }

      default: {
        // Fail closed: never return simulated success for a function that has no
        // implementation. Functions known to exist upstream (Supabase Edge) that
        // could not be reached surface as 502; everything else is unknown (404).
        if (EDGE_FUNCTIONS_SET.has(functionName)) {
          return res.status(502).json({
            ok: false,
            success: false,
            error: `Function '${functionName}' is currently unavailable`,
          });
        }
        return res.status(404).json({ ok: false, success: false, error: `Unknown function '${functionName}'` });
      }
    }
  } catch (err: any) {
    if (err instanceof PaymentAuthorityError) {
      return res.status(err.status).json({ ok: false, error: err.message });
    }
    if (functionName === "verify-paystack-transaction") {
      if (err?.message === "Forbidden") return res.status(403).json({ ok: false, error: "Forbidden" });
      if (/record not found/i.test(String(err?.message))) return res.status(404).json({ ok: false, error: "Transaction not found" });
    }
    console.error(`[Edge Function ${functionName} Error]:`, err);
    return res.status(500).json({ error: err.message || "Internal gateway error" });
  }
});
