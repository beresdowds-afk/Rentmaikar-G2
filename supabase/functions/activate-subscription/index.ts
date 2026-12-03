import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: Subscription activation executes exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/activate-subscription).
serveDeprecatedFinancialEdge("activate-subscription");
