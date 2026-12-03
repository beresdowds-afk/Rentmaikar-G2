import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AccessDenied,
  enforceFunctionAccess,
  getFunctionAccessLevel,
  PAYMENT_MFA_FUNCTIONS,
} from "../functionAccessPolicy";
import type { AuthContext } from "../fileUploadService";
import { AUTHORITATIVE_BACKEND_FUNCTIONS } from "../../routes/functions";
import {
  FinancialHttpError,
  handleAdminFinancials,
  processRefund,
} from "../financialAuthorityService";

const driverAal1: AuthContext = {
  userId: "11111111-1111-4111-8111-111111111111",
  email: "driver@rentmaikar.test",
  role: "driver",
  roles: ["driver"],
  isAdmin: false,
  assuranceLevel: "aal1",
};

const driverAal2: AuthContext = {
  ...driverAal1,
  assuranceLevel: "aal2",
};

const ownerAal1: AuthContext = {
  userId: "22222222-2222-4222-8222-222222222222",
  email: "owner@rentmaikar.test",
  role: "owner",
  roles: ["owner"],
  isAdmin: false,
  assuranceLevel: "aal1",
};

const ownerAal2: AuthContext = {
  ...ownerAal1,
  assuranceLevel: "aal2",
};

const adminAal1: AuthContext = {
  userId: "33333333-3333-4333-8333-333333333333",
  email: "admin@rentmaikar.test",
  role: "admin",
  roles: ["admin"],
  isAdmin: true,
  assuranceLevel: "aal1",
};

const adminAal2: AuthContext = {
  ...adminAal1,
  assuranceLevel: "aal2",
};

const authLookup = async (authorization: string): Promise<AuthContext> => {
  switch (authorization) {
    case "Bearer driver-aal1":
      return driverAal1;
    case "Bearer driver-aal2":
      return driverAal2;
    case "Bearer owner-aal1":
      return ownerAal1;
    case "Bearer owner-aal2":
      return ownerAal2;
    case "Bearer admin-aal1":
      return adminAal1;
    case "Bearer admin-aal2":
      return adminAal2;
    default: {
      const err = new Error("Unauthorized") as Error & { statusCode: number };
      err.statusCode = 401;
      throw err;
    }
  }
};

test("all consolidated financial routes are registered as authoritative on Cloud Run", () => {
  const required = [
    "create-paypal-order",
    "capture-paypal-order",
    "create-paystack-transaction",
    "verify-paystack-transaction",
    "create-opay-order",
    "verify-opay-order",
    "create-paystack-recipient",
    "manage-payout-accounts",
    "owner-withdrawal-data",
    "initiate-owner-withdrawal",
    "initiate-paypal-payout",
    "initiate-paystack-transfer",
    "process-owner-payouts",
    "reconcile-owner-payout",
    "withdrawal-authorizations",
    "wallet-summary",
    "payment-preflight",
    "subscribe-to-plan",
    "activate-subscription",
    "billing-portal",
    "billing-reconciliation",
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
  ];
  for (const fn of required) {
    assert.equal(
      AUTHORITATIVE_BACKEND_FUNCTIONS.has(fn),
      true,
      `Expected ${fn} to be in AUTHORITATIVE_BACKEND_FUNCTIONS`,
    );
  }
});

test("financial access policy assigns strict role boundaries and AAL2 MFA requirements", () => {
  assert.equal(getFunctionAccessLevel("admin-financials"), "admin");
  assert.equal(getFunctionAccessLevel("process-refund"), "admin");
  assert.equal(getFunctionAccessLevel("reconcile-owner-payout"), "admin");
  assert.equal(getFunctionAccessLevel("check-payment-health"), "admin");
  assert.equal(getFunctionAccessLevel("billing-reconciliation"), "admin");

  assert.equal(getFunctionAccessLevel("manage-payout-accounts"), "owner");
  assert.equal(getFunctionAccessLevel("owner-withdrawal-data"), "owner");
  assert.equal(getFunctionAccessLevel("initiate-owner-withdrawal"), "owner");
  assert.equal(getFunctionAccessLevel("initiate-paypal-payout"), "owner");
  assert.equal(getFunctionAccessLevel("initiate-paystack-transfer"), "owner");
  assert.equal(getFunctionAccessLevel("create-paystack-recipient"), "owner");

  assert.equal(getFunctionAccessLevel("withdrawal-authorizations"), "authenticated");
  assert.equal(getFunctionAccessLevel("wallet-summary"), "authenticated");
  assert.equal(getFunctionAccessLevel("payment-preflight"), "authenticated");
  assert.equal(getFunctionAccessLevel("billing-portal"), "authenticated");

  assert.equal(getFunctionAccessLevel("reconcile-payments"), "cron_or_admin");
  assert.equal(getFunctionAccessLevel("reconcile-settlements"), "cron_or_admin");
  assert.equal(getFunctionAccessLevel("process-owner-payouts"), "cron_or_admin");

  for (const mfaFn of [
    "admin-financials",
    "process-refund",
    "manage-payout-accounts",
    "withdrawal-authorizations",
    "proxy-consent-manager",
    "initiate-owner-withdrawal",
    "initiate-paypal-payout",
    "initiate-paystack-transfer",
    "create-paystack-recipient",
  ]) {
    assert.equal(
      PAYMENT_MFA_FUNCTIONS.has(mfaFn),
      true,
      `Expected ${mfaFn} to require AAL2 MFA`,
    );
  }
  assert.equal(PAYMENT_MFA_FUNCTIONS.has("billing-portal"), false);
});

test("enforceFunctionAccess blocks AAL1 and unauthorized roles on financial routes", async () => {
  // Admin AAL1 denied on admin-financials & process-refund
  for (const fn of ["admin-financials", "process-refund"]) {
    await assert.rejects(
      () =>
        enforceFunctionAccess(fn, { authorization: "Bearer admin-aal1" }, authLookup),
      (err: unknown) => err instanceof AccessDenied && err.statusCode === 403,
    );
    const allowed = await enforceFunctionAccess(
      fn,
      { authorization: "Bearer admin-aal2" },
      authLookup,
    );
    assert.equal(allowed.caller?.userId, adminAal2.userId);
  }

  // Owner AAL2 denied on admin-financials
  await assert.rejects(
    () =>
      enforceFunctionAccess("admin-financials", { authorization: "Bearer owner-aal2" }, authLookup),
    (err: unknown) => err instanceof AccessDenied && err.statusCode === 403,
  );

  // Driver AAL2 denied on owner payout routes
  for (const fn of ["manage-payout-accounts", "initiate-owner-withdrawal", "owner-withdrawal-data"]) {
    await assert.rejects(
      () =>
        enforceFunctionAccess(fn, { authorization: "Bearer driver-aal2" }, authLookup),
      (err: unknown) => err instanceof AccessDenied && err.statusCode === 403,
    );
  }

  // Owner AAL1 denied on MFA-protected payout account mutation, allowed at AAL2
  await assert.rejects(
    () =>
      enforceFunctionAccess("manage-payout-accounts", { authorization: "Bearer owner-aal1" }, authLookup),
    (err: unknown) => err instanceof AccessDenied && err.statusCode === 403,
  );
  const ownerOk = await enforceFunctionAccess(
    "manage-payout-accounts",
    { authorization: "Bearer owner-aal2" },
    authLookup,
  );
  assert.equal(ownerOk.caller?.userId, ownerAal2.userId);

  // Driver AAL1 allowed on billing-portal (preserved compatibility)
  const billingOk = await enforceFunctionAccess(
    "billing-portal",
    { authorization: "Bearer driver-aal1" },
    authLookup,
  );
  assert.equal(billingOk.caller?.userId, driverAal1.userId);
});

test("financialAuthorityService fails closed on role, AAL2, and setting-key validation", async () => {
  await assert.rejects(
    () => handleAdminFinancials(ownerAal2, { action: "list_disputes" }),
    (err: unknown) => err instanceof FinancialHttpError && err.status === 403 && err.code === "forbidden",
  );
  await assert.rejects(
    () => handleAdminFinancials(adminAal1, { action: "list_disputes" }),
    (err: unknown) => err instanceof FinancialHttpError && err.status === 403 && err.code === "mfa_required",
  );
  await assert.rejects(
    () => handleAdminFinancials(adminAal2, { action: "unknown_action_xyz" }),
    (err: unknown) => err instanceof FinancialHttpError && err.status === 400 && err.code === "invalid_action",
  );
  await assert.rejects(
    () =>
      handleAdminFinancials(adminAal2, {
        action: "save_psp_settings",
        entries: [{ key: "arbitrary_non_psp_setting", value: true }],
      }),
    (err: unknown) => err instanceof FinancialHttpError && err.status === 400 && err.code === "invalid_setting_key",
  );
  await assert.rejects(
    () => processRefund(ownerAal2, { payment_id: "11111111-1111-4111-8111-111111111111" }),
    (err: unknown) => err instanceof FinancialHttpError && err.status === 403 && err.code === "forbidden",
  );
  await assert.rejects(
    () => processRefund(adminAal1, { payment_id: "11111111-1111-4111-8111-111111111111" }),
    (err: unknown) => err instanceof FinancialHttpError && err.status === 403 && err.code === "mfa_required",
  );
});
