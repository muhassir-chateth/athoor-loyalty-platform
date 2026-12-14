# Birthday notification — Shopify Flow + Shopify Messaging (zero extra cost; PREPARED, NOT ACTIVE)
Activation needs the owner's approval (it is a marketing send) and V4 + BIRTHDAY_REWARD_ENABLED=true.

## How it works
1. Daily (06:30 UTC) the loyalty service issues the member's £6.75 code once per year (`birthday_grants` unique per member-year; code derived from member+year and adopted on retry, so never two codes).
2. Only after the code and the member's stored state succeed, the service adds the tag `athoor-birthday-YYYY`.
3. Flow workflow "Athoor birthday privilege":
   - Trigger: **Customer tags added**
   - Condition: *Added tags* — any item **starts with** `athoor-birthday-`
   - Condition: customer email marketing state **is** SUBSCRIBED
   - Action: **Send marketing email** (Shopify Messaging) → template "A birthday gift from Athoor" (`birthday-email.html`)
4. Every member, subscribed or not, sees the code and its last valid day in their account (/pages/my-athoor-rewards#athoor-birthday).

## Safeguards
| Requirement | How |
|---|---|
| Eligibility | members with a saved birthday, inside the 30-day window from their birthday (London), V4 active |
| Consent | the marketing-email action sends only to subscribed customers; the extra condition makes it explicit; unsubscribe link included |
| No duplicate sends | Flow fires only when the tag is newly added; the tag carries the year; the service adds it once per year |
| No duplicate rewards | one grant row per member-year; deterministic code, adopted if it already exists |
| No stacking / points | code combines with shipping only; birthday orders earn 0 purchase points |
| Limits / cost | Shopify Messaging includes 10,000 emails per month on the Basic plan (help.shopify.com, Shopify Messaging email pricing). Birthday volume is at most one email per subscribed member per year. |
| Transactional separation | the birthday email is marketing only; no promotion is added to order notifications |
## Test before activation
Staging store: enable on staging, give a synthetic subscribed customer a birthday inside the window, run the job, confirm one code, one tag, one Flow run, one email to the seed inbox; re-run the job: no second code, tag or email.
