import React from "react";
import Header from "@/components/layout/Header";
import Footer from "@/components/layout/Footer";
import { FileText, AlertCircle } from "lucide-react";
import { Link } from "react-router-dom";
import { useRegion } from "@/contexts/RegionContext";
import {
  getRegionDisplayLabel,
  normalizeRegionAgainstAllowList,
} from "@/lib/regional-document-isolation";

export const DriverAgreementPage: React.FC = () => {
  const { country, availableRegions } = useRegion();
  const resolvedRegion = normalizeRegionAgainstAllowList(country, availableRegions);
  const regionLabel = getRegionDisplayLabel(resolvedRegion, availableRegions);
  const LEGAL_VERSION = "2026-10-01-v2";

  const operatingZoneText =
    resolvedRegion === "USA"
      ? "Washington DC, Maryland, and Virginia authorized operating zones"
      : resolvedRegion === "Nigeria"
        ? "designated Nigerian operating zones"
        : `designated ${regionLabel} operating zones`;

  const ridesharePartnerText =
    resolvedRegion === "USA"
      ? "Uber, Lyft, or approved U.S. rideshare partners"
      : resolvedRegion === "Nigeria"
        ? "Uber, Bolt, inDrive, or approved Nigerian rideshare partners"
        : `approved rideshare partners operating in ${regionLabel}`;

  return (
    <div className="min-h-screen bg-background text-foreground flex flex-col">
      <Header />
      <main className="flex-1 max-w-4xl mx-auto px-4 py-12 w-full space-y-8">
        <div className="border-b border-border/80 pb-6 space-y-2">
          <div className="flex items-center gap-2 text-primary font-mono text-xs uppercase tracking-wider">
            <FileText className="h-4 w-4" /> Operational Legal Document
          </div>
          <h1 className="text-3xl font-extrabold tracking-tight">Master Driver Rental &amp; Operations Agreement</h1>
          <p className="text-sm text-muted-foreground font-mono">
            Document Version: <span className="font-bold text-foreground">{LEGAL_VERSION}</span> • Effective: October 1, 2026
            {regionLabel ? ` • Region: ${regionLabel}` : ""}
          </p>
        </div>

        {!resolvedRegion ? (
          <div
            data-testid="regional-document-unavailable"
            className="rounded-lg border border-border bg-muted/40 p-6 flex items-start gap-3"
          >
            <AlertCircle className="h-5 w-5 text-muted-foreground mt-0.5 shrink-0" />
            <p className="text-sm text-muted-foreground">
              Your operating region could not be verified. Regional driver agreement terms are unavailable until your region is resolved.
            </p>
          </div>
        ) : (
          <div className="prose dark:prose-invert max-w-none space-y-6 text-sm leading-relaxed text-muted-foreground">
            <section className="space-y-3">
              <h2 className="text-lg font-bold text-foreground">1. Driver Eligibility, Screening &amp; Background Verification</h2>
              <p>
                To maintain an active driver account on the Rentmaikar platform in {regionLabel}, drivers must satisfy and continuously maintain:
              </p>
              <ul className="list-disc pl-5 space-y-1">
                <li>Comprehensive identity and background screening compliant with {regionLabel} standards.</li>
                <li>Driving record screening verifying an active, non-suspended driver's license valid in {regionLabel}.</li>
                <li>Verified active rideshare platform accreditation ({ridesharePartnerText}).</li>
                <li>Completion and verified passing status across all mandatory Rentmaikar Driver Training Academy modules, refreshed semiannually.</li>
                <li>Satisfactory confidential referee attestations prior to vehicle key assignment.</li>
              </ul>
            </section>

            <section className="space-y-3">
              <h2 className="text-lg font-bold text-foreground">2. Vehicle Custody, IoT Telemetry &amp; Geo-Boundary Covenants</h2>
              <p>
                Vehicles leased through Rentmaikar are equipped with cellular IoT telemetry units monitoring vehicle health, mileage, operating state, and tamper events. The driver covenants:
              </p>
              <ul className="list-disc pl-5 space-y-1">
                <li>To operate the vehicle strictly within authorized operational jurisdictions ({operatingZoneText}).</li>
                <li>Never to tamper with, disconnect, block, or subvert the onboard GPS/telemetry hardware.</li>
                <li>To immediately report any critical fault code, warning light, or mechanical failure via the Mobile Call-In portal.</li>
              </ul>
            </section>

            <section className="space-y-3">
              <h2 className="text-lg font-bold text-foreground">3. Payment, Security Deposit &amp; Proxy Billing Authorizations</h2>
              <p>
                Rental disbursements, periodic lease fees, and toll reconciliations must be satisfied via active automated payment methods approved for {regionLabel}. Where a third-party guarantor or sponsor authorizes charges, proxy consent must be executed with digital signature and verified identity under the Rentmaikar Proxy Consent Framework.
              </p>
            </section>

            <section className="space-y-3">
              <h2 className="text-lg font-bold text-foreground">4. Mandatory Incident &amp; Accident Reporting Protocol</h2>
              <p>
                In any accident, collision, vandalism, or theft incident:
              </p>
              <ul className="list-disc pl-5 space-y-1">
                <li>The driver must submit photographic proof through the Incident Reporting module within sixty (60) minutes of occurrence.</li>
                <li>All photographic evidence is stored securely in private encrypted vaults with cryptographic SHA-256 validation.</li>
                <li>In personal safety emergencies, drivers must utilize the authenticated One-Tap Emergency SOS Trigger or call emergency dispatch directly.</li>
              </ul>
            </section>
          </div>
        )}

        <div className="pt-6 border-t border-border flex flex-wrap gap-4 text-xs font-medium">
          <Link to="/terms" className="text-primary hover:underline">Terms of Service</Link>
          <Link to="/privacy" className="text-primary hover:underline">Privacy Policy</Link>
          <Link to="/legal/proxy-consent" className="text-primary hover:underline">Proxy Consent Framework</Link>
          <Link to="/legal/data-rights" className="text-primary hover:underline">Data Rights</Link>
          <Link to="/legal/cookies" className="text-primary hover:underline">Cookie Policy</Link>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default DriverAgreementPage;
