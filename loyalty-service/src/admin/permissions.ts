/**
 * Server-side role permissions for the `/v1/admin` surface (Management Console).
 *
 * ONE matrix, keyed by `METHOD route-pattern` (the Fastify route URL including
 * the /v1/admin prefix). The admin-auth preHandler consults it on EVERY request
 * after authentication, so the console UI only ever hides what the server would
 * refuse anyway.
 *
 * Phase 1 provisions only an Owner; Manager and Support are defined now so
 * Phase 2 adds people and screens without changing this mechanism.
 * DEFAULT: any route not listed is OWNER-ONLY (fail safe for new endpoints).
 */
import type { StaffRole } from "./staffAuth.js";

const ALL: readonly StaffRole[] = ["owner", "manager", "support"];
const OWNER_MANAGER: readonly StaffRole[] = ["owner", "manager"];
const OWNER: readonly StaffRole[] = ["owner"];

export const ADMIN_PERMISSIONS: Readonly<Record<string, readonly StaffRole[]>> = {
  // Identity
  "GET /v1/admin/me": ALL,
  // Read surfaces
  "GET /v1/admin/console/overview": OWNER_MANAGER,
  "GET /v1/admin/console/liabilities": OWNER_MANAGER,
  "GET /v1/admin/console/customers": ALL,
  "GET /v1/admin/console/c360": ALL,
  "GET /v1/admin/console/c360/:key": ALL,
  "GET /v1/admin/console/customers/:customerId": ALL,
  "GET /v1/admin/customers/:customerId/ledger": ALL,
  "GET /v1/admin/console/audit": OWNER_MANAGER,
  "GET /v1/admin/console/executive": OWNER_MANAGER,
  // Increment 5 — Owner-only staff management and customer erasure
  "GET /v1/admin/console/staff": OWNER,
  // Owner-only financial model (Addendum 02 §5: never exposed beyond the owner)
  "GET /v1/admin/console/finance": OWNER,
  "POST /v1/admin/console/staff": OWNER,
  "POST /v1/admin/console/staff/:id": OWNER,
  "GET /v1/admin/console/c360/:key/erasure": OWNER,
  "GET /v1/admin/console/erasure-requests": OWNER,
  "POST /v1/admin/console/c360/:key/erasure": OWNER,
  "GET /v1/admin/analytics": OWNER_MANAGER,
  "GET /v1/admin/fraud-review": OWNER_MANAGER,
  "GET /v1/admin/benefit-requests": ALL,
  // Actions (Phase 2 screens; enforced now)
  "POST /v1/admin/benefit-requests/:id/transition": ALL,
  "POST /v1/admin/adjustments": OWNER_MANAGER,
  "POST /v1/admin/credits": OWNER_MANAGER,
  "POST /v1/admin/v4/orders/:orderId/delivered": OWNER_MANAGER,
  // Shared bottle pool: managers may view, count and adjust; the owner sets it up, resolves quarantine and edits rules.
  "GET /v1/admin/console/inventory": OWNER_MANAGER,
  "POST /v1/admin/console/inventory/adjust": OWNER_MANAGER,
  "POST /v1/admin/console/inventory/run": OWNER_MANAGER,
  "POST /v1/admin/console/inventory/seed": OWNER,
  "POST /v1/admin/console/inventory/quarantine": OWNER,
  "POST /v1/admin/console/inventory/rules": OWNER,
  // Operations — owner only
  "POST /v1/admin/operations/reconciliation": OWNER,
  "POST /v1/admin/operations/migration": OWNER,
  "POST /v1/admin/operations/rewards-markdown": OWNER,
};

/** True when `role` may call `method routeUrl`. Unlisted routes are owner-only. */
export function isPermitted(role: StaffRole, method: string, routeUrl: string): boolean {
  const allowed = ADMIN_PERMISSIONS[`${method.toUpperCase()} ${routeUrl}`] ?? OWNER;
  return allowed.includes(role);
}
