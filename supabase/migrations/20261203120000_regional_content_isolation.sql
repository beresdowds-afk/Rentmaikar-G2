-- ============================================================================
-- RENTMYCAR — ABSOLUTE REGIONAL CONTENT AWARENESS & DOCUMENT ISOLATION
-- ============================================================================
-- 1. Replaces hardcoded USA/Nigeria-only CHECK constraints on policy_versions,
--    policy_acceptances, legal_agreement_templates, faq_categories, and
--    faq_items with dynamic Region Builder validation (public.is_allowed_region).
-- 2. Adds explicit document_scope classification ('region_specific' | 'global'
--    | 'unclassified') with fail-closed default for ambiguous/unclassified rows
--    (never auto-marking ambiguous historical documents as global).
-- 3. Adds authoritative server-side helper functions deriving caller region
--    from trusted database state (support_staff.assigned_region for support
--    roles, profiles.preferred_country for all registered users) while
--    preserving admin / admin_assistant multi-region authority.
-- 4. Enforces strict RLS isolation on policy_versions, legal_agreement_templates,
--    faq_categories, faq_items, region_localized_content, and user_documents.
-- 5. Prevents non-admin direct UPDATE on profiles.preferred_country once set
--    so browser clients cannot bypass set_my_region().
-- ============================================================================

-- ── 1. Document Scope & Regional Metadata Columns ───────────────────────────

ALTER TABLE public.policy_versions
  ADD COLUMN IF NOT EXISTS document_scope TEXT NOT NULL DEFAULT 'region_specific';

ALTER TABLE public.legal_agreement_templates
  ADD COLUMN IF NOT EXISTS document_scope TEXT NOT NULL DEFAULT 'region_specific';

ALTER TABLE public.faq_categories
  ADD COLUMN IF NOT EXISTS document_scope TEXT NOT NULL DEFAULT 'region_specific';

ALTER TABLE public.faq_items
  ADD COLUMN IF NOT EXISTS document_scope TEXT NOT NULL DEFAULT 'region_specific';

ALTER TABLE public.user_documents
  ADD COLUMN IF NOT EXISTS region TEXT,
  ADD COLUMN IF NOT EXISTS document_scope TEXT NOT NULL DEFAULT 'region_specific';

-- Backfill document_scope safely (explicit 'all'/'global' -> 'global'; blank -> 'unclassified')
UPDATE public.faq_categories
   SET document_scope = CASE
     WHEN lower(COALESCE(region, '')) IN ('all', 'global') THEN 'global'
     WHEN NULLIF(trim(COALESCE(region, '')), '') IS NULL THEN 'unclassified'
     ELSE 'region_specific'
   END;

UPDATE public.faq_items
   SET document_scope = CASE
     WHEN lower(COALESCE(region, '')) IN ('all', 'global') THEN 'global'
     WHEN NULLIF(trim(COALESCE(region, '')), '') IS NULL THEN 'unclassified'
     ELSE 'region_specific'
   END;

UPDATE public.policy_versions
   SET document_scope = CASE
     WHEN lower(COALESCE(region, '')) = 'global' THEN 'global'
     WHEN NULLIF(trim(COALESCE(region, '')), '') IS NULL THEN 'unclassified'
     ELSE 'region_specific'
   END;

UPDATE public.legal_agreement_templates
   SET document_scope = CASE
     WHEN NULLIF(trim(COALESCE(region, '')), '') IS NULL THEN 'unclassified'
     ELSE 'region_specific'
   END;

-- Backfill user_documents.region from authoritative vehicle country or profile preferred_country.
-- Rows with no resolvable region remain NULL and are marked 'unclassified' so they fail closed.
UPDATE public.user_documents ud
   SET region = COALESCE(
         (SELECT v.country FROM public.vehicles v WHERE v.id = ud.vehicle_id LIMIT 1),
         (SELECT p.preferred_country FROM public.profiles p WHERE p.user_id = ud.user_id LIMIT 1)
       )
 WHERE ud.region IS NULL;

UPDATE public.user_documents
   SET document_scope = CASE
     WHEN NULLIF(trim(COALESCE(region, '')), '') IS NULL THEN 'unclassified'
     ELSE 'region_specific'
   END;

-- Enforce allowed scope values across all document tables
DO $$
DECLARE
  tbl TEXT;
  cname TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'policy_versions',
    'legal_agreement_templates',
    'faq_categories',
    'faq_items',
    'user_documents'
  ] LOOP
    cname := tbl || '_document_scope_check';
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', tbl, cname);
    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (document_scope IN (''region_specific'', ''global'', ''unclassified''))',
      tbl, cname
    );
  END LOOP;
END;
$$;

-- ── 2. Replace Hardcoded USA/Nigeria CHECK Constraints with Region Builder ──

ALTER TABLE public.policy_versions DROP CONSTRAINT IF EXISTS policy_versions_region_check;
ALTER TABLE public.policy_acceptances DROP CONSTRAINT IF EXISTS policy_acceptances_region_check;
ALTER TABLE public.legal_agreement_templates DROP CONSTRAINT IF EXISTS legal_agreement_templates_region_check;
ALTER TABLE public.faq_categories DROP CONSTRAINT IF EXISTS faq_categories_region_check;
ALTER TABLE public.faq_items DROP CONSTRAINT IF EXISTS faq_items_region_check;

-- Dynamic Region Builder validation trigger (works automatically for any future Region Builder region)
CREATE OR REPLACE FUNCTION public.validate_regional_document_row()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.document_scope = 'unclassified' THEN
    RETURN NEW;
  END IF;

  IF NEW.document_scope = 'global' THEN
    -- Global documents must be explicitly marked global/all
    IF COALESCE(lower(NEW.region), '') NOT IN ('', 'all', 'global') THEN
      NEW.region := 'global';
    END IF;
    RETURN NEW;
  END IF;

  -- region_specific documents MUST belong to an active built-in or Region Builder region
  IF NEW.region IS NULL OR trim(NEW.region) = '' OR NOT public.is_allowed_region(NEW.region) THEN
    RAISE EXCEPTION 'Invalid or unpublished region "%" for region_specific document', COALESCE(NEW.region, '<null>')
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_policy_versions_region ON public.policy_versions;
CREATE TRIGGER trg_validate_policy_versions_region
  BEFORE INSERT OR UPDATE OF region, document_scope ON public.policy_versions
  FOR EACH ROW EXECUTE FUNCTION public.validate_regional_document_row();

DROP TRIGGER IF EXISTS trg_validate_legal_templates_region ON public.legal_agreement_templates;
CREATE TRIGGER trg_validate_legal_templates_region
  BEFORE INSERT OR UPDATE OF region, document_scope ON public.legal_agreement_templates
  FOR EACH ROW EXECUTE FUNCTION public.validate_regional_document_row();

DROP TRIGGER IF EXISTS trg_validate_faq_categories_region ON public.faq_categories;
CREATE TRIGGER trg_validate_faq_categories_region
  BEFORE INSERT OR UPDATE OF region, document_scope ON public.faq_categories
  FOR EACH ROW EXECUTE FUNCTION public.validate_regional_document_row();

DROP TRIGGER IF EXISTS trg_validate_faq_items_region ON public.faq_items;
CREATE TRIGGER trg_validate_faq_items_region
  BEFORE INSERT OR UPDATE OF region, document_scope ON public.faq_items
  FOR EACH ROW EXECUTE FUNCTION public.validate_regional_document_row();

-- ── 3. Authoritative Regional Identity SQL Helpers ──────────────────────────

CREATE OR REPLACE FUNCTION public.is_multi_region_admin(_uid UUID DEFAULT auth.uid())
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT _uid IS NOT NULL
    AND (
      public.has_role(_uid, 'admin'::public.app_role)
      OR public.has_role(_uid, 'admin_assistant'::public.app_role)
    );
$$;

CREATE OR REPLACE FUNCTION public.current_user_authorized_region()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid UUID := auth.uid();
  _support_region TEXT;
  _profile_region TEXT;
BEGIN
  IF _uid IS NULL THEN
    RETURN NULL;
  END IF;

  -- Active regional support staff are confined to support_staff.assigned_region first
  SELECT ss.assigned_region
    INTO _support_region
    FROM public.support_staff ss
   WHERE ss.user_id = _uid
     AND ss.is_active = true
     AND NULLIF(trim(COALESCE(ss.assigned_region, '')), '') IS NOT NULL
   LIMIT 1;

  IF _support_region IS NOT NULL AND public.is_allowed_region(_support_region) THEN
    RETURN _support_region;
  END IF;

  -- All other authenticated users (drivers, owners, fleet operators, customers)
  -- are governed by profiles.preferred_country established during registration/onboarding
  SELECT p.preferred_country
    INTO _profile_region
    FROM public.profiles p
   WHERE p.user_id = _uid
   LIMIT 1;

  IF _profile_region IS NOT NULL AND public.is_allowed_region(_profile_region) THEN
    RETURN _profile_region;
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.can_access_regional_document(
  _doc_region TEXT,
  _doc_scope TEXT DEFAULT 'region_specific'
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid UUID := auth.uid();
  _auth_region TEXT;
  _scope TEXT := lower(COALESCE(_doc_scope, 'region_specific'));
BEGIN
  -- Privileged platform admins & admin assistants retain multi-region access
  IF public.is_multi_region_admin(_uid) THEN
    RETURN true;
  END IF;

  -- Unclassified records ALWAYS fail closed
  IF _scope = 'unclassified' THEN
    RETURN false;
  END IF;

  -- Explicitly approved global documents are shared across regions
  IF _scope = 'global' THEN
    RETURN true;
  END IF;

  -- Region-specific document must have a valid region
  IF _doc_region IS NULL OR trim(_doc_region) = '' OR NOT public.is_allowed_region(_doc_region) THEN
    RETURN false;
  END IF;

  -- Public unauthenticated visitors may browse active regional documents for allowed regions
  IF _uid IS NULL THEN
    RETURN true;
  END IF;

  -- Authenticated non-admin users may ONLY read documents in their authoritative region
  _auth_region := public.current_user_authorized_region();
  IF _auth_region IS NULL THEN
    RETURN false;
  END IF;

  RETURN lower(_doc_region) = lower(_auth_region);
END;
$$;

GRANT EXECUTE ON FUNCTION public.is_multi_region_admin(UUID) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.current_user_authorized_region() TO authenticated;
GRANT EXECUTE ON FUNCTION public.can_access_regional_document(TEXT, TEXT) TO anon, authenticated;

-- ── 4. Lock profiles.preferred_country Against Direct Non-Admin Mutation ────

CREATE OR REPLACE FUNCTION public.enforce_profile_region_lock()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid UUID := auth.uid();
BEGIN
  -- Service role / migrations / privileged multi-region admins may update preferred_country
  IF _uid IS NULL OR public.is_multi_region_admin(_uid) THEN
    RETURN NEW;
  END IF;

  -- Allow initial first-time assignment when preferred_country was NULL/empty
  IF (OLD.preferred_country IS NULL OR trim(OLD.preferred_country) = '') THEN
    IF NEW.preferred_country IS NOT NULL AND NOT public.is_allowed_region(NEW.preferred_country) THEN
      RAISE EXCEPTION 'Unsupported region "%"', NEW.preferred_country USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END IF;

  -- Once assigned, non-admins CANNOT directly reassign their region
  IF NEW.preferred_country IS DISTINCT FROM OLD.preferred_country THEN
    RAISE EXCEPTION 'Operating region is locked to % and cannot be modified directly', OLD.preferred_country
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_profile_region_lock ON public.profiles;
CREATE TRIGGER trg_enforce_profile_region_lock
  BEFORE UPDATE OF preferred_country ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.enforce_profile_region_lock();

-- ── 5. Tighten RLS Policies for Regional Document Isolation ─────────────────

ALTER TABLE public.policy_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.legal_agreement_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.faq_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.faq_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.region_localized_content ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_documents ENABLE ROW LEVEL SECURITY;

-- policy_versions: authenticated non-admins can ONLY see active policies for their own region (or global)
DROP POLICY IF EXISTS "Anyone can view active policy versions" ON public.policy_versions;
DROP POLICY IF EXISTS "Regional users can view active policies for their region" ON public.policy_versions;
CREATE POLICY "Regional users can view active policies for their region"
  ON public.policy_versions
  FOR SELECT
  USING (
    (is_active = true AND public.can_access_regional_document(region, document_scope))
    OR public.is_multi_region_admin(auth.uid())
  );

-- legal_agreement_templates: authenticated non-admins can ONLY read active templates in their own region
DROP POLICY IF EXISTS "Authenticated users can read active templates" ON public.legal_agreement_templates;
DROP POLICY IF EXISTS "Regional users can read active templates for their region" ON public.legal_agreement_templates;
CREATE POLICY "Regional users can read active templates for their region"
  ON public.legal_agreement_templates
  FOR SELECT
  TO authenticated
  USING (
    (is_active = true AND public.can_access_regional_document(region, document_scope))
    OR public.is_multi_region_admin(auth.uid())
  );

-- faq_categories: enforce regional + explicit global isolation
DROP POLICY IF EXISTS "Anyone can view active FAQ categories" ON public.faq_categories;
DROP POLICY IF EXISTS "Regional users can view active FAQ categories" ON public.faq_categories;
CREATE POLICY "Regional users can view active FAQ categories"
  ON public.faq_categories
  FOR SELECT
  USING (
    (is_active = true AND public.can_access_regional_document(region, document_scope))
    OR public.is_multi_region_admin(auth.uid())
  );

-- faq_items: enforce regional + explicit global isolation
DROP POLICY IF EXISTS "Anyone can view active public FAQ items" ON public.faq_items;
DROP POLICY IF EXISTS "Regional users can view active public FAQ items" ON public.faq_items;
CREATE POLICY "Regional users can view active public FAQ items"
  ON public.faq_items
  FOR SELECT
  USING (
    (is_active = true AND is_public = true AND public.can_access_regional_document(region, document_scope))
    OR public.is_multi_region_admin(auth.uid())
  );

-- region_localized_content: authenticated non-admins only see localized content for their own region
DROP POLICY IF EXISTS "Public can read published region localized content" ON public.region_localized_content;
DROP POLICY IF EXISTS "Regional users can read published region localized content" ON public.region_localized_content;
CREATE POLICY "Regional users can read published region localized content"
  ON public.region_localized_content
  FOR SELECT
  USING (
    public.is_multi_region_admin(auth.uid())
    OR EXISTS (
      SELECT 1
        FROM public.region_definitions rd
       WHERE rd.id = region_localized_content.region_id
         AND rd.status IN ('ready', 'published')
         AND public.can_access_regional_document(rd.country_name, 'region_specific')
    )
  );

-- user_documents: preserve strict tenant/owner/user isolation AND enforce regional alignment together
DROP POLICY IF EXISTS "Users can view their own documents" ON public.user_documents;
CREATE POLICY "Users can view their own documents"
  ON public.user_documents
  FOR SELECT
  TO authenticated
  USING (
    public.is_multi_region_admin(auth.uid())
    OR (
      user_id = auth.uid()
      AND public.can_access_regional_document(region, document_scope)
    )
  );

-- Indexes to keep regional queries fast at scale
CREATE INDEX IF NOT EXISTS idx_policy_versions_region_active
  ON public.policy_versions (lower(region), policy_type)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_legal_templates_region_active
  ON public.legal_agreement_templates (lower(region), agreement_type)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_user_documents_region_user
  ON public.user_documents (user_id, lower(region))
  WHERE deleted_at IS NULL;
