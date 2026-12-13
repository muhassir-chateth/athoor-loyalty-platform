# Backup, restore and migration rehearsal runbook (rehearsed on staging, 2026-12-13)

**Tools (persistent):** ~/AI-Projects/athoor-suite-tools — `rehearsal-export.mjs` (logical backup via the linked Supabase CLI; no credentials handled), `rehearsal-load.mjs` (restore into a LOCAL database only; refuses remote targets), `setup-test-env.sh`. Key: `~/.athoor-secrets/rehearsal-backup.key` (0600, 32-byte random). Encryption: AES-256-CBC, PBKDF2 200,000 iterations, salted (`openssl enc`). Plaintext is removed after encryption and after each restore.

**Why logical (not pg_dump):** staging runs Postgres 17.11; the local client is pg_dump 16 (refuses a newer server) and the Supabase CLI dump needs Docker. Supabase-managed schemas (auth, storage) are covered by Supabase's managed backups/PITR; the application schema is restored from migrations + data.

**Rehearsal result (staging):** 42 tables, 776 rows exported; encrypted archive sha256 8e12242e…; isolated restore into local `rehearsal`: 749/749 application rows, 0 file checksum mismatches, migration sets equal (27 = 27), control checksums equal (ledger 107 entries, net 3,352 points, md5 8798e21d…; audit 31, md5 ad391991…; customers 23). Migrations: full up in ~1 s; last three down and up again cleanly on an empty schema; with real data the newest migration's down refuses (guard: erasure requests use new statuses) and leaves ledger, migrations and operation keys intact.

**Production procedure (requires owner approval before any production access):**
1. Confirm Supabase production PITR/daily backups are enabled; take an on-demand backup in the Supabase dashboard (owner).
2. Run `rehearsal-export.mjs` against production through a read-only linked CLI (`~/AI-Projects/prod1-readonly-link`), encrypt with a NEW key, record checksums.
3. Restore into an isolated local or scratch project with `rehearsal-load.mjs`; compare control checksums.
4. Apply 1788000000000 → 1789300000000 on the restored copy; run the regression and the integration tests against it; rehearse `down` (expect guards) and re-`up`; record timings.
5. Only then schedule the production migration window (Stage plan step 6).

## Production Gate 1 — EXECUTED 2026-12-13 (owner-approved; production not modified)
- Source: repo `athoor-loyalty-encrypted-backups`, workflow "Production encrypted database backup" (6 consecutive successes, 5 scheduled since 12 Dec). Latest run 49135728539 → `loyalty-20261213T164255Z.sql.gz.age` (33,752 bytes, sha256 3209ceb2…).
- Decrypted with the production age key (`prod-backup-age.key`, recipient age16pup…); gzip integrity OK; plain SQL 209 KB from Postgres 17.6.
- Restored into an isolated local Postgres 17.12 server (port 55433, socket only, `prod_restore_check`); citext/pgcrypto pre-created (Supabase provisions them outside the dump); one benign message ("schema public already exists").
- Control comparison, restored vs production (read-only link): ledger 33 = 33, sum 1,793 = 1,793, md5 364be5da… = 364be5da…, customers 29 = 29, redemptions 0 = 0, migrations 23 = 23, public tables 37 = 37 → **PASS**. Plaintext deleted; isolated server stopped.
- Note: the ATHOOR-STAGING "Daily encrypted database backup" workflow backs up STAGING and uses a different key (`backup-age.key`); it is not the production backup.

## Production Gate 2 — EXECUTED 2026-12-13 (isolated copy only; production not modified)
- Target: `gate2_rehearsal`, cloned from the Gate 1 restore `prod_restore_check` on the isolated Postgres 17.12 server (port 55433, socket only). `prod_restore_check` itself stays at production's 23 migrations.
- Baseline (identical to the Gate 1 restore): ledger 33 entries / 1,793 points; 26 customer balances; lots 33 / 1,793 remaining; customers 29; redemptions, discount codes, referrals, tier history 0; earning, reward and benefit rule sets hashed. Script: `athoor-suite-tools/gate2/baseline.sql`.
- `up`: 1787000000000 (V4, additive), 1788000000000, 1789000000000, 1789200000000, 1789300000000 → 28 migrations, 0.7 s. Baseline after up: **identical**. All existing lots keep `rule_version = NULL` (legacy meaning).
- `down 5` (empty new tables): clean, back to 23 migrations, V4 column and new tables removed, baseline **identical**. Re-`up`: clean, baseline **identical**.
- Guard: with one V4-marked lot present, `down` refused ("Cannot remove recorded V4 privilege data"); single transaction, so nothing was partially rolled back (stayed at 28).
- V4 expiry freeze (`scripts/v4/freeze-legacy-expiry.sql`): froze 24 valid legacy lots, points unchanged; documented reversal restored every expiry exactly (md5 equal).
- Regression on real data: balance API output (spendable balance, tier, multiplier, lifetime spend, rewards, expiring-soon) for all 29 customers computed by production code `origin/main` 0233ea4 on the untouched restore vs `console/phase1` with legacy rules on the migrated copy → **identical** (1,793 spendable both). Evidence: `athoor-suite-tools/gate2/`.
- Result: **PASS**. Production migration (Gate 5) may use the same order and single-transaction method.

## Production Gate 5 + 4c — EXECUTED 2026-12-13 23:48 UTC (owner ran gate5-production-migrations.sh --apply)
- Pre-migration backup: run 49180851780 (manual, 23:47:27→23:48:13), artefact loyalty-20261213T234756Z; decrypted, restored in isolation and matched production on all fingerprints before migrating.
- Applied in one transaction: 1787000000000, 1788000000000, 1789000000000, 1789200000000, 1789300000000 → 28 migrations.
- Independent read-only verification (CLI link, 14 fingerprints): ledger 33/1,793, balances, lots, customers 29, redemptions 0, codes 0, referrals 0, earning/reward/benefit rules, tiers, erasures, birthdays: ALL IDENTICAL to before; 0 of 33 lots V4-marked; V4/ops tables empty.
- RLS on all 6 new tables; 0 grants to anon/authenticated/PUBLIC; athoor_backup read policy on all 6; backup role intact (login, RLS-enforced).
- Owner: staff_members one row (owner, active, user d22f623d…), audit_log one record (staff_change/owner_bootstrap). Auth: 1 user, confirmed, 0 MFA factors yet.
- Service during and after: 1c8297c healthy on the migrated schema (proves rollback compatibility), 0 display-write failures, console 404, forged webhook 401.
