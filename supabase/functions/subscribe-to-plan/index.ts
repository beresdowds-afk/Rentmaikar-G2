import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: Subscription checkout initiation executes exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/subscribe-to-plan).
serveDeprecatedFinancialEdge("subscribe-to-plan");
