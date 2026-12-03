import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: Paystack transaction creation executes exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/create-paystack-transaction).
serveDeprecatedFinancialEdge("create-paystack-transaction");
