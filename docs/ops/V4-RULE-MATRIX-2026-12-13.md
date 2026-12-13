# Athoor Privilege V4 — approved rules → code → tests → customer access → production (2026-12-13)
Sources: owner V4.0 specification and Addendum 02 (Codex attachments 7ab3006b, 98c54c2f); owner decisions in Kiro session sess_f97be99b: msg 203 (12 Dec 16:37 UTC, D-1…D-11), 212 (18:59, Collection 60), 217 (20:14, £6.75 fixed-amount welcome and birthday), 222 (22:21, WELCOME675 transition), 13 Dec (zero additional cost). Recommendations not approved by the owner are marked as such.
Release candidate: platform `console/phase1` (tip in git log). Production runs `0233ea4` with the legacy rules; nothing below is live in production unless the column says so.

| # | Approved rule (approval) | Code | Verified by | Customer access after Gate 9 | Production now |
|---|---|---|---|---|---|
| 1 | Points 20 = £1; product-specific: Identity 50/60/80, Old Money and Gissah 40/50/60, House 60 (spec §6) | `privilege/policy.ts` catalogue | v4.unit, policy.test, v4.integration; storefront snippets = policy in 216/216 cart cases | product earnings line, cart estimate, rewards page, portal | legacy (1 pt/£) |
| 2 | "£1–£2 savings per bottle" = future value of points per bottle (spec §6) | same | v4.unit "future reward value per bottle" | rewards page table (£2.50 / £2.00 singles) | — |
| 3 | The Collection £110 earns 60, never redeemable, subject to margin (msg 212) | `policy.ts` | v4.unit; Finance screen: contribution £12.72 (£9.72 at £3 packaging) | product unpublished; retirement prepared | unpublished |
| 4 | Tiers Bronze/Silver £300/Gold £750/VIP Royal £1,500 at 1/1.2/1.4/1.6, purchase points only; lifetime, no routine downgrade (spec §9, D-1) | `policy.ts` tiers, `tier.ts` | v4.integration tier test; balance.v4.test (portal multiplier) | rewards page, portal, emails (V4 panel) | legacy 1/1.5/2/3 |
| 5 | Earn on actual paid value, round once per order; promotional orders 0 points but count to tier; shipping discounts are not promotions (spec §6, §8) | `policy.ts`, `v4Order.ts` | v4.integration ATHOOR15 + free-shipping tests | cart shows "Offer applied" | — |
| 6 | Redemption £5 = 100 pts on £45+, £10 = 200 on £90+, singles only, £10 cap, one reward, no stacking, customer-bound, single use (spec §7, D-8) | `v4Redemption.ts` | v4.integration redemption; live cart checks 12 Dec (V5a–V10g) | rewards page "Reveal my code", portal V4 view | — |
| 7 | Minimum selling prices: Identity £42, Old Money/Gissah £40 after rewards (spec §7, D-8) | `policy.ts` floors, `verifyFloorSafety` | v4.unit floor proof; Finance: no approved offer below minimum | — | — |
| 8 | Bundles excluded from rewards and minimums (D-8); House £5 exception OFF (designed off; D-8) | `policy.ts` | policy.test mixed baskets | — | — |
| 9 | Welcome: £6.75 off one full-price bottle (WELCOME675) replaces ATHOOR15; ATHOOR15 honoured until 11 Jan 2027 (D-7, msg 217, msg 222) | Shopify codes; theme/emails | live cart W1–W7; email kit (Shopify preview, no Liquid errors) | live | **live** |
| 10 | Birthday: £6.75 off one full-price bottle, valid 30 days from birthday, once a year, no points, no stacking (D-9 as amended by msg 217) | `v4Birthday.ts` | v4.integration D-9 incl. crash-after-create; v4Birthday.test; real staging Shopify run: one code, correct restrictions, one tag, re-run no duplicate | account shows code + last valid day; email via Shopify Flow + Messaging to subscribed members only (prepared, not active) | off |
| 11 | No signup or first-purchase bonus for new V4 activity (D-3) | `ensureCustomerEnrollment.ts` | v4.integration signup | — | legacy bonuses |
| 12 | Referral: 50 pts after friend's first £38+ order delivered and kept 30 days; no multiplier; 5 auto per month; honour existing commitments (D-4) | `communications.ts`, `v4Earning.ts` | v4.integration referral + D-4; communications.test | portal referral code | legacy +150/+250 |
| 13 | Points mature after confirmed delivery (carrier/Shopify/manual) + 30 days; no 7-day assumption (D-10) | `v4Delivery.ts`, `v4Earning.ts` | v4.integration D-10 | "Pending" with explanation | — |
| 14 | New points never expire; legacy expiry frozen at the switch; no reinstatement (D-5) | `freeze-legacy-expiry.sql` | v4.integration D-5; Gate 2 on production copy (24 lots, exact reversal) | FAQ | legacy 12-month expiry |
| 15 | Existing points, rewards and entitlements preserved; automatic historical redemption retained (D-2) | separate pools; `/v1/redeem` legacy pool; `routes/balance.ts` | v4.integration D-2 (legacy rewards from legacy points only); balance.v4.test | portal shows earlier points with their original rewards and the automatic redemption block | **gap today**: live dashboard redeems by email request; automatic flow exists but is hidden |
| 16 | Refunds and cancellations: proportional reversal, spent points restored once, tier spend corrected, no debt (spec §10) | `refunds.ts`, `v4Earning.ts` | refunds.test, v4.integration refund/cancel | — | legacy clawback |
| 17 | Discovery samples, Private Access: only when operational (11 Dec; spec §9) | `sampleEligibility.ts`, theme toggles | sampleEligibility.test | hidden (off) | off |
| 18 | Recovery 10% to selected customers; 15% only with approval (Addendum §4; spec §8) | decision logic `communications.ts` | communications.test | **not connected**: needs a marketing-send approval | Shopify 2-hour reminder (no offer) |
| 19 | No unauthorised stacking (Addendum §4) | combinesWith shipping only | live cart checks; Finance discount review | — | ATHOOR15/WELCOME675 compliant; **BLACKFRIDAY26, GXZ0FD4J8SP2 open** |
| 20 | Owner-only financial model with configurable profitability warnings (Addendum §5) | `admin/finance.ts`, console Finance | finance.test (all Addendum figures to the penny; Owner-only) ; staging screen | Owner only | after Gate 7 |
| 21 | Dashboards and emails in the approved designs (spec §4, §11) | `release/v4-theme-activation`, `release/email-kit` | 216 cart cases, render checks, theme-check (0 new errors), Shopify preview | Gate 9 theme upload | legacy designs live |
| 22 | Lifecycle marketing emails (spec §11 table) | birthday only | — | **not built** beyond birthday; needs approval to send | — |

## Not approved / open
- Actual landed costs, VAT treatment and accountant reconciliation (Addendum §1, §13): provisional figures in the Finance screen.
- V4 storefront visual approval: rewards page and portal V4 view (previews in `~/Desktop/ATHOOR-PRIVILEGE-V4-STAGING-PREVIEWS`).
- Gate 9 date (D-11: after 15 Dec; proposed 12 Jan 2027, not approved).
