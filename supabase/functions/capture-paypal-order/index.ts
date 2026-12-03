import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: PayPal order capture executes exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/capture-paypal-order).
serveDeprecatedFinancialEdge("capture-paypal-order");
