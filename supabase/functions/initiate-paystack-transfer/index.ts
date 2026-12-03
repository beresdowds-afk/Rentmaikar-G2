import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: Paystack owner transfers execute exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/initiate-paystack-transfer).
serveDeprecatedFinancialEdge("initiate-paystack-transfer");
