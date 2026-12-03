import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: PayPal order creation executes exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/create-paypal-order).
serveDeprecatedFinancialEdge("create-paypal-order");
