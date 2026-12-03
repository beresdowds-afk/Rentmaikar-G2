/**
 * Authoritative Server-Side Regional Identity & Document Isolation Service
 *
 * Enforces RentMyCar's regional isolation invariant independently of the
 * frontend:
 * 1. Derives the caller's authoritative region from trusted server-side state
 *    (verified JWT -> user_roles, profiles.preferred_country,
 *    support_staff.assigned_region, and public.get_allowed_regions()).
 * 2. Preserves existing user-category rules:
 *    - Public visitors: region comes from server-validated allow-list.
 *    - Registered drivers, owners, fleet operators, customers: locked to
 *      profiles.preferred_country; client-supplied region overrides are ignored
 *      on reads and rejected on mutations.
 *    - Regional support staff (legal_support, iot_support, vehicle_support,
 *      insurance_support): confined to support_staff.assigned_region (falling
 *      back to profiles.preferred_country); cannot switch regions.
 *    - Platform admins & admin_assistants: retain authorized multi-region
 *      operating scope with mandatory audit logging on cross-region overrides.
 * 3. Returns non-disclosing 404 errors on cross-region document lookups so
 *    existence, titles, and metadata of foreign-region documents are never leaked.
 * 4. Enforces combined tenant/owner/driver + regional isolation (regional access
 *    never bypasses tenant ownership rules).
 * 5. Works dynamically with every Region Builder region (no hardcoded USA/Nigeria
 *    security boundary).
 */

import type { Pool } from "pg";
import type { Request } from "express";
import type { AuthContext } from "./fileUploadService";

export type DocumentScope = "region_specific" | "global" | "unclassified";

export type RegionalUserCategory =
  | "public_visitor"
  | "registered_user"
  | "regional_support"
  | "platform_admin"
  | "admin_assistant";

export interface AuthoritativeRegionalContext {
  userId: string | null;
  roles: string[];
  userCategory: RegionalUserCategory;
  /** Authoritative region for this request (canonical name from allow-list), or null if unresolved. */
  authorizedRegion: string | null;
  /** True only for public visitors and multi-region platform admins / admin assistants. */
  canSwitchRegion: boolean;
  /** True for platform admins and admin assistants with explicit multi-region authority. */
  isMultiRegionAdmin: boolean;
  /** Active regions from built-ins + Region Builder (ready/published). */
  allowedRegions: string[];
  /** Whether a non-admin caller attempted to spoof a different region in query/body/headers. */
  regionOverrideAttempted: boolean;
  attemptedRegion: string | null;
}

export interface RegionalDocumentRecord {
  id: string;
  region?: string | null;
  country?: string | null;
  document_scope?: DocumentScope | string | null;
  is_global?: boolean | null;
  user_id?: string | null;
  owner_id?: string | null;
  driver_id?: string | null;
  tenant_id?: string | null;
}

export class RegionalAccessError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = "RegionalAccessError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

const BUILTIN_REGIONS = ["USA", "Nigeria"];

const REGION_ALIASES: Record<string, string> = {
  us: "USA",
  usa: "USA",
  "united states": "USA",
  "united states of america": "USA",
  ng: "Nigeria",
  nga: "Nigeria",
  nigeria: "Nigeria",
};

const SUPPORT_ROLES = new Set([
  "legal_support",
  "iot_support",
  "vehicle_support",
  "insurance_support",
  "support",
]);

const GLOBAL_TOKENS = new Set(["global", "all"]);

export function canonicalizeRegion(
  raw: string | null | undefined,
  allowedRegions: readonly string[],
): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (GLOBAL_TOKENS.has(lower)) return null;

  const exact = allowedRegions.find((r) => r.toLowerCase() === lower);
  if (exact) return exact;

  const aliased = REGION_ALIASES[lower];
  if (aliased) {
    const aliasMatch = allowedRegions.find(
      (r) => r.toLowerCase() === aliased.toLowerCase(),
    );
    if (aliasMatch) return aliasMatch;
  }

  return null;
}

export async function loadAllowedRegions(pool: Pool): Promise<string[]> {
  try {
    const res = await pool.query(
      `SELECT country_name, country_code
         FROM public.region_definitions
        WHERE status IN ('ready', 'published')`,
    );
    const dynamicRegions = (res.rows ?? [])
      .map((row: { country_name?: string | null }) => String(row.country_name || "").trim())
      .filter(Boolean);
    const merged = [...BUILTIN_REGIONS];
    for (const region of dynamicRegions) {
      if (!merged.some((existing) => existing.toLowerCase() === region.toLowerCase())) {
        merged.push(region);
      }
    }
    return merged;
  } catch (err) {
    console.warn("[regionalAuthority] Falling back to built-in regions:", err);
    return [...BUILTIN_REGIONS];
  }
}

export function extractRequestedRegionFromRequest(req?: Partial<Request>): string | null {
  if (!req) return null;
  const query = (req.query || {}) as Record<string, unknown>;
  const body = (req.body || {}) as Record<string, unknown>;
  const headers = (req.headers || {}) as Record<string, unknown>;

  const candidate =
    query.region ??
    query.country ??
    body.region ??
    body.country ??
    headers["x-rentmaikar-region"] ??
    headers["x-region"] ??
    headers["x-country"];

  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  return null;
}

/**
 * Resolve the authoritative regional context for an authenticated caller.
 * Always derives the region from server-side database state (profiles,
 * user_roles, support_staff) and NEVER trusts client-supplied region claims
 * for locked non-admin users.
 */
export async function resolveAuthoritativeRegionalContext(
  pool: Pool,
  auth: AuthContext | null,
  req?: Partial<Request>,
  preloadedAllowedRegions?: string[],
): Promise<AuthoritativeRegionalContext> {
  const allowedRegions = preloadedAllowedRegions ?? (await loadAllowedRegions(pool));
  const requestedRegionRaw = extractRequestedRegionFromRequest(req);

  // Public unauthenticated visitor: allowed to select any active region from allow-list
  if (!auth?.userId) {
    const canonicalRequested = canonicalizeRegion(requestedRegionRaw, allowedRegions);
    return {
      userId: null,
      roles: [],
      userCategory: "public_visitor",
      authorizedRegion: canonicalRequested,
      canSwitchRegion: true,
      isMultiRegionAdmin: false,
      allowedRegions,
      regionOverrideAttempted: Boolean(requestedRegionRaw && !canonicalRequested),
      attemptedRegion: requestedRegionRaw,
    };
  }

  const roles = (auth.roles && auth.roles.length > 0 ? auth.roles : [auth.role]).filter(Boolean);
  const isPlatformAdmin = roles.includes("admin");
  const isAdminAssistant = roles.includes("admin_assistant");
  const isMultiRegionAdmin = isPlatformAdmin || isAdminAssistant;
  const isSupport = !isMultiRegionAdmin && roles.some((r) => SUPPORT_ROLES.has(r));

  let profileCountry: string | null = null;
  let supportAssignedRegion: string | null = null;

  try {
    const [profileRes, supportRes] = await Promise.all([
      pool.query(
        `SELECT preferred_country FROM public.profiles WHERE user_id = $1 LIMIT 1`,
        [auth.userId],
      ),
      isSupport
        ? pool.query(
            `SELECT assigned_region FROM public.support_staff WHERE user_id = $1 AND is_active = true LIMIT 1`,
            [auth.userId],
          )
        : Promise.resolve({ rows: [] }),
    ]);
    profileCountry = profileRes.rows[0]?.preferred_country
      ? String(profileRes.rows[0].preferred_country)
      : null;
    supportAssignedRegion = supportRes.rows[0]?.assigned_region
      ? String(supportRes.rows[0].assigned_region)
      : null;
  } catch (err) {
    console.error("[regionalAuthority] Failed to load user regional state:", err);
    throw new RegionalAccessError("Regional authorization could not be verified", 503, "region_lookup_failed");
  }

  const canonicalProfileRegion = canonicalizeRegion(profileCountry, allowedRegions);
  const canonicalSupportRegion = canonicalizeRegion(supportAssignedRegion, allowedRegions);
  const canonicalRequested = canonicalizeRegion(requestedRegionRaw, allowedRegions);

  if (isMultiRegionAdmin) {
    const effectiveRegion = canonicalRequested ?? canonicalProfileRegion;
    return {
      userId: auth.userId,
      roles,
      userCategory: isPlatformAdmin ? "platform_admin" : "admin_assistant",
      authorizedRegion: effectiveRegion,
      canSwitchRegion: true,
      isMultiRegionAdmin: true,
      allowedRegions,
      regionOverrideAttempted: false,
      attemptedRegion: requestedRegionRaw,
    };
  }

  if (isSupport) {
    // Support staff are confined to their assigned_region (fallback: preferred_country)
    const authoritative = canonicalSupportRegion ?? canonicalProfileRegion;
    const overrideAttempted = Boolean(
      requestedRegionRaw &&
        (!canonicalRequested ||
          !authoritative ||
          canonicalRequested.toLowerCase() !== authoritative.toLowerCase()),
    );
    return {
      userId: auth.userId,
      roles,
      userCategory: "regional_support",
      authorizedRegion: authoritative,
      canSwitchRegion: false,
      isMultiRegionAdmin: false,
      allowedRegions,
      regionOverrideAttempted: overrideAttempted,
      attemptedRegion: overrideAttempted ? requestedRegionRaw : null,
    };
  }

  // Registered drivers, vehicle owners, fleet operators, customers: strictly locked to profiles.preferred_country
  const authoritative = canonicalProfileRegion;
  const overrideAttempted = Boolean(
    requestedRegionRaw &&
      (!canonicalRequested ||
        !authoritative ||
        canonicalRequested.toLowerCase() !== authoritative.toLowerCase()),
  );

  return {
    userId: auth.userId,
    roles,
    userCategory: "registered_user",
    authorizedRegion: authoritative,
    canSwitchRegion: false,
    isMultiRegionAdmin: false,
    allowedRegions,
    regionOverrideAttempted: overrideAttempted,
    attemptedRegion: overrideAttempted ? requestedRegionRaw : null,
  };
}

export function classifyServerDocumentRegion(
  doc: RegionalDocumentRecord,
  allowedRegions: readonly string[],
): { scope: DocumentScope; canonicalRegion: string | null } {
  const rawScope = String(doc.document_scope ?? "").trim().toLowerCase();
  const rawRegion = String(doc.region ?? doc.country ?? "").trim();
  const rawLower = rawRegion.toLowerCase();

  if (rawScope === "unclassified") {
    return { scope: "unclassified", canonicalRegion: null };
  }
  if (rawScope === "global" || doc.is_global === true) {
    return { scope: "global", canonicalRegion: null };
  }
  if (!rawScope && GLOBAL_TOKENS.has(rawLower)) {
    return { scope: "global", canonicalRegion: null };
  }
  if (!rawRegion) {
    return { scope: "unclassified", canonicalRegion: null };
  }
  const canonical = canonicalizeRegion(rawRegion, allowedRegions);
  if (!canonical) {
    return { scope: "unclassified", canonicalRegion: null };
  }
  return { scope: "region_specific", canonicalRegion: canonical };
}

/**
 * Evaluate read access to a single document.
 * Always returns non-disclosing 404 when denied for cross-region or
 * unclassified documents so foreign titles/existence are never leaked.
 */
export function evaluateDocumentReadAccess(
  ctx: AuthoritativeRegionalContext,
  doc: RegionalDocumentRecord | null | undefined,
  options: {
    allowGlobal?: boolean;
    requireTenantOwnership?: boolean;
    authorizedTenantIds?: readonly string[];
  } = {},
): { allowed: true; auditCrossRegionAdmin?: boolean } | { allowed: false; statusCode: 404; code: string } {
  if (!doc) {
    return { allowed: false, statusCode: 404, code: "document_not_found" };
  }

  // 1. Tenant / user ownership isolation ALWAYS applies in addition to regional isolation.
  if (options.requireTenantOwnership && !ctx.isMultiRegionAdmin) {
    const ownerCandidates = [doc.user_id, doc.owner_id, doc.driver_id].filter(Boolean) as string[];
    const tenantMatch =
      !doc.tenant_id ||
      (options.authorizedTenantIds && options.authorizedTenantIds.includes(doc.tenant_id));
    const userOwnsRecord =
      ctx.userId !== null &&
      (ownerCandidates.length === 0 || ownerCandidates.includes(ctx.userId));

    if (!userOwnsRecord || !tenantMatch) {
      return { allowed: false, statusCode: 404, code: "document_not_found" };
    }
  }

  // 2. Regional classification & fail-closed enforcement
  const classification = classifyServerDocumentRegion(doc, ctx.allowedRegions);

  if (classification.scope === "unclassified") {
    // Only platform_admin can inspect unclassified records for remediation
    if (ctx.userCategory === "platform_admin") {
      return { allowed: true, auditCrossRegionAdmin: true };
    }
    return { allowed: false, statusCode: 404, code: "document_not_found" };
  }

  if (classification.scope === "global") {
    if (options.allowGlobal === false && !ctx.isMultiRegionAdmin) {
      return { allowed: false, statusCode: 404, code: "document_not_found" };
    }
    return { allowed: true };
  }

  // Region-specific document: fail closed if caller has no resolved region
  if (!ctx.authorizedRegion) {
    return { allowed: false, statusCode: 404, code: "document_not_found" };
  }

  const matchesAuthorizedRegion =
    classification.canonicalRegion !== null &&
    classification.canonicalRegion.toLowerCase() === ctx.authorizedRegion.toLowerCase();

  if (matchesAuthorizedRegion) {
    return { allowed: true };
  }

  // Multi-region admin accessing another region explicitly requires audit logging
  if (ctx.isMultiRegionAdmin) {
    return { allowed: true, auditCrossRegionAdmin: true };
  }

  // Non-disclosing 404 for cross-region attempts
  return { allowed: false, statusCode: 404, code: "document_not_found" };
}

/**
 * Filter a collection of documents strictly to those visible under the caller's
 * authoritative regional context and optional tenant ownership rules.
 */
export function filterDocumentsForRegionalContext<T extends RegionalDocumentRecord>(
  ctx: AuthoritativeRegionalContext,
  docs: readonly T[],
  options: {
    allowGlobal?: boolean;
    requireTenantOwnership?: boolean;
    authorizedTenantIds?: readonly string[];
  } = {},
): T[] {
  return docs.filter((doc) => {
    const decision = evaluateDocumentReadAccess(ctx, doc, options);
    if (!decision.allowed) return false;
    // Even for admins browsing a specific active region, list endpoints only return the active region (plus global)
    if (ctx.isMultiRegionAdmin && ctx.authorizedRegion) {
      const classification = classifyServerDocumentRegion(doc, ctx.allowedRegions);
      if (classification.scope === "region_specific") {
        return (
          classification.canonicalRegion !== null &&
          classification.canonicalRegion.toLowerCase() === ctx.authorizedRegion.toLowerCase()
        );
      }
      if (classification.scope === "unclassified") {
        return false;
      }
    }
    return true;
  });
}

/**
 * Enforce regional integrity on upload, update, and delete mutations.
 * Rejects any attempt by a non-admin to supply an unauthorized regional
 * identifier or mutate a document belonging to another region.
 */
export function assertAuthorizedMutationRegion(
  ctx: AuthoritativeRegionalContext,
  claimedRegion: string | null | undefined,
  resourceRegion: string | null | undefined,
): string {
  const canonicalClaimed = claimedRegion
    ? canonicalizeRegion(claimedRegion, ctx.allowedRegions)
    : null;
  const canonicalResource = resourceRegion
    ? canonicalizeRegion(resourceRegion, ctx.allowedRegions)
    : null;

  if (claimedRegion && !canonicalClaimed) {
    throw new RegionalAccessError(
      "Unsupported or unrecognized regional identifier",
      400,
      "invalid_region",
    );
  }

  if (ctx.isMultiRegionAdmin) {
    const resolved = canonicalClaimed ?? canonicalResource ?? ctx.authorizedRegion;
    if (!resolved) {
      throw new RegionalAccessError(
        "A valid active region is required for this operation",
        400,
        "region_required",
      );
    }
    return resolved;
  }

  if (!ctx.authorizedRegion) {
    throw new RegionalAccessError(
      "Your account does not have an assigned operating region",
      403,
      "region_unresolved",
    );
  }

  if (
    canonicalClaimed &&
    canonicalClaimed.toLowerCase() !== ctx.authorizedRegion.toLowerCase()
  ) {
    throw new RegionalAccessError(
      "Not authorized to perform document operations for another region",
      403,
      "cross_region_mutation_denied",
    );
  }

  if (
    canonicalResource &&
    canonicalResource.toLowerCase() !== ctx.authorizedRegion.toLowerCase()
  ) {
    throw new RegionalAccessError("Document not found", 404, "document_not_found");
  }

  return ctx.authorizedRegion;
}

/**
 * Record security-relevant cross-region access denials and admin cross-region
 * overrides into admin_audit_log (with safe structured console fallback).
 */
export async function auditRegionalAccessEvent(
  pool: Pool | null | undefined,
  ctx: AuthoritativeRegionalContext,
  details: {
    action: "cross_region_access_denied" | "cross_region_mutation_denied" | "cross_region_admin_access";
    resourceType: string;
    resourceId?: string | null;
    attemptedRegion?: string | null;
    resourceRegion?: string | null;
  },
): Promise<void> {
  const payload = {
    userId: ctx.userId,
    userCategory: ctx.userCategory,
    authorizedRegion: ctx.authorizedRegion,
    attemptedRegion: details.attemptedRegion ?? ctx.attemptedRegion ?? null,
    resourceRegion: details.resourceRegion ?? null,
    resourceType: details.resourceType,
    resourceId: details.resourceId ?? null,
    timestamp: new Date().toISOString(),
  };

  console.warn(`[regionalAuthority] ${details.action}`, JSON.stringify(payload));

  if (!pool || !ctx.userId) return;
  try {
    await pool.query(
      `INSERT INTO public.admin_audit_log (admin_id, action, target_table, target_id, details)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        ctx.userId,
        details.action,
        details.resourceType,
        details.resourceId || ctx.userId,
        JSON.stringify(payload),
      ],
    );
  } catch (err) {
    // Non-fatal: structured warning log already captured
    console.warn("[regionalAuthority] Could not persist audit log row:", err);
  }
}

/**
 * Build a server-side cache key partitioned by region, role category, and
 * tenant/user scope so cached content can never leak across regions.
 */
export function buildServerRegionalCacheKey(
  namespace: string,
  ctx: AuthoritativeRegionalContext,
  extraParts: Array<string | number | null | undefined> = [],
): string {
  const regionPart = (ctx.authorizedRegion || "__unresolved__").toLowerCase();
  const tenantPart = ctx.userId ? `user:${ctx.userId}` : "public";
  const tail = extraParts.map((p) => String(p ?? "")).join(":");
  return `${namespace}::region:${regionPart}::cat:${ctx.userCategory}::${tenantPart}${tail ? `::${tail}` : ""}`;
}
