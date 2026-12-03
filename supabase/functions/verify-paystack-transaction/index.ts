import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: Paystack transaction verification executes exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/verify-paystack-transaction).
serveDeprecatedFinancialEdge("verify-paystack-transaction");
