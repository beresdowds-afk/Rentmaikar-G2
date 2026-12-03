import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: Paystack transfer recipient creation executes exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/create-paystack-recipient).
serveDeprecatedFinancialEdge("create-paystack-recipient");
