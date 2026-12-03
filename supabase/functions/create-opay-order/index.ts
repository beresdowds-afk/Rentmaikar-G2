import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: OPay order creation executes exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/create-opay-order).
serveDeprecatedFinancialEdge("create-opay-order");
