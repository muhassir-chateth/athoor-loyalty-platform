# My Athoor London iOS/Android app: final technical handover (15 Dec 2026)
Supersedes ATHOOR-APP-TECHNICAL-HANDOVER-2026-12-15.md. Reference only: no app work has started.

## 1. Live platform (state at handover)
| Part | State |
|---|---|
| Shopify store | myathoorlondon.myshopify.com · Basic plan · GBP · single language · new customer accounts (shopify.com/95446139219/account) |
| Live theme | 214610280787 "Signature Trio Homepage"; backups 214712844627 (before V4), 214701375827, 214676865363 |
| Loyalty service | https://athoor-loyalty-platform.onrender.com · commit 4a27180 · Render free tier · Supabase Postgres (vbcrlyhaqhclmdfvntqp) |
| Programme | THE ATHOOR PRIVILEGE V4.0 live (PRIVILEGE_RULE_VERSION=GB-privilege-4.0); 29 members; 1,793 earlier-programme points frozen (never expire) |
| Management Suite | /console live (Supabase staff auth + TOTP MFA); staff operations on; one Owner account |
| Backups | nightly encrypted backup (GitHub workflow 440205587) + restore rehearsal; watchdog checks /health twice daily |

## 2. What the app can reuse
**Catalogue and checkout (Shopify)**
- Storefront API for products, prices, availability. V4 points per product are in `policy.ts` (Identity 50, Old Money/Gissah 40, sets 50–80, House Collection 60; singles at a markdown earn 0).
- Checkout stays Shopify-hosted (Checkout Sheet Kit / web checkout). No custom payments.

**Customer sign-in**
- Customer Account API (OAuth 2.0 + PKCE, public client). Tokens issued by Shopify; nothing custom.

**Loyalty API `/v1` (already built)**
- Balance, history, privilege (V4 status, circle, pending/available points), V4 reward reveal (`POST /v1/privilege/redeem`, £5/100 and £10/200 with £45/£90 minimums), earlier-programme rewards (`/v1/reward-checkout`: reserve, status with `heldUntil`, cancel; 48-hour automatic release), referral, membership card, profile (identity, addresses, birthday, consent, preferences, wishlist, favourites), device tokens (`/v1/devices`).
- Public: `/v1/version`, `/v1/rewards`. Everything else requires authentication.
- Two auth paths exist: web via App Proxy signature (live); app via `Authorization: Bearer <Customer Account API token>` — designed, **deliberately not wired** (`/health` shows `channels.reachable.app = false`).
- Channel model: every reward/benefit is tagged `web` or `app`; app-exclusive benefits are possible once the app channel is reachable.

**Orders**
- The app reads a customer's own orders from the Customer Account API. Points context from `/v1/orders`.
- Never ship an Admin API token in the app.

**Webhooks (owned by the Athoor Loyalty Service app — do not duplicate)**
`customers/create`, `orders/paid`, `refunds/create`, `orders/cancelled`, `draft_orders/delete`, plus compliance `customers/data_request`, `customers/redact`, `shop/redact`. The app gets order and points events through the loyalty service, not its own webhooks.

**Notifications**
- Device-token storage exists; no push provider configured. Options at zero cost: APNs + FCM direct. Klaviyo is installed if marketing push is wanted later.
- Birthday: code issued by the service (one per member per year); email via Shopify Flow + Messaging (owner activating).

## 3. Genuine dependencies before app development
1. Owner: complete console sign-in (password reset + authenticator) and birthday activation.
2. Shopify Headless channel (free): Storefront API token + Customer Account API public client with the app's redirect URIs.
3. Loyalty service: wire `CustomerAccountTokenVerifier` and switch channel reachability for `app` (one change, enforced together by an existing boot test).
4. Apple Developer Program and Google Play Console accounts (paid; owner decision).
5. Hosting: Render free tier sleeps after ~15 min idle (cold start up to ~50 s; external pingers keep it warm). An app with real traffic needs an always-on instance — a cost decision for the owner.
6. Push provider choice (APNs/FCM direct is free).

## 4. Security requirements for the app
- Only public credentials in the binary: Storefront public token, Customer Account API client id. No Admin tokens, client secrets, Supabase keys, Render secrets.
- PKCE login; tokens in Keychain / Android Keystore; refresh-token rotation.
- Loyalty `/v1` accepts only verified bearer tokens; idempotency keys on every state-changing call; existing rate limits apply.
- UK GDPR: surface consent, data export/erasure (endpoints and compliance webhooks exist); in-app account deletion is also an App Store requirement.
- Staff features stay in the web Management Suite (MFA); never in the customer app.

## 5. Commercial rules the app must reflect (approved, live)
- V4 points never expire; pending until 30 days after delivery; promotional orders (welcome, birthday, ATHOOR15 until 11 Jan 2027) earn 0 purchase points but count towards the circle.
- Circles: Bronze, Silver £300, Gold £750, VIP Royal £1,500 (1.0/1.2/1.4/1.6×).
- Earlier-programme points: separate pool, original rewards (100→£5, 250→£15, 500→£35, 1,000→£75), redeemed through the guarded reward checkout on full-price single bottles; never converted or reduced.
- Staff points: new manual points are V4; corrections to earlier-programme balances stay legacy; neither expires.
- No unsupported product claims (no hour-based longevity, cruelty-free, ingredient-origin claims) in app copy.

## 6. Open items carried into the app project
- Live purchase test plan (`LIVE-PURCHASE-TEST-PLAN-2026-12-15.md`) not yet run: paid reward checkout, refunds, £45/£90 minimums on the live checkout.
- Owner actions: password reset + MFA, birthday Set to active + Turn on workflow.
