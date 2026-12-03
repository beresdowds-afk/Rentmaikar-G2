import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { getDbPool } from "./dbPool";
import { paymentService, type PaymentPurpose } from "./paymentService";
import { createOpayOrder } from "./opayService";
import { handleSendOutboundEmail, sendEmailViaResend } from "./emailService";
import type { AuthContext } from "./fileUploadService";
import { supabaseBackendService } from "./supabaseService";

export class FinancialHttpError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code = "financial_error") {
    super(message);
    this.name = "FinancialHttpError";
    this.status = status;
    this.code = code;
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: unknown, label: string): string {
  const s = String(value ?? "").trim();
  if (!UUID_RE.test(s)) {
    throw new FinancialHttpError(400, `${label} must be a valid UUID`, "invalid_uuid");
  }
  return s;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    const map: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return map[ch] || ch;
  });
}

function appBaseUrl(): string {
  return (process.env.PUBLIC_APP_URL || process.env.APP_URL || "https://rentmaikar.com").replace(/\/+$/, "");
}

function getPayPalConfigFromEnv() {
  const clientId = (process.env.PAYPAL_CLIENT_ID || "").trim();
  const clientSecret = (process.env.PAYPAL_CLIENT_SECRET || "").trim();
  const mode = (process.env.PAYPAL_MODE || process.env.PAYPAL_ENVIRONMENT || "sandbox").trim().toLowerCase();
  const isLive = mode === "live" || mode === "production";
  const baseUrl = isLive ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";
  return { clientId, clientSecret, mode: isLive ? ("live" as const) : ("sandbox" as const), baseUrl };
}

function getOpayConfigFromEnv() {
  const merchantId = (process.env.OPAY_MERCHANT_ID || "").trim();
  const publicKey = (process.env.OPAY_PUBLIC_KEY || "").trim();
  const secretKey = (process.env.OPAY_SECRET_KEY || "").trim();
  const rawEnv = (process.env.OPAY_ENVIRONMENT || process.env.OPAY_ENV || "sandbox").trim().toLowerCase();
  const env: "live" | "sandbox" = rawEnv === "live" || rawEnv === "production" || rawEnv === "prod" ? "live" : "sandbox";
  const baseUrl = env === "live" ? "https://liveapi.opaycheckout.com" : "https://sandboxapi.opaycheckout.com";
  return { merchantId, publicKey, secretKey, env, baseUrl };
}

/**
 * Execute SQL/RPC work inside a transaction whose `request.jwt.claims` reflect the
 * Cloud Run-authenticated actor, so PostgreSQL SECURITY DEFINER RPCs calling
 * `auth.uid()` or `is_admin()` resolve accurately while direct browser EXECUTE is revoked.
 */
export async function withActorTransaction<T>(
  actorUserId: string,
  role: string,
  assuranceLevel: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const pool = getDbPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT
         set_config('request.jwt.claim.sub', $1::text, true),
         set_config('request.jwt.claim.role', 'authenticated', true),
         set_config(
           'request.jwt.claims',
           json_build_object(
             'sub', $1::text,
             'role', 'authenticated',
             'app_role', $2::text,
             'aal', $3::text
           )::text,
           true
         )`,
      [actorUserId, role || "authenticated", assuranceLevel || "aal2"],
    );
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// 1. Payout Accounts & Paystack Recipients
// ---------------------------------------------------------------------------

export async function createPaystackRecipient(
  caller: AuthContext,
  body: Record<string, unknown>,
) {
  const secret = (process.env.PAYSTACK_SECRET_KEY || "").trim();
  if (!secret) {
    throw new FinancialHttpError(503, "Paystack is not configured", "paystack_unconfigured");
  }

  const bankCode = String(body.bankCode || body.bank_code || "").trim();
  const accountNumber = String(body.accountNumber || body.account_number || "").trim();
  const currency = String(body.currency || "NGN").trim().toUpperCase();
  const countryCode = String(body.countryCode || body.country_code || "NG").trim().toUpperCase();
  const makeDefault = Boolean(body.makeDefault ?? body.make_default ?? false);

  if (bankCode.length < 3) {
    throw new FinancialHttpError(400, "Valid bankCode is required", "invalid_request");
  }
  if (!/^\d{6,20}$/.test(accountNumber)) {
    throw new FinancialHttpError(400, "Valid numeric accountNumber is required", "invalid_request");
  }
  if (!["NGN", "GHS", "ZAR", "KES", "XOF", "EGP"].includes(currency)) {
    throw new FinancialHttpError(400, `Unsupported currency: ${currency}`, "invalid_currency");
  }
  if (countryCode.length !== 2) {
    throw new FinancialHttpError(400, "2-letter countryCode is required", "invalid_request");
  }

  const resolveResp = await fetch(
    `https://api.paystack.co/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
    { headers: { Authorization: `Bearer ${secret}` } },
  );
  const resolve = await resolveResp.json().catch(() => null);
  if (!resolveResp.ok || !resolve?.status || !resolve?.data?.account_name) {
    throw new FinancialHttpError(400, resolve?.message || "Could not resolve bank account", "bank_resolve_failed");
  }
  const accountName = String(resolve.data.account_name);

  const recResp = await fetch("https://api.paystack.co/transferrecipient", {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "nuban",
      name: accountName,
      account_number: accountNumber,
      bank_code: bankCode,
      currency,
    }),
  });
  const rec = await recResp.json().catch(() => null);
  if (!recResp.ok || !rec?.status || !rec?.data?.recipient_code) {
    throw new FinancialHttpError(502, rec?.message || "Paystack recipient creation failed", "provider_error");
  }

  const pool = getDbPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (makeDefault) {
      await client.query(
        `UPDATE public.owner_payout_accounts SET is_default = false, updated_at = now() WHERE owner_id = $1`,
        [caller.userId],
      );
    }
    const inserted = await client.query(
      `INSERT INTO public.owner_payout_accounts (
         owner_id, country_code, provider, bank_code, account_number, account_name,
         recipient_code, currency, is_verified, is_default
       ) VALUES ($1, $2, 'paystack', $3, $4, $5, $6, $7, true, $8)
       RETURNING *`,
      [
        caller.userId,
        countryCode,
        bankCode,
        accountNumber,
        accountName,
        String(rec.data.recipient_code),
        currency,
        makeDefault,
      ],
    );
    await client.query("COMMIT");
    return { ok: true, account: inserted.rows[0] };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function managePayoutAccounts(
  caller: AuthContext,
  body: Record<string, unknown>,
) {
  const action = String(body.action || "create_paypal").trim();
  const pool = getDbPool();

  if (action === "list") {
    const ownerId = body.owner_id && caller.isAdmin ? assertUuid(body.owner_id, "owner_id") : caller.userId;
    const res = await pool.query(
      `SELECT id, owner_id, country_code, provider, currency, bank_code, bank_name,
              account_number, account_name, recipient_code, paypal_email, is_verified,
              is_default, created_at, updated_at
       FROM public.owner_payout_accounts
       WHERE owner_id = $1
       ORDER BY is_default DESC, created_at DESC`,
      [ownerId],
    );
    return { ok: true, accounts: res.rows };
  }

  if (action === "create_paypal") {
    const email = String(body.paypal_email || body.paypalEmail || "").trim().toLowerCase();
    const accountName = String(body.account_name || body.accountName || email).trim();
    const countryCode = String(body.country_code || body.countryCode || "US").trim().toUpperCase();
    const makeDefault = Boolean(body.make_default ?? body.makeDefault ?? false);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new FinancialHttpError(400, "A valid PayPal email is required", "invalid_paypal_email");
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (makeDefault) {
        await client.query(
          `UPDATE public.owner_payout_accounts SET is_default = false, updated_at = now() WHERE owner_id = $1`,
          [caller.userId],
        );
      }
      const inserted = await client.query(
        `INSERT INTO public.owner_payout_accounts (
           owner_id, country_code, provider, currency, paypal_email, account_name,
           is_verified, is_default
         ) VALUES ($1, $2, 'paypal', 'USD', $3, $4, true, $5)
         RETURNING *`,
        [caller.userId, countryCode.slice(0, 2) || "US", email, accountName || email, makeDefault],
      );
      await client.query("COMMIT");
      return { ok: true, account: inserted.rows[0] };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  if (action === "set_default") {
    const accountId = assertUuid(body.account_id || body.accountId, "account_id");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const existing = await client.query(
        `SELECT id, owner_id FROM public.owner_payout_accounts WHERE id = $1`,
        [accountId],
      );
      const row = existing.rows[0];
      if (!row) throw new FinancialHttpError(404, "Payout account not found", "not_found");
      if (row.owner_id !== caller.userId && !caller.isAdmin) {
        throw new FinancialHttpError(403, "Forbidden", "forbidden");
      }
      await client.query(
        `UPDATE public.owner_payout_accounts SET is_default = false, updated_at = now() WHERE owner_id = $1`,
        [row.owner_id],
      );
      const updated = await client.query(
        `UPDATE public.owner_payout_accounts SET is_default = true, updated_at = now() WHERE id = $1 RETURNING *`,
        [accountId],
      );
      await client.query("COMMIT");
      return { ok: true, account: updated.rows[0] };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  if (action === "delete") {
    const accountId = assertUuid(body.account_id || body.accountId, "account_id");
    const res = await pool.query(
      `SELECT id, owner_id FROM public.owner_payout_accounts WHERE id = $1`,
      [accountId],
    );
    const row = res.rows[0];
    if (!row) throw new FinancialHttpError(404, "Payout account not found", "not_found");
    if (row.owner_id !== caller.userId && !caller.isAdmin) {
      throw new FinancialHttpError(403, "Forbidden", "forbidden");
    }
    await pool.query(`DELETE FROM public.owner_payout_accounts WHERE id = $1`, [accountId]);
    return { ok: true, deleted: accountId };
  }

  throw new FinancialHttpError(400, `Unsupported manage-payout-accounts action: ${action}`, "invalid_action");
}

// ---------------------------------------------------------------------------
// 2. Withdrawal Authorizations, Wallet Summary & Payment Preflight
// ---------------------------------------------------------------------------

export async function handleWithdrawalAuthorizations(
  caller: AuthContext,
  body: Record<string, unknown>,
) {
  const action = String(body.action || "").trim();

  if (action === "request") {
    const requestType = String(body.request_type || body.requestType || "").trim();
    const amount = Number(body.amount);
    const currency = String(body.currency || "USD").trim().toUpperCase();
    const subjectUserId = body.subject_user_id ?? body.subjectUserId ?? null;
    const destinationRef = body.destination_ref ?? body.destinationRef ?? null;
    const deviceFingerprint = body.device_fingerprint ?? body.deviceFingerprint ?? null;

    if (!requestType) {
      throw new FinancialHttpError(400, "request_type is required", "invalid_request");
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new FinancialHttpError(400, "Positive amount is required", "invalid_amount");
    }

    return withActorTransaction(caller.userId, caller.role, caller.assuranceLevel || "aal2", async (client) => {
      const r = await client.query(
        `SELECT public.request_withdrawal_authorization($1, $2, $3, $4, $5, $6) AS result`,
        [
          requestType,
          amount,
          currency,
          subjectUserId ? assertUuid(subjectUserId, "subject_user_id") : null,
          destinationRef ? String(destinationRef) : null,
          deviceFingerprint ? String(deviceFingerprint) : null,
        ],
      );
      return r.rows[0]?.result;
    });
  }

  if (action === "risk_preview") {
    const requestedUserId = body.user_id || body.userId;
    const targetUserId = requestedUserId && caller.isAdmin
      ? assertUuid(requestedUserId, "user_id")
      : caller.userId;
    const amount = Number(body.amount);
    const currency = String(body.currency || "USD").trim().toUpperCase();
    const requestType = String(body.request_type || body.requestType || "owner_payout").trim();
    const deviceFingerprint = body.device_fingerprint ?? body.deviceFingerprint ?? null;

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new FinancialHttpError(400, "Positive amount is required", "invalid_amount");
    }

    return withActorTransaction(caller.userId, caller.role, caller.assuranceLevel || "aal2", async (client) => {
      const r = await client.query(
        `SELECT public.evaluate_withdrawal_risk($1, $2, $3, $4, $5) AS result`,
        [targetUserId, amount, currency, deviceFingerprint ? String(deviceFingerprint) : null, requestType],
      );
      return r.rows[0]?.result;
    });
  }

  if (action === "admin_list") {
    if (!caller.isAdmin) {
      throw new FinancialHttpError(403, "Administrator authorization required", "forbidden");
    }
    const status = body.status && body.status !== "all" ? String(body.status) : null;
    const limit = Math.min(Math.max(Number(body.limit || 100), 1), 500);
    return withActorTransaction(caller.userId, caller.role, caller.assuranceLevel || "aal2", async (client) => {
      const r = await client.query(
        `SELECT * FROM public.admin_list_withdrawal_authorizations($1, $2)`,
        [status, limit],
      );
      return { authorizations: r.rows };
    });
  }

  if (action === "decide") {
    if (!caller.isAdmin) {
      throw new FinancialHttpError(403, "Administrator authorization required", "forbidden");
    }
    const authId = assertUuid(body.id || body.authorization_id, "authorization_id");
    const decision = String(body.decision || "").trim().toLowerCase();
    const reason = body.reason ? String(body.reason) : null;
    if (decision !== "approved" && decision !== "rejected") {
      throw new FinancialHttpError(400, "decision must be 'approved' or 'rejected'", "invalid_decision");
    }

    const res = await withActorTransaction(caller.userId, caller.role, caller.assuranceLevel || "aal2", async (client) => {
      const r = await client.query(
        `SELECT public.decide_withdrawal_authorization($1, $2, $3) AS result`,
        [authId, decision, reason],
      );
      return r.rows[0]?.result;
    });

    if (res?.ok && res?.owner_id) {
      await handleNotifyWithdrawal(
        {
          event: decision === "approved" ? "approved" : "rejected",
          ownerId: String(res.owner_id),
          amount: Number(res.amount || 0),
          currency: String(res.currency || "USD"),
          authorizationId: authId,
          reason,
        },
        caller,
      ).catch(() => undefined);
    }

    return res;
  }

  throw new FinancialHttpError(400, `Unsupported withdrawal-authorizations action: ${action}`, "invalid_action");
}

export async function getWalletSummary(caller: AuthContext, currency?: string | null) {
  return withActorTransaction(caller.userId, caller.role, caller.assuranceLevel || "aal1", async (client) => {
    const r = await client.query(`SELECT * FROM public.get_my_wallet_summary($1)`, [currency || null]);
    return { accounts: r.rows };
  });
}

export async function runPaymentPreflight(caller: AuthContext, body: Record<string, unknown>) {
  const operation = String(body.operation || "rental_payment").trim();
  const context = (body.context && typeof body.context === "object" ? body.context : {}) as Record<string, unknown>;
  const amount = body.amount !== undefined ? body.amount : context.amount ?? null;
  const currency = body.currency ?? context.currency ?? null;

  return withActorTransaction(caller.userId, caller.role, caller.assuranceLevel || "aal1", async (client) => {
    const r = await client.query(
      `SELECT public.run_payment_preflight($1, $2::jsonb) AS result`,
      [
        operation,
        JSON.stringify({
          ...context,
          amount: amount ?? null,
          currency: currency ?? null,
        }),
      ],
    );
    return r.rows[0]?.result;
  });
}

// ---------------------------------------------------------------------------
// 3. Subscription Checkout & Activation
// ---------------------------------------------------------------------------

function purposeForPlanType(planType: string): PaymentPurpose {
  const map: Record<string, PaymentPurpose> = {
    training: "subscription_training",
    insurance: "subscription_insurance",
    roadside_support: "subscription_roadside",
    roadside: "subscription_roadside",
  };
  return map[planType] ?? "other";
}

export async function subscribeToPlan(
  caller: AuthContext,
  body: Record<string, unknown>,
  idempotencyKey?: string,
) {
  const planId = assertUuid(body.plan_id || body.planId, "plan_id");
  const callbackUrl = body.callback_url ? String(body.callback_url) : undefined;
  const requestedProvider = body.provider ? String(body.provider).toLowerCase() : undefined;

  const pool = getDbPool();
  const planRes = await pool.query(
    `SELECT id, name, plan_type, price, currency, billing_interval, region, eligible_roles, is_active
     FROM public.subscription_plans
     WHERE id = $1
     LIMIT 1`,
    [planId],
  );
  const plan = planRes.rows[0];
  if (!plan || !plan.is_active) {
    throw new FinancialHttpError(404, "Plan not found or inactive", "plan_not_found");
  }

  const callerRoles = caller.roles?.length ? caller.roles : [caller.role];
  const eligibleRoles: string[] = Array.isArray(plan.eligible_roles) ? plan.eligible_roles : [];
  if (!eligibleRoles.some((r) => callerRoles.includes(r))) {
    throw new FinancialHttpError(403, `Your role is not eligible for the ${plan.plan_type} plan`, "ineligible_role");
  }

  if (plan.plan_type === "insurance") {
    const tr = await pool.query(
      `SELECT public.has_active_subscription($1, 'training', $2) AS ok`,
      [caller.userId, plan.region],
    );
    if (!tr.rows[0]?.ok) {
      throw new FinancialHttpError(409, "Driver Training subscription required before Insurance", "training_required");
    }
  }

  const sameRes = await pool.query(
    `SELECT public.has_active_subscription($1, $2, NULL) AS ok`,
    [caller.userId, plan.plan_type],
  );
  if (sameRes.rows[0]?.ok) {
    throw new FinancialHttpError(409, `You already have an active ${plan.plan_type} subscription`, "already_subscribed");
  }

  const profRes = await pool.query(
    `SELECT email FROM public.profiles WHERE user_id = $1 LIMIT 1`,
    [caller.userId],
  );
  const email = (profRes.rows[0]?.email || caller.email || "").trim();
  if (!email) {
    throw new FinancialHttpError(400, "Profile email not found", "missing_email");
  }

  const purpose = purposeForPlanType(String(plan.plan_type));
  const price = Number(plan.price);
  const currency = String(plan.currency).toUpperCase();
  const base = appBaseUrl();
  const returnUrl = callbackUrl || `${base}/subscriptions/success`;

  if (currency === "NGN" && requestedProvider === "opay") {
    const opayOrder = await createOpayOrder({
      amount: price,
      driverId: caller.userId,
      ownerId: caller.userId,
      purpose,
      description: `${plan.name} (${plan.billing_interval}) subscription`,
      returnUrl,
      callbackUrl: returnUrl,
      idempotencyKey: idempotencyKey || undefined,
    });
    if (opayOrder.payment_id) {
      await pool.query(
        `UPDATE public.payments SET subscription_plan_id = $1 WHERE id = $2`,
        [plan.id, opayOrder.payment_id],
      );
    }
    return {
      provider: "opay",
      reference: opayOrder.reference,
      checkout_url: opayOrder.cashier_url,
      order_no: opayOrder.order_no,
      payment_id: opayOrder.payment_id,
      plan,
    };
  }

  if (currency === "NGN") {
    const paystackOrder = await paymentService.createPaystackTransaction(
      {
        amount: price,
        email,
        currency: "NGN",
        driver_id: caller.userId,
        owner_id: caller.userId,
        purpose,
        callback_url: returnUrl,
        metadata: {
          subscription_plan_id: plan.id,
          user_id: caller.userId,
          plan_type: plan.plan_type,
        },
      },
      { idempotency_key: idempotencyKey },
    );
    if (paystackOrder.payment_id) {
      await pool.query(
        `UPDATE public.payments SET subscription_plan_id = $1 WHERE id = $2`,
        [plan.id, paystackOrder.payment_id],
      );
    }
    return {
      provider: "paystack",
      reference: paystackOrder.reference,
      checkout_url: paystackOrder.authorization_url,
      payment_id: paystackOrder.payment_id,
      plan,
    };
  }

  if (currency === "USD") {
    const ppOrder = await paymentService.createPayPalOrder(
      {
        amount: price,
        currency: "USD",
        driver_id: caller.userId,
        owner_id: caller.userId,
        description: `${plan.name} (${plan.billing_interval})`,
        purpose,
        return_url: returnUrl,
        cancel_url: `${base}/subscriptions`,
      },
      { idempotency_key: idempotencyKey },
    );
    if (ppOrder.payment_id) {
      await pool.query(
        `UPDATE public.payments SET subscription_plan_id = $1 WHERE id = $2`,
        [plan.id, ppOrder.payment_id],
      );
    }
    const approveUrl =
      ppOrder.approve_url ||
      (Array.isArray(ppOrder.links)
        ? ppOrder.links.find((l: any) => l.rel === "approve")?.href
        : undefined);
    return {
      provider: "paypal",
      reference: ppOrder.order_id,
      checkout_url: approveUrl,
      payment_id: ppOrder.payment_id,
      plan,
    };
  }

  throw new FinancialHttpError(400, `Unsupported plan currency: ${currency}`, "unsupported_currency");
}

export async function activateSubscription(caller: AuthContext, body: Record<string, unknown>) {
  const planId = assertUuid(body.plan_id || body.planId, "plan_id");
  const reference = String(body.reference || "").trim();
  const provider = String(body.provider || "").trim().toLowerCase();
  if (!reference || reference.length < 4 || reference.length > 128) {
    throw new FinancialHttpError(400, "Valid reference is required", "invalid_reference");
  }
  if (provider !== "paystack" && provider !== "paypal") {
    throw new FinancialHttpError(400, "provider must be paystack or paypal", "invalid_provider");
  }

  const pool = getDbPool();
  const planRes = await pool.query(
    `SELECT id, plan_type, price, currency, billing_interval, region, is_active
     FROM public.subscription_plans WHERE id = $1 LIMIT 1`,
    [planId],
  );
  const plan = planRes.rows[0];
  if (!plan || !plan.is_active) {
    throw new FinancialHttpError(404, "Plan not found or inactive", "plan_not_found");
  }

  if (provider === "paystack") {
    const secret = (process.env.PAYSTACK_SECRET_KEY || "").trim();
    if (!secret) throw new FinancialHttpError(503, "Paystack not configured", "paystack_unconfigured");
    const vr = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    const resBody = await vr.json().catch(() => null);
    if (!vr.ok || !resBody?.status || !resBody?.data) {
      throw new FinancialHttpError(502, "Paystack verification failed", "provider_error");
    }
    const tx = resBody.data;
    const expectedMinor = Math.round(Number(plan.price) * 100);
    if (tx.status !== "success") {
      throw new FinancialHttpError(402, `Payment status ${tx.status}`, "payment_incomplete");
    }
    if (String(tx.currency || "").toUpperCase() !== String(plan.currency).toUpperCase()) {
      throw new FinancialHttpError(400, "Currency mismatch", "currency_mismatch");
    }
    if (Number(tx.amount) < expectedMinor) {
      throw new FinancialHttpError(400, "Amount mismatch", "amount_mismatch");
    }
    const metaUser = tx?.metadata?.user_id;
    if (metaUser && metaUser !== caller.userId && !caller.isAdmin) {
      throw new FinancialHttpError(403, "Reference does not belong to caller", "forbidden");
    }
  } else {
    const capture = await paymentService.capturePayPalOrder(
      { order_id: reference, user_id: caller.userId },
      { isAdmin: caller.isAdmin },
    );
    if (capture.status !== "COMPLETED") {
      throw new FinancialHttpError(402, `Order status ${capture.status}`, "payment_incomplete");
    }
  }

  const rpc = await pool.query(
    `SELECT public.activate_user_subscription($1, $2, $3, $4) AS subscription_id`,
    [caller.userId, planId, reference, provider],
  );
  return { ok: true, subscription_id: rpc.rows[0]?.subscription_id, status: "active" };
}

// ---------------------------------------------------------------------------
// 4. Billing Portal (HTML Statements, Invoices, Receipts via Resend)
// ---------------------------------------------------------------------------

function renderInvoiceHtml(inv: any): string {
  const items = Array.isArray(inv.line_items) ? inv.line_items : [];
  const rows = items.length
    ? items
        .map(
          (li: any) =>
            `<tr><td>${escapeHtml(li.description ?? "")}</td><td style="text-align:right">${Number(li.quantity ?? 1)}</td><td style="text-align:right">${Number(li.unit_price ?? 0).toFixed(2)}</td><td style="text-align:right">${Number(li.total ?? Number(li.quantity ?? 1) * Number(li.unit_price ?? 0)).toFixed(2)}</td></tr>`,
        )
        .join("")
    : `<tr><td>${escapeHtml(inv.description ?? "Rental charge")}</td><td style="text-align:right">1</td><td style="text-align:right">${Number(inv.amount || 0).toFixed(2)}</td><td style="text-align:right">${Number(inv.amount || 0).toFixed(2)}</td></tr>`;

  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(inv.invoice_number)}</title>
    <style>body{font-family:Arial,sans-serif;color:#0A1628;padding:32px;max-width:720px;margin:auto}
    h1{color:#10B981;margin:0}table{width:100%;border-collapse:collapse;margin-top:16px}
    th,td{padding:8px;border-bottom:1px solid #e5e7eb}th{text-align:left;background:#f8fafc}
    .totals{margin-top:16px;text-align:right}.muted{color:#64748b;font-size:12px}</style></head>
    <body><header style="display:flex;justify-content:space-between;align-items:flex-start">
    <div><h1>Rentmaikar</h1><div class="muted">Rideshare Rental Platform</div></div>
    <div style="text-align:right"><h2 style="margin:0">INVOICE</h2>
    <div class="muted">#${escapeHtml(inv.invoice_number)}</div>
    <div class="muted">Issued: ${escapeHtml(new Date(inv.issued_at ?? inv.created_at).toLocaleDateString())}</div>
    ${inv.due_date ? `<div class="muted">Due: ${escapeHtml(new Date(inv.due_date).toLocaleDateString())}</div>` : ""}
    </div></header>
    <table><thead><tr><th>Description</th><th style="text-align:right">Qty</th><th style="text-align:right">Unit</th><th style="text-align:right">Total</th></tr></thead>
    <tbody>${rows}</tbody></table>
    <div class="totals"><div>Subtotal: ${escapeHtml(inv.currency)} ${Number(inv.amount || 0).toFixed(2)}</div>
    <div>Tax: ${escapeHtml(inv.currency)} ${Number(inv.tax_amount ?? 0).toFixed(2)}</div>
    <div style="font-size:18px;font-weight:bold;color:#10B981">Total: ${escapeHtml(inv.currency)} ${Number(inv.total_amount || 0).toFixed(2)}</div>
    <div class="muted" style="margin-top:8px">Status: ${escapeHtml(String(inv.status || "").toUpperCase())}</div></div>
    <p class="muted" style="margin-top:32px">Thank you for choosing Rentmaikar.</p>
    </body></html>`;
}

function renderReceiptHtml(r: any): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(r.receipt_number)}</title>
    <style>body{font-family:Arial,sans-serif;color:#0A1628;padding:32px;max-width:640px;margin:auto}
    h1{color:#10B981;margin:0}.box{border:1px solid #e5e7eb;border-radius:12px;padding:24px;margin-top:16px}
    .row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px dashed #e5e7eb}
    .muted{color:#64748b;font-size:12px}.big{font-size:28px;font-weight:bold;color:#10B981}</style></head>
    <body><header><h1>Rentmaikar</h1><div class="muted">Payment Receipt</div></header>
    <div class="box"><div class="row"><span>Receipt #</span><strong>${escapeHtml(r.receipt_number)}</strong></div>
    <div class="row"><span>Date</span><span>${escapeHtml(new Date(r.issued_at ?? r.created_at).toLocaleString())}</span></div>
    <div class="row"><span>Method</span><span>${escapeHtml(r.payment_method ?? "N/A")}</span></div>
    ${r.transaction_id ? `<div class="row"><span>Transaction ID</span><span style="font-family:monospace">${escapeHtml(r.transaction_id)}</span></div>` : ""}
    ${r.invoice_id ? `<div class="row"><span>Invoice</span><span>${escapeHtml(r.invoice_id)}</span></div>` : ""}
    <div class="row" style="border:none;margin-top:8px"><span>Amount Paid</span><span class="big">${escapeHtml(r.currency)} ${Number(r.amount || 0).toFixed(2)}</span></div></div>
    <p class="muted" style="margin-top:24px">This receipt confirms your payment has been received.</p>
    </body></html>`;
}

async function resolveBillingEmail(row: any): Promise<string | null> {
  if (row.recipient_email) return String(row.recipient_email);
  const pool = getDbPool();
  const userId = row.driver_id || row.owner_id;
  if (!userId) return null;
  const r = await pool.query(`SELECT email FROM public.profiles WHERE user_id = $1 LIMIT 1`, [userId]);
  return r.rows[0]?.email ?? null;
}

async function assertBillingAccess(
  kind: "invoice" | "receipt",
  id: string,
  caller: AuthContext | null,
  isService: boolean,
) {
  const pool = getDbPool();
  const table = kind === "receipt" ? "receipts" : "invoices";
  const r = await pool.query(`SELECT * FROM public.${table} WHERE id = $1 LIMIT 1`, [id]);
  const row = r.rows[0];
  if (!row) throw new FinancialHttpError(404, "Not found", "not_found");
  if (isService || caller?.isAdmin) return row;
  if (caller && (row.driver_id === caller.userId || row.owner_id === caller.userId)) return row;
  throw new FinancialHttpError(403, "Forbidden", "forbidden");
}

async function sendInvoiceDocument(invoiceId: string, actorId: string | null) {
  const pool = getDbPool();
  const invRes = await pool.query(`SELECT * FROM public.invoices WHERE id = $1 LIMIT 1`, [invoiceId]);
  const inv = invRes.rows[0];
  if (!inv) throw new FinancialHttpError(404, "Invoice not found", "not_found");

  const email = await resolveBillingEmail(inv);
  const attempts = Number(inv.email_attempts ?? 0) + 1;
  if (!email) {
    await pool.query(
      `UPDATE public.invoices
       SET email_status = 'failed', email_error = 'No recipient email', email_attempts = $1, email_last_attempt_at = now()
       WHERE id = $2`,
      [attempts, invoiceId],
    );
    await pool.query(
      `INSERT INTO public.invoice_activity_log (entity_type, entity_id, action, actor_id, channel, details)
       VALUES ('invoice', $1, 'send_failed', $2, 'email', $3::jsonb)`,
      [invoiceId, actorId, JSON.stringify({ error: "No recipient email", attempts })],
    );
    return { ok: false, email: null, error: "No recipient email" };
  }

  const send = await handleSendOutboundEmail({
    to: email,
    subject: `Invoice ${inv.invoice_number} – ${inv.currency} ${Number(inv.total_amount).toFixed(2)}`,
    html: renderInvoiceHtml(inv),
    templateName: "billing_invoice",
    category: "payment",
    priority: "normal",
    idempotencyKey: `invoice-${inv.id}-attempt-${attempts}`,
    metadata: { entity_id: inv.id, entity_type: "invoice" },
  });

  await pool.query(
    `UPDATE public.invoices
     SET status = CASE WHEN $1 THEN 'sent' ELSE status END,
         sent_at = CASE WHEN $1 THEN now() ELSE sent_at END,
         recipient_email = $2,
         email_status = CASE WHEN $1 THEN 'sent' ELSE 'failed' END,
         email_error = $3,
         email_attempts = $4,
         email_last_attempt_at = now()
     WHERE id = $5`,
    [send.ok, email, send.ok ? null : send.error || "Send failed", attempts, invoiceId],
  );
  await pool.query(
    `INSERT INTO public.invoice_activity_log (entity_type, entity_id, action, actor_id, channel, details)
     VALUES ('invoice', $1, $2, $3, 'email', $4::jsonb)`,
    [invoiceId, send.ok ? "sent" : "send_failed", actorId, JSON.stringify({ email, error: send.ok ? null : send.error, attempts })],
  );
  return { ok: send.ok, email, error: send.ok ? null : send.error };
}

async function sendReceiptDocument(receiptId: string, actorId: string | null) {
  const pool = getDbPool();
  const rcRes = await pool.query(`SELECT * FROM public.receipts WHERE id = $1 LIMIT 1`, [receiptId]);
  const rc = rcRes.rows[0];
  if (!rc) throw new FinancialHttpError(404, "Receipt not found", "not_found");

  const email = await resolveBillingEmail(rc);
  const attempts = Number(rc.email_attempts ?? 0) + 1;
  if (!email) {
    await pool.query(
      `UPDATE public.receipts
       SET email_status = 'failed', email_error = 'No recipient email', email_attempts = $1, email_last_attempt_at = now()
       WHERE id = $2`,
      [attempts, receiptId],
    );
    await pool.query(
      `INSERT INTO public.invoice_activity_log (entity_type, entity_id, action, actor_id, channel, details)
       VALUES ('receipt', $1, 'send_failed', $2, 'email', $3::jsonb)`,
      [receiptId, actorId, JSON.stringify({ error: "No recipient email", attempts })],
    );
    return { ok: false, email: null, error: "No recipient email" };
  }

  const send = await handleSendOutboundEmail({
    to: email,
    subject: `Receipt ${rc.receipt_number} – ${rc.currency} ${Number(rc.amount).toFixed(2)}`,
    html: renderReceiptHtml(rc),
    templateName: "payment_receipt",
    category: "payment_receipt",
    priority: "normal",
    idempotencyKey: `receipt-${rc.id}-attempt-${attempts}`,
    metadata: { entity_id: rc.id, entity_type: "receipt" },
  });

  await pool.query(
    `UPDATE public.receipts
     SET status = CASE WHEN $1 THEN 'sent' ELSE status END,
         sent_at = CASE WHEN $1 THEN now() ELSE sent_at END,
         recipient_email = $2,
         email_status = CASE WHEN $1 THEN 'sent' ELSE 'failed' END,
         email_error = $3,
         email_attempts = $4,
         email_last_attempt_at = now()
     WHERE id = $5`,
    [send.ok, email, send.ok ? null : send.error || "Send failed", attempts, receiptId],
  );
  await pool.query(
    `INSERT INTO public.invoice_activity_log (entity_type, entity_id, action, actor_id, channel, details)
     VALUES ('receipt', $1, $2, $3, 'email', $4::jsonb)`,
    [receiptId, send.ok ? "sent" : "send_failed", actorId, JSON.stringify({ email, error: send.ok ? null : send.error, attempts })],
  );
  return { ok: send.ok, email, error: send.ok ? null : send.error };
}

export async function handleBillingPortal(
  caller: AuthContext | null,
  isService: boolean,
  body: Record<string, unknown>,
): Promise<{ status: number; contentType: string; body: unknown }> {
  const action = String(body.action || "").trim();
  const actorId = caller?.userId ?? null;
  const pool = getDbPool();

  if (action === "create_invoice") {
    if (!isService && !caller?.isAdmin) {
      throw new FinancialHttpError(403, "Forbidden", "forbidden");
    }
    const amount = Number(body.amount);
    const taxAmount = Number(body.tax_amount ?? 0);
    if (!Number.isFinite(amount) || amount < 0 || !Number.isFinite(taxAmount) || taxAmount < 0) {
      throw new FinancialHttpError(400, "Invalid amount", "invalid_amount");
    }
    const total = amount + taxAmount;
    const idem =
      (body.idempotency_key as string | undefined) ||
      (body.payment_id
        ? `payment-${String(body.payment_id)}`
        : body.rental_id
        ? `rental-${String(body.rental_id)}-${String(body.invoice_type || "rental")}-${amount}`
        : null);

    if (idem) {
      const existing = await pool.query(`SELECT * FROM public.invoices WHERE idempotency_key = $1 LIMIT 1`, [idem]);
      if (existing.rows[0]) {
        return { status: 200, contentType: "application/json", body: { ok: true, invoice: existing.rows[0], idempotent: true } };
      }
    }

    const invRes = await pool.query(
      `INSERT INTO public.invoices (
         rental_id, driver_id, owner_id, vehicle_id, subscription_id, payment_id,
         invoice_type, amount, tax_amount, total_amount, currency, description, line_items,
         due_date, recipient_email, region, status, created_by, idempotency_key
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,'draft',$17,$18)
       RETURNING *`,
      [
        body.rental_id || null,
        body.driver_id || null,
        body.owner_id || null,
        body.vehicle_id || null,
        body.subscription_id || null,
        body.payment_id || null,
        String(body.invoice_type || "rental"),
        amount,
        taxAmount,
        total,
        String(body.currency || "USD").toUpperCase(),
        body.description || null,
        JSON.stringify(Array.isArray(body.line_items) ? body.line_items : []),
        body.due_date || null,
        body.recipient_email || null,
        body.region || null,
        actorId,
        idem,
      ],
    );
    const inv = invRes.rows[0];
    await pool.query(
      `INSERT INTO public.invoice_activity_log (entity_type, entity_id, action, actor_id, details)
       VALUES ('invoice', $1, 'created', $2, $3::jsonb)`,
      [inv.id, actorId, JSON.stringify({ amount, currency: inv.currency, idempotency_key: idem })],
    );
    return { status: 200, contentType: "application/json", body: { ok: true, invoice: inv } };
  }

  if (action === "send_invoice") {
    const invoiceId = assertUuid(body.invoice_id, "invoice_id");
    await assertBillingAccess("invoice", invoiceId, caller, isService);
    const r = await sendInvoiceDocument(invoiceId, actorId);
    return { status: 200, contentType: "application/json", body: r };
  }

  if (action === "send_receipt" || action === "auto_send_receipt_for_payment") {
    let receiptId = body.receipt_id ? assertUuid(body.receipt_id, "receipt_id") : null;
    if (!receiptId && body.payment_id) {
      const paymentId = assertUuid(body.payment_id, "payment_id");
      const rcRes = await pool.query(`SELECT id FROM public.receipts WHERE payment_id = $1 LIMIT 1`, [paymentId]);
      receiptId = rcRes.rows[0]?.id ?? null;
    }
    if (!receiptId) {
      return { status: 200, contentType: "application/json", body: { ok: false, error: "receipt not found" } };
    }
    await assertBillingAccess("receipt", receiptId, caller, isService);
    const r = await sendReceiptDocument(receiptId, actorId);
    return { status: 200, contentType: "application/json", body: r };
  }

  if (action === "retry_email") {
    const id = assertUuid(body.id, "id");
    const kind = body.kind === "receipt" ? "receipt" : "invoice";
    await assertBillingAccess(kind, id, caller, isService);
    const r = kind === "receipt" ? await sendReceiptDocument(id, actorId) : await sendInvoiceDocument(id, actorId);
    return { status: 200, contentType: "application/json", body: r };
  }

  if (action === "render_html") {
    const id = assertUuid(body.id, "id");
    const kind = body.kind === "receipt" ? "receipt" : "invoice";
    const row = await assertBillingAccess(kind, id, caller, isService);
    await pool.query(
      `INSERT INTO public.invoice_activity_log (entity_type, entity_id, action, actor_id, channel)
       VALUES ($1, $2, 'viewed', $3, 'download')`,
      [kind, id, actorId],
    );
    const html = kind === "receipt" ? renderReceiptHtml(row) : renderInvoiceHtml(row);
    return { status: 200, contentType: "text/html; charset=utf-8", body: html };
  }

  if (action === "void_invoice") {
    if (!isService && !caller?.isAdmin) {
      throw new FinancialHttpError(403, "Forbidden", "forbidden");
    }
    const invoiceId = assertUuid(body.invoice_id, "invoice_id");
    const reason = typeof body.reason === "string" ? body.reason.slice(0, 500) : null;
    await pool.query(
      `UPDATE public.invoices
       SET status = 'void', voided_at = now(), metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb
       WHERE id = $2`,
      [JSON.stringify({ void_reason: reason }), invoiceId],
    );
    await pool.query(
      `INSERT INTO public.invoice_activity_log (entity_type, entity_id, action, actor_id, details)
       VALUES ('invoice', $1, 'voided', $2, $3::jsonb)`,
      [invoiceId, actorId, JSON.stringify({ reason })],
    );
    return { status: 200, contentType: "application/json", body: { ok: true } };
  }

  throw new FinancialHttpError(400, "Unknown action", "unknown_action");
}

// ---------------------------------------------------------------------------
// 5. Proxy Consent Manager
// ---------------------------------------------------------------------------

export async function handleProxyConsentManager(
  caller: AuthContext | null,
  body: Record<string, unknown>,
  meta: { clientIp?: string; userAgent?: string; idempotencyKey?: string },
) {
  const action = String(body.action || "").trim();
  const pool = getDbPool();
  const idempotencyKey = (meta.idempotencyKey || "").trim();
  const base = appBaseUrl();

  if (idempotencyKey && (action === "create" || action === "tokenize_card")) {
    const prev = await pool.query(
      `SELECT response FROM public.proxy_action_idempotency WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey],
    );
    if (prev.rows[0]?.response) {
      return prev.rows[0].response;
    }
  }

  if (action === "create") {
    if (!caller) throw new FinancialHttpError(401, "Not authenticated", "unauthenticated");
    const proxyFullName = String(body.proxy_full_name || "").trim();
    const proxyEmail = String(body.proxy_email || "").trim().toLowerCase();
    const proxyPhone = body.proxy_phone ? String(body.proxy_phone).trim() : null;
    const proxyRelationship = body.proxy_relationship ? String(body.proxy_relationship).trim() : null;
    const region = body.region === "NG" ? "NG" : "US";
    const channels = Array.isArray(body.channels) && body.channels.length ? body.channels.map(String) : ["email"];
    const useType = body.use_type === "one_time" ? "one_time" : "recurring";
    const validityStartsAt = body.validity_starts_at ? String(body.validity_starts_at) : null;
    const validityExpiresAt = body.validity_expires_at ? String(body.validity_expires_at) : null;
    const maxUses = useType === "one_time" ? 1 : body.max_uses ? Number(body.max_uses) : null;

    if (proxyFullName.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(proxyEmail)) {
      throw new FinancialHttpError(400, "Valid proxy_full_name and proxy_email are required", "invalid_request");
    }

    const inserted = await pool.query(
      `INSERT INTO public.driver_proxy_billing_accounts (
         driver_id, proxy_full_name, proxy_email, proxy_phone, proxy_relationship,
         region, status, consent_channels, use_type, validity_starts_at, validity_expires_at, max_uses
       ) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7::text[],$8,$9,$10,$11)
       RETURNING *`,
      [
        caller.userId,
        proxyFullName,
        proxyEmail,
        proxyPhone,
        proxyRelationship,
        region,
        channels,
        useType,
        validityStartsAt,
        validityExpiresAt,
        maxUses,
      ],
    );
    const row = inserted.rows[0];
    await sendProxyConsentInvites(row, channels, base);

    await pool.query(
      `UPDATE public.driver_proxy_billing_accounts
       SET status = 'awaiting_consent', consent_status = 'sent', consent_sent_at = now()
       WHERE id = $1`,
      [row.id],
    );

    const resp = {
      ok: true,
      proxy_account_id: row.id,
      consent_link: `${base}/proxy/consent?token=${row.consent_token}`,
    };
    if (idempotencyKey) {
      await pool
        .query(
          `INSERT INTO public.proxy_action_idempotency (idempotency_key, proxy_account_id, action, actor_id, response)
           VALUES ($1, $2, 'create', $3, $4::jsonb) ON CONFLICT DO NOTHING`,
          [idempotencyKey, row.id, caller.userId, JSON.stringify(resp)],
        )
        .catch(() => undefined);
    }
    return resp;
  }

  if (action === "resend") {
    if (!caller) throw new FinancialHttpError(401, "Not authenticated", "unauthenticated");
    const proxyAccountId = assertUuid(body.proxy_account_id, "proxy_account_id");
    const channels = Array.isArray(body.channels) && body.channels.length ? body.channels.map(String) : ["email"];
    const r = await pool.query(`SELECT * FROM public.driver_proxy_billing_accounts WHERE id = $1 LIMIT 1`, [proxyAccountId]);
    const row = r.rows[0];
    if (!row || (row.driver_id !== caller.userId && !caller.isAdmin)) {
      throw new FinancialHttpError(404, "Not found", "not_found");
    }
    if (["revoked", "active", "expired", "used"].includes(row.status)) {
      throw new FinancialHttpError(409, "Cannot resend for this status", "invalid_state");
    }
    if (row.consent_sent_at && Date.now() - new Date(row.consent_sent_at).getTime() < 60_000) {
      throw new FinancialHttpError(429, "Throttled: wait 60 seconds before resending", "throttled");
    }
    await sendProxyConsentInvites(row, channels, base);
    await pool.query(
      `UPDATE public.driver_proxy_billing_accounts
       SET consent_sent_at = now(), consent_channels = $1::text[]
       WHERE id = $2`,
      [channels, row.id],
    );
    await pool.query(
      `INSERT INTO public.proxy_billing_audit_log (
         proxy_account_id, driver_id, actor_id, actor_role, action, details, ip_address, user_agent, idempotency_key
       ) VALUES ($1,$2,$3,'driver','consent_resent',$4::jsonb,$5,$6,$7)`,
      [
        row.id,
        row.driver_id,
        caller.userId,
        JSON.stringify({ channels }),
        meta.clientIp || null,
        meta.userAgent || null,
        idempotencyKey || null,
      ],
    );
    return { ok: true };
  }

  if (action === "mark_identity") {
    if (!caller?.isAdmin) throw new FinancialHttpError(403, "Admin access required", "forbidden");
    const proxyAccountId = assertUuid(body.proxy_account_id, "proxy_account_id");
    const status = String(body.status || "").trim();
    if (!["submitted", "verified", "failed"].includes(status)) {
      throw new FinancialHttpError(400, "Invalid status", "invalid_status");
    }
    const inquiryId = body.persona_inquiry_id ? String(body.persona_inquiry_id) : null;
    await pool.query(
      `UPDATE public.driver_proxy_billing_accounts
       SET identity_status = $1,
           identity_verified_at = CASE WHEN $1 = 'verified' THEN now() ELSE identity_verified_at END,
           persona_inquiry_id = COALESCE($2, persona_inquiry_id)
       WHERE id = $3`,
      [status, inquiryId, proxyAccountId],
    );
    await pool.query(
      `INSERT INTO public.proxy_billing_audit_log (proxy_account_id, actor_id, actor_role, action, details)
       VALUES ($1, $2, 'admin', 'identity_marked', $3::jsonb)`,
      [proxyAccountId, caller.userId, JSON.stringify({ status })],
    );
    return { ok: true };
  }

  if (action === "tokenize_card") {
    if (!caller) throw new FinancialHttpError(401, "Authentication required", "unauthenticated");
    const token = String(body.token || "").trim();
    const provider = String(body.provider || "").trim().toLowerCase();
    const cardToken = String(body.card_token || "").trim();
    const cardLast4 = String(body.card_last4 || "").trim();
    if (token.length < 20 || !["paystack", "paypal", "opay"].includes(provider) || !cardToken || !/^\d{4}$/.test(cardLast4)) {
      throw new FinancialHttpError(400, "Invalid card tokenization payload", "invalid_request");
    }
    const r = await pool.query(`SELECT * FROM public.driver_proxy_billing_accounts WHERE consent_token = $1 LIMIT 1`, [token]);
    const row = r.rows[0];
    if (!row) throw new FinancialHttpError(404, "Invalid consent token", "not_found");
    if (row.driver_id !== caller.userId && !caller.isAdmin) {
      throw new FinancialHttpError(403, "Forbidden", "forbidden");
    }
    if (row.consent_status !== "signed") throw new FinancialHttpError(409, "Consent not signed", "consent_not_signed");
    if (row.identity_status !== "verified") throw new FinancialHttpError(409, "Proxy identity not verified", "identity_unverified");
    if (row.consent_token_expires_at && new Date(row.consent_token_expires_at).getTime() <= Date.now()) {
      throw new FinancialHttpError(410, "Consent token expired", "token_expired");
    }
    if (["revoked", "expired", "used", "disabled"].includes(row.status)) {
      throw new FinancialHttpError(409, "Proxy account not active", "invalid_state");
    }

    const fingerprint = crypto.createHash("sha256").update(`${provider}:${cardToken}:${cardLast4}`).digest("hex");
    const nextStatus = row.admin_review_status === "approved" ? "active" : "awaiting_review";
    await pool.query(
      `UPDATE public.driver_proxy_billing_accounts
       SET card_provider = $1, card_token = $2, card_last4 = $3, card_brand = $4,
           card_exp_month = $5, card_exp_year = $6, card_fingerprint = $7, status = $8
       WHERE id = $9`,
      [
        provider,
        cardToken,
        cardLast4,
        body.card_brand || null,
        body.card_exp_month ? Number(body.card_exp_month) : null,
        body.card_exp_year ? Number(body.card_exp_year) : null,
        fingerprint,
        nextStatus,
        row.id,
      ],
    );
    await pool.query(
      `INSERT INTO public.proxy_billing_audit_log (
         proxy_account_id, driver_id, actor_id, actor_role, action, details, previous_state, new_state, ip_address, user_agent, idempotency_key
       ) VALUES ($1,$2,$3,'proxy','card_tokenized',$4::jsonb,$5::jsonb,$6::jsonb,$7,$8,$9)`,
      [
        row.id,
        row.driver_id,
        caller.userId,
        JSON.stringify({ provider, last4: cardLast4, brand: body.card_brand ?? null, fingerprint }),
        JSON.stringify({ status: row.status, card_last4: row.card_last4 }),
        JSON.stringify({ status: nextStatus, card_last4: cardLast4 }),
        meta.clientIp || null,
        meta.userAgent || null,
        idempotencyKey || null,
      ],
    );

    const resp = { ok: true, next_status: nextStatus };
    if (idempotencyKey) {
      await pool
        .query(
          `INSERT INTO public.proxy_action_idempotency (idempotency_key, proxy_account_id, action, actor_id, response)
           VALUES ($1, $2, 'tokenize_card', $3, $4::jsonb) ON CONFLICT DO NOTHING`,
          [idempotencyKey, row.id, caller.userId, JSON.stringify(resp)],
        )
        .catch(() => undefined);
    }
    return resp;
  }

  throw new FinancialHttpError(400, `Unsupported proxy-consent-manager action: ${action}`, "invalid_action");
}

async function sendProxyConsentInvites(row: any, channels: string[], appUrl: string) {
  const link = `${appUrl}/proxy/consent?token=${row.consent_token}`;
  const subject = "Proxy billing consent requested";
  const message = `${row.proxy_full_name}, a driver on Rentmaikar has listed you as their proxy card holder. Please verify your identity and sign the consent form: ${link}\n\nIf you didn't expect this, ignore this message. Link expires in 14 days.`;

  const prefs = row.notification_prefs ?? {};
  const prefChannels = prefs.channels ?? {};
  const events = prefs.events ?? {};
  const eventAllowed = events.consent_reminder !== false;
  const effective = channels.filter((c) => prefChannels[c] !== false && eventAllowed);

  const jobs: Promise<any>[] = [];
  if (effective.includes("email") && row.proxy_email) {
    jobs.push(
      handleSendOutboundEmail({
        to: row.proxy_email,
        subject,
        templateName: "generic-notice",
        idempotencyKey: `proxy-consent-${row.id}-${Date.now()}`,
        data: { subject, body: message, ctaLabel: "Review request", ctaUrl: link },
      }).catch(() => null),
    );
  }
  const admin = supabaseBackendService.getAdminClient();
  if (effective.includes("sms") && row.proxy_phone) {
    jobs.push(
      Promise.resolve(admin.functions.invoke("send-sms", { body: { to: row.proxy_phone, message } })).catch(() => null),
    );
  }
  if (effective.includes("whatsapp") && row.proxy_phone) {
    jobs.push(
      Promise.resolve(admin.functions.invoke("send-whatsapp", { body: { to: row.proxy_phone, message } })).catch(() => null),
    );
  }
  await Promise.all(jobs);
}

// ---------------------------------------------------------------------------
// 6. PSP Config & Payment Gateway Health (Non-secret public metadata / Admin probes)
// ---------------------------------------------------------------------------

export function getPspConfig() {
  const paystackPublic = (process.env.PAYSTACK_PUBLIC_KEY || "").trim();
  const paystackSecret = (process.env.PAYSTACK_SECRET_KEY || "").trim();
  const opay = getOpayConfigFromEnv();
  const paypal = getPayPalConfigFromEnv();

  return {
    paystack: {
      configured: Boolean(paystackPublic && paystackSecret),
      publicKey: paystackPublic,
    },
    opay: {
      configured: Boolean(opay.merchantId && opay.publicKey && opay.secretKey),
      merchantId: opay.merchantId,
      publicKey: opay.publicKey,
      environment: opay.env,
      testMode: opay.env !== "live",
      baseUrl: opay.baseUrl,
      source: "cloud_run_env",
      missing: [
        opay.merchantId ? null : "merchant_id",
        opay.publicKey ? null : "public_key",
        opay.secretKey ? null : "secret_key",
      ].filter(Boolean),
    },
    paypal: {
      configured: Boolean(paypal.clientId && paypal.clientSecret),
      clientId: paypal.clientId,
      mode: paypal.mode,
      testMode: paypal.mode !== "live",
      baseUrl: paypal.baseUrl,
      webhookConfigured: Boolean((process.env.PAYPAL_WEBHOOK_ID || "").trim()),
    },
    checkedAt: new Date().toISOString(),
  };
}

export function getPaypalClientConfig() {
  const cfg = getPayPalConfigFromEnv();
  if (!cfg.clientId) {
    throw new FinancialHttpError(503, "PayPal not configured", "paypal_unconfigured");
  }
  return {
    client_id: cfg.clientId,
    environment: cfg.mode === "live" ? "production" : "sandbox",
    mode: cfg.mode,
    currency: "USD",
  };
}

export async function checkPaymentHealth() {
  const testedAt = new Date().toISOString();
  const pp = getPayPalConfigFromEnv();
  const opay = getOpayConfigFromEnv();
  const paystackSecret = (process.env.PAYSTACK_SECRET_KEY || "").trim();
  const paystackPublic = (process.env.PAYSTACK_PUBLIC_KEY || "").trim();

  const [paypalReport, paystackReport, opayReport] = await Promise.all([
    (async () => {
      if (!pp.clientId || !pp.clientSecret) {
        return {
          provider: "paypal" as const,
          displayName: "PayPal (USA & Global)",
          configured: false,
          operationalStatus: "unconfigured" as const,
          mode: pp.mode,
          latencyMs: null,
          httpStatus: null,
          message: "Credentials missing (PAYPAL_CLIENT_ID or PAYPAL_CLIENT_SECRET required)",
          testedAt,
        };
      }
      const start = Date.now();
      try {
        const res = await fetch(`${pp.baseUrl}/v1/oauth2/token`, {
          method: "POST",
          headers: {
            Authorization: "Basic " + Buffer.from(`${pp.clientId}:${pp.clientSecret}`).toString("base64"),
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "grant_type=client_credentials",
          signal: AbortSignal.timeout(7000),
        });
        const latencyMs = Date.now() - start;
        const ok = res.ok;
        return {
          provider: "paypal" as const,
          displayName: "PayPal (USA & Global)",
          configured: true,
          operationalStatus: ok ? ("healthy" as const) : ("error" as const),
          mode: pp.mode,
          latencyMs,
          httpStatus: res.status,
          message: ok
            ? `OAuth handshake successful (${pp.mode} mode, latency ${latencyMs}ms)`
            : `PayPal OAuth returned HTTP ${res.status}`,
          details: { mode: pp.mode, baseUrl: pp.baseUrl, webhookConfigured: Boolean(process.env.PAYPAL_WEBHOOK_ID) },
          testedAt,
        };
      } catch (err: any) {
        return {
          provider: "paypal" as const,
          displayName: "PayPal (USA & Global)",
          configured: true,
          operationalStatus: "down" as const,
          mode: pp.mode,
          latencyMs: Date.now() - start,
          httpStatus: 504,
          message: err?.message || "PayPal probe failed",
          testedAt,
        };
      }
    })(),
    (async () => {
      if (!paystackSecret) {
        return {
          provider: "paystack" as const,
          displayName: "Paystack (Nigeria - Primary)",
          configured: false,
          operationalStatus: "unconfigured" as const,
          mode: "test" as const,
          latencyMs: null,
          httpStatus: null,
          message: "Credentials missing (PAYSTACK_SECRET_KEY required)",
          testedAt,
        };
      }
      const mode: "live" | "test" = paystackSecret.startsWith("sk_live_") ? "live" : "test";
      const start = Date.now();
      try {
        const resp = await fetch("https://api.paystack.co/balance", {
          headers: { Authorization: `Bearer ${paystackSecret}` },
          signal: AbortSignal.timeout(7000),
        });
        const latencyMs = Date.now() - start;
        const data = await resp.json().catch(() => ({}));
        const ok = resp.ok && Boolean(data?.status);
        return {
          provider: "paystack" as const,
          displayName: "Paystack (Nigeria - Primary)",
          configured: true,
          operationalStatus: ok ? ("healthy" as const) : resp.status === 401 ? ("error" as const) : ("degraded" as const),
          mode,
          latencyMs,
          httpStatus: resp.status,
          message: ok
            ? `API balance query active (${mode} mode, latency ${latencyMs}ms)`
            : data?.message || `HTTP ${resp.status}`,
          details: { mode, publicKeySet: Boolean(paystackPublic), webhookConfigured: true },
          testedAt,
        };
      } catch (err: any) {
        return {
          provider: "paystack" as const,
          displayName: "Paystack (Nigeria - Primary)",
          configured: true,
          operationalStatus: "down" as const,
          mode,
          latencyMs: Date.now() - start,
          httpStatus: 504,
          message: err?.message || "Paystack probe failed",
          testedAt,
        };
      }
    })(),
    (async () => {
      if (!opay.merchantId || !opay.publicKey || !opay.secretKey) {
        return {
          provider: "opay" as const,
          displayName: "OPay (Nigeria - Cashier & Wallet)",
          configured: false,
          operationalStatus: "unconfigured" as const,
          mode: opay.env,
          latencyMs: null,
          httpStatus: null,
          message: "Credentials missing (OPAY_MERCHANT_ID, OPAY_PUBLIC_KEY, or OPAY_SECRET_KEY required)",
          testedAt,
        };
      }
      const start = Date.now();
      try {
        const bodyStr = JSON.stringify({ reference: "probe_health_check_ping", country: "NG" });
        const sig = crypto.createHmac("sha512", opay.secretKey).update(bodyStr).digest("hex");
        const resp = await fetch(`${opay.baseUrl}/api/v1/international/cashier/status`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${sig}`,
            MerchantId: opay.merchantId,
          },
          body: bodyStr,
          signal: AbortSignal.timeout(7000),
        });
        const latencyMs = Date.now() - start;
        const ok = resp.status >= 200 && resp.status < 500;
        return {
          provider: "opay" as const,
          displayName: "OPay (Nigeria - Cashier & Wallet)",
          configured: true,
          operationalStatus: ok ? ("healthy" as const) : ("degraded" as const),
          mode: opay.env,
          latencyMs,
          httpStatus: resp.status,
          message: ok
            ? `Cashier gateway active (${opay.env} mode, latency ${latencyMs}ms)`
            : `OPay returned HTTP ${resp.status}`,
          details: { environment: opay.env, baseUrl: opay.baseUrl },
          testedAt,
        };
      } catch (err: any) {
        return {
          provider: "opay" as const,
          displayName: "OPay (Nigeria - Cashier & Wallet)",
          configured: true,
          operationalStatus: "down" as const,
          mode: opay.env,
          latencyMs: Date.now() - start,
          httpStatus: 504,
          message: err?.message || "OPay probe failed",
          testedAt,
        };
      }
    })(),
  ]);

  const gateways = { paypal: paypalReport, paystack: paystackReport, opay: opayReport };
  const list = [paypalReport, paystackReport, opayReport];
  const configuredCount = list.filter((g) => g.configured).length;
  const healthyCount = list.filter((g) => g.operationalStatus === "healthy").length;
  const allHealthy = healthyCount === 3;
  const isCompliant = healthyCount >= 2 && configuredCount === 3;

  return {
    gateways,
    summary: {
      total: 3,
      configuredCount,
      healthyCount,
      allHealthy,
      complianceStatus: allHealthy
        ? "fully_compliant"
        : isCompliant
        ? "operational_compliant"
        : "attention_required",
      statusText: allHealthy ? "All 3 Payment Gateways Operational & Verified (100% SLA)" : `${healthyCount}/3 Gateways Active & Connected`,
      testedAt,
      regions: {
        usa: {
          primaryGateway: "paypal",
          status: paypalReport.operationalStatus,
          compliant: paypalReport.configured && paypalReport.operationalStatus === "healthy",
        },
        nigeria: {
          primaryGateways: ["paystack", "opay"],
          status: paystackReport.operationalStatus === "healthy" && opayReport.operationalStatus === "healthy" ? "healthy" : "partial",
          compliant:
            (paystackReport.configured || opayReport.configured) &&
            (paystackReport.operationalStatus === "healthy" || opayReport.operationalStatus === "healthy"),
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// 7. Notify Withdrawal (Centralized Resend + In-App + Admin Notifications)
// ---------------------------------------------------------------------------

const SELF_NOTIFY_EVENTS = new Set(["requested", "pending_approval"]);
const ALLOWED_NOTIFY_EVENTS = new Set([
  "requested",
  "pending_approval",
  "approved",
  "rejected",
  "submitted",
  "completed",
  "failed",
]);

export async function handleNotifyWithdrawal(
  body: Record<string, unknown>,
  caller: AuthContext | null,
) {
  const event = String(body.event || "").trim();
  if (!ALLOWED_NOTIFY_EVENTS.has(event)) {
    throw new FinancialHttpError(400, "Invalid withdrawal event", "invalid_event");
  }
  const amount = Number(body.amount ?? 0);
  const currency = String(body.currency || "USD").trim().toUpperCase();
  const ownerId = assertUuid(body.ownerId || body.owner_id || caller?.userId, "ownerId");

  if (caller && !caller.isAdmin) {
    if (ownerId !== caller.userId || !SELF_NOTIFY_EVENTS.has(event)) {
      throw new FinancialHttpError(403, "Forbidden", "forbidden");
    }
  }

  const pool = getDbPool();
  const profRes = await pool.query(
    `SELECT full_name, email, phone, notification_sms, notification_whatsapp
     FROM public.profiles WHERE user_id = $1 LIMIT 1`,
    [ownerId],
  );
  const profile = profRes.rows[0];
  const formatted = `${currency} ${amount.toFixed(2)}`;
  const destination = body.destination ? ` to ${String(body.destination)}` : "";
  const reason = body.reason ? String(body.reason) : "";

  const copyMap: Record<string, { title: string; line: string; adminTitle?: string }> = {
    requested: {
      title: "Withdrawal request received",
      line: `We received your withdrawal request of ${formatted}${destination}. Security checks are running now.`,
    },
    pending_approval: {
      title: "Withdrawal awaiting approval",
      line: `Your withdrawal of ${formatted} needs approval from our team before it can be released.`,
      adminTitle: "Withdrawal awaiting second-admin approval",
    },
    approved: {
      title: "Withdrawal approved",
      line: `Your withdrawal of ${formatted} has been approved and is being sent${destination}.`,
    },
    rejected: {
      title: "Withdrawal declined",
      line: `Your withdrawal of ${formatted} was declined.${reason ? ` Reason: ${reason}.` : ""}`,
    },
    submitted: {
      title: "Withdrawal in progress",
      line: `Your withdrawal of ${formatted} has been submitted${destination}.`,
    },
    completed: {
      title: "Withdrawal paid",
      line: `Your withdrawal of ${formatted} has been paid${destination}.`,
    },
    failed: {
      title: "Withdrawal failed",
      line: `Your withdrawal of ${formatted} could not be completed.${reason ? ` Reason: ${reason}.` : ""} Funds remain in your available balance.`,
      adminTitle: "Owner withdrawal failed",
    },
  };
  const copy = copyMap[event];
  const link = `${appBaseUrl()}/owner-dashboard?tab=earnings`;
  const result = { ok: true, event, email: false, in_app: false, admin_notified: 0 };

  if (profile?.email) {
    const firstName = String(profile.full_name || "there").split(" ")[0];
    const mailRes = await sendEmailViaResend({
      to: profile.email,
      subject: `${copy.title} — ${formatted}`,
      html: `<div style="font-family:Inter,Arial,sans-serif;color:#0A1628">
        <h2 style="color:#10B981">${escapeHtml(copy.title)}</h2>
        <p>Hi ${escapeHtml(firstName)}, ${escapeHtml(copy.line)}</p>
        <p style="font-size:13px;color:#5b6b7c">Reference: ${escapeHtml(body.payoutId ?? body.authorizationId ?? "—")}</p>
        <p><a href="${link}" style="background:#10B981;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">View your earnings</a></p>
      </div>`,
      templateName: "withdrawal_notification",
      idempotencyKey: `withdrawal-notify-${event}-${body.payoutId ?? body.authorizationId ?? ownerId}-${Math.floor(Date.now() / 60000)}`,
    }).catch(() => ({ ok: false }));
    result.email = Boolean(mailRes?.ok);
  }

  const inApp = await pool
    .query(
      `INSERT INTO public.in_app_messages (recipient_id, subject, body, category, link_url, metadata)
       VALUES ($1, $2, $3, 'withdrawal', $4, $5::jsonb)`,
      [
        ownerId,
        copy.title,
        copy.line,
        link,
        JSON.stringify({
          event,
          payout_id: body.payoutId ?? null,
          authorization_id: body.authorizationId ?? null,
          provider: body.provider ?? null,
          amount,
          currency,
        }),
      ],
    )
    .then(() => true)
    .catch(() => false);
  result.in_app = inApp;

  if (event === "pending_approval" || event === "failed") {
    const admins = await pool.query(`SELECT user_id FROM public.user_roles WHERE role = 'admin'`);
    for (const a of admins.rows) {
      await pool
        .query(
          `INSERT INTO public.admin_notifications (recipient_id, related_user_id, kind, title, body, metadata)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            a.user_id,
            ownerId,
            `withdrawal_${event}`,
            copy.adminTitle || copy.title,
            `${profile?.full_name || "Owner"} — ${copy.line}`,
            JSON.stringify({
              payout_id: body.payoutId ?? null,
              authorization_id: body.authorizationId ?? null,
              amount,
              currency,
              provider: body.provider ?? null,
            }),
          ],
        )
        .catch(() => undefined);
    }
    result.admin_notified = admins.rows.length;
  }

  return result;
}

// ---------------------------------------------------------------------------
// 8. Admin Financial Refunds (PayPal / Paystack / Ledger Reversal)
// ---------------------------------------------------------------------------

export async function processRefund(
  caller: AuthContext,
  body: Record<string, unknown>,
  headerIdempotencyKey?: string,
) {
  if (!caller.isAdmin) throw new FinancialHttpError(403, "Admin role required", "forbidden");
  if (caller.assuranceLevel !== "aal2") {
    throw new FinancialHttpError(403, "AAL2 authentication is required", "mfa_required");
  }

  const paymentId = assertUuid(body.payment_id || body.paymentId, "payment_id");
  const reason = String(body.reason || "Admin refund").trim().slice(0, 500);
  const idemKey = String(headerIdempotencyKey || body.idempotencyKey || body.idempotency_key || `refund:${paymentId}`).trim();

  const pool = getDbPool();
  const payRes = await pool.query(`SELECT * FROM public.payments WHERE id = $1 LIMIT 1`, [paymentId]);
  const payment = payRes.rows[0];
  if (!payment) throw new FinancialHttpError(404, "Payment not found", "not_found");
  if (payment.status === "refunded") {
    return {
      success: true,
      duplicate: true,
      paymentId,
      refundId: `RFND-${paymentId.slice(0, 8)}`,
      amount: Number(payment.amount),
      currency: payment.currency,
      status: "refunded",
    };
  }
  if (payment.status !== "completed" && payment.status !== "settled") {
    throw new FinancialHttpError(409, `Cannot refund payment in status '${payment.status}'`, "invalid_state");
  }

  const requestedAmount = body.amount !== undefined && body.amount !== null ? Number(body.amount) : Number(payment.amount);
  if (!Number.isFinite(requestedAmount) || requestedAmount <= 0 || requestedAmount > Number(payment.amount)) {
    throw new FinancialHttpError(400, "Refund amount must be positive and not exceed payment amount", "invalid_amount");
  }

  const method = String(payment.payment_method || "").toLowerCase();
  let providerRefundId = "";

  if (method === "paystack") {
    const secret = (process.env.PAYSTACK_SECRET_KEY || "").trim();
    if (!secret) throw new FinancialHttpError(503, "Paystack is not configured", "paystack_unconfigured");
    const resp = await fetch("https://api.paystack.co/refund", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        transaction: payment.transaction_id,
        amount: Math.round(requestedAmount * 100),
        customer_note: reason,
        merchant_note: `${reason} (admin:${caller.userId})`,
      }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.status) {
      throw new FinancialHttpError(502, data?.message || "Paystack refund failed", "provider_refund_failed");
    }
    providerRefundId = String(data?.data?.id || data?.data?.reference || payment.transaction_id);
  } else if (method === "paypal") {
    const ppTxRes = await pool.query(
      `SELECT capture_id, order_id FROM public.paypal_transactions WHERE payment_id = $1 LIMIT 1`,
      [paymentId],
    );
    const captureId = ppTxRes.rows[0]?.capture_id;
    if (!captureId) {
      throw new FinancialHttpError(409, "PayPal capture_id missing for this payment", "missing_capture_id");
    }
    const token = await paymentService.getPayPalAccessToken();
    const ppCfg = getPayPalConfigFromEnv();
    const resp = await fetch(`${ppCfg.baseUrl}/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "PayPal-Request-Id": idemKey.slice(0, 108),
      },
      body: JSON.stringify({
        amount: { value: requestedAmount.toFixed(2), currency_code: String(payment.currency || "USD").toUpperCase() },
        note_to_payer: reason.slice(0, 255),
      }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      throw new FinancialHttpError(502, data?.message || "PayPal refund failed", "provider_refund_failed");
    }
    providerRefundId = String(data?.id || captureId);
  } else {
    throw new FinancialHttpError(422, `Automated refund is not supported for provider '${method}'`, "unsupported_provider");
  }

  await withActorTransaction(caller.userId, caller.role, caller.assuranceLevel || "aal2", async (client) => {
    await client.query(
      `SELECT public.transition_payment_state('payment', $1, 'refunded', $2, $3::jsonb)`,
      [paymentId, reason, JSON.stringify({ provider_refund_id: providerRefundId, idempotency_key: idemKey })],
    );
    const ledgerEntries = await client.query(
      `SELECT id FROM public.wallet_ledger_entries
       WHERE reference_table = 'payments'
         AND reference_id = $1
         AND status = 'posted'
         AND entry_type <> 'adjustment'`,
      [paymentId],
    );
    for (const entry of ledgerEntries.rows) {
      await client.query(
        `SELECT public.reverse_wallet_entry($1, $2)`,
        [entry.id, reason],
      );
    }
    await client.query(
      `UPDATE public.payments SET status = 'refunded', updated_at = now() WHERE id = $1`,
      [paymentId],
    );
    await client.query(
      `INSERT INTO public.admin_audit_log (admin_id, action, target_table, target_id, details)
       VALUES ($1, 'payment_refund', 'payments', $2, $3::jsonb)`,
      [caller.userId, paymentId, JSON.stringify({ amount: requestedAmount, currency: payment.currency, providerRefundId, reason })],
    );
  });

  return {
    success: true,
    paymentId,
    refundId: providerRefundId,
    amount: requestedAmount,
    currency: payment.currency,
    status: "refunded",
  };
}

// ---------------------------------------------------------------------------
// 9. Scheduled / Admin Financial Workers (Reconciliation & Debits)
// ---------------------------------------------------------------------------

export async function runReconcilePayments(trigger: string) {
  const lookback = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const pool = getDbPool();
  const pendingRes = await pool.query(
    `SELECT id, payment_method, transaction_id, status
     FROM public.payments
     WHERE status = 'pending' AND created_at >= $1
     ORDER BY created_at DESC
     LIMIT 100`,
    [lookback],
  );

  let updated = 0;
  const errors: Array<{ payment_id: string; error: string }> = [];
  for (const row of pendingRes.rows) {
    try {
      if (row.payment_method === "paystack" && row.transaction_id) {
        const v = await paymentService.verifyPaystackTransaction(row.transaction_id);
        if (v.success) updated++;
      } else if (row.payment_method === "paypal" && row.transaction_id) {
        const c = await paymentService.capturePayPalOrder({ order_id: row.transaction_id }, { isAdmin: true });
        if (c.status === "COMPLETED") updated++;
      }
    } catch (e: any) {
      errors.push({ payment_id: row.id, error: e?.message || "unknown" });
    }
  }
  return {
    ok: true,
    triggered_by: trigger,
    checked: pendingRes.rows.length,
    updated,
    errors,
  };
}

export async function runReconcileSettlements(
  caller: AuthContext | null,
  body: Record<string, unknown>,
) {
  const pool = getDbPool();
  const sinceHours = Math.min(Math.max(Number(body.since_hours || 24), 1), 720);
  const limit = Math.min(Math.max(Number(body.limit || 100), 1), 500);
  const paymentId = body.payment_id ? assertUuid(body.payment_id, "payment_id") : null;
  const repair = body.repair !== false;

  const paymentsRes = paymentId
    ? await pool.query(
        `SELECT id, driver_id, owner_id, amount, currency, purpose, status, payment_method, transaction_id, subscription_plan_id
         FROM public.payments WHERE id = $1 LIMIT 1`,
        [paymentId],
      )
    : await pool.query(
        `SELECT id, driver_id, owner_id, amount, currency, purpose, status, payment_method, transaction_id, subscription_plan_id
         FROM public.payments
         WHERE status = 'completed' AND created_at >= now() - ($1::int * interval '1 hour')
         ORDER BY created_at DESC LIMIT $2`,
        [sinceHours, limit],
      );

  const reports: Array<{ payment_id: string; ok: boolean; issues: string[]; repaired: string[] }> = [];
  for (const p of paymentsRes.rows) {
    const vRes = await pool.query(`SELECT public.verify_payment_settlement($1) AS result`, [p.id]);
    let report = vRes.rows[0]?.result || { ok: false, issues: ["verify_null"] };
    const repaired: string[] = [];

    if (repair && !report.ok && !report.skipped) {
      await pool
        .query(`SELECT public.settle_payment_financials($1, $2, $3)`, [p.id, p.payment_method, p.transaction_id])
        .then(() => repaired.push("settlement_rerun"))
        .catch(() => undefined);
      const v2 = await pool.query(`SELECT public.verify_payment_settlement($1) AS result`, [p.id]);
      report = v2.rows[0]?.result || report;
    }

    if (report.ok && String(p.purpose || "").startsWith("subscription_")) {
      await handleBillingPortal(caller, true, { action: "auto_send_receipt_for_payment", payment_id: p.id }).catch(
        () => undefined,
      );
    }

    reports.push({
      payment_id: p.id,
      ok: Boolean(report.ok || report.skipped),
      issues: Array.isArray(report.issues) ? report.issues : [],
      repaired,
    });
  }

  const failed = reports.filter((r) => !r.ok).length;
  return { ok: true, checked: reports.length, failed, reports };
}

export async function runReconcileRentalTerms(body: Record<string, unknown>) {
  const startIso = String(body.start_date || new Date(Date.now() - 90 * 86400_000).toISOString());
  const endIso = String(body.end_date || new Date().toISOString());
  const pool = getDbPool();

  const [rentalsRes, invoicesRes, receiptsRes] = await Promise.all([
    pool.query(
      `SELECT id, driver_id, owner_id, monthly_rate, weekly_rate, security_deposit_amount, security_deposit_invoice_id
       FROM public.rentals WHERE created_at >= $1 AND created_at <= $2`,
      [startIso, endIso],
    ),
    pool.query(
      `SELECT id, rental_id, invoice_type, status, total_amount, currency, payment_id
       FROM public.invoices WHERE created_at >= $1 AND created_at <= $2`,
      [startIso, endIso],
    ),
    pool.query(
      `SELECT id, invoice_id, payment_id, amount
       FROM public.receipts WHERE created_at >= $1 AND created_at <= $2`,
      [startIso, endIso],
    ),
  ]);

  const invByRental = new Map<string, any[]>();
  for (const inv of invoicesRes.rows) {
    if (!inv.rental_id) continue;
    const list = invByRental.get(inv.rental_id) || [];
    list.push(inv);
    invByRental.set(inv.rental_id, list);
  }
  const rcByInv = new Map<string, any>();
  const rcByPay = new Map<string, any>();
  for (const rc of receiptsRes.rows) {
    if (rc.invoice_id) rcByInv.set(rc.invoice_id, rc);
    if (rc.payment_id) rcByPay.set(rc.payment_id, rc);
  }

  const discrepancies: any[] = [];
  let matched = 0;

  for (const r of rentalsRes.rows) {
    const invs = invByRental.get(r.id) || [];
    const deposit = invs.find((i) => i.invoice_type === "deposit");
    if (r.security_deposit_amount && Number(r.security_deposit_amount) > 0 && !deposit) {
      discrepancies.push({
        rental_id: r.id,
        driver_id: r.driver_id,
        owner_id: r.owner_id,
        code: "missing_deposit_invoice",
        detail: "Rental has a security_deposit_amount but no deposit invoice was generated.",
      });
    }
    for (const inv of invs.filter((i) => i.invoice_type !== "deposit")) {
      if (inv.status === "paid") {
        const rc = rcByInv.get(inv.id) || (inv.payment_id ? rcByPay.get(inv.payment_id) : null);
        if (!rc) {
          discrepancies.push({
            rental_id: r.id,
            driver_id: r.driver_id,
            owner_id: r.owner_id,
            code: "paid_invoice_missing_receipt",
            detail: `Invoice ${inv.id} is paid but no receipt row exists.`,
          });
        } else {
          matched++;
        }
      }
    }
  }

  return {
    ok: true,
    summary: {
      range: { start_date: startIso, end_date: endIso },
      rentals_scanned: rentalsRes.rows.length,
      invoices_scanned: invoicesRes.rows.length,
      receipts_scanned: receiptsRes.rows.length,
      reconciled_paid_invoices: matched,
      discrepancy_count: discrepancies.length,
    },
    discrepancies,
  };
}

export async function runProcessDailyDebits() {
  const pool = getDbPool();
  const today = new Date().toISOString().split("T")[0];
  const pRes = await pool.query(
    `SELECT p.*, pr.full_name, pr.email, pr.notification_email, pr.payments_suspended
     FROM public.payments p
     JOIN public.profiles pr ON pr.user_id = p.driver_id
     WHERE p.created_at >= $1::timestamptz AND p.notification_sent = false AND p.status IN ('completed', 'failed')`,
    [`${today}T00:00:00Z`],
  );

  let notified = 0;
  for (const p of pRes.rows) {
    if (!p.payments_suspended && p.email && p.notification_email) {
      const sym = p.currency === "NGN" ? "₦" : "$";
      const amount = `${sym}${Number(p.amount).toLocaleString()}`;
      const firstName = String(p.full_name || "Driver").split(" ")[0];
      await sendEmailViaResend({
        to: p.email,
        subject: p.status === "completed" ? `Payment Processed – ${amount}` : `Payment Failed – Action Required`,
        html:
          p.status === "completed"
            ? `<h2>Payment Confirmed</h2><p>Hi ${escapeHtml(firstName)},</p><p>Your payment of <strong>${escapeHtml(amount)}</strong> has been processed.</p>`
            : `<h2>Payment Failed</h2><p>Hi ${escapeHtml(firstName)},</p><p>Your payment of <strong>${escapeHtml(amount)}</strong> could not be processed.</p>`,
        templateName: p.status === "completed" ? "daily_debit_success" : "daily_debit_failed",
        idempotencyKey: `daily-debit-${p.id}`,
      }).catch(() => undefined);
      notified++;
    }
    await pool.query(`UPDATE public.payments SET notification_sent = true WHERE id = $1`, [p.id]);
  }
  return { ok: true, processed: pRes.rows.length, notified };
}

export async function runProcessPaymentDefaults() {
  const pool = getDbPool();
  const defaultsRes = await pool.query(`SELECT * FROM public.payment_defaults WHERE status = 'active'`);
  let processed = 0;
  for (const d of defaultsRes.rows) {
    const newHours = Number(d.hours_overdue || 0) + 1;
    const lockdownHours = d.payment_frequency === "daily" ? 24 : 36;
    const eligible = newHours >= lockdownHours && Number(d.notifications_sent || 0) >= 3;
    await pool.query(
      `UPDATE public.payment_defaults
       SET hours_overdue = $1, deactivation_eligible = $2, updated_at = now()
       WHERE id = $3`,
      [newHours, eligible, d.id],
    );
    processed++;
  }
  return { ok: true, processed };
}

export async function runProcessPaymentUnlock(body: Record<string, unknown>) {
  const pool = getDbPool();
  const driverId = body.driverId ? assertUuid(body.driverId, "driverId") : null;
  if (!driverId) {
    const r = await pool.query(
      `SELECT d.id, d.driver_id, d.vehicle_id
       FROM public.payment_defaults d
       WHERE d.status = 'active'
         AND EXISTS (
           SELECT 1 FROM public.payments p
           WHERE p.driver_id = d.driver_id
             AND p.status IN ('completed', 'succeeded', 'settled', 'paid')
             AND COALESCE(p.settled_at, p.processed_at, p.created_at) >= d.created_at
         )`,
    );
    for (const row of r.rows) {
      await pool.query(
        `UPDATE public.payment_defaults SET status = 'resolved', resolved_at = now() WHERE id = $1`,
        [row.id],
      );
    }
    return { ok: true, mode: "scheduled", resolved: r.rows.length };
  }

  const upd = await pool.query(
    `UPDATE public.payment_defaults SET status = 'resolved', resolved_at = now()
     WHERE driver_id = $1 AND status = 'active' RETURNING id`,
    [driverId],
  );
  return { ok: true, driverId, defaultsResolved: upd.rows.length };
}

export async function runProviderBillingSync(caller: AuthContext | null, body: Record<string, unknown>) {
  const pool = getDbPool();
  const action = String(body.action || "sync");
  if (action === "record_event") {
    const e = (body.event && typeof body.event === "object" ? body.event : {}) as Record<string, unknown>;
    if (!e.provider || e.amount === undefined) {
      throw new FinancialHttpError(400, "provider and amount are required", "invalid_request");
    }
    const ins = await pool.query(
      `INSERT INTO public.provider_billing_events (
         provider, event_type, description, amount, currency, period_start, period_end,
         occurred_at, source, created_by, raw
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'manual',$9,$10::jsonb)
       RETURNING id`,
      [
        String(e.provider),
        String(e.event_type || "invoice"),
        e.description || null,
        Number(e.amount),
        String(e.currency || "USD").toUpperCase(),
        e.period_start || null,
        e.period_end || null,
        e.occurred_at || new Date().toISOString(),
        caller?.userId || null,
        JSON.stringify(e.raw || {}),
      ],
    );
    return { ok: true, id: ins.rows[0]?.id };
  }

  const accRes = await pool.query(`SELECT * FROM public.provider_billing_accounts WHERE is_active = true`);
  const results: Record<string, { inserted: number; status: string; detail?: string }> = {};
  for (const account of accRes.rows) {
    if (!account.sync_enabled) {
      results[account.provider] = { inserted: 0, status: "skipped", detail: "sync disabled" };
      continue;
    }
    const fee = Number(account.config?.monthly_fee ?? 0);
    if (fee > 0) {
      const now = new Date();
      const periodStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
      const externalId = `${account.provider}:subscription:${periodStart.slice(0, 7)}`;
      await pool.query(
        `INSERT INTO public.provider_billing_events (
           provider, external_id, event_type, description, amount, currency,
           period_start, period_end, source, raw
         ) VALUES ($1,$2,'subscription',$3,$4,$5,$6,$7,'sync',$8::jsonb)
         ON CONFLICT (provider, external_id) DO NOTHING`,
        [
          account.provider,
          externalId,
          `${account.display_name} monthly subscription`,
          fee,
          account.billing_currency || "USD",
          periodStart,
          now.toISOString(),
          JSON.stringify({ from: "billing_account_config" }),
        ],
      );
      results[account.provider] = { inserted: 1, status: "success" };
    } else {
      results[account.provider] = { inserted: 0, status: "skipped", detail: "no monthly_fee configured" };
    }
    await pool.query(
      `UPDATE public.provider_billing_accounts
       SET last_synced_at = now(), last_sync_status = $1, last_sync_detail = $2
       WHERE id = $3`,
      [results[account.provider].status, results[account.provider].detail || null, account.id],
    );
  }
  return { ok: true, results };
}

// ---------------------------------------------------------------------------
// 10. Consolidated Admin Financials Gateway (`admin-financials`)
// ---------------------------------------------------------------------------

export async function handleAdminFinancials(caller: AuthContext, body: Record<string, unknown>) {
  if (!caller.isAdmin) {
    throw new FinancialHttpError(403, "Administrator authorization required", "forbidden");
  }
  if (caller.assuranceLevel !== "aal2") {
    throw new FinancialHttpError(403, "AAL2 authentication is required", "mfa_required");
  }

  const action = String(body.action || "").trim();
  const aal = caller.assuranceLevel || "aal2";
  const pool = getDbPool();

  switch (action) {
    case "reconcile_payment_ledger": {
      const paymentId = assertUuid(body.payment_id || body.paymentId, "payment_id");
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        const r = await client.query(`SELECT public.admin_reconcile_payment_ledger($1) AS result`, [paymentId]);
        return r.rows[0]?.result;
      });
    }

    case "scan_ledger_mismatches": {
      const limit = Math.min(Math.max(Number(body.limit || 100), 1), 500);
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        const r = await client.query(
          `SELECT public.admin_scan_ledger_mismatches(now() - interval '30 days', $1) AS result`,
          [limit],
        );
        return r.rows[0]?.result;
      });
    }

    case "list_owner_withdrawals": {
      const status = body.status && body.status !== "all" ? String(body.status) : null;
      const limit = Math.min(Math.max(Number(body.limit || 300), 1), 500);
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        const r = await client.query(`SELECT * FROM public.admin_list_owner_withdrawals($1, $2)`, [status, limit]);
        return { rows: r.rows };
      });
    }

    case "get_platform_balance": {
      const currency = String(body.currency || "USD").trim().toUpperCase();
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        const r = await client.query(
          `SELECT public.get_ledger_balance($1, 'platform', $2, $3) AS balance`,
          [caller.userId, currency, Boolean(body.include_pending)],
        );
        return { balance: Number(r.rows[0]?.balance ?? 0) };
      });
    }

    case "list_disputes": {
      const status = body.status && body.status !== "all" ? String(body.status) : null;
      const limit = Math.min(Math.max(Number(body.limit || 200), 1), 500);
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        const r = await client.query(`SELECT * FROM public.admin_list_disputes($1, $2)`, [status, limit]);
        return { disputes: r.rows };
      });
    }

    case "resolve_dispute": {
      const disputeId = assertUuid(body.dispute_id || body.id, "dispute_id");
      const resolution = String(body.resolution || "").trim();
      const notes = body.notes ? String(body.notes) : null;
      const overrideState = body.override_state ? String(body.override_state) : null;
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        const r = await client.query(
          `SELECT public.admin_resolve_dispute($1, $2, $3, $4) AS result`,
          [disputeId, resolution, notes, overrideState],
        );
        return r.rows[0]?.result;
      });
    }

    case "adjudicate_control_plane_dispute": {
      const disputeId = assertUuid(body.dispute_id || body.id, "dispute_id");
      const status = String(body.status || "").trim();
      const allowedStatuses = [
        "open",
        "under_review",
        "escalated",
        "resolved_merchant",
        "resolved_customer",
        "overridden",
      ];
      if (!allowedStatuses.includes(status)) {
        throw new FinancialHttpError(400, "Invalid control plane dispute status", "invalid_status");
      }
      const resolutionNotes = body.resolution_notes ? String(body.resolution_notes).trim().slice(0, 2000) : null;
      const paymentId = body.payment_id ? String(body.payment_id) : null;

      const updated = await pool.query(
        `UPDATE public.payment_disputes
         SET status = $1,
             resolution_notes = $2,
             resolved_by = $3,
             resolved_at = now(),
             updated_at = now()
         WHERE id = $4
         RETURNING id, payment_id, status`,
        [status, resolutionNotes, caller.userId, disputeId],
      );
      const row = updated.rows[0];
      if (!row) {
        throw new FinancialHttpError(404, "Dispute not found", "not_found");
      }

      await pool
        .query(
          `INSERT INTO public.outbound_decision_log (
             channel, provider, decision, reason, recipient_masked, notification_type, user_id, metadata
           ) VALUES ('dispute_resolution', 'rentmaikar_adjudication', $1, $2, $3, 'dispute_adjudication', $4, $5::jsonb)`,
          [
            status === "resolved_merchant" ? "approved" : "blocked",
            `Dispute Adjudicated: ${status}. Notes: ${(resolutionNotes || "").slice(0, 200)}`,
            `payment:${row.payment_id || paymentId || "unknown"}`,
            caller.userId,
            JSON.stringify({ dispute_id: disputeId, status, resolution_notes: resolutionNotes }),
          ],
        )
        .catch(() => undefined);
      await pool
        .query(
          `INSERT INTO public.admin_audit_log (admin_id, action, target_table, target_id, details)
           VALUES ($1, 'adjudicate_payment_dispute', 'payment_disputes', $2, $3::jsonb)`,
          [caller.userId, disputeId, JSON.stringify({ status, resolution_notes: resolutionNotes })],
        )
        .catch(() => undefined);
      return { ok: true, dispute: row };
    }

    case "acknowledge_reconciliation_alert": {
      const alertId = assertUuid(body.alert_id || body.id, "alert_id");
      await pool.query(
        `UPDATE public.reconciliation_alerts
         SET acknowledged_at = now(), acknowledged_by = $1, updated_at = now()
         WHERE id = $2`,
        [caller.userId, alertId],
      );
      await pool.query(
        `INSERT INTO public.admin_audit_log (admin_id, action, target_table, target_id)
         VALUES ($1, 'acknowledge_reconciliation_alert', 'reconciliation_alerts', $2)`,
        [caller.userId, alertId],
      );
      return { ok: true };
    }

    case "toggle_subscription_plan": {
      const planId = assertUuid(body.plan_id || body.id, "plan_id");
      const isActive = Boolean(body.is_active);
      await pool.query(
        `UPDATE public.subscription_plans SET is_active = $1, updated_at = now() WHERE id = $2`,
        [isActive, planId],
      );
      await pool.query(
        `INSERT INTO public.admin_audit_log (admin_id, action, target_table, target_id, details)
         VALUES ($1, 'toggle_subscription_plan', 'subscription_plans', $2, $3::jsonb)`,
        [caller.userId, planId, JSON.stringify({ is_active: isActive })],
      );
      return { ok: true };
    }

    case "cancel_subscription": {
      const subscriptionId = assertUuid(body.subscription_id, "subscription_id");
      const reason = body.reason ? String(body.reason) : null;
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        const r = await client.query(
          `SELECT * FROM public.admin_cancel_subscription($1, $2)`,
          [subscriptionId, reason],
        );
        return { rows: r.rows };
      });
    }

    case "provider_billing_summary": {
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        const r = await client.query(`SELECT public.admin_provider_billing_summary() AS summary`);
        return r.rows[0]?.summary;
      });
    }

    case "reconcile_provider_billing_event": {
      const eventId = assertUuid(body.event_id || body.id, "event_id");
      const note = body.note ? String(body.note).slice(0, 500) : null;
      await pool.query(
        `UPDATE public.provider_billing_events
         SET status = 'reconciled',
             reconciled_at = now(),
             reconciled_by = $1,
             reconciliation_note = COALESCE($2, reconciliation_note),
             updated_at = now()
         WHERE id = $3`,
        [caller.userId, note, eventId],
      );
      return { ok: true };
    }

    case "revoke_proxy_billing": {
      const proxyId = assertUuid(body.proxy_id, "proxy_id");
      const reason = body.reason ? String(body.reason) : null;
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        await client.query(`SELECT public.admin_revoke_proxy_billing($1, $2)`, [proxyId, reason]);
        return { ok: true };
      });
    }

    case "review_proxy_billing": {
      const proxyId = assertUuid(body.proxy_id, "proxy_id");
      const decision = String(body.decision || "").trim();
      const notes = body.notes ? String(body.notes) : null;
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        await client.query(`SELECT public.admin_review_proxy_billing($1, $2, $3)`, [proxyId, decision, notes]);
        return { ok: true };
      });
    }

    case "save_psp_settings": {
      const entries = Array.isArray(body.entries) ? body.entries : [];
      if (!entries.length) {
        throw new FinancialHttpError(400, "entries array is required", "invalid_request");
      }
      const allowedKeys = new Set([
        "opay_config",
        "paypal_config",
        "paystack_config",
        "paystack_mode",
        "paystack_enabled",
        "paypal_mode",
        "paypal_enabled",
        "opay_mode",
        "opay_enabled",
        "psp_stripe_active",
        "psp_paypal_active",
        "psp_paystack_active",
        "psp_opay_active",
        "psp_flutterwave_active",
      ]);
      for (const entry of entries) {
        const key = String(entry?.key || "").trim();
        if (!allowedKeys.has(key)) {
          throw new FinancialHttpError(400, `Setting key '${key}' is not permitted here`, "invalid_setting_key");
        }
        let nextValue: unknown = entry.value ?? null;
        if (entry?.merge && nextValue && typeof nextValue === "object" && !Array.isArray(nextValue)) {
          const existing = await pool.query(
            `SELECT value FROM public.platform_kv_settings WHERE key = $1 LIMIT 1`,
            [key],
          );
          const current =
            existing.rows[0]?.value && typeof existing.rows[0].value === "object" && !Array.isArray(existing.rows[0].value)
              ? existing.rows[0].value
              : {};
          nextValue = { ...current, ...(nextValue as Record<string, unknown>) };
        }
        await pool.query(
          `INSERT INTO public.platform_kv_settings (key, value, updated_by, updated_at)
           VALUES ($1, $2::jsonb, $3, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [key, JSON.stringify(nextValue), caller.userId],
        );
      }
      await pool
        .query(
          `INSERT INTO public.admin_audit_log (admin_id, action, target_table, details)
           VALUES ($1, 'save_psp_settings', 'platform_kv_settings', $2::jsonb)`,
          [caller.userId, JSON.stringify({ keys: entries.map((e: any) => e?.key) })],
        )
        .catch(() => undefined);
      return { ok: true };
    }

    case "write_provider_credentials": {
      const provider = String(body.provider || "").trim();
      const values = body.values && typeof body.values === "object" ? body.values : {};
      const notes = body.notes ? String(body.notes) : null;
      if (!provider) throw new FinancialHttpError(400, "provider is required", "invalid_request");
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        await client.query(
          `SELECT public.provider_write_credentials($1, $2::jsonb, $3)`,
          [provider, JSON.stringify(values), notes],
        );
        return { ok: true };
      });
    }

    case "revoke_provider_credentials": {
      const provider = String(body.provider || "").trim();
      const notes = body.notes ? String(body.notes) : null;
      if (!provider) throw new FinancialHttpError(400, "provider is required", "invalid_request");
      return withActorTransaction(caller.userId, caller.role, aal, async (client) => {
        await client.query(`SELECT public.provider_revoke_credentials($1, $2)`, [provider, notes]);
        return { ok: true };
      });
    }

    default:
      throw new FinancialHttpError(400, `Unsupported admin-financials action: ${action}`, "invalid_action");
  }
}
