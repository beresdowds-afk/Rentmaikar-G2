import React from "react";
import Header from "@/components/layout/Header";
import Footer from "@/components/layout/Footer";
import { UserCheck, AlertCircle } from "lucide-react";
import { Link } from "react-router-dom";
import { useRegion } from "@/contexts/RegionContext";
import {
  getRegionDisplayLabel,
  normalizeRegionAgainstAllowList,
} from "@/lib/regional-document-isolation";

export const DataRightsPage: React.FC = () => {
  const { country, availableRegions } = useRegion();
  const resolvedRegion = normalizeRegionAgainstAllowList(country, availableRegions);
  const regionLabel = getRegionDisplayLabel(resolvedRegion, availableRegions);
  const LEGAL_VERSION = "2026-10-01-v2";

  const regulatoryBadge =
    resolvedRegion === "USA"
      ? "CCPA / CPRA & VCDPA Compliant"
      : resolvedRegion === "Nigeria"
        ? "NDPR & Nigeria Data Protection Act 2023 Compliant"
        : regionLabel
          ? `${regionLabel} Data Protection Compliant`
          : "";

  const jurisdictionIntro =
    resolvedRegion === "USA"
      ? "When accessing Rentmaikar in the United States (under applicable U.S. federal and state privacy laws including CCPA/CPRA and Virginia VCDPA), registered drivers, owners, and guarantors possess the statutory rights to:"
      : resolvedRegion === "Nigeria"
        ? "When accessing Rentmaikar in Nigeria (under the Nigeria Data Protection Regulation (NDPR) and Nigeria Data Protection Act 2023), registered drivers, owners, and guarantors possess the statutory rights to:"
        : `When accessing Rentmaikar in ${regionLabel} (under applicable ${regionLabel} data protection regulations), registered drivers, owners, and guarantors possess the statutory rights to:`;

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <Header />
      <main className="flex-1 max-w-4xl mx-auto px-4 py-12 w-full space-y-8">
        <div className="border-b border-border/80 pb-6 space-y-2">
          <div className="flex items-center gap-2 text-primary font-mono text-xs uppercase tracking-wider">
            <UserCheck className="h-4 w-4" /> Regional Privacy &amp; Data Rights
          </div>
          <h1 className="text-3xl font-extrabold tracking-tight">Data Subject Rights &amp; Regulatory Disclosures</h1>
          <p className="text-sm text-muted-foreground font-mono">
            Document Version: <span className="font-bold text-foreground">{LEGAL_VERSION}</span>
            {regulatoryBadge ? ` • ${regulatoryBadge}` : ""}
          </p>
        </div>

        {!resolvedRegion ? (
          <div
            data-testid="regional-document-unavailable"
            className="rounded-lg border border-border bg-muted/40 p-6 flex items-start gap-3"
          >
            <AlertCircle className="h-5 w-5 text-muted-foreground mt-0.5 shrink-0" />
            <p className="text-sm text-muted-foreground">
              Your operating region could not be verified. Regional data-rights disclosures are unavailable until your region is resolved.
            </p>
          </div>
        ) : (
          <div className="prose dark:prose-invert max-w-none space-y-6 text-sm leading-relaxed text-muted-foreground">
            <section className="space-y-3">
              <h2 className="text-lg font-bold text-foreground">1. Your Data Rights in {regionLabel}</h2>
              <p>{jurisdictionIntro}</p>
              <ul className="list-disc pl-5 space-y-1">
                <li>Request access to all telemetry, identity records, and financial transaction histories.</li>
                <li>Request correction of inaccurate personal data.</li>
                <li>Request erasure of personal records, subject to regulatory financial auditing and insurance statute of limitations (typically 7 years).</li>
                <li>Opt-out of any third-party marketing or cross-context behavioral advertising.</li>
              </ul>
            </section>

            <section className="space-y-3">
              <h2 className="text-lg font-bold text-foreground">2. Exercising Your Rights</h2>
              <p>
                To initiate a formal Data Subject Access Request (DSAR) or request account record purge for {regionLabel}, email <a href="mailto:privacy@rentmaikar.com" className="text-primary font-mono">privacy@rentmaikar.com</a> or open an authenticated support ticket under the "Legal &amp; Privacy" queue.
              </p>
            </section>
          </div>
        )}

        <div className="pt-6 border-t border-border flex flex-wrap gap-4 text-xs font-medium">
          <Link to="/terms" className="text-primary hover:underline">Terms of Service</Link>
          <Link to="/privacy" className="text-primary hover:underline">Privacy Policy</Link>
          <Link to="/legal/driver-agreement" className="text-primary hover:underline">Driver Agreement</Link>
          <Link to="/legal/proxy-consent" className="text-primary hover:underline">Proxy Consent</Link>
          <Link to="/legal/cookies" className="text-primary hover:underline">Cookie Policy</Link>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default DataRightsPage;
