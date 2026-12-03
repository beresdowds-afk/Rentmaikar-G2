import { serveDeprecatedFinancialEdge } from "../_shared/deprecated-financial-edge.ts";

// Decommissioned: PayPal owner payouts execute exclusively on Cloud Run
// (`rentmaikar-backend` -> /api/functions/initiate-paypal-payout).
serveDeprecatedFinancialEdge("initiate-paypal-payout");
