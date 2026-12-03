/**
 * Authoritative Regional Documents & Search API Router
 *
 * Mounts at /api/regional-documents.
 * Independently enforces server-side regional isolation for legal policies,
 * agreement templates, and regional document search:
 * - Derives caller's authoritative region from verified JWT + database state
 *   (ignoring client-supplied region overrides for locked non-admin users).
 * - Returns non-disclosing 404 responses for direct requests to foreign-region
 *   or unclassified document IDs.
 * - Sets private, no-store cache headers on user-scoped responses so shared
 *   caches or sequential cross-region sessions can never leak documents.
 */

import { Router, Request, Response } from "express";
import { getDbPool } from "../services/dbPool";
import { authenticateCaller, type AuthContext } from "../services/fileUploadService";
import {
  resolveAuthoritativeRegionalContext,
  evaluateDocumentReadAccess,
  filterDocumentsForRegionalContext,
  assertAuthorizedMutationRegion,
  auditRegionalAccessEvent,
  RegionalAccessError,
  type AuthoritativeRegionalContext,
  type RegionalDocumentRecord,
} from "../services/regionalAuthority";
import { rateLimit, limitJsonPayload } from "../services/requestGuards";

export const regionalDocumentsRouter = Router();

function applyRegionalCacheHeaders(res: Response, ctx: AuthoritativeRegionalContext): void {
  res.setHeader("Vary", "Authorization, X-RentMaikar-Region");
  if (ctx.userId) {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
  } else {
    res.setHeader("Cache-Control", "private, max-age=60");
  }
  if (ctx.authorizedRegion) {
    res.setHeader("X-RentMaikar-Resolved-Region", ctx.authorizedRegion);
  }
}

async function resolveOptionalAuth(req: Request): Promise<AuthContext | null> {
  const rawAuth = req.headers.authorization;
  if (!rawAuth || !String(rawAuth).trim()) return null;
  return authenticateCaller(String(rawAuth));
}

function sendRegionalError(res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof RegionalAccessError) {
    return res.status(err.statusCode).json({
      ok: false,
      code: err.code,
      error: err.message,
    });
  }
  const statusCode = typeof (err as { statusCode?: number })?.statusCode === "number"
    ? (err as { statusCode: number }).statusCode
    : 500;
  return res.status(statusCode).json({
    ok: false,
    error: statusCode < 500 && err instanceof Error ? err.message : fallbackMessage,
  });
}

/**
 * GET /api/regional-documents/policies
 * Returns ONLY active policy versions (terms/privacy) visible in the caller's
 * authoritative region. Never leaks foreign-region documents or selectors.
 */
regionalDocumentsRouter.get(
  "/policies",
  rateLimit(60, 60_000),
  async (req: Request, res: Response) => {
    try {
      const pool = getDbPool();
      const auth = await resolveOptionalAuth(req);
      const ctx = await resolveAuthoritativeRegionalContext(pool, auth, req);
      applyRegionalCacheHeaders(res, ctx);

      if (ctx.regionOverrideAttempted) {
        await auditRegionalAccessEvent(pool, ctx, {
          action: "cross_region_access_denied",
          resourceType: "policy_versions",
          attemptedRegion: ctx.attemptedRegion,
        });
      }

      if (!ctx.authorizedRegion) {
        return res.status(200).json({
          ok: true,
          region: null,
          documents: [],
        });
      }

      const policyType = typeof req.query.policyType === "string" ? req.query.policyType.trim() : "";
      const params: unknown[] = [ctx.authorizedRegion];
      let sql = `
        SELECT id, policy_type, version, region, title, content, summary,
               effective_date, is_active, updated_at,
               COALESCE(document_scope, 'region_specific') AS document_scope
          FROM public.policy_versions
         WHERE is_active = true
           AND (
             (COALESCE(document_scope, 'region_specific') = 'region_specific' AND lower(region) = lower($1))
             OR COALESCE(document_scope, 'region_specific') = 'global'
           )
      `;
      if (policyType === "terms" || policyType === "privacy") {
        params.push(policyType);
        sql += ` AND policy_type = $${params.length}`;
      }
      sql += ` ORDER BY effective_date DESC`;

      const result = await pool.query(sql, params);
      const visible = filterDocumentsForRegionalContext(
        ctx,
        result.rows as Array<RegionalDocumentRecord & Record<string, unknown>>,
        { allowGlobal: true },
      );

      return res.status(200).json({
        ok: true,
        region: ctx.authorizedRegion,
        canSwitchRegion: ctx.canSwitchRegion,
        documents: visible,
      });
    } catch (err) {
      return sendRegionalError(res, err, "Failed to retrieve regional policies");
    }
  },
);

/**
 * GET /api/regional-documents/policies/:id
 * Direct document lookup by ID. Foreign-region or unclassified documents
 * return a non-disclosing 404 without exposing existence, title, or metadata.
 */
regionalDocumentsRouter.get(
  "/policies/:id",
  rateLimit(60, 60_000),
  async (req: Request, res: Response) => {
    try {
      const pool = getDbPool();
      const auth = await resolveOptionalAuth(req);
      const ctx = await resolveAuthoritativeRegionalContext(pool, auth, req);
      applyRegionalCacheHeaders(res, ctx);

      const id = String(req.params.id || "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(id)) {
        return res.status(404).json({ ok: false, error: "Document not found" });
      }

      const result = await pool.query(
        `SELECT id, policy_type, version, region, title, content, summary,
                effective_date, is_active, updated_at,
                COALESCE(document_scope, 'region_specific') AS document_scope
           FROM public.policy_versions
          WHERE id = $1 AND is_active = true
          LIMIT 1`,
        [id],
      );

      const row = result.rows[0] as (RegionalDocumentRecord & Record<string, unknown>) | undefined;
      const decision = evaluateDocumentReadAccess(ctx, row, { allowGlobal: true });

      if (!decision.allowed) {
        if (row) {
          await auditRegionalAccessEvent(pool, ctx, {
            action: "cross_region_access_denied",
            resourceType: "policy_versions",
            resourceId: id,
            resourceRegion: row.region ?? null,
          });
        }
        return res.status(404).json({ ok: false, error: "Document not found" });
      }

      if (decision.auditCrossRegionAdmin && row) {
        await auditRegionalAccessEvent(pool, ctx, {
          action: "cross_region_admin_access",
          resourceType: "policy_versions",
          resourceId: id,
          resourceRegion: row.region ?? null,
        });
      }

      return res.status(200).json({
        ok: true,
        region: ctx.authorizedRegion,
        document: row,
      });
    } catch (err) {
      return sendRegionalError(res, err, "Document not found");
    }
  },
);

/**
 * GET /api/regional-documents/templates
 * Returns ONLY active legal agreement templates for the caller's authoritative region.
 */
regionalDocumentsRouter.get(
  "/templates",
  rateLimit(60, 60_000),
  async (req: Request, res: Response) => {
    try {
      const pool = getDbPool();
      const auth = await authenticateCaller(String(req.headers.authorization || ""));
      const ctx = await resolveAuthoritativeRegionalContext(pool, auth, req);
      applyRegionalCacheHeaders(res, ctx);

      if (ctx.regionOverrideAttempted) {
        await auditRegionalAccessEvent(pool, ctx, {
          action: "cross_region_access_denied",
          resourceType: "legal_agreement_templates",
          attemptedRegion: ctx.attemptedRegion,
        });
      }

      if (!ctx.authorizedRegion) {
        return res.status(200).json({
          ok: true,
          region: null,
          templates: [],
        });
      }

      const agreementType =
        typeof req.query.agreementType === "string" ? req.query.agreementType.trim() : "";
      const params: unknown[] = [ctx.authorizedRegion];
      let sql = `
        SELECT id, template_key, agreement_type, region, title, version, content,
               is_active, updated_at,
               COALESCE(document_scope, 'region_specific') AS document_scope
          FROM public.legal_agreement_templates
         WHERE is_active = true
           AND COALESCE(document_scope, 'region_specific') = 'region_specific'
           AND lower(region) = lower($1)
      `;
      if (agreementType) {
        params.push(agreementType);
        sql += ` AND agreement_type = $${params.length}`;
      }
      sql += ` ORDER BY updated_at DESC`;

      const result = await pool.query(sql, params);
      const visible = filterDocumentsForRegionalContext(
        ctx,
        result.rows as Array<RegionalDocumentRecord & Record<string, unknown>>,
        { allowGlobal: false },
      );

      return res.status(200).json({
        ok: true,
        region: ctx.authorizedRegion,
        templates: visible,
      });
    } catch (err) {
      return sendRegionalError(res, err, "Failed to retrieve regional legal templates");
    }
  },
);

/**
 * GET /api/regional-documents/templates/:id
 * Direct legal template lookup by ID. Non-disclosing 404 on foreign region.
 */
regionalDocumentsRouter.get(
  "/templates/:id",
  rateLimit(60, 60_000),
  async (req: Request, res: Response) => {
    try {
      const pool = getDbPool();
      const auth = await authenticateCaller(String(req.headers.authorization || ""));
      const ctx = await resolveAuthoritativeRegionalContext(pool, auth, req);
      applyRegionalCacheHeaders(res, ctx);

      const id = String(req.params.id || "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(id)) {
        return res.status(404).json({ ok: false, error: "Document not found" });
      }

      const result = await pool.query(
        `SELECT id, template_key, agreement_type, region, title, version, content,
                is_active, updated_at,
                COALESCE(document_scope, 'region_specific') AS document_scope
           FROM public.legal_agreement_templates
          WHERE id = $1 AND is_active = true
          LIMIT 1`,
        [id],
      );

      const row = result.rows[0] as (RegionalDocumentRecord & Record<string, unknown>) | undefined;
      const decision = evaluateDocumentReadAccess(ctx, row, { allowGlobal: false });

      if (!decision.allowed) {
        if (row) {
          await auditRegionalAccessEvent(pool, ctx, {
            action: "cross_region_access_denied",
            resourceType: "legal_agreement_templates",
            resourceId: id,
            resourceRegion: row.region ?? null,
          });
        }
        return res.status(404).json({ ok: false, error: "Document not found" });
      }

      if (decision.auditCrossRegionAdmin && row) {
        await auditRegionalAccessEvent(pool, ctx, {
          action: "cross_region_admin_access",
          resourceType: "legal_agreement_templates",
          resourceId: id,
          resourceRegion: row.region ?? null,
        });
      }

      return res.status(200).json({
        ok: true,
        region: ctx.authorizedRegion,
        template: row,
      });
    } catch (err) {
      return sendRegionalError(res, err, "Document not found");
    }
  },
);

/**
 * GET /api/regional-documents/search?q=<term>
 * Region-isolated document & FAQ search. Always derives region server-side.
 */
regionalDocumentsRouter.get(
  "/search",
  rateLimit(60, 60_000),
  async (req: Request, res: Response) => {
    try {
      const pool = getDbPool();
      const auth = await resolveOptionalAuth(req);
      const ctx = await resolveAuthoritativeRegionalContext(pool, auth, req);
      applyRegionalCacheHeaders(res, ctx);

      const term = String(req.query.q ?? "").trim();
      if (!ctx.authorizedRegion || term.length < 2) {
        return res.status(200).json({
          ok: true,
          region: ctx.authorizedRegion,
          results: [],
        });
      }

      const like = `%${term}%`;
      const [policiesRes, faqsRes] = await Promise.all([
        pool.query(
          `SELECT id, 'policy' AS kind, policy_type AS subtype, title, summary AS snippet,
                  region, COALESCE(document_scope, 'region_specific') AS document_scope
             FROM public.policy_versions
            WHERE is_active = true
              AND (title ILIKE $2 OR content ILIKE $2 OR COALESCE(summary, '') ILIKE $2)
              AND (
                (COALESCE(document_scope, 'region_specific') = 'region_specific' AND lower(region) = lower($1))
                OR COALESCE(document_scope, 'region_specific') = 'global'
              )
            LIMIT 10`,
          [ctx.authorizedRegion, like],
        ),
        pool.query(
          `SELECT id, 'faq' AS kind, 'faq' AS subtype, question AS title, answer AS snippet,
                  region,
                  CASE
                    WHEN lower(COALESCE(region, '')) IN ('all', 'global') THEN 'global'
                    WHEN NULLIF(trim(COALESCE(region, '')), '') IS NULL THEN 'unclassified'
                    ELSE 'region_specific'
                  END AS document_scope
             FROM public.faq_items
            WHERE is_active = true
              AND (question ILIKE $2 OR answer ILIKE $2)
              AND (lower(region) = lower($1) OR lower(region) IN ('all', 'global'))
            LIMIT 10`,
          [ctx.authorizedRegion, like],
        ),
      ]);

      const combined = [
        ...(policiesRes.rows as Array<RegionalDocumentRecord & Record<string, unknown>>),
        ...(faqsRes.rows as Array<RegionalDocumentRecord & Record<string, unknown>>),
      ];
      const safeResults = filterDocumentsForRegionalContext(ctx, combined, {
        allowGlobal: true,
      });

      return res.status(200).json({
        ok: true,
        region: ctx.authorizedRegion,
        results: safeResults,
      });
    } catch (err) {
      return sendRegionalError(res, err, "Search failed");
    }
  },
);

/**
 * POST /api/regional-documents/policies
 * Admin-only regional policy publication endpoint validating region against
 * active Region Builder allow-list and rejecting unauthorized region claims.
 */
regionalDocumentsRouter.post(
  "/policies",
  rateLimit(30, 60_000),
  limitJsonPayload(512 * 1024),
  async (req: Request, res: Response) => {
    try {
      const pool = getDbPool();
      const auth = await authenticateCaller(String(req.headers.authorization || ""));
      const ctx = await resolveAuthoritativeRegionalContext(pool, auth, req);
      applyRegionalCacheHeaders(res, ctx);

      if (!ctx.isMultiRegionAdmin) {
        await auditRegionalAccessEvent(pool, ctx, {
          action: "cross_region_mutation_denied",
          resourceType: "policy_versions",
          attemptedRegion: typeof req.body?.region === "string" ? req.body.region : null,
        });
        return res.status(403).json({ ok: false, error: "Administrator authorization required" });
      }

      const { policy_type, version, region, title, content, summary, effective_date, document_scope } =
        req.body || {};

      if (
        !["terms", "privacy"].includes(String(policy_type)) ||
        !String(version || "").trim() ||
        !String(title || "").trim() ||
        !String(content || "").trim()
      ) {
        return res.status(400).json({ ok: false, error: "Missing required policy fields" });
      }

      const scope = document_scope === "global" ? "global" : "region_specific";
      const validatedRegion =
        scope === "global"
          ? "global"
          : assertAuthorizedMutationRegion(ctx, typeof region === "string" ? region : null, null);

      const inserted = await pool.query(
        `INSERT INTO public.policy_versions (
           policy_type, version, region, document_scope, title, content,
           summary, effective_date, is_active, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::date, CURRENT_DATE), false, $9)
         RETURNING id, policy_type, version, region, document_scope, title, effective_date, is_active`,
        [
          policy_type,
          String(version).trim(),
          validatedRegion,
          scope,
          String(title).trim(),
          String(content),
          summary ? String(summary) : null,
          effective_date || null,
          auth.userId,
        ],
      );

      return res.status(201).json({
        ok: true,
        policy: inserted.rows[0],
      });
    } catch (err) {
      return sendRegionalError(res, err, "Failed to create regional policy");
    }
  },
);
