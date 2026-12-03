/**
 * Authoritative Regional Content & Document Isolation Helpers
 *
 * Shared classification, canonical region resolution, fail-closed visibility
 * predicates, and region-scoped cache keys. Works dynamically with all built-in
 * regions and every Region Builder region (public.region_definitions) without
 * hardcoding USA/Nigeria-only security checks.
 */

import type { RegionOption } from "@/lib/region-cache";

export type DocumentRegionalScope = "region_specific" | "global" | "unclassified";

export interface RegionClassifiedDocument {
  id?: string;
  region?: string | null;
  country?: string | null;
  document_scope?: DocumentRegionalScope | string | null;
  is_global?: boolean | null;
  /** Optional tenant/owner scope for combined tenant + regional isolation. */
  owner_id?: string | null;
  user_id?: string | null;
  tenant_id?: string | null;
}

const CANONICAL_REGION_ALIASES: Record<string, string> = {
  us: "USA",
  usa: "USA",
  "united states": "USA",
  "united states of america": "USA",
  ng: "Nigeria",
  nga: "Nigeria",
  nigeria: "Nigeria",
};

const GLOBAL_TOKENS = new Set(["global", "all"]);

/**
 * Normalize a raw region string against the live allow-list (Region Builder +
 * built-in regions). Returns null when the value is blank, unknown, or not in
 * the active allow-list (fail closed).
 */
export function normalizeRegionAgainstAllowList(
  rawRegion: string | null | undefined,
  availableRegions: RegionOption[],
): string | null {
  const trimmed = String(rawRegion ?? "").trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (GLOBAL_TOKENS.has(lower)) return null;

  // 1. Direct match against Region Builder + built-in allow-list (value, label, or ISO countryCode)
  const direct = availableRegions.find(
    (r) =>
      r.value.toLowerCase() === lower ||
      r.label.toLowerCase() === lower ||
      (r.countryCode && r.countryCode.toLowerCase() === lower),
  );
  if (direct) return direct.value;

  // 2. Canonical alias lookup (e.g., "US" -> "USA", "NG" -> "Nigeria"), then verify in allow-list
  const aliased = CANONICAL_REGION_ALIASES[lower];
  if (aliased) {
    const matchedAlias = availableRegions.find(
      (r) => r.value.toLowerCase() === aliased.toLowerCase(),
    );
    if (matchedAlias) return matchedAlias.value;
  }

  return null;
}

/**
 * Resolve the effective regional classification of a document.
 *
 * Security invariant:
 * - Unclassified or null/blank documents NEVER default to global; they are
 *   classified as "unclassified" and fail closed.
 * - A document is "global" ONLY when explicitly approved via
 *   `document_scope === "global"` or `is_global === true` (or legacy explicit
 *   `region === "global" | "all"` where explicitly marked approved).
 */
export function classifyDocumentRegion(
  doc: RegionClassifiedDocument,
  availableRegions: RegionOption[],
): {
  scope: DocumentRegionalScope;
  canonicalRegion: string | null;
} {
  const rawScope = String(doc.document_scope ?? "").trim().toLowerCase();
  const rawRegion = String(doc.region ?? doc.country ?? "").trim();
  const rawRegionLower = rawRegion.toLowerCase();

  if (rawScope === "unclassified") {
    return { scope: "unclassified", canonicalRegion: null };
  }

  if (rawScope === "global" || doc.is_global === true) {
    return { scope: "global", canonicalRegion: null };
  }

  // Legacy FAQ/training tables use explicit 'all' or 'global' only when no scope column exists
  if (!rawScope && GLOBAL_TOKENS.has(rawRegionLower)) {
    return { scope: "global", canonicalRegion: null };
  }

  if (!rawRegion) {
    return { scope: "unclassified", canonicalRegion: null };
  }

  const canonical = normalizeRegionAgainstAllowList(rawRegion, availableRegions);
  if (!canonical) {
    return { scope: "unclassified", canonicalRegion: null };
  }

  return { scope: "region_specific", canonicalRegion: canonical };
}

/**
 * Determine whether a document is visible in the caller's authorized region.
 * Always fails closed if either the caller's region or the document's region
 * is unresolved or unclassified.
 */
export function isDocumentVisibleForRegion(
  doc: RegionClassifiedDocument,
  authorizedRegion: string | null | undefined,
  availableRegions: RegionOption[],
  options: { allowGlobal?: boolean } = { allowGlobal: true },
): boolean {
  const canonicalUserRegion = normalizeRegionAgainstAllowList(
    authorizedRegion,
    availableRegions,
  );
  if (!canonicalUserRegion) return false;

  const classification = classifyDocumentRegion(doc, availableRegions);

  if (classification.scope === "unclassified") {
    return false;
  }

  if (classification.scope === "global") {
    return options.allowGlobal !== false;
  }

  return (
    classification.canonicalRegion !== null &&
    classification.canonicalRegion.toLowerCase() === canonicalUserRegion.toLowerCase()
  );
}

/**
 * Filter a list of documents strictly to those authorized for the caller's region.
 */
export function filterDocumentsForRegion<T extends RegionClassifiedDocument>(
  docs: readonly T[],
  authorizedRegion: string | null | undefined,
  availableRegions: RegionOption[],
  options: { allowGlobal?: boolean } = { allowGlobal: true },
): T[] {
  return docs.filter((doc) =>
    isDocumentVisibleForRegion(doc, authorizedRegion, availableRegions, options),
  );
}

/**
 * Build a deterministic, region-isolated cache key so cached responses,
 * previews, and search results can never bleed across regions or tenants.
 */
export function buildRegionalCacheKey(
  namespace: string,
  region: string | null | undefined,
  ...segments: Array<string | number | boolean | null | undefined>
): readonly [string, string, ...Array<string | number | boolean | null>] {
  const safeRegion = String(region ?? "").trim().toLowerCase() || "__unresolved__";
  return [
    namespace,
    `region:${safeRegion}`,
    ...segments.map((s) => (s === undefined ? null : s)),
  ] as const;
}

/**
 * Format a human-readable display label for any built-in or Region Builder region
 * without hardcoding USA/Nigeria binary ternaries.
 */
export function getRegionDisplayLabel(
  country: string | null | undefined,
  availableRegions: RegionOption[],
): string {
  const trimmed = String(country ?? "").trim();
  if (!trimmed) return "";
  const match = availableRegions.find(
    (r) =>
      r.value.toLowerCase() === trimmed.toLowerCase() ||
      r.countryCode.toLowerCase() === trimmed.toLowerCase(),
  );
  return match?.label || trimmed;
}

/**
 * Region-scoped local event channel used to purge cached regional state when
 * an authorized user (visitor or admin) switches regions or signs out.
 */
export const REGION_CACHE_INVALIDATE_EVENT = "rentmaikar:region-cache-invalidate";

export function notifyRegionalCacheInvalidation(nextRegion: string): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent(REGION_CACHE_INVALIDATE_EVENT, {
        detail: { region: nextRegion },
      }),
    );
  } catch {
    // Non-browser environment
  }
}
