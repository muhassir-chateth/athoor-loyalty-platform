# Management Suite — production release pack (PREPARED, NOT EXECUTED)

Production launch is prohibited until the owner approves each gated step. Production V4, the customer portal, birthday automation and commercial rules stay unchanged: keep production's existing PRIVILEGE_RULE_VERSION / V4 flags exactly as they are.

**Release candidate:** platform `console/phase1` **7013f56** (gate pack: prepared/production-gates/README.md) (merge into a release branch from production `main` 0233ea4; resolve and review the diff; full regression on a clean test DB — `athoor-suite-tools/setup-test-env.sh`).

## Gate 0 — owner approvals required before touching production
Production backup access · production migrations · production Shopify app version · production Render variables · enabling the console · enabling operations · final launch.

## Gate 1 — backup and restore (owner present)
1. Supabase dashboard (production project vbcrlyhaqhclmdfvntqp): confirm PITR/daily backups; create an on-demand backup.
2. `node rehearsal-export.mjs` through the **read-only** production link (`~/AI-Projects/prod1-readonly-link`) with a NEW key in `~/.athoor-secrets`; record the manifest checksums.
3. Restore into an isolated local database (`rehearsal-load.mjs`, refuses remote targets); compare control checksums (ledger count/sum/md5, audit md5, customers).

## Gate 2 — migration rehearsal on the restored copy
Apply in order, then run regression + integration tests against the copy, rehearse `down` (guards expected) and re-`up`, record timings:
`1788000000000_staff-members` → `1789000000000_audit-staff-change` → `1789200000000_operation-keys-erasure-sync` → `1789300000000_test-data-registry` (plus any production gaps found by diffing pgmigrations).
Apply to production with the guarded method used on staging (project-ref check, single transaction, pgmigrations row), during an approved window.

## Gate 3 — Shopify production app (Athoor Loyalty Service, 408159223809)
Add scopes `read_returns`, `write_customer_data_erasure` (and `read_all_orders` once Shopify Support resolves it). Add compliance subscription (customers/data_request, customers/redact, shop/redact → production `/webhooks/shopify`). Release the version; approve the grant in the production admin (owner).

## Gate 4 — Supabase production authentication (owner)
Disable sign-ups; Site/Redirect URL = production `/console`; invite the Owner; enrol TOTP; insert the Owner staff row (guarded script).

## Gate 5 — production Render variables (owner sets secrets)
| Variable | Value | Notes |
|---|---|---|
| STAFF_CONSOLE_ENABLED | `false` initially | console stays dark until Gate 7 |
| STAFF_OPERATIONS_ENABLED | `false` | read-only until Gate 8 |
| STAFF_AUTH_SUPABASE_URL | `https://vbcrlyhaqhclmdfvntqp.supabase.co` | production project |
| STAFF_AUTH_SUPABASE_ANON_KEY | production publishable key | owner enters |
| SHOPIFY_WEBHOOK_HMAC_SOURCE | `client_secret` (or set SHOPIFY_WEBHOOK_SECRET) | production app secret, never staging |
| COMPLIANCE_AUTO_REDACT | `true` | after Gate 3 subscription |
| ADMIN_AUTH_SECRET | new random value | must differ from staging |
Verify by name-only comparison that no staging value is reused (hash comparison of secrets offline by the owner).

## Gate 6 — deploy dark
Deploy the release with the console disabled. Run `PROD_URL=… node prod-readonly-smoke.mjs` (GET-only): health 200, console 404, admin 401/404, forged webhook 401. Confirm customer portal, V4 and birthday automation unchanged.

## Gate 7 — enable read-only console (owner approval)
STAFF_CONSOLE_ENABLED=true, operations still false. Owner signs in with MFA; read-only review of every screen; cross-check figures with Shopify admin. Security: staging token → production 401 (`token-isolation-test.mjs` pattern), aal1 → 401, role matrix with temporary production test accounts (created and revoked).

## Gate 8 — enable operations (final owner approval)
STAFF_OPERATIONS_ENABLED=true. One audited £0-impact test on the owner's own member (+1 then −1 with idempotency keys). Final launch sign-off.

## Rollback (verified on staging rehearsal)
1. Immediate: STAFF_OPERATIONS_ENABLED=false, then STAFF_CONSOLE_ENABLED=false (console disappears; customer flows unaffected).
2. Code: Render → Deploys → redeploy the previous production commit.
3. Schema (only if required): `down` in reverse order 1789300000000 → 1789200000000 → 1789000000000 → 1788000000000. Guards refuse when they would lose records (erasure requests with new statuses; staff_change audit rows) — in that case keep the schema (it is additive and unused when the console is off).
4. Restore from the Gate 1 backup only for data corruption (Supabase PITR preferred).


## ORDERED GATES (authoritative order, 2026-12-13)
1. **Gate 1 — backup integrity + isolated restore: DONE (PASS)** — see RESTORE-REHEARSAL-RUNBOOK.md.
2. **Gate 2 — migration rehearsal: DONE (PASS, 2026-12-13)** — RESTORE-REHEARSAL-RUNBOOK.md. Was: apply 1787000000000 (V4, additive), 1788000000000, 1789000000000, 1789200000000, 1789300000000; run regression; rehearse `down` guards; re-`up`; record timings.
3. **Gate 3 — DONE 2026-12-13** (version athoor-loyalty-service-6, owner accepted the permissions). Was: Shopify production app version (scopes read_returns, write_customer_data_erasure; compliance subscriptions) + owner grant approval.
4. **Gate 4 (4a settings, 4b Owner account, 4c Owner row) — DONE 2026-12-13**; MFA is enrolled at the first console sign-in (Gate 7). Was: Supabase production auth (sign-ups off, redirect URL, Owner invite + TOTP, Owner staff row).
5. **Gate 5 — DONE 2026-12-13 23:48 UTC (28 migrations; backup run 49180851780 first; independently verified)**. Was: apply the migrations to production (guarded, single transaction each, BEFORE any code deploy — production `main` auto-deploys and the new code expects the additive columns).
6. **Gate 6 — set production variables (console OFF, operations OFF, legacy rules), then merge `console/phase1` (contains V4) into `main`** → auto-deploy dark; run prod-readonly-smoke.mjs; confirm portal, legacy loyalty and birthday (disabled) unchanged.
7. **Gate 7 — enable read-only console** (owner MFA sign-in, read-only review, token-isolation and role tests).
8. **Gate 8 — final authorisation: enable staff operations** (STAFF_OPERATIONS_ENABLED=true) + one £0-impact audited test.
9. **Gate 9 — final authorisation: activate V4** (after D-6, D-11 and the live GBP test purchase) — sequence in V4-ACTIVATION-DECISIONS.md.
Rollback at every gate: flags off → redeploy previous commit → migration `down` only where guards allow; Gate 1 backup verified for restore.

## Separation of Management Suite and V4 (verified 2026-12-13)
STAFF_CONSOLE_ENABLED, STAFF_OPERATIONS_ENABLED, PRIVILEGE_RULE_VERSION and BIRTHDAY_REWARD_ENABLED are independent. No admin module reads the rule version, no privilege module reads the console flags, and birthday automation needs V4 active **and** its own flag. All 16 combinations of the four flags are pinned by `src/privilege/suiteV4Separation.test.ts` (8 combinations in 7c3b1d6; extended to 16 in the next commit). Gates 6–8 therefore run with `PRIVILEGE_RULE_VERSION=legacy`; Gate 9 (V4) is a separate variable change plus `freeze-legacy-expiry.sql` (rehearsed in Gate 2).

## Backup role (verified 2026-12-13)
`athoor_backup` (login, NOBYPASSRLS, conn limit 2, SELECT policies on 38 RLS tables) runs every production backup: 6 scheduled and 7 manual runs succeeded since 10 Dec, each recorded in backup_runs; latest 13 Dec 16:43 UTC (33,752 bytes, encrypted). `athoor_backup_ro` is NOLOGIN, 0 sessions, owns nothing, in 0 policies.
Retirement script `prepared/production-backup/05-retire-athoor_backup_ro.sql`, **fixed 13 Dec**: it now also revokes the database-level CONNECT grant (`athoor_backup_ro=c/postgres`). The old version would have failed at DROP ROLE ("privileges for database"), which was reproduced on the isolated restore. The fixed script was rehearsed there (ROLLBACK, then COMMIT) with data unchanged. NOT run on production. Prerequisites: owner confirms the production age private key is stored offline (password manager plus one offline copy), then approves.

## Zero additional cost (owner policy, 2026-12-13)
No new paid subscription, service or usage charge without separate owner approval.
| Need | Service used | Cost |
|---|---|---|
| 6 transactional emails (order, shipping, update, cancellation, refund, account welcome) incl. membership panel | Shopify notification templates (already included in the Shopify plan) | £0 extra |
| Points, tiers, rewards, delivery privilege, birthday codes | existing loyalty service (Render) + Supabase | £0 extra |
| Customer dashboard / portal / rewards page | existing Shopify theme and customer accounts | £0 extra |
| Staff console | existing service + Supabase Auth TOTP (SMS MFA rejected: paid) | £0 extra |
| Backups / monitoring | existing GitHub Actions workflows | £0 extra |
**Klaviyo is excluded from the plan.** It is a pre-existing app on the store (marketing email/SMS and its pixel, listed in the privacy-policy addendum). Nothing in the Management Suite, V4 or the six templates depends on it. Do not log in, sync, import, enable flows or change billing; do not uninstall it either (its pixel and any existing lists/flows are the owner's to review).
Birthday code issuance sends no email. A birthday email or other marketing sends remain out of scope until the owner approves a channel; the zero-cost candidates are Shopify's own email tools within their included allowance (verify the allowance on the owner's plan first).

## Gate 6 (corrected 2026-12-13 late): NO Render variable changes are needed
The release loads and boots with exactly today's 15 production variables; the defaults are console OFF, staff operations OFF, legacy rules, V4 inactive, birthday OFF, auto-redact OFF. Variables are only needed at Gate 7: STAFF_CONSOLE_ENABLED=true, STAFF_AUTH_SUPABASE_URL=https://vbcrlyhaqhclmdfvntqp.supabase.co, STAFF_AUTH_SUPABASE_ANON_KEY=<publishable key>.
