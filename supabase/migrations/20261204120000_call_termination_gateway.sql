-- ============================================================================
-- Rentmaikar Call Termination Gateway — Provenance, Monotonic Lifecycle Guard,
-- Termination Audit Log, and Targeted Stale Test Call Record Remediation
-- ============================================================================

-- 1. Expand public.voip_calls.status CHECK constraint to support full canonical
--    lifecycle state machine:
--    pending, queued, ringing, in-progress, completed, rejected, canceled,
--    busy, no-answer, failed, expired
DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT con.conname
    INTO constraint_name
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
   WHERE nsp.nspname = 'public'
     AND rel.relname = 'voip_calls'
     AND con.contype = 'c'
     AND pg_get_constraintdef(con.oid) ILIKE '%status%'
   LIMIT 1;

  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.voip_calls DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE public.voip_calls
  ADD CONSTRAINT voip_calls_status_check CHECK (
    status IN (
      'pending',
      'queued',
      'ringing',
      'in-progress',
      'completed',
      'rejected',
      'canceled',
      'busy',
      'no-answer',
      'failed',
      'expired'
    )
  );

-- 2. Add backward-compatible nullable provenance and termination audit columns
ALTER TABLE public.voip_calls
  ADD COLUMN IF NOT EXISTS provider TEXT,
  ADD COLUMN IF NOT EXISTS call_channel TEXT,
  ADD COLUMN IF NOT EXISTS initiation_mechanism TEXT,
  ADD COLUMN IF NOT EXISTS originating_service TEXT,
  ADD COLUMN IF NOT EXISTS parent_call_sid TEXT,
  ADD COLUMN IF NOT EXISTS termination_reason TEXT,
  ADD COLUMN IF NOT EXISTS termination_method TEXT,
  ADD COLUMN IF NOT EXISTS termination_outcome TEXT,
  ADD COLUMN IF NOT EXISTS termination_requested_by TEXT,
  ADD COLUMN IF NOT EXISTS termination_requested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS termination_confirmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS termination_idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS is_test_session BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reconciliation_metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_voip_calls_non_terminal_status
  ON public.voip_calls (status, updated_at)
  WHERE status IN ('pending', 'queued', 'ringing', 'in-progress');

CREATE INDEX IF NOT EXISTS idx_voip_calls_parent_call_sid
  ON public.voip_calls (parent_call_sid)
  WHERE parent_call_sid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_voip_calls_termination_idempotency
  ON public.voip_calls (termination_idempotency_key)
  WHERE termination_idempotency_key IS NOT NULL;

-- 3. Structured termination audit trail table
CREATE TABLE IF NOT EXISTS public.voip_call_termination_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id UUID REFERENCES public.voip_calls(id) ON DELETE SET NULL,
  call_sid TEXT,
  provider TEXT NOT NULL DEFAULT 'unknown',
  call_channel TEXT NOT NULL DEFAULT 'unknown',
  initiation_mechanism TEXT NOT NULL DEFAULT 'unknown',
  originating_service TEXT NOT NULL DEFAULT 'unknown',
  adapter_used TEXT NOT NULL DEFAULT 'none',
  requester_type TEXT NOT NULL,
  requester_user_id UUID REFERENCES public.profiles(user_id) ON DELETE SET NULL,
  termination_reason TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  previous_status TEXT,
  resulting_status TEXT,
  outcome TEXT NOT NULL,
  provider_called BOOLEAN NOT NULL DEFAULT false,
  provider_status TEXT,
  authorized BOOLEAN NOT NULL DEFAULT true,
  error_message TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_voip_call_termination_events_call_id
  ON public.voip_call_termination_events (call_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_voip_call_termination_events_call_sid
  ON public.voip_call_termination_events (call_sid, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_voip_call_termination_events_idempotency
  ON public.voip_call_termination_events (idempotency_key);

ALTER TABLE public.voip_call_termination_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins can view all termination audit events" ON public.voip_call_termination_events;
CREATE POLICY "Admins can view all termination audit events"
  ON public.voip_call_termination_events
  FOR SELECT
  USING (public.is_admin());

DROP POLICY IF EXISTS "Admins can insert termination audit events" ON public.voip_call_termination_events;
CREATE POLICY "Admins can insert termination audit events"
  ON public.voip_call_termination_events
  FOR INSERT
  WITH CHECK (public.is_admin());

-- 4. Database-level monotonic call lifecycle protection trigger
--    Invariants enforced at the database layer:
--      a) Terminal statuses can NEVER transition back to non-terminal statuses.
--      b) `ended_at` can NEVER be cleared once set.
CREATE OR REPLACE FUNCTION public.enforce_voip_calls_monotonic_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  old_terminal BOOLEAN;
  new_terminal BOOLEAN;
BEGIN
  old_terminal := OLD.status IN ('completed', 'rejected', 'canceled', 'busy', 'no-answer', 'failed', 'expired');
  new_terminal := NEW.status IN ('completed', 'rejected', 'canceled', 'busy', 'no-answer', 'failed', 'expired');

  -- Prevent terminal -> non-terminal resurrection (e.g. late ringing/in-progress callback)
  IF old_terminal AND NOT new_terminal THEN
    NEW.status := OLD.status;
  END IF;

  -- Preserve original ended_at once set — NEVER allow clearing ended_at to NULL
  IF OLD.ended_at IS NOT NULL THEN
    NEW.ended_at := OLD.ended_at;
  ELSIF new_terminal AND NEW.ended_at IS NULL THEN
    NEW.ended_at := now();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_voip_calls_monotonic_lifecycle ON public.voip_calls;
CREATE TRIGGER trg_voip_calls_monotonic_lifecycle
  BEFORE UPDATE ON public.voip_calls
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_voip_calls_monotonic_lifecycle();

-- 5. Targeted idempotent remediation of persistent stale test ringing record:
--    ID:       f8642e31-4705-4d7f-bd79-82a7f3420684
--    Call SID: CA_inbound_test (synthetic non-Twilio identifier; NEVER sent to Twilio)
--    Preserves original created_at, started_at, call_sid, direction, and region.
--    Does NOT delete the historical record.
DO $$
DECLARE
  target_row public.voip_calls%ROWTYPE;
BEGIN
  SELECT *
    INTO target_row
    FROM public.voip_calls
   WHERE id = 'f8642e31-4705-4d7f-bd79-82a7f3420684'::uuid
      OR call_sid = 'CA_inbound_test'
   LIMIT 1;

  IF FOUND AND target_row.status IN ('pending', 'queued', 'ringing', 'in-progress') THEN
    UPDATE public.voip_calls
       SET status = 'expired',
           ended_at = COALESCE(ended_at, now()),
           duration_seconds = COALESCE(duration_seconds, 0),
           provider = COALESCE(provider, 'internal_test'),
           call_channel = COALESCE(call_channel, 'test_session'),
           initiation_mechanism = COALESCE(initiation_mechanism, 'unknown'),
           originating_service = COALESCE(originating_service, 'unknown'),
           is_test_session = true,
           termination_reason = 'stale_test_call_record_remediation',
           termination_method = 'test_session_internal',
           termination_outcome = 'not_applicable_test_session',
           termination_requested_by = 'system_remediation',
           termination_requested_at = COALESCE(termination_requested_at, now()),
           termination_confirmed_at = COALESCE(termination_confirmed_at, now()),
           termination_idempotency_key = COALESCE(
             termination_idempotency_key,
             'remediate:f8642e31-4705-4d7f-bd79-82a7f3420684:CA_inbound_test'
           ),
           reconciliation_metadata = COALESCE(reconciliation_metadata, '{}'::jsonb) || jsonb_build_object(
             'remediated_via', 'call_termination_gateway_migration',
             'external_provider_contacted', false,
             'previous_status', target_row.status,
             'remediated_at', now()
           ),
           updated_at = now()
     WHERE id = target_row.id;

    UPDATE public.voip_call_participants
       SET status = 'disconnected',
           left_at = COALESCE(left_at, now())
     WHERE call_id = target_row.id
       AND status NOT IN ('disconnected', 'failed');

    INSERT INTO public.voip_call_termination_events (
      call_id,
      call_sid,
      provider,
      call_channel,
      initiation_mechanism,
      originating_service,
      adapter_used,
      requester_type,
      termination_reason,
      idempotency_key,
      previous_status,
      resulting_status,
      outcome,
      provider_called,
      provider_status,
      authorized,
      metadata
    ) VALUES (
      target_row.id,
      target_row.call_sid,
      'internal_test',
      'test_session',
      COALESCE(target_row.initiation_mechanism, 'unknown'),
      COALESCE(target_row.originating_service, 'unknown'),
      'test_session_internal',
      'system',
      'stale_test_call_record_remediation',
      'remediate:f8642e31-4705-4d7f-bd79-82a7f3420684:CA_inbound_test',
      target_row.status,
      'expired',
      'not_applicable_test_session',
      false,
      'synthetic_internal_closed',
      true,
      jsonb_build_object(
        'external_provider_contacted', false,
        'original_created_at', target_row.created_at,
        'original_started_at', target_row.started_at
      )
    );
  END IF;
END $$;
