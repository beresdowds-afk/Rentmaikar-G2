import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: OPay order verification executes exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/verify-opay-order).
serveDeprecatedFinancialEdge("verify-opay-order");
