-- ==============================================================================
-- P0 FINANCIAL EXECUTION ROUTE CONSOLIDATION & DATABASE SECURITY REMEDIATION
-- Phase 2 & 3 Migration:
--   1. Add missing financial workflow & idempotency columns on owner_payouts,
--      paypal_transactions, paystack_transactions, and payments.
--   2. Implement the 8 authoritative PostgreSQL workflow functions invoked by
--      Cloud Run (paymentAuthority.ts & ownerPayoutWorkflow.ts) plus
--      approve_weekly_owner_payout and service-capable actor helpers.
--   3. Restore risk-based dual authorization in evaluate_withdrawal_risk.
--   4. Revoke direct browser INSERT/UPDATE/DELETE privileges and permissive
--      write RLS policies on financial tables, and restrict sensitive financial
--      & administrative RPCs exclusively to service_role.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Schema Parity & Idempotency Constraints
-- ------------------------------------------------------------------------------

ALTER TABLE public.owner_payouts
  ADD COLUMN IF NOT EXISTS workflow_type text NOT NULL DEFAULT 'self_withdrawal',
  ADD COLUMN IF NOT EXISTS provider_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reconciliation_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reconciliation_reason text,
  ADD COLUMN IF NOT EXISTS reserved_at timestamptz,
  ADD COLUMN IF NOT EXISTS idempotency_key text,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS authorization_id uuid REFERENCES public.withdrawal_authorizations(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'owner_payouts_workflow_type_check'
  ) THEN
    ALTER TABLE public.owner_payouts
      ADD CONSTRAINT owner_payouts_workflow_type_check
      CHECK (workflow_type IN ('self_withdrawal', 'weekly_bulk', 'admin_manual'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS owner_payouts_idempotency_key_uidx
  ON public.owner_payouts (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS owner_payouts_authorization_id_uidx
  ON public.owner_payouts (authorization_id)
  WHERE authorization_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_owner_payouts_reconciliation
  ON public.owner_payouts (reconciliation_required, status)
  WHERE reconciliation_required = true;

ALTER TABLE public.paypal_transactions
  ADD COLUMN IF NOT EXISTS idempotency_key text,
  ADD COLUMN IF NOT EXISTS gross_amount numeric,
  ADD COLUMN IF NOT EXISTS captured_at timestamptz,
  ADD COLUMN IF NOT EXISTS raw_payload jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS paypal_transactions_idempotency_key_uidx
  ON public.paypal_transactions (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_paypal_transactions_order_id
  ON public.paypal_transactions (order_id);

ALTER TABLE public.paystack_transactions
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS paystack_transactions_idempotency_key_uidx
  ON public.paystack_transactions (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS payments_idempotency_key_uidx
  ON public.payments (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- ------------------------------------------------------------------------------
-- 2. Authoritative Checkout Obligation & Invoice Reservation Functions
--    (Called by backend/src/services/paymentAuthority.ts)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.resolve_payment_obligation(
  _driver_id uuid,
  _purpose text DEFAULT 'rental',
  _rental_id uuid DEFAULT NULL,
  _invoice_id uuid DEFAULT NULL,
  _client_amount numeric DEFAULT NULL,
  _client_currency text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_purpose text := lower(coalesce(nullif(trim(_purpose), ''), 'rental'));
  v_inv public.invoices%ROWTYPE;
  v_rental public.rentals%ROWTYPE;
  v_plan public.subscription_plans%ROWTYPE;
  v_existing_payment_status text;
  v_amount numeric(14,2);
  v_currency text;
  v_plan_type text;
  v_plan_count integer := 0;
BEGIN
  IF _driver_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'driver_required');
  END IF;

  -- 1) Explicit invoice obligation
  IF _invoice_id IS NOT NULL THEN
    SELECT * INTO v_inv
    FROM public.invoices
    WHERE id = _invoice_id
      AND driver_id = _driver_id;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'invoice_not_found_for_driver');
    END IF;

    IF v_inv.status IN ('paid', 'void') THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'already_paid');
    END IF;

    IF v_inv.payment_id IS NOT NULL THEN
      SELECT status INTO v_existing_payment_status
      FROM public.payments
      WHERE id = v_inv.payment_id;

      IF v_existing_payment_status IN ('pending', 'authorized', 'captured', 'settled', 'available', 'completed', 'processing') THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'payment_already_in_progress');
      END IF;
    END IF;

    v_amount := round(coalesce(v_inv.total_amount, v_inv.amount)::numeric, 2);
    v_currency := upper(coalesce(nullif(trim(v_inv.currency), ''), 'USD'));

    IF v_amount IS NULL OR v_amount <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'no_authoritative_rule');
    END IF;

    IF _client_currency IS NOT NULL AND nullif(trim(_client_currency), '') IS NOT NULL
       AND upper(trim(_client_currency)) <> v_currency THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'currency_mismatch');
    END IF;

    IF _client_amount IS NOT NULL AND abs(_client_amount - v_amount) >= 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'amount_mismatch');
    END IF;

    RETURN jsonb_build_object(
      'ok', true,
      'amount', v_amount,
      'currency', v_currency,
      'invoice_id', v_inv.id,
      'rental_id', coalesce(_rental_id, v_inv.rental_id),
      'purpose', v_purpose
    );
  END IF;

  -- 2) Rental-backed obligation (rental installment or security deposit)
  IF _rental_id IS NOT NULL THEN
    SELECT * INTO v_rental
    FROM public.rentals
    WHERE id = _rental_id
      AND driver_id = _driver_id;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'rental_not_found_for_driver');
    END IF;

    v_currency := upper(coalesce(
      nullif(trim(v_rental.currency), ''),
      CASE WHEN lower(coalesce(v_rental.region, '')) LIKE '%nigeria%' THEN 'NGN' ELSE 'USD' END
    ));

    IF v_purpose = 'security_deposit' THEN
      IF coalesce(v_rental.security_deposit_status, 'pending') IN ('paid', 'held', 'completed', 'released') THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'already_paid');
      END IF;
      v_amount := round(coalesce(v_rental.security_deposit_amount, 0)::numeric, 2);
    ELSIF v_purpose = 'rental' THEN
      -- Check if there is an open rental invoice for this rental first
      SELECT * INTO v_inv
      FROM public.invoices
      WHERE rental_id = _rental_id
        AND driver_id = _driver_id
        AND invoice_type = 'rental'
        AND status IN ('draft', 'sent', 'overdue', 'partial')
      ORDER BY due_date ASC NULLS LAST, created_at ASC
      LIMIT 1;

      IF FOUND AND coalesce(v_inv.total_amount, v_inv.amount, 0) > 0 THEN
        IF v_inv.payment_id IS NOT NULL THEN
          SELECT status INTO v_existing_payment_status
          FROM public.payments WHERE id = v_inv.payment_id;
          IF v_existing_payment_status IN ('pending', 'authorized', 'captured', 'settled', 'available', 'completed', 'processing') THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'payment_already_in_progress');
          END IF;
        END IF;
        v_amount := round(coalesce(v_inv.total_amount, v_inv.amount)::numeric, 2);
        v_currency := upper(coalesce(nullif(trim(v_inv.currency), ''), v_currency));
      ELSE
        v_amount := round(
          (coalesce(v_rental.daily_rate, 0) * CASE WHEN lower(coalesce(v_rental.payment_frequency, 'weekly')) = 'daily' THEN 1 ELSE 7 END)::numeric,
          2
        );
      END IF;
    ELSE
      RETURN jsonb_build_object('ok', false, 'reason', 'no_authoritative_rule');
    END IF;

    IF v_amount IS NULL OR v_amount <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'no_authoritative_rule');
    END IF;

    IF _client_currency IS NOT NULL AND nullif(trim(_client_currency), '') IS NOT NULL
       AND upper(trim(_client_currency)) <> v_currency THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'currency_mismatch');
    END IF;

    IF _client_amount IS NOT NULL AND abs(_client_amount - v_amount) >= 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'amount_mismatch');
    END IF;

    RETURN jsonb_build_object(
      'ok', true,
      'amount', v_amount,
      'currency', v_currency,
      'invoice_id', v_inv.id,
      'rental_id', v_rental.id,
      'purpose', v_purpose
    );
  END IF;

  -- 3) Active catalog subscription plan obligation
  IF v_purpose IN ('subscription_training', 'subscription_insurance', 'subscription_roadside') THEN
    v_plan_type := CASE v_purpose
      WHEN 'subscription_training' THEN 'training'
      WHEN 'subscription_insurance' THEN 'insurance'
      ELSE 'roadside_support'
    END;

    v_currency := upper(nullif(trim(coalesce(_client_currency, '')), ''));
    IF v_currency IS NULL THEN
      SELECT CASE WHEN lower(coalesce(preferred_country, '')) LIKE '%nigeria%' THEN 'NGN' ELSE 'USD' END
      INTO v_currency
      FROM public.profiles
      WHERE user_id = _driver_id
      LIMIT 1;
    END IF;

    SELECT count(*) INTO v_plan_count
    FROM public.subscription_plans
    WHERE is_active = true
      AND plan_type = v_plan_type
      AND upper(currency) = coalesce(v_currency, 'USD');

    IF v_plan_count <> 1 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'no_authoritative_rule');
    END IF;

    SELECT * INTO v_plan
    FROM public.subscription_plans
    WHERE is_active = true
      AND plan_type = v_plan_type
      AND upper(currency) = coalesce(v_currency, 'USD')
    LIMIT 1;

    v_amount := round(v_plan.price::numeric, 2);
    v_currency := upper(v_plan.currency);

    IF _client_amount IS NOT NULL AND abs(_client_amount - v_amount) >= 0.005 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'amount_mismatch');
    END IF;

    RETURN jsonb_build_object(
      'ok', true,
      'amount', v_amount,
      'currency', v_currency,
      'invoice_id', NULL,
      'rental_id', NULL,
      'purpose', v_purpose
    );
  END IF;

  -- Missing / ambiguous obligation fails closed
  RETURN jsonb_build_object('ok', false, 'reason', 'no_authoritative_rule');
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_payment_obligation(uuid, text, uuid, uuid, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_payment_obligation(uuid, text, uuid, uuid, numeric, text) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_invoice_for_payment(
  _invoice_id uuid,
  _payment_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inv public.invoices%ROWTYPE;
  v_existing_status text;
BEGIN
  IF _invoice_id IS NULL OR _payment_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO v_inv
  FROM public.invoices
  WHERE id = _invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_inv.status IN ('paid', 'void') THEN
    RETURN false;
  END IF;

  IF v_inv.payment_id IS NOT NULL AND v_inv.payment_id <> _payment_id THEN
    SELECT status INTO v_existing_status
    FROM public.payments
    WHERE id = v_inv.payment_id;

    IF v_existing_status IN ('pending', 'authorized', 'captured', 'settled', 'available', 'completed', 'processing') THEN
      RETURN false;
    END IF;
  END IF;

  UPDATE public.invoices
  SET payment_id = _payment_id,
      updated_at = now()
  WHERE id = _invoice_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_invoice_for_payment(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_invoice_for_payment(uuid, uuid) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Authoritative Owner Payout Workflow Functions
--    (Called by backend/src/services/ownerPayoutWorkflow.ts)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_owner_self_withdrawal(
  _owner_id uuid,
  _authorization_id uuid,
  _payout_account_id uuid,
  _amount numeric,
  _currency text,
  _provider text,
  _idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cur text := upper(trim(coalesce(_currency, '')));
  v_prov text := lower(trim(coalesce(_provider, '')));
  v_amt numeric(14,2) := round(_amount::numeric, 2);
  v_existing public.owner_payouts%ROWTYPE;
  v_acct public.owner_payout_accounts%ROWTYPE;
  v_auth public.withdrawal_authorizations%ROWTYPE;
  v_bal numeric(14,2);
  v_payout_id uuid;
  v_ref text;
  v_ledger jsonb;
BEGIN
  IF _owner_id IS NULL OR _authorization_id IS NULL OR _payout_account_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_request', 'error', 'Missing required withdrawal identifiers');
  END IF;
  IF v_amt IS NULL OR v_amt <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_amount', 'error', 'Withdrawal amount must be positive');
  END IF;
  IF v_prov NOT IN ('paypal', 'paystack') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_provider', 'error', 'Unsupported payout provider');
  END IF;
  IF v_cur NOT IN ('USD', 'NGN') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_currency', 'error', 'Unsupported payout currency');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('owner_payout:' || _owner_id::text, 0));

  -- 1) Idempotent replay by idempotency_key
  IF nullif(trim(coalesce(_idempotency_key, '')), '') IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.owner_payouts
    WHERE idempotency_key = trim(_idempotency_key)
    LIMIT 1;

    IF FOUND THEN
      IF v_existing.owner_id <> _owner_id THEN
        RETURN jsonb_build_object('ok', false, 'code', 'idempotency_conflict', 'error', 'Idempotency key already belongs to another user');
      END IF;
      RETURN jsonb_build_object(
        'ok', true,
        'duplicate', true,
        'payout_id', v_existing.id,
        'transfer_reference', v_existing.transfer_reference,
        'status', v_existing.status,
        'provider_attempts', coalesce(v_existing.provider_attempts, 0),
        'reconciliation_required', coalesce(v_existing.reconciliation_required, false)
      );
    END IF;
  END IF;

  -- 2) Verify payout account ownership, provider & currency
  SELECT * INTO v_acct
  FROM public.owner_payout_accounts
  WHERE id = _payout_account_id
    AND owner_id = _owner_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_account', 'error', 'Payout account not found for owner');
  END IF;

  IF lower(v_acct.provider) <> v_prov OR upper(v_acct.currency) <> v_cur THEN
    RETURN jsonb_build_object('ok', false, 'code', 'account_mismatch', 'error', 'Payout account does not match provider or currency');
  END IF;

  -- 3) Verify and lock withdrawal authorization
  SELECT * INTO v_auth
  FROM public.withdrawal_authorizations
  WHERE id = _authorization_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'authorization_not_found', 'error', 'Withdrawal authorization not found');
  END IF;

  IF v_auth.subject_user_id <> _owner_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'authorization_forbidden', 'error', 'Withdrawal authorization belongs to another user');
  END IF;

  IF v_auth.status = 'consumed' THEN
    SELECT * INTO v_existing
    FROM public.owner_payouts
    WHERE authorization_id = _authorization_id
    LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'ok', true,
        'duplicate', true,
        'payout_id', v_existing.id,
        'transfer_reference', v_existing.transfer_reference,
        'status', v_existing.status,
        'provider_attempts', coalesce(v_existing.provider_attempts, 0),
        'reconciliation_required', coalesce(v_existing.reconciliation_required, false)
      );
    END IF;
    RETURN jsonb_build_object('ok', false, 'code', 'authorization_consumed', 'error', 'Withdrawal authorization already used');
  END IF;

  IF v_auth.status <> 'approved' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'authorization_not_approved', 'error', 'Withdrawal authorization is ' || v_auth.status);
  END IF;

  IF v_auth.expires_at < now() THEN
    UPDATE public.withdrawal_authorizations SET status = 'expired' WHERE id = _authorization_id;
    RETURN jsonb_build_object('ok', false, 'code', 'authorization_expired', 'error', 'Withdrawal authorization has expired');
  END IF;

  IF abs(v_auth.amount - v_amt) >= 0.005 OR upper(v_auth.currency) <> v_cur THEN
    RETURN jsonb_build_object('ok', false, 'code', 'authorization_mismatch', 'error', 'Withdrawal amount or currency does not match authorization');
  END IF;

  -- 4) Lock wallet & verify available balance
  PERFORM public.ensure_wallet_account(_owner_id, 'owner', v_cur);
  PERFORM 1 FROM public.wallet_accounts
   WHERE user_id = _owner_id AND account_type = 'owner' AND currency = v_cur
   FOR UPDATE;

  v_bal := public.get_owner_available_balance(_owner_id, v_cur);
  IF coalesce(v_bal, 0) < v_amt THEN
    RETURN jsonb_build_object('ok', false, 'code', 'insufficient_balance', 'error', 'Insufficient balance');
  END IF;

  -- 5) Create authoritative payout record + reserve wallet balance
  v_ref := 'wd_' || replace(_authorization_id::text, '-', '');

  INSERT INTO public.owner_payouts (
    owner_id, payout_account_id, provider, amount, currency, status,
    transfer_reference, initiated_by, workflow_type, reserved_at,
    idempotency_key, authorization_id
  ) VALUES (
    _owner_id, _payout_account_id, v_prov, v_amt, v_cur, 'authorized',
    v_ref, 'owner', 'self_withdrawal', now(),
    nullif(trim(coalesce(_idempotency_key, '')), ''), _authorization_id
  )
  RETURNING id INTO v_payout_id;

  UPDATE public.withdrawal_authorizations
  SET status = 'consumed',
      consumed_at = now(),
      consumed_reference = v_payout_id
  WHERE id = _authorization_id;

  v_ledger := public.post_wallet_entry(
    _owner_id, 'owner', v_cur, 'debit', v_amt, 'owner_withdrawal',
    'payout:' || v_payout_id::text || ':reserved',
    'owner_payouts', v_payout_id, v_prov, v_ref,
    'Owner self-withdrawal reserved',
    jsonb_build_object('authorization_id', _authorization_id, 'workflow_type', 'self_withdrawal'),
    'posted'
  );

  IF v_ledger->>'entry_id' IS NULL THEN
    RAISE EXCEPTION 'Wallet reservation failed for payout %', v_payout_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'payout_id', v_payout_id,
    'transfer_reference', v_ref,
    'status', 'authorized',
    'provider_attempts', 0,
    'reconciliation_required', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_owner_self_withdrawal(uuid, uuid, uuid, numeric, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_owner_self_withdrawal(uuid, uuid, uuid, numeric, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_owner_payout_provider_attempt(
  _payout_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.owner_payouts%ROWTYPE;
BEGIN
  SELECT * INTO v_row
  FROM public.owner_payouts
  WHERE id = _payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'not_found');
  END IF;

  IF coalesce(v_row.reconciliation_required, false) = true
     OR coalesce(v_row.provider_attempts, 0) > 0
     OR v_row.status <> 'authorized' THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'status', v_row.status,
      'provider_attempts', coalesce(v_row.provider_attempts, 0),
      'reconciliation_required', coalesce(v_row.reconciliation_required, false)
    );
  END IF;

  UPDATE public.owner_payouts
  SET status = 'processing',
      provider_attempts = coalesce(provider_attempts, 0) + 1,
      updated_at = now()
  WHERE id = _payout_id;

  RETURN jsonb_build_object('claimed', true, 'payout_id', _payout_id);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_owner_payout_provider_attempt(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_owner_payout_provider_attempt(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.approve_weekly_owner_payout(
  _payout_id uuid,
  _admin_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.owner_payouts%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.owner_payouts WHERE id = _payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'payout not found');
  END IF;
  IF v_row.workflow_type <> 'weekly_bulk' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'only weekly_bulk payouts require batch approval');
  END IF;
  IF v_row.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'payout is ' || v_row.status);
  END IF;

  UPDATE public.owner_payouts
  SET status = 'authorized',
      updated_at = now()
  WHERE id = _payout_id;

  INSERT INTO public.admin_audit_log (admin_id, action, target_table, target_id, details)
  VALUES (
    coalesce(_admin_id, auth.uid(), '00000000-0000-0000-0000-000000000000'::uuid),
    'weekly_payout_approved',
    'owner_payouts',
    _payout_id::text,
    jsonb_build_object('owner_id', v_row.owner_id, 'amount', v_row.amount, 'currency', v_row.currency)
  );

  RETURN jsonb_build_object('ok', true, 'payout_id', _payout_id, 'status', 'authorized');
END;
$$;

REVOKE ALL ON FUNCTION public.approve_weekly_owner_payout(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_weekly_owner_payout(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_weekly_owner_payout(
  _payout_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.owner_payouts%ROWTYPE;
BEGIN
  SELECT * INTO v_row
  FROM public.owner_payouts
  WHERE id = _payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'not_found');
  END IF;

  IF v_row.workflow_type <> 'weekly_bulk'
     OR v_row.status <> 'authorized'
     OR coalesce(v_row.reconciliation_required, false) = true
     OR coalesce(v_row.provider_attempts, 0) > 0
     OR (v_row.scheduled_for IS NOT NULL AND v_row.scheduled_for > now()) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'not_claimable', 'status', v_row.status);
  END IF;

  UPDATE public.owner_payouts
  SET status = 'processing',
      provider_attempts = coalesce(provider_attempts, 0) + 1,
      updated_at = now()
  WHERE id = _payout_id;

  RETURN jsonb_build_object(
    'claimed', true,
    'payout_id', v_row.id,
    'owner_id', v_row.owner_id,
    'provider', v_row.provider,
    'amount', v_row.amount,
    'currency', v_row.currency,
    'payout_account_id', v_row.payout_account_id,
    'transfer_reference', v_row.transfer_reference
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_weekly_owner_payout(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_weekly_owner_payout(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.record_owner_payout_submitted(
  _payout_id uuid,
  _transfer_code text,
  _provider_status text,
  _payload jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.owner_payouts%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.owner_payouts WHERE id = _payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'payout not found');
  END IF;

  IF v_row.status IN ('completed', 'failed', 'cancelled') THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'status', v_row.status);
  END IF;

  UPDATE public.owner_payouts
  SET transfer_code = coalesce(nullif(trim(_transfer_code), ''), transfer_code),
      submitted_at = coalesce(submitted_at, now()),
      raw_payload = coalesce(_payload, raw_payload),
      reconciliation_required = false,
      reconciliation_reason = NULL,
      updated_at = now()
  WHERE id = _payout_id;

  RETURN jsonb_build_object('ok', true, 'payout_id', _payout_id, 'provider_status', _provider_status);
END;
$$;

REVOKE ALL ON FUNCTION public.record_owner_payout_submitted(uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_owner_payout_submitted(uuid, text, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.mark_owner_payout_reconciliation_required(
  _payout_id uuid,
  _reason text,
  _payload jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.owner_payouts%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.owner_payouts WHERE id = _payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'payout not found');
  END IF;

  UPDATE public.owner_payouts
  SET reconciliation_required = true,
      reconciliation_reason = coalesce(nullif(trim(_reason), ''), reconciliation_reason),
      raw_payload = coalesce(_payload, raw_payload),
      updated_at = now()
  WHERE id = _payout_id;

  RETURN jsonb_build_object('ok', true, 'payout_id', _payout_id, 'reconciliation_required', true);
END;
$$;

REVOKE ALL ON FUNCTION public.mark_owner_payout_reconciliation_required(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_owner_payout_reconciliation_required(uuid, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.finalize_owner_payout(
  _payout_id uuid,
  _outcome text,
  _provider text,
  _evidence jsonb DEFAULT '{}'::jsonb,
  _expected_amount numeric DEFAULT NULL,
  _expected_currency text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.owner_payouts%ROWTYPE;
  v_outcome text := lower(trim(coalesce(_outcome, '')));
  v_reserved_entry_id uuid;
  v_release jsonb;
BEGIN
  IF v_outcome NOT IN ('settled', 'failed', 'reversed') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid outcome ' || coalesce(_outcome, ''));
  END IF;

  SELECT * INTO v_row FROM public.owner_payouts WHERE id = _payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'payout not found');
  END IF;

  IF lower(v_row.provider) <> lower(trim(coalesce(_provider, ''))) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'provider mismatch');
  END IF;

  IF _expected_amount IS NOT NULL AND abs(v_row.amount - _expected_amount) >= 0.005 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'amount mismatch');
  END IF;

  IF _expected_currency IS NOT NULL AND upper(v_row.currency) <> upper(trim(_expected_currency)) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'currency mismatch');
  END IF;

  -- Idempotent replay on terminal state
  IF v_row.status IN ('completed', 'failed', 'cancelled') THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'status', v_row.status);
  END IF;

  IF v_outcome = 'settled' THEN
    -- Ensure wallet reservation debit exists once (idempotency_key guarantees no duplicate debit)
    PERFORM public.post_wallet_entry(
      v_row.owner_id, 'owner', upper(v_row.currency), 'debit', v_row.amount, 'owner_withdrawal',
      'payout:' || v_row.id::text || ':reserved',
      'owner_payouts', v_row.id, v_row.provider, v_row.transfer_reference,
      'Owner payout reserved', coalesce(_evidence, '{}'::jsonb), 'posted'
    );

    UPDATE public.owner_payouts
    SET status = 'completed',
        processed_at = coalesce(processed_at, now()),
        reconciliation_required = false,
        reconciliation_reason = NULL,
        raw_payload = coalesce(_evidence, raw_payload),
        updated_at = now()
    WHERE id = _payout_id;

    UPDATE public.owner_earnings
    SET status = 'completed',
        processed_at = coalesce(processed_at, now())
    WHERE owner_id = v_row.owner_id
      AND payout_reference = v_row.transfer_reference;

    RETURN jsonb_build_object('ok', true, 'duplicate', false, 'status', 'completed');
  END IF;

  -- Failed or reversed: release wallet reservation exactly once
  SELECT id INTO v_reserved_entry_id
  FROM public.wallet_ledger_entries
  WHERE idempotency_key = 'payout:' || v_row.id::text || ':reserved'
  LIMIT 1;

  IF v_reserved_entry_id IS NOT NULL THEN
    v_release := public.post_wallet_entry(
      v_row.owner_id, 'owner', upper(v_row.currency), 'credit', v_row.amount, 'adjustment',
      'payout:' || v_row.id::text || ':released',
      'owner_payouts', v_row.id, v_row.provider, v_row.transfer_reference,
      'Payout reservation released (' || v_outcome || ')',
      coalesce(_evidence, '{}'::jsonb) || jsonb_build_object('releases_entry_id', v_reserved_entry_id),
      'posted'
    );
  END IF;

  UPDATE public.owner_payouts
  SET status = CASE WHEN v_outcome = 'reversed' THEN 'cancelled' ELSE 'failed' END,
      processed_at = coalesce(processed_at, now()),
      reconciliation_required = false,
      reconciliation_reason = CASE WHEN v_outcome = 'reversed' THEN 'provider_reversed' ELSE NULL END,
      failure_reason = coalesce(_evidence->>'reason', _evidence->>'status', v_outcome),
      raw_payload = coalesce(_evidence, raw_payload),
      updated_at = now()
  WHERE id = _payout_id;

  RETURN jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'status', CASE WHEN v_outcome = 'reversed' THEN 'cancelled' ELSE 'failed' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.finalize_owner_payout(uuid, text, text, jsonb, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_owner_payout(uuid, text, text, jsonb, numeric, text) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Restore Risk-Based Dual Authorization Policy in evaluate_withdrawal_risk
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.evaluate_withdrawal_risk(
  _user_id uuid,
  _amount numeric,
  _currency text,
  _device_fingerprint text DEFAULT NULL,
  _request_type text DEFAULT 'owner_payout'
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  score int := 0;
  flags text[] := '{}';
  bal numeric := 0;
  acct_age_hours numeric := 0;
  recent_24h numeric := 0;
  recent_attempts int := 0;
  last_change timestamptz;
  known_device boolean := true;
  phone_ok boolean := false;
BEGIN
  IF _request_type = 'owner_payout' THEN
    bal := public.get_owner_available_balance(_user_id, _currency);
    IF _amount > bal THEN
      score := score + 100;
      flags := flags || 'amount_exceeds_available_balance';
    END IF;
    SELECT coalesce(phone_verified, false) INTO phone_ok
    FROM public.profiles WHERE user_id = _user_id;
    IF NOT coalesce(phone_ok, false) THEN
      score := score + 40;
      flags := flags || 'phone_not_verified';
    END IF;
  END IF;

  SELECT extract(epoch FROM (now() - created_at))/3600.0 INTO acct_age_hours
  FROM auth.users WHERE id = _user_id;
  IF coalesce(acct_age_hours, 0) < 48 THEN
    score := score + 30;
    flags := flags || 'new_account_lt_48h';
  END IF;

  SELECT coalesce(sum(amount), 0), count(*) INTO recent_24h, recent_attempts
  FROM public.owner_payouts
  WHERE owner_id = _user_id
    AND created_at > now() - interval '24 hours'
    AND status <> 'failed';

  IF recent_attempts >= 3 THEN
    score := score + 25;
    flags := flags || 'velocity_ge_3_in_24h';
  END IF;
  IF (recent_24h + _amount) > (CASE WHEN upper(_currency) = 'NGN' THEN 2500000 ELSE 5000 END) THEN
    score := score + 35;
    flags := flags || 'amount_above_24h_threshold';
  END IF;

  SELECT max(updated_at) INTO last_change
  FROM public.owner_payout_accounts
  WHERE owner_id = _user_id;
  IF last_change IS NOT NULL AND last_change > now() - interval '24 hours' THEN
    score := score + 25;
    flags := flags || 'payout_account_changed_lt_24h';
  END IF;

  IF _device_fingerprint IS NOT NULL THEN
    SELECT exists (
      SELECT 1 FROM public.withdrawal_authorizations
      WHERE subject_user_id = _user_id
        AND device_fingerprint = _device_fingerprint
        AND status IN ('approved', 'consumed')
    ) INTO known_device;
    IF NOT known_device AND exists (
      SELECT 1 FROM public.withdrawal_authorizations WHERE subject_user_id = _user_id
    ) THEN
      score := score + 20;
      flags := flags || 'new_device_fingerprint';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'score', LEAST(score, 100),
    'flags', to_jsonb(flags),
    'available_balance', bal,
    'insufficient', (_request_type = 'owner_payout' AND _amount > bal),
    'requires_dual_auth', (
      _request_type <> 'owner_payout'
      OR (_request_type = 'owner_payout' AND _amount > bal)
      OR score >= 40
    )
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. Revoke Direct Browser Table Writes & Sensitive Financial RPC Execution
-- ------------------------------------------------------------------------------

-- Revoke all direct INSERT/UPDATE/DELETE from browser roles on financial tables
REVOKE INSERT, UPDATE, DELETE ON TABLE
  public.payments,
  public.paypal_transactions,
  public.paystack_transactions,
  public.opay_transactions,
  public.owner_payouts,
  public.owner_payout_accounts,
  public.withdrawal_authorizations,
  public.wallet_accounts,
  public.wallet_ledger_entries,
  public.owner_earnings,
  public.invoices,
  public.receipts,
  public.payment_disputes,
  public.reconciliation_alerts,
  public.provider_billing_events,
  public.provider_billing_accounts,
  public.subscription_plans,
  public.payment_idempotency_keys,
  public.payment_state_events
FROM PUBLIC, anon, authenticated;

-- Drop direct browser write RLS policies on financial tables (keep SELECT policies intact)
DROP POLICY IF EXISTS "Owners manage their payout accounts" ON public.owner_payout_accounts;
DROP POLICY IF EXISTS "Owners initiate their payouts" ON public.owner_payouts;
DROP POLICY IF EXISTS "Admins update payouts" ON public.owner_payouts;
DROP POLICY IF EXISTS "Admins can manage all PayPal transactions" ON public.paypal_transactions;
DROP POLICY IF EXISTS "Admins manage paystack transactions" ON public.paystack_transactions;
DROP POLICY IF EXISTS "Admins manage opay transactions" ON public.opay_transactions;
DROP POLICY IF EXISTS "Admins can manage all payments" ON public.payments;
DROP POLICY IF EXISTS "Admins can manage all earnings" ON public.owner_earnings;
DROP POLICY IF EXISTS "invoices_admin_all" ON public.invoices;
DROP POLICY IF EXISTS "receipts_admin_all" ON public.receipts;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'owner_payout_accounts' AND policyname = 'Owners view their payout accounts'
  ) THEN
    CREATE POLICY "Owners view their payout accounts"
      ON public.owner_payout_accounts FOR SELECT TO authenticated
      USING (owner_id = auth.uid() OR public.is_admin());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'payments' AND policyname = 'Admins view all payments'
  ) THEN
    CREATE POLICY "Admins view all payments"
      ON public.payments FOR SELECT TO authenticated
      USING (public.is_admin());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'owner_earnings' AND policyname = 'Admins view all earnings'
  ) THEN
    CREATE POLICY "Admins view all earnings"
      ON public.owner_earnings FOR SELECT TO authenticated
      USING (public.is_admin());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'paypal_transactions' AND policyname = 'Admins view all PayPal transactions'
  ) THEN
    CREATE POLICY "Admins view all PayPal transactions"
      ON public.paypal_transactions FOR SELECT TO authenticated
      USING (public.is_admin());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'invoices' AND policyname = 'invoices_admin_select'
  ) THEN
    CREATE POLICY "invoices_admin_select"
      ON public.invoices FOR SELECT TO authenticated
      USING (public.is_admin());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'receipts' AND policyname = 'receipts_admin_select'
  ) THEN
    CREATE POLICY "receipts_admin_select"
      ON public.receipts FOR SELECT TO authenticated
      USING (public.is_admin());
  END IF;
END $$;

-- Lock down direct financial / admin RPCs from authenticated browser callers;
-- Cloud Run invokes these inside a service_role / postgres transaction.
DO $$
DECLARE
  fn_sig text;
  restricted_fns text[] := ARRAY[
    'public.evaluate_withdrawal_risk(uuid, numeric, text, text, text)',
    'public.request_withdrawal_authorization(text, numeric, text, uuid, text, text, text, jsonb)',
    'public.decide_withdrawal_authorization(uuid, text, text)',
    'public.admin_list_withdrawal_authorizations(text, integer)',
    'public.payment_preflight(text, jsonb)',
    'public.run_payment_preflight(text, jsonb)',
    'public.get_my_wallet_summary(text)',
    'public.get_ledger_balance(text)',
    'public.get_ledger_balance(uuid, text, text, boolean)',
    'public.get_owner_available_balance(uuid, text)',
    'public.admin_reconcile_payment_ledger(uuid, numeric)',
    'public.admin_scan_ledger_mismatches(timestamptz, integer, numeric)',
    'public.admin_list_disputes(text, integer)',
    'public.admin_resolve_dispute(uuid, text, text, text)',
    'public.admin_cancel_subscription(uuid, text)',
    'public.admin_revoke_proxy_billing(uuid, text)',
    'public.admin_review_proxy_billing(uuid, text, text)',
    'public.admin_provider_billing_summary(timestamptz, timestamptz)',
    'public.provider_write_credentials(text, jsonb, text)',
    'public.provider_revoke_credentials(text, text)',
    'public.admin_list_owner_withdrawals(text, integer)',
    'public.reconcile_owner_payout(uuid, text, text)',
    'public.admin_scan_settlement_integrity(timestamptz, integer)',
    'public.transition_payment_state(text, uuid, text, text, jsonb)'
  ];
BEGIN
  FOREACH fn_sig IN ARRAY restricted_fns LOOP
    IF to_regprocedure(fn_sig) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn_sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn_sig);
    END IF;
  END LOOP;
END $$;
