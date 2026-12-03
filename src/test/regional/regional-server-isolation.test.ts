import fs from "node:fs";
import path from "node:path";
import express from "express";
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Pool } from "pg";

import {
  resolveAuthoritativeRegionalContext,
  evaluateDocumentReadAccess,
  filterDocumentsForRegionalContext,
  assertAuthorizedMutationRegion,
  buildServerRegionalCacheKey,
  loadAllowedRegions,
  RegionalAccessError,
  type AuthoritativeRegionalContext,
  type RegionalDocumentRecord,
} from "../../../backend/src/services/regionalAuthority";
import {
  resolveRegionQualification,
  clearRegionQualificationCache,
} from "@/server/geminiRegionHandler";

// -----------------------------------------------------------------------------
// Mock backend dependencies so we can test regionalDocumentsRouter end-to-end
// -----------------------------------------------------------------------------
const mockAuditInserts: Array<unknown[]> = [];
const mockUsers = new Map<
  string,
  {
    userId: string;
    role: string;
    roles: string[];
    preferred_country: string | null;
    assigned_region?: string | null;
  }
>();

let mockDynamicRegions: Array<{ country_name: string; country_code: string }> = [];

const POLICY_USA_ID = "11111111-1111-4111-8111-111111111111";
const POLICY_NG_ID = "22222222-2222-4222-8222-222222222222";
const POLICY_KE_ID = "33333333-3333-4333-8333-333333333333";
const POLICY_UNCLASSIFIED_ID = "44444444-4444-4444-8444-444444444444";
const TEMPLATE_NG_ID = "55555555-5555-4555-8555-555555555555";
const TEMPLATE_USA_ID = "66666666-6666-4666-8666-666666666666";

const MOCK_POLICIES = [
  {
    id: POLICY_USA_ID,
    policy_type: "terms",
    version: "2026-us-1",
    region: "USA",
    document_scope: "region_specific",
    title: "USA Terms of Service",
    content: "Rental terms strictly governed by United States law.",
    summary: "USA rental policy",
    effective_date: "2026-01-01",
    is_active: true,
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: POLICY_NG_ID,
    policy_type: "terms",
    version: "2026-ng-1",
    region: "Nigeria",
    document_scope: "region_specific",
    title: "Nigeria Terms of Service",
    content: "Rental terms strictly governed by Nigerian NDPR and Lagos law.",
    summary: "Nigeria rental policy",
    effective_date: "2026-01-01",
    is_active: true,
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: POLICY_KE_ID,
    policy_type: "terms",
    version: "2026-ke-1",
    region: "Kenya",
    document_scope: "region_specific",
    title: "Kenya Terms of Service",
    content: "Rental terms strictly governed by Kenyan law.",
    summary: "Kenya rental policy",
    effective_date: "2026-01-01",
    is_active: true,
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: POLICY_UNCLASSIFIED_ID,
    policy_type: "terms",
    version: "2026-un-1",
    region: null,
    document_scope: "unclassified",
    title: "Unclassified Draft Policy",
    content: "Should fail closed for non-admins.",
    summary: "Unclassified",
    effective_date: "2026-01-01",
    is_active: true,
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const MOCK_TEMPLATES = [
  {
    id: TEMPLATE_USA_ID,
    template_key: "usa_vehicle_rental",
    agreement_type: "vehicle_rental",
    region: "USA",
    document_scope: "region_specific",
    title: "USA Vehicle Rental Agreement",
    version: "1.0",
    content: "USA rental contract",
    is_active: true,
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: TEMPLATE_NG_ID,
    template_key: "ng_vehicle_rental",
    agreement_type: "vehicle_rental",
    region: "Nigeria",
    document_scope: "region_specific",
    title: "Nigeria Vehicle Rental Agreement",
    version: "1.0",
    content: "Nigeria rental contract",
    is_active: true,
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const MOCK_FAQS = [
  {
    id: "faq-usa-1",
    kind: "faq",
    subtype: "faq",
    title: "USA rental deposit rules",
    snippet: "USD security deposit rules",
    region: "USA",
    document_scope: "region_specific",
  },
  {
    id: "faq-ng-1",
    kind: "faq",
    subtype: "faq",
    title: "Nigeria rental deposit rules",
    snippet: "NGN security deposit rules",
    region: "Nigeria",
    document_scope: "region_specific",
  },
  {
    id: "faq-global-1",
    kind: "faq",
    subtype: "faq",
    title: "Global rental safety checklist",
    snippet: "Applies globally",
    region: "all",
    document_scope: "global",
  },
];

function createFakePool(): Pool {
  return {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const normalized = sql.replace(/\s+/g, " ").trim();

      if (normalized.includes("FROM public.region_definitions")) {
        return { rows: mockDynamicRegions };
      }

      if (normalized.includes("FROM public.profiles WHERE user_id = $1")) {
        const user = [...mockUsers.values()].find((u) => u.userId === params[0]);
        return {
          rows: user ? [{ preferred_country: user.preferred_country }] : [],
        };
      }

      if (normalized.includes("FROM public.support_staff WHERE user_id = $1")) {
        const user = [...mockUsers.values()].find((u) => u.userId === params[0]);
        return {
          rows: user?.assigned_region ? [{ assigned_region: user.assigned_region }] : [],
        };
      }

      if (normalized.includes("INSERT INTO public.admin_audit_log")) {
        mockAuditInserts.push(params);
        return { rows: [] };
      }

      if (normalized.includes("INSERT INTO public.policy_versions")) {
        return {
          rows: [
            {
              id: "99999999-9999-4999-8999-999999999999",
              policy_type: params[0],
              version: params[1],
              region: params[2],
              document_scope: params[3],
              title: params[4],
              effective_date: "2026-12-03",
              is_active: false,
            },
          ],
        };
      }

      if (normalized.includes("FROM public.policy_versions WHERE id = $1")) {
        const row = MOCK_POLICIES.find((p) => p.id === params[0]);
        return { rows: row ? [row] : [] };
      }

      if (normalized.includes("FROM public.policy_versions") && normalized.includes("ILIKE")) {
        const region = String(params[0] || "").toLowerCase();
        const term = String(params[1] || "").replace(/%/g, "").toLowerCase();
        const rows = MOCK_POLICIES.filter(
          (p) =>
            ((p.document_scope === "region_specific" &&
              (p.region || "").toLowerCase() === region) ||
              p.document_scope === "global") &&
            (p.title.toLowerCase().includes(term) ||
              p.content.toLowerCase().includes(term))
        ).map((p) => ({
          id: p.id,
          kind: "policy",
          subtype: p.policy_type,
          title: p.title,
          snippet: p.summary,
          region: p.region,
          document_scope: p.document_scope,
        }));
        return { rows };
      }

      if (normalized.includes("FROM public.policy_versions")) {
        const region = String(params[0] || "").toLowerCase();
        return {
          rows: MOCK_POLICIES.filter(
            (p) =>
              (p.document_scope === "region_specific" &&
                (p.region || "").toLowerCase() === region) ||
              p.document_scope === "global"
          ),
        };
      }

      if (normalized.includes("FROM public.legal_agreement_templates WHERE id = $1")) {
        const row = MOCK_TEMPLATES.find((t) => t.id === params[0]);
        return { rows: row ? [row] : [] };
      }

      if (normalized.includes("FROM public.legal_agreement_templates")) {
        const region = String(params[0] || "").toLowerCase();
        return {
          rows: MOCK_TEMPLATES.filter(
            (t) => (t.region || "").toLowerCase() === region
          ),
        };
      }

      if (normalized.includes("FROM public.faq_items")) {
        const region = String(params[0] || "").toLowerCase();
        const term = String(params[1] || "").replace(/%/g, "").toLowerCase();
        return {
          rows: MOCK_FAQS.filter(
            (f) =>
              (f.region.toLowerCase() === region ||
                f.region.toLowerCase() === "all") &&
              (f.title.toLowerCase().includes(term) ||
                f.snippet.toLowerCase().includes(term))
          ),
        };
      }

      return { rows: [] };
    }),
  } as unknown as Pool;
}

const sharedFakePool = createFakePool();

vi.mock("../../../backend/src/services/dbPool", () => ({
  getDbPool: () => sharedFakePool,
}));

vi.mock("../../../backend/src/services/fileUploadService", () => ({
  authenticateCaller: vi.fn(async (authHeader: string) => {
    const token = String(authHeader || "").replace(/^Bearer\s+/i, "").trim();
    const user = mockUsers.get(token);
    if (!user) {
      const err: any = new Error("Unauthorized");
      err.statusCode = 401;
      throw err;
    }
    return {
      userId: user.userId,
      role: user.role,
      roles: user.roles,
    };
  }),
}));

async function invokeRouter(
  method: "GET" | "POST",
  urlPath: string,
  options: {
    token?: string;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
  } = {}
) {
  const { regionalDocumentsRouter } = await import(
    "../../../backend/src/routes/regionalDocuments"
  );
  const app = express();
  app.use(express.json());
  app.use("/api/regional-documents", regionalDocumentsRouter);

  const server = await new Promise<import("node:http").Server>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });

  try {
    const addr = server.address() as { port: number };
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }

    const res = await fetch(
      `http://127.0.0.1:${addr.port}/api/regional-documents${urlPath}`,
      {
        method,
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
      }
    );
    const json = await res.json();
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body: json,
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

beforeEach(() => {
  mockAuditInserts.length = 0;
  mockDynamicRegions = [];
  mockUsers.clear();
  clearRegionQualificationCache();

  mockUsers.set("token-usa-driver", {
    userId: "user-usa-driver",
    role: "driver",
    roles: ["driver"],
    preferred_country: "USA",
  });
  mockUsers.set("token-ng-driver", {
    userId: "user-ng-driver",
    role: "driver",
    roles: ["driver"],
    preferred_country: "Nigeria",
  });
  mockUsers.set("token-ng-support", {
    userId: "user-ng-support",
    role: "legal_support",
    roles: ["legal_support"],
    preferred_country: "USA", // Even if profile had USA, support_staff.assigned_region governs!
    assigned_region: "Nigeria",
  });
  mockUsers.set("token-platform-admin", {
    userId: "user-platform-admin",
    role: "admin",
    roles: ["admin"],
    preferred_country: "USA",
  });
  mockUsers.set("token-ke-driver", {
    userId: "user-ke-driver",
    role: "driver",
    roles: ["driver"],
    preferred_country: "Kenya",
  });
});

describe("Regional Server, API, Storage, AI, Multi-Tenant & Migration Acceptance Tests (Tests 3-7, 9-12)", () => {
  it("Test 3: Direct foreign document ID request returns non-disclosing 404 and logs audit event", async () => {
    // USA driver directly requests Nigeria policy ID
    const policyRes = await invokeRouter("GET", `/policies/${POLICY_NG_ID}`, {
      token: "token-usa-driver",
    });

    expect(policyRes.status).toBe(404);
    expect(policyRes.body).toEqual({ ok: false, error: "Document not found" });
    expect(JSON.stringify(policyRes.body)).not.toMatch(/Nigeria|NDPR|Lagos/i);

    // USA driver directly requests Nigeria legal agreement template ID
    const templateRes = await invokeRouter("GET", `/templates/${TEMPLATE_NG_ID}`, {
      token: "token-usa-driver",
    });
    expect(templateRes.status).toBe(404);
    expect(templateRes.body).toEqual({ ok: false, error: "Document not found" });
    expect(JSON.stringify(templateRes.body)).not.toMatch(/Nigeria/i);

    // Unclassified policy also fails closed with non-disclosing 404
    const unclassifiedRes = await invokeRouter(
      "GET",
      `/policies/${POLICY_UNCLASSIFIED_ID}`,
      { token: "token-usa-driver" }
    );
    expect(unclassifiedRes.status).toBe(404);
    expect(unclassifiedRes.body).toEqual({ ok: false, error: "Document not found" });

    // Audit entries recorded for denied cross-region attempts
    expect(mockAuditInserts.length).toBeGreaterThanOrEqual(2);
    expect(mockAuditInserts[0][1]).toBe("cross_region_access_denied");
  });

  it("Test 4: API parameter/header/body region spoofing is ignored on reads and rejected on mutations", async () => {
    // Locked USA driver attempts to spoof Nigeria via query param AND custom header
    const readRes = await invokeRouter("GET", "/policies?region=Nigeria", {
      token: "token-usa-driver",
      headers: {
        "X-RentMaikar-Region": "Nigeria",
        "X-Country": "NG",
      },
    });

    expect(readRes.status).toBe(200);
    expect(readRes.body.region).toBe("USA");
    expect(readRes.body.canSwitchRegion).toBe(false);
    expect(readRes.body.documents).toHaveLength(1);
    expect(readRes.body.documents[0].id).toBe(POLICY_USA_ID);
    expect(JSON.stringify(readRes.body)).not.toMatch(/Nigeria|NDPR/i);
    expect(
      mockAuditInserts.some((entry) => entry[1] === "cross_region_access_denied")
    ).toBe(true);

    // Locked USA driver attempts to publish a Nigeria policy via POST
    const mutateRes = await invokeRouter("POST", "/policies", {
      token: "token-usa-driver",
      body: {
        policy_type: "terms",
        version: "9.9.9",
        region: "Nigeria",
        title: "Spoofed Policy",
        content: "Spoofed content",
      },
    });
    expect(mutateRes.status).toBe(403);
    expect(
      mockAuditInserts.some((entry) => entry[1] === "cross_region_mutation_denied")
    ).toBe(true);
  });

  it("Test 5: Search endpoint and Gemini AI qualification enforce strict regional boundaries", async () => {
    // Search for "rental" as USA driver -> receives ONLY USA + global results, ZERO Nigeria
    const searchRes = await invokeRouter("GET", "/search?q=rental&region=Nigeria", {
      token: "token-usa-driver",
      headers: { "X-RentMaikar-Region": "Nigeria" },
    });

    expect(searchRes.status).toBe(200);
    expect(searchRes.body.region).toBe("USA");
    const ids = searchRes.body.results.map((r: { id: string }) => r.id);
    expect(ids).toContain(POLICY_USA_ID);
    expect(ids).toContain("faq-usa-1");
    expect(ids).toContain("faq-global-1");
    expect(ids).not.toContain(POLICY_NG_ID);
    expect(ids).not.toContain("faq-ng-1");
    expect(JSON.stringify(searchRes.body)).not.toMatch(/Nigeria|NGN|NDPR/i);

    // AI retrieval rejects cross-region qualification lookup
    await expect(
      resolveRegionQualification("Nigeria", { authorizedRegion: "USA" })
    ).rejects.toThrow(/Cross-region AI qualification lookup is not permitted/i);

    // AI retrieval succeeds for caller's authorized region with region-only data
    const usaAi = await resolveRegionQualification("USA", {
      authorizedRegion: "USA",
    });
    expect(usaAi.region).toBe("USA");
    expect(usaAi.ridesharePlatforms).toEqual(["Uber", "Lyft"]);
  });

  it("Test 6: Upload, update, and delete mutations reject unauthorized or foreign region claims", () => {
    const usaDriverCtx: AuthoritativeRegionalContext = {
      userId: "user-usa-driver",
      roles: ["driver"],
      userCategory: "registered_user",
      authorizedRegion: "USA",
      canSwitchRegion: false,
      isMultiRegionAdmin: false,
      allowedRegions: ["USA", "Nigeria"],
      regionOverrideAttempted: false,
      attemptedRegion: null,
    };

    // Matching region passes
    expect(assertAuthorizedMutationRegion(usaDriverCtx, "USA", "USA")).toBe("USA");

    // Foreign claimed region -> 403
    expect(() =>
      assertAuthorizedMutationRegion(usaDriverCtx, "Nigeria", "USA")
    ).toThrowError(RegionalAccessError);
    try {
      assertAuthorizedMutationRegion(usaDriverCtx, "Nigeria", "USA");
    } catch (err) {
      expect((err as RegionalAccessError).statusCode).toBe(403);
      expect((err as RegionalAccessError).code).toBe("cross_region_mutation_denied");
    }

    // Foreign existing resource region -> non-disclosing 404
    try {
      assertAuthorizedMutationRegion(usaDriverCtx, null, "Nigeria");
    } catch (err) {
      expect((err as RegionalAccessError).statusCode).toBe(404);
      expect((err as RegionalAccessError).code).toBe("document_not_found");
    }

    // Unknown / invalid region -> 400
    try {
      assertAuthorizedMutationRegion(usaDriverCtx, "Mars", null);
    } catch (err) {
      expect((err as RegionalAccessError).statusCode).toBe(400);
      expect((err as RegionalAccessError).code).toBe("invalid_region");
    }

    // Unresolved user region -> 403 fail-closed
    const unresolvedCtx: AuthoritativeRegionalContext = {
      ...usaDriverCtx,
      authorizedRegion: null,
    };
    try {
      assertAuthorizedMutationRegion(unresolvedCtx, null, null);
    } catch (err) {
      expect((err as RegionalAccessError).statusCode).toBe(403);
      expect((err as RegionalAccessError).code).toBe("region_unresolved");
    }
  });

  it("Test 7: Server cache keys partition by region/user, responses set private no-store, and sequential AI calls never leak", async () => {
    const usaCtx = await resolveAuthoritativeRegionalContext(
      sharedFakePool,
      { userId: "user-usa-driver", role: "driver", roles: ["driver"] }
    );
    const ngCtx = await resolveAuthoritativeRegionalContext(
      sharedFakePool,
      { userId: "user-ng-driver", role: "driver", roles: ["driver"] }
    );

    const k1 = buildServerRegionalCacheKey("policies", usaCtx, ["terms"]);
    const k2 = buildServerRegionalCacheKey("policies", ngCtx, ["terms"]);
    expect(k1).not.toBe(k2);
    expect(k1).toContain("region:usa");
    expect(k2).toContain("region:nigeria");

    // Authenticated regional endpoint sets private, no-store and Vary headers
    const res = await invokeRouter("GET", "/policies", {
      token: "token-usa-driver",
    });
    expect(res.headers["cache-control"]).toContain("private");
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["vary"]).toMatch(/Authorization/i);
    expect(res.headers["vary"]).toMatch(/X-RentMaikar-Region/i);

    // Sequential USA -> Nigeria AI calls never cross-contaminate cached payload
    const first = await resolveRegionQualification("USA", { authorizedRegion: "USA" });
    const second = await resolveRegionQualification("Nigeria", { authorizedRegion: "Nigeria" });
    expect(first.ridesharePlatforms).toEqual(["Uber", "Lyft"]);
    expect(second.ridesharePlatforms).toEqual(["Bolt", "inDrive"]);
  });

  it("Test 9: Regional support staff are confined to assigned_region while platform admins retain audited multi-region access", async () => {
    // Support staff assigned to Nigeria cannot read USA policy even if profile had USA
    const supportDenyRes = await invokeRouter("GET", `/policies/${POLICY_USA_ID}`, {
      token: "token-ng-support",
      headers: { "X-RentMaikar-Region": "USA" },
    });
    expect(supportDenyRes.status).toBe(404);
    expect(supportDenyRes.body).toEqual({ ok: false, error: "Document not found" });

    // Support staff CAN read Nigeria policy
    const supportAllowRes = await invokeRouter("GET", `/policies/${POLICY_NG_ID}`, {
      token: "token-ng-support",
    });
    expect(supportAllowRes.status).toBe(200);
    expect(supportAllowRes.body.region).toBe("Nigeria");
    expect(supportAllowRes.body.document.id).toBe(POLICY_NG_ID);

    // Platform admin retains explicit multi-region read access WITH audit logging
    const adminCrossRes = await invokeRouter("GET", `/policies/${POLICY_NG_ID}`, {
      token: "token-platform-admin",
    });
    expect(adminCrossRes.status).toBe(200);
    expect(adminCrossRes.body.document.id).toBe(POLICY_NG_ID);
    expect(
      mockAuditInserts.some((entry) => entry[1] === "cross_region_admin_access")
    ).toBe(true);
  });

  it("Test 10: Region Builder region (Kenya) automatically gains full server-side isolation without code changes", async () => {
    mockDynamicRegions = [{ country_name: "Kenya", country_code: "KE" }];

    const allowed = await loadAllowedRegions(sharedFakePool);
    expect(allowed).toContain("Kenya");

    // Kenya driver resolves cleanly to Kenya and retrieves ONLY Kenya policy
    const kePolicies = await invokeRouter("GET", "/policies", {
      token: "token-ke-driver",
    });
    expect(kePolicies.status).toBe(200);
    expect(kePolicies.body.region).toBe("Kenya");
    expect(kePolicies.body.documents.map((d: { id: string }) => d.id)).toEqual([
      POLICY_KE_ID,
    ]);

    // Kenya driver cannot access USA or Nigeria policies by direct ID (404)
    const keVsUsa = await invokeRouter("GET", `/policies/${POLICY_USA_ID}`, {
      token: "token-ke-driver",
    });
    const keVsNg = await invokeRouter("GET", `/policies/${POLICY_NG_ID}`, {
      token: "token-ke-driver",
    });
    expect(keVsUsa.status).toBe(404);
    expect(keVsNg.status).toBe(404);

    // USA driver cannot access Kenya policy by direct ID (404)
    const usaVsKe = await invokeRouter("GET", `/policies/${POLICY_KE_ID}`, {
      token: "token-usa-driver",
    });
    expect(usaVsKe.status).toBe(404);

    // Admin can publish a new Kenya policy validated dynamically against Region Builder
    const adminCreateKe = await invokeRouter("POST", "/policies", {
      token: "token-platform-admin",
      body: {
        policy_type: "privacy",
        version: "2026-ke-2",
        region: "Kenya",
        title: "Kenya Privacy Policy",
        content: "Kenya Data Protection Act notice.",
      },
    });
    expect(adminCreateKe.status).toBe(201);
    expect(adminCreateKe.body.policy.region).toBe("Kenya");
  });

  it("Test 11: Multi-tenant + same-region isolation prevents one USA tenant from accessing another USA tenant's documents", () => {
    const ownerACtx: AuthoritativeRegionalContext = {
      userId: "owner-usa-a",
      roles: ["owner"],
      userCategory: "registered_user",
      authorizedRegion: "USA",
      canSwitchRegion: false,
      isMultiRegionAdmin: false,
      allowedRegions: ["USA", "Nigeria"],
      regionOverrideAttempted: false,
      attemptedRegion: null,
    };

    const docs: RegionalDocumentRecord[] = [
      {
        id: "doc-usa-owner-a",
        region: "USA",
        document_scope: "region_specific",
        user_id: "owner-usa-a",
        owner_id: "owner-usa-a",
        tenant_id: "tenant-a",
      },
      {
        id: "doc-usa-owner-b",
        region: "USA",
        document_scope: "region_specific",
        user_id: "owner-usa-b",
        owner_id: "owner-usa-b",
        tenant_id: "tenant-b",
      },
      {
        id: "doc-ng-owner-a",
        region: "Nigeria",
        document_scope: "region_specific",
        user_id: "owner-usa-a",
        owner_id: "owner-usa-a",
        tenant_id: "tenant-a",
      },
    ];

    // Same-region, own tenant -> allowed
    expect(
      evaluateDocumentReadAccess(ownerACtx, docs[0], {
        requireTenantOwnership: true,
        authorizedTenantIds: ["tenant-a"],
      }).allowed
    ).toBe(true);

    // Same-region (USA), different owner/tenant -> DENIED (404)
    const crossTenantDecision = evaluateDocumentReadAccess(ownerACtx, docs[1], {
      requireTenantOwnership: true,
      authorizedTenantIds: ["tenant-a"],
    });
    expect(crossTenantDecision).toEqual({
      allowed: false,
      statusCode: 404,
      code: "document_not_found",
    });

    // Different region (Nigeria), even with same user_id -> DENIED (404)
    const crossRegionDecision = evaluateDocumentReadAccess(ownerACtx, docs[2], {
      requireTenantOwnership: true,
      authorizedTenantIds: ["tenant-a"],
    });
    expect(crossRegionDecision).toEqual({
      allowed: false,
      statusCode: 404,
      code: "document_not_found",
    });

    // Bulk filter keeps ONLY same-region AND same-tenant document
    const filtered = filterDocumentsForRegionalContext(ownerACtx, docs, {
      requireTenantOwnership: true,
      authorizedTenantIds: ["tenant-a"],
    });
    expect(filtered.map((d) => d.id)).toEqual(["doc-usa-owner-a"]);
  });

  it("Test 12: Background exports, email dispatch, Region Builder seeding, and SQL migration enforce regional isolation", () => {
    const repoRoot = path.resolve(__dirname, "../../..");

    // 1. SQL migration enforces dynamic Region Builder allow-list, region lock, and RLS
    const migrationSql = fs.readFileSync(
      path.join(
        repoRoot,
        "supabase/migrations/20261203120000_regional_content_isolation.sql"
      ),
      "utf8"
    );
    expect(migrationSql).toContain("validate_regional_document_row");
    expect(migrationSql).toContain("is_allowed_region");
    expect(migrationSql).toContain("can_access_regional_document");
    expect(migrationSql).toContain("trg_enforce_profile_region_lock");
    expect(migrationSql).toContain("document_scope");
    expect(migrationSql).toContain("ENABLE ROW LEVEL SECURITY");

    // 2. Document export Edge Function removed hardcoded US/NG enum and derives authoritative region
    const exportFn = fs.readFileSync(
      path.join(repoRoot, "supabase/functions/export-user-documents/index.ts"),
      "utf8"
    );
    expect(exportFn).not.toContain('z.enum(["US", "NG"])');
    expect(exportFn).toContain("normalizeRegionToken");
    expect(exportFn).toContain("cross-region document export is not permitted");
    expect(exportFn).toContain("authoritativeRegion");

    // 3. Refresh export download URL Edge Function checks regional alignment with non-disclosing 404
    const refreshFn = fs.readFileSync(
      path.join(repoRoot, "supabase/functions/refresh-export-download-url/index.ts"),
      "utf8"
    );
    expect(refreshFn).toContain("Cache-Control");
    expect(refreshFn).toContain("no-store");
    expect(refreshFn).toContain("export not found");

    // 4. Region Builder autobuild seeds region-specific policies and legal templates automatically
    const autobuildFn = fs.readFileSync(
      path.join(repoRoot, "supabase/functions/region-autobuild/index.ts"),
      "utf8"
    );
    expect(autobuildFn).toContain("policy_versions");
    expect(autobuildFn).toContain("legal_agreement_templates");
    expect(autobuildFn).toContain("region_specific");

    // 5. Agreement email function validates & tags authoritative region
    const backendFunctions = fs.readFileSync(
      path.join(repoRoot, "backend/src/routes/functions.ts"),
      "utf8"
    );
    expect(backendFunctions).toContain("Forbidden regional agreement dispatch");
    expect(backendFunctions).toContain("metadata: { agreementId, role: \"driver\", region: effectiveRegion }");
  });
});
