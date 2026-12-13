# Release approval package (2026-12-13) — every consequential operation, in order
Executed in production so far: **nothing** (read-only checks only). Gates 1–2 passed on isolated copies.
Artefacts: `loyalty-service/` (console/phase1), `release/email-kit`, `release/v4-theme-activation`, `release/notifications/birthday`, `docs/ops/prepared/production-gates/*` (restored-source).

| Step | Operation (who) | Impact | Verification | Rollback |
|---|---|---|---|---|
| A | Owner confirms production age key stored offline | — | owner confirmation | — |
| B | Retire `athoor_backup_ro` (Kiro, SQL editor script 05, fixed + rehearsed) | removes an unused BYPASSRLS role | script self-verifies before COMMIT; next nightly backup succeeds | recreate from 01-script history (not needed) |
| C | End BLACKFRIDAY26 and GXZ0FD4J8SP2 now (Kiro, admin: set end date) | both 0 uses; no theme/email/order reference; Klaviyo campaigns not checked (out of scope) | codes show Expired | remove the end date |
| D | Archive The Collection (+ optional redirect to The House Collection) | unpublished, no channels, links, discounts, stock or reviews | House Collection unchanged | status back to Draft |
| E | Publish the 6 email templates (Kiro via admin session, read-back verified; or owner paste) | new design; panel follows programme; £6.75 / £43.25 wording | read-back = kit; Shopify preview | `email-publish.mjs --revert` |
| 3 | Gate 3: app version (scopes read_returns, write_customer_data_erasure; compliance webhooks; network declaration) → owner clicks Update | app permissions | admin shows new scopes | release version 5 |
| 4 | Gate 4: Supabase auth (sign-ups off, URLs, password 12) → owner invite + accept | staff sign-in only | dry-run shows target | PATCH back |
| 5 | Gate 5: migrations (owner pastes pooler URL; script backs up first) | additive; data identical | script: 28 migrations, identical baseline | `down 5` (guarded) |
| 4c | Owner staff row (guarded SQL) | one Owner row + audit | script output | delete row |
| 6 | Gate 6: Render vars (console off, operations off, legacy rules) + fast-forward `main` → deploy | code live, dark; **fixes points metafields** | health commit; smoke; metafield-sync-check: 6 → 0 out of sync after the 03:00 run (or an approved on-demand reconciliation) | redeploy 0233ea4 (metafields stale again; ledger untouched) |
| L | Live test purchase A £46.24 + B £40.00 and refunds (owner pays/refunds) | real orders | LIVE-PURCHASE-VERIFICATION.md | refunds |
| 7 | Gate 7: console read-only (owner MFA sign-in) | staff can view | role matrix, token isolation | flag off |
| 8 | Gate 8: staff operations | staff can adjust/erase | £0 audited test | flag off |
| 9 | Gate 9: V4 (not before 12 Jan; after commercial sign-off) | rules switch; freeze legacy expiry; theme upload; birthday stays off | runbook in V4-ACTIVATION-DECISIONS.md; rewards page + portal + emails show V4 | env legacy + theme `live-before/`; expiry reversal |
| 10 | Birthday: BIRTHDAY_REWARD_ENABLED=true + Flow workflow + Messaging email (marketing send) | one code and at most one email per subscribed member per year | staging run first | flag off; disable workflow |

## Points synchronisation defect (production, pre-existing)
Cause: production metafield definitions `loyalty.points_balance` / `lifetime_points` are `number_decimal` (created by the previous app); the service wrote `number_integer`; Shopify rejects with INVALID_TYPE (reproduced on staging; classified `user_error`: 29 in 24 h). Fix: `7013f56` (writes follow the store's definition; tested + proven against Shopify). Affected (read-only check `metafield-sync-check.mjs`, masked): …0579 shows 91.24 / holds 188; …8707 126.5 / 226; …7187 95 / 195; …4995 83.75 / 84; …4627 55.99 / 50; …5955 no value / 0. Ledger correct in every case; no point is changed by the fix. Repair happens through the existing reconciliation (rewrites display values from the ledger). Note: a second writer (likely Shopify Flow or the previous set-up) still sets 50 at sign-up; harmless.

## GO / NO-GO (evidence)
- **GO** for steps A–E, 3–8 when approved: rehearsed, tested (4,609 tests), reversible.
- **NO-GO for Gate 9 (V4) until**: live test purchase passes; owner approves the V4 storefront and portal design; actual costs entered in Finance; Gate 6 has run ≥1 day with metafields in sync; owner commercial sign-off and date.
- **Not built (needs approval to send)**: lifecycle marketing emails other than birthday; recovery 10% offers.

## Executed in production on 2026-12-13 (owner-authorised)
| Step | Result | Evidence | Rollback |
|---|---|---|---|
| E · 6 email templates | published, read-back identical to the kit, Shopify preview: 0 Liquid errors, no stale offer text, largest 74.9 KB | backup `docs/ops/evidence/release/live-email-backup-20261213T2028Z/` (restored-source) | `node email-publish.mjs --revert 1 2 3 4 5 6` |
| D · The Collection | ARCHIVED (not deleted); no orders, drafts, channels, collections, discounts, stock or reviews; The House Collection unchanged (active, £109.99, 11) | Admin API read-back | set status DRAFT/ACTIVE |
| C · BLACKFRIDAY26, GXZ0FD4J8SP2 | Expired (end date 13 Dec); both 0 uses ever; no theme, email or order reference; WELCOME675 and ATHOOR15 unchanged | admin discount pages | remove end date |
| Points display hotfix | PR #70 (main + 7013f56 only), 4,407 tests; **awaiting owner merge** (production auto-deploys on merge) | github.com/muhassir-chateth/athoor-loyalty-platform/pull/70 | revert PR |

## Finance inputs (owner provides; Render → FINANCE_MODEL_CONFIG, JSON)
```json
{ "landedCostGBP": { "identity": 25, "oldMoney": 20, "gissah": 20 },
  "packagingPerBottleGBP": 2, "packagingStressPerBottleGBP": 3, "postagePerOrderGBP": 2.5,
  "paymentFeePct": 0.02, "paymentFeeFixedGBP": 0.25, "vatRate": 0.2,
  "deliveryChargeGBP": 2.99, "freeDeliveryFromGBP": 60,
  "monthlyOverheadGBP": { "shopify": 25, "vatAccounting": 15 },
  "redemptionRate": 1, "warnBelowContributionGBP": 5 }
```
Landed cost = per 50 ml bottle, ex-VAT (recoverable import VAT excluded): purchase price + freight + duty + clearance.

## Update 2026-12-13 21:20 UTC — points-display hotfix deployed
- PR #70 merged by the owner at 20:56 UTC → `main` 1c8297c (tree identical to the reviewed hotfix; 3 files).
- Production Render auto-deploy is **Off** (setting: autoDeployTrigger Off). Kiro triggered "Deploy latest commit" for 1c8297c only (no setting changed); live at ~21:12 UTC.
- After deploy: health ok, `metafieldCache.failuresSinceBoot` 0, no overdue jobs, backup fresh; smoke: console 404, admin 404, forged webhook 401; ledger unchanged (33 / 1,793; customers 29; migrations 23).
- Repair timing: recurring jobs run when 24 h have passed since the last run (due-work scheduler), not at 03:00. `reconcileCaches` last ran 13 Dec 15:59 UTC → due from ~16:00 UTC 14 Dec. A read-only check runs on the Mac at 16:45 and 18:30 UTC → `athoor-suite-tools/post-reconcile-20261213.log`.
- Release branch merged with main (ca2002e): Gate 6 is a fast-forward.

## Gate 6 mechanics (corrected)
Pushing to `main` is blocked for Kiro by design. Gate 6 = owner merges a PR `console/phase1 → main` (after Gate 5), then Kiro runs "Deploy latest commit" for exactly that commit, then the smoke and sync checks. Because auto-deploy is off, a merge alone never deploys, so the migrations-before-code order is safe.

## Update 2026-12-13 22:50 UTC — Gates 3, 4a, 4b
- **Gate 3 closed:** `athoor-loyalty-service-6` active; permissions accepted by the owner (Shopify app history); compliance webhooks → production `/webhooks/shopify`; health ok, 0 display-write failures.
- **Gate 4a applied (4 settings):** sign-ups off; Site URL and redirect allow-list = production console; minimum password 12. Evidence: `evidence/release/gate4-before-2026-12-13.json` / `gate4-after-…`.
- **Gate 4b closed:** one auth user `d22f623d-b261-4bbb-9531-81ea47d21af1`: email provider, confirmed 22:37:34, password set, not banned, 0 MFA factors, 1 session. No second account or invite created. MFA enrolment happens at the first console sign-in (Gate 7).
- **Gate 4c script:** now bound to that user id (no email in SQL); refuses unless exactly one auth user exists, it is confirmed and not banned, no staff row exists and `staff_members` exists. Rehearsed: 5 cases.
- **Gate 5 pre-checks passed (read-only):** migrations directory identical to the Gate 2 rehearsed set (0 differences); production `pgmigrations` = the expected 23 (identical order); pooler certificate verifies against the pinned Supabase root CA (`aws-0-eu-west-2.pooler.supabase.com`, ports 5432 and 6543); backup workflow 440205587 active; GitHub CLI authenticated; Postgres 17 client present.

## Gate 5 + 4c — approved by owner 2026-12-13; script hardened and rehearsed (not yet run on production)
Script: `prepared/production-gates/gate5-production-migrations.sh --apply` (owner runs it in a local terminal and pastes the Session-pooler string into a hidden prompt).
Changes after review: credentials only in process environment variables (no argv, no files), output redacted; backup run is awaited, downloaded, decrypted (age), gzip-checked, restored into the isolated Postgres 17 and compared with production (ledger, balances, lots, customers, rewards, rules) BEFORE any change; verification SQL (`gate5-verify.sql`): 28 migrations, RLS on six new tables, no anon/authenticated grants, backup-role read policies, no V4 lots, constraints, erasure trigger; after the Owner row: 12 role-and-table refusals (anon and authenticated × 6 tables), exactly one audit record, customer data identical.
Rehearsals on the restored production copy: full run PASS; forced failure (migration 2) → whole transaction rolled back (23 migrations, no new tables/columns) and the script stops with "no rollback needed; do NOT run any down command". Found and fixed: the old failure message could have suggested `down 5` when nothing had applied.
TLS: pooler certificate verifies against the pinned CA (negative control without it is refused).

## Gate 5 script — shell compatibility fix (2026-12-13 late)
Defect: the first version used zsh-only syntax (`${0:A:h}`, `read -s "U?>"`, `${pipestatus[1]}`); run with `bash` it stopped at line 13 ("A: unbound variable") before touching anything. Rewritten for macOS Bash 3.2.57 (also POSIX sh and zsh): no process substitution, no brace expansion, no heredoc inside `$( )`, no shell-specific arrays.
Found by rehearsal and fixed: (1) the backup restore stopped at the first harmless message because of stop-on-error; now only the production comparison decides pass/fail.
Evidence (restored production copy, real saved 13 Dec encrypted backup served through a stand-in `gh`): full run under /bin/bash 3.2, zsh and /bin/sh: backup decrypt + restore + exact match, 28 migrations, 10 structural checks, Owner row, 12/12 API-role refusals, one audit row. Forced failures: older backup → STOP before migrating (23 migrations, no new tables); failing migration → full rollback, "do NOT run any down command". Six bad inputs (not postgres://, wrong project, port 6543, ?options, wrong host, wrong user) → refused before any connection. Credential handling: 0 occurrences of a test password in the process list (sampled throughout three runs), output, temp files or shell history; temp directory removed on exit.

## Gate 5 check-only: "STOP: cannot connect" — diagnosis and fix (2026-12-13 late)
Finding: no production `postgres` password exists on the owner's Mac. `prod-backup-db-password` is the restricted `athoor_backup` role (cannot migrate); the Supabase CLI read-only link stores no password (it signs in through a temporary role issued via the owner's Supabase login); no `.pgpass`, no env vars, no keychain entry holds one. The owner therefore supplies it from their own source (the live service's `DATABASE_URL` in Render, view only, or a known password). Do NOT reset the Supabase database password: the live service uses it.
Cause class (the old script hid the reason): a pasted URL whose password contains `@ : / # ? %` is mis-parsed unless percent-encoded; confirmed with real drivers on a scram-protected throwaway database (28-char password with all of those): psql/pg accept the encoded form, `pg` throws on the raw form.
Fix: (1) the prompt takes ONLY the password (any pasted URL contributes only its password; host, port and options are ignored; fixed Session-pooler details); the script percent-encodes internally. (2) A failed sign-in now prints the redacted server message and a plain hint (password rejected / wrong user / network / TLS / pooler full). (3) Refuses the Supabase placeholder text, wrong-role passwords (must be `postgres`), and URLs for another user. (4) Prints only the number of characters received.
Evidence: scenarios A–E on the throwaway cluster all correct; full `--apply` run through the encoded URL with the awkward password: 28 migrations, 10 structural checks, Owner row, 12/12 API-role refusals, 0 occurrences of the password in any output.

## Gate 5 `--apply` stop at "restored backup does not match production" — root causes and fixes (2026-12-13 23:3x UTC)
Facts: run 49178588936 (manual, created 23:25:13, success 23:25:56, artefact loyalty-20261213T232539Z) was the new backup; ChatGPT's "in progress, no artefact" observation was seconds earlier. Nothing in production changed (23 migrations, ledger 33/1,793).
Root cause 1 — run-selection race: the script took PREV = latest run of ANY event (a scheduled run), then polled the latest `workflow_dispatch` run. If GitHub had not yet listed the new run after 5 s, the poll returned last night's manual run 49000180350 (12 Dec 16:52), which differs from PREV, so it was accepted: `gh run watch` returned instantly and the OLD artefact was restored. That backup has 28 customers; production has 29 (the member who joined 12 Dec 17:17). Proven by restoring both: against live production the old backup differs on exactly one line (`customers`); the new backup matches on all 15.
Root cause 2 — time-zone-dependent fingerprint (affects even a correct backup): the `lots` fingerprint hashes expiry timestamps as text; the Mac's Postgres runs in Europe/London (BST dates print +01), production in UTC, so the hashes differed (a73aa76d… vs a1d3dfb6…) with identical counts and sums. With the session in UTC the new backup equals production exactly.
Fixes: (1) a run is accepted only if it is not in the run list taken before dispatch, is a manual run, and was created after the script started; the run must report success; the downloaded file's own timestamp must be from this run (not older than script start − 2 min); (2) `gate5-baseline.sql` now sets `timezone='UTC'` and `datestyle='ISO, MDY'`; (3) a mismatch prints the exact differing lines. All existing checks kept. Rehearsed with a stand-in gh: GitHub lag (picks the new run; full pass in bash, zsh, sh), run never appears (stops), stale file (stops), old backup content (stops, prints the differing `customers` lines, database untouched).

## Update 2026-12-13 23:55 UTC — Gates 5 and 4c CLOSED; Gate 6 prepared
Closed (independently verified, see RESTORE-REHEARSAL-RUNBOOK): 28 migrations, data identical, RLS, Owner, audit, health.
**Gate 6 readiness (PR #71, draft → needs owner "Ready for review" + merge):** mergeable CLEAN; head d71f68c; CI "Typecheck and test" passed on that exact commit (its DB-backed suites need a database and were run locally: 4,609/4,609); main is an ancestor (clean merge); dependencies and Node 24.17.0 unchanged vs production; clean `npm ci && npm run build` as Render does: ok, 0 vulnerabilities; release boots against a migrated database (console 404, admin 404, forged webhook 401, unsigned balance 401, 0 log errors); loads with only the 15 existing variables. Render: root loyalty-service, build `npm ci && npm run build`, start `node dist/index.js`, branch main, auto-deploy OFF (a merge alone deploys nothing).
Steps: (1) owner: PR #71 → Ready for review → Merge pull request (use "Create a merge commit", not squash). (2) Kiro: Render "Deploy latest commit" once, watch live on the merge commit. (3) Kiro verifies: /health commit, console 404, admin 404, forged webhook 401, unsigned balance 401, ledger/lots/customers fingerprint unchanged, metafield failures 0, no overdue jobs, portal pages 200, metafield sync check. Recommended timing: after the six display balances are confirmed in sync (read-only check 16:45 UTC 14 Dec), so only one change is in flight.
Rollback (no database action needed, schema is backward-compatible: production is running 1c8297c on it now): Render → Deploys → the 1c8297c deploy → Rollback, or Manual Deploy → deploy specific commit 1c8297c; then re-run the smoke checks. Nothing new is active at Gate 6, so there is no feature to switch off.
Security note: the Render settings page displays the service's deploy-hook URL (it contains a key). It was printed in this session's output once. Anyone holding it can trigger a deploy of the branch's latest commit (no code or data access). Optional: Render → Settings → Deploy Hook → regenerate.
