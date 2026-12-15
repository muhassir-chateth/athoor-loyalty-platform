# Controlled live purchase test plan (not run — needs owner approval and payment)

Purpose: prove the scenarios that only a paid order can prove. Total spend before refunds: about £135 plus delivery; every order is refunded in full, so the net cost is Shopify payment fees on refunded orders (Shopify keeps the processing fee on refunds in the UK).
Customer: the designated test customer (Shopify 12280170873171, tag `athoor-test-account`). Kiro sets up points with an audited staff adjustment before each test and reverses it afterwards.
Before: fresh encrypted backup (workflow 440205587) and a data fingerprint. After: fingerprint again; only the test customer may differ.

| # | Scenario | Setup (Kiro) | Owner action | Pass if |
|---|---|---|---|---|
| A | Earlier-programme reward checkout, paid | +50 points (to 100) | Rewards page → £5 reward → bag: Old Money single (£45) → pay | Order total £40 + delivery; reservation `paid`; 100 points stay spent; order earns V4 points on the amount paid (pending, matures 30 days after delivery) |
| B | Refund of A | — | Refund order A in full | Purchase points reversed; earlier-programme reward is NOT returned (existing approved rule); no negative balance |
| C | V4 £5 minimum (£45) | needs 100 V4 points: only earned from a delivered order, so run after D matures, or Kiro adds a V4-pool credit tool first (not built) | Reveal £5 code → bag £45 single → apply | Code applies at £45, refused below; refused on sets; refused with ATHOOR15 |
| D | V4 £10 minimum (£90) | 200 V4 points | Reveal £10 → bag £50 Identity only → apply (expect refused) → add Old Money (£95) → apply | Refused at £50, applies at £95; one reward per order |
| E | V4 reward order refunded | after D | Refund D | V4 reward points restored once; purchase points reversed |
| F | Birthday code (£6.75, £45 single minimum) | test customer: saved birthday inside the window, subscribed to email | wait for the 06:30 run | one BDAY code, one `athoor-birthday-YYYY` tag, one email; a second run adds nothing |

Already proven without payment (15 Dec): reward checkout reservation, totals, ineligible sets, duplicate refusal, manual release, automatic release after 48 h (live: draft revoked, points returned, old invoice link shows "This invoice is not available"), bundle-only and insufficient-points refusals, legacy redemption fallback.
Rollback for every step: refunds in Shopify; staff adjustments reversed; `LIVE_GUARDED_REWARD_CHECKOUT=false` if A fails.
