// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";

import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";

import Terms from "@/pages/Terms";
import Privacy from "@/pages/Privacy";
import { CookiePolicyPage } from "@/pages/legal/CookiePolicyPage";
import { DataRightsPage } from "@/pages/legal/DataRightsPage";
import { DriverAgreementPage } from "@/pages/legal/DriverAgreementPage";
import { ProxyConsentTermsPage } from "@/pages/legal/ProxyConsentTermsPage";
import RegionSwitcher from "@/components/home/RegionSwitcher";
import {
  buildRegionalCacheKey,
  classifyDocumentRegion,
  filterDocumentsForRegion,
  isDocumentVisibleForRegion,
  notifyRegionalCacheInvalidation,
  REGION_CACHE_INVALIDATE_EVENT,
} from "@/lib/regional-document-isolation";

// -----------------------------------------------------------------------------
// Controllable Region Context mock for UI isolation tests (Tests 1, 2, 7, 8, 10)
// -----------------------------------------------------------------------------
type MockRegionState = {
  country: string;
  setCountry: ReturnType<typeof vi.fn>;
  currency: string;
  currencySymbol: string;
  phonePrefix: string;
  regionMode: "auto" | "manual";
  setRegionMode: ReturnType<typeof vi.fn>;
  supportEmail: string;
  availableRegions: Array<{
    value: string;
    label: string;
    flag: string;
    countryCode: string;
    currency: string;
    currencySymbol: string;
    phonePrefix: string;
    isBuiltIn: boolean;
  }>;
  authorizedRegions: Array<{
    value: string;
    label: string;
    flag: string;
    countryCode: string;
    currency: string;
    currencySymbol: string;
    phonePrefix: string;
    isBuiltIn: boolean;
  }>;
  isAuthenticated: boolean;
  isRegionLocked: boolean;
  canSwitchRegion: boolean;
  userRoles: string[];
  regionsLoading: boolean;
  regionSync: {
    source: "live" | "cache" | "fallback";
    lastSyncedAt: number | null;
    stale: boolean;
    offline: boolean;
    error: string | null;
  };
  refreshRegions: ReturnType<typeof vi.fn>;
};

const BASE_REGIONS = [
  {
    value: "USA",
    label: "United States",
    flag: "🇺🇸",
    countryCode: "US",
    currency: "USD",
    currencySymbol: "$",
    phonePrefix: "+1",
    isBuiltIn: true,
  },
  {
    value: "Nigeria",
    label: "Nigeria",
    flag: "🇳🇬",
    countryCode: "NG",
    currency: "NGN",
    currencySymbol: "₦",
    phonePrefix: "+234",
    isBuiltIn: true,
  },
];

const KENYA_REGION = {
  value: "Kenya",
  label: "Kenya",
  flag: "🇰🇪",
  countryCode: "KE",
  currency: "KES",
  currencySymbol: "KSh",
  phonePrefix: "+254",
  isBuiltIn: false,
};

let mockRegionState: MockRegionState;
let mockPoliciesData: Array<{
  id: string;
  policy_type: "terms" | "privacy";
  version: string;
  region: string;
  document_scope?: string;
  title: string;
  content: string;
  summary: string | null;
  effective_date: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}> = [];

vi.mock("@/contexts/RegionContext", () => ({
  useRegion: () => mockRegionState,
}));

vi.mock("@/components/layout/Header", () => ({
  default: () => <header data-testid="mock-header" />,
}));

vi.mock("@/components/layout/Footer", () => ({
  default: () => <footer data-testid="mock-footer" />,
}));

vi.mock("@/integrations/supabase/client", () => {
  const createChain = () => {
    let activeRegionFilter: string | null = null;
    const chain: any = {
      select: vi.fn(() => chain),
      eq: vi.fn((col: string, val: unknown) => {
        if (col === "region" && typeof val === "string") {
          activeRegionFilter = val;
        }
        return chain;
      }),
      or: vi.fn((expr: string) => {
        const match = expr.match(/region\.eq\.([^,]+)/i);
        if (match) activeRegionFilter = match[1];
        return chain;
      }),
      order: vi.fn(() => chain),
      then: (onFulfilled: any, onRejected?: any) => {
        const filtered = activeRegionFilter
          ? mockPoliciesData.filter(
              (p) =>
                p.region.toLowerCase() === activeRegionFilter!.toLowerCase() ||
                p.document_scope === "global"
            )
          : mockPoliciesData;
        return Promise.resolve({ data: filtered, error: null }).then(
          onFulfilled,
          onRejected
        );
      },
    };
    return chain;
  };

  return {
    supabase: {
      from: vi.fn(() => createChain()),
      rpc: vi.fn(async () => ({ data: [], error: null })),
      auth: {
        getUser: vi.fn(async () => ({ data: { user: null }, error: null })),
        onAuthStateChange: vi.fn(() => ({
          data: { subscription: { unsubscribe: vi.fn() } },
        })),
      },
    },
  };
});

function makeRegionState(overrides: Partial<MockRegionState> = {}): MockRegionState {
  const country = overrides.country ?? "USA";
  const availableRegions = overrides.availableRegions ?? BASE_REGIONS;
  const current =
    availableRegions.find((r) => r.value === country) ?? availableRegions[0];
  const isRegionLocked = overrides.isRegionLocked ?? true;
  const canSwitchRegion = overrides.canSwitchRegion ?? !isRegionLocked;
  return {
    country,
    setCountry: vi.fn(),
    currency: current?.currency ?? "USD",
    currencySymbol: current?.currencySymbol ?? "$",
    phonePrefix: current?.phonePrefix ?? "+1",
    regionMode: "manual",
    setRegionMode: vi.fn(),
    supportEmail: "support@rentmaikar.com",
    availableRegions,
    authorizedRegions:
      overrides.authorizedRegions ??
      (canSwitchRegion ? availableRegions : current ? [current] : []),
    isAuthenticated: overrides.isAuthenticated ?? true,
    isRegionLocked,
    canSwitchRegion,
    userRoles: overrides.userRoles ?? ["driver"],
    regionsLoading: false,
    regionSync: {
      source: "live",
      lastSyncedAt: Date.now(),
      stale: false,
      offline: false,
      error: null,
    },
    refreshRegions: vi.fn(),
    ...overrides,
  };
}

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <HelmetProvider>
      <MemoryRouter>{ui}</MemoryRouter>
    </HelmetProvider>
  );
}

beforeEach(() => {
  mockPoliciesData = [];
  mockRegionState = makeRegionState();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("Regional UI & Document Isolation Acceptance Tests (Tests 1, 2, 7, 8, 10)", () => {
  it("Test 1: USA user viewing legal pages sees ONLY USA documents and zero Nigeria content, tabs, or selectors", async () => {
    mockRegionState = makeRegionState({
      country: "USA",
      isAuthenticated: true,
      isRegionLocked: true,
      canSwitchRegion: false,
      userRoles: ["driver"],
    });

    const pages = [
      { name: "Terms", el: <Terms /> },
      { name: "Privacy", el: <Privacy /> },
      { name: "CookiePolicyPage", el: <CookiePolicyPage /> },
      { name: "DataRightsPage", el: <DataRightsPage /> },
      { name: "DriverAgreementPage", el: <DriverAgreementPage /> },
      { name: "ProxyConsentTermsPage", el: <ProxyConsentTermsPage /> },
    ];

    for (const page of pages) {
      cleanup();
      const { container } = renderWithProviders(page.el);
      await waitFor(() => {
        expect(container.textContent?.trim().length).toBeGreaterThan(50);
      });

      const fullText = container.textContent || "";
      // Must never show foreign region tabs or selectors
      expect(screen.queryAllByRole("tab")).toHaveLength(0);
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();

      // Must never display Nigerian legal content, terms, or identifiers
      expect(fullText).not.toMatch(/\bNigeria\b/i);
      expect(fullText).not.toMatch(/\bNigerian\b/i);
      expect(fullText).not.toMatch(/\bNDPR\b/);
      expect(fullText).not.toMatch(/\bNGN\b/);
      expect(fullText).not.toMatch(/🇳🇬/);
      expect(fullText).not.toMatch(/\bLagos\b/i);
      expect(fullText).not.toMatch(/\bAbuja\b/i);
    }

    // Confirm USA-specific terms & privacy content actually rendered
    cleanup();
    const termsView = renderWithProviders(<Terms />);
    expect(termsView.container.textContent).toMatch(/United States/i);

    cleanup();
    const privacyView = renderWithProviders(<Privacy />);
    expect(privacyView.container.textContent).toMatch(/United States|CCPA|Maryland|Virginia/i);
  });

  it("Test 2: Nigeria user viewing legal pages sees ONLY Nigeria documents and zero USA content, tabs, or selectors", async () => {
    mockRegionState = makeRegionState({
      country: "Nigeria",
      isAuthenticated: true,
      isRegionLocked: true,
      canSwitchRegion: false,
      userRoles: ["driver"],
    });

    const pages = [
      { name: "Terms", el: <Terms /> },
      { name: "Privacy", el: <Privacy /> },
      { name: "CookiePolicyPage", el: <CookiePolicyPage /> },
      { name: "DataRightsPage", el: <DataRightsPage /> },
      { name: "DriverAgreementPage", el: <DriverAgreementPage /> },
      { name: "ProxyConsentTermsPage", el: <ProxyConsentTermsPage /> },
    ];

    for (const page of pages) {
      cleanup();
      const { container } = renderWithProviders(page.el);
      await waitFor(() => {
        expect(container.textContent?.trim().length).toBeGreaterThan(50);
      });

      const fullText = container.textContent || "";
      // Must never show foreign region tabs or selectors
      expect(screen.queryAllByRole("tab")).toHaveLength(0);
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();

      // Must never display USA legal content, terms, or identifiers
      expect(fullText).not.toMatch(/\bUnited States\b/i);
      expect(fullText).not.toMatch(/\bUSA\b/);
      expect(fullText).not.toMatch(/\bCCPA\b/);
      expect(fullText).not.toMatch(/\bVCDPA\b/);
      expect(fullText).not.toMatch(/\bUSD\b/);
      expect(fullText).not.toMatch(/🇺🇸/);
      expect(fullText).not.toMatch(/\bMaryland\b/i);
      expect(fullText).not.toMatch(/\bWashington,\s*D\.?C\.?\b/i);
    }

    // Confirm Nigeria-specific content actually rendered
    cleanup();
    const termsView = renderWithProviders(<Terms />);
    expect(termsView.container.textContent).toMatch(/Nigeria/i);

    cleanup();
    const dataRightsView = renderWithProviders(<DataRightsPage />);
    expect(dataRightsView.container.textContent).toMatch(/NDPR|Nigeria/i);
  });

  it("Test 7: Client cache keys partition by region and invalidation event purges cross-region state", async () => {
    const usaKey = buildRegionalCacheKey("global-search", "USA", "rental");
    const ngKey = buildRegionalCacheKey("global-search", "Nigeria", "rental");
    const unresolvedKey = buildRegionalCacheKey("global-search", null, "rental");

    expect(usaKey).not.toEqual(ngKey);
    expect(usaKey).not.toEqual(unresolvedKey);
    expect(usaKey).toContain("region:usa");
    expect(ngKey).toContain("region:nigeria");

    // Verify invalidation event fires cleanly when switching / signing out
    const listener = vi.fn();
    window.addEventListener(REGION_CACHE_INVALIDATE_EVENT, listener);
    notifyRegionalCacheInvalidation("USA", "Nigeria");
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(REGION_CACHE_INVALIDATE_EVENT, listener);

    // Verify sequential USA -> Nigeria rendering never retains USA policy text
    mockPoliciesData = [
      {
        id: "pol-usa-1",
        policy_type: "terms",
        version: "2026-us-1",
        region: "USA",
        document_scope: "region_specific",
        title: "USA Exclusive Terms v1",
        content: "USA_ONLY_SECRET_CLAUSE_991",
        summary: "USA terms",
        effective_date: "2026-01-01",
        is_active: true,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "pol-ng-1",
        policy_type: "terms",
        version: "2026-ng-1",
        region: "Nigeria",
        document_scope: "region_specific",
        title: "Nigeria Exclusive Terms v1",
        content: "NIGERIA_ONLY_SECRET_CLAUSE_772",
        summary: "Nigeria terms",
        effective_date: "2026-01-01",
        is_active: true,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];

    mockRegionState = makeRegionState({ country: "USA" });
    const first = renderWithProviders(<Terms />);
    await waitFor(() => {
      expect(first.container.textContent).toContain("USA_ONLY_SECRET_CLAUSE_991");
    });
    expect(first.container.textContent).not.toContain("NIGERIA_ONLY_SECRET_CLAUSE_772");
    first.unmount();

    notifyRegionalCacheInvalidation("USA", "Nigeria");
    mockRegionState = makeRegionState({ country: "Nigeria" });
    const second = renderWithProviders(<Terms />);
    await waitFor(() => {
      expect(second.container.textContent).toContain("NIGERIA_ONLY_SECRET_CLAUSE_772");
    });
    expect(second.container.textContent).not.toContain("USA_ONLY_SECRET_CLAUSE_991");
  });

  it("Test 8: Preserves user-category regional rules in RegionSwitcher (public visitor vs locked driver vs regional support vs admin)", () => {
    // 1. Registered locked driver in USA: read-only badge, NO switcher button, NO Nigeria option
    mockRegionState = makeRegionState({
      country: "USA",
      isAuthenticated: true,
      isRegionLocked: true,
      canSwitchRegion: false,
      userRoles: ["driver"],
    });
    const driverView = renderWithProviders(<RegionSwitcher />);
    expect(screen.getByTestId("region-locked-badge")).toHaveTextContent("United States");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(driverView.container.textContent).not.toMatch(/Nigeria/i);
    driverView.unmount();

    // 2. Regional support staff locked to Nigeria: read-only badge, NO USA option
    mockRegionState = makeRegionState({
      country: "Nigeria",
      isAuthenticated: true,
      isRegionLocked: true,
      canSwitchRegion: false,
      userRoles: ["legal_support"],
    });
    const supportView = renderWithProviders(<RegionSwitcher />);
    expect(screen.getByTestId("region-locked-badge")).toHaveTextContent("Nigeria");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(supportView.container.textContent).not.toMatch(/United States|USA/i);
    supportView.unmount();

    // 3. Public visitor: retains interactive region selector
    mockRegionState = makeRegionState({
      country: "USA",
      isAuthenticated: false,
      isRegionLocked: false,
      canSwitchRegion: true,
      userRoles: [],
      authorizedRegions: BASE_REGIONS,
    });
    const visitorView = renderWithProviders(<RegionSwitcher />);
    expect(screen.queryByTestId("region-locked-badge")).not.toBeInTheDocument();
    expect(screen.getByRole("button")).toBeInTheDocument();
    visitorView.unmount();

    // 4. Platform admin: retains multi-region selector
    mockRegionState = makeRegionState({
      country: "USA",
      isAuthenticated: true,
      isRegionLocked: false,
      canSwitchRegion: true,
      userRoles: ["admin"],
      authorizedRegions: [...BASE_REGIONS, KENYA_REGION],
    });
    renderWithProviders(<RegionSwitcher />);
    expect(screen.queryByTestId("region-locked-badge")).not.toBeInTheDocument();
    expect(screen.getByRole("button")).toBeInTheDocument();
  });

  it("Test 10: Region Builder region (Kenya) works dynamically across legal pages & document filters with fail-closed behavior", async () => {
    const withKenya = [...BASE_REGIONS, KENYA_REGION];

    // 1. Dynamic document classification & filtering for Kenya
    const docs = [
      { id: "d-us", region: "USA", document_scope: "region_specific" },
      { id: "d-ng", region: "Nigeria", document_scope: "region_specific" },
      { id: "d-ke", region: "Kenya", document_scope: "region_specific" },
      { id: "d-gl", region: "global", document_scope: "global" },
      { id: "d-un", region: null, document_scope: null },
    ];

    expect(classifyDocumentRegion(docs[2], withKenya)).toEqual({
      scope: "region_specific",
      canonicalRegion: "Kenya",
    });
    expect(classifyDocumentRegion(docs[4], withKenya)).toEqual({
      scope: "unclassified",
      canonicalRegion: null,
    });
    expect(isDocumentVisibleForRegion(docs[4], "Kenya", withKenya)).toBe(false);

    const visibleForKenya = filterDocumentsForRegion(docs, "Kenya", withKenya, {
      allowGlobal: true,
    });
    expect(visibleForKenya.map((d) => d.id)).toEqual(["d-ke", "d-gl"]);

    // 2. Render legal pages for a locked Kenya user -> Kenya content only, ZERO USA/Nigeria
    mockRegionState = makeRegionState({
      country: "Kenya",
      availableRegions: withKenya,
      authorizedRegions: [KENYA_REGION],
      isAuthenticated: true,
      isRegionLocked: true,
      canSwitchRegion: false,
      userRoles: ["driver"],
    });

    const kenyaPages = [
      <Terms />,
      <Privacy />,
      <CookiePolicyPage />,
      <DataRightsPage />,
      <DriverAgreementPage />,
      <ProxyConsentTermsPage />,
    ];

    for (const el of kenyaPages) {
      cleanup();
      const { container } = renderWithProviders(el);
      await waitFor(() => {
        expect(container.textContent).toMatch(/Kenya/i);
      });
      const text = container.textContent || "";
      expect(screen.queryAllByRole("tab")).toHaveLength(0);
      expect(text).not.toMatch(/\bUnited States\b/i);
      expect(text).not.toMatch(/\bUSA\b/);
      expect(text).not.toMatch(/\bNigeria\b/i);
      expect(text).not.toMatch(/\bNDPR\b/);
      expect(text).not.toMatch(/\bCCPA\b/);
    }

    // 3. Fail-closed when user's region cannot be resolved against allow-list
    cleanup();
    mockRegionState = makeRegionState({
      country: "Atlantis",
      availableRegions: withKenya,
      authorizedRegions: [],
      isAuthenticated: true,
      isRegionLocked: true,
      canSwitchRegion: false,
    });
    renderWithProviders(<Terms />);
    expect(screen.getByTestId("regional-document-unavailable")).toBeInTheDocument();
  });
});
