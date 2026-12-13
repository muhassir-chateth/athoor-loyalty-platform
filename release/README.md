# Release artefacts (not deployed by Render; production auto-deploy builds loyalty-service only)
- `email-kit/` — the 6 transactional templates to publish. Membership panel follows `loyalty.rule_version`: legacy now, V4 automatically after Gate 9.
- `v4-theme-activation/files/` — theme files for Gate 9 (V4). Built from the LIVE theme 213946138963 as read on 2026-12-13 (`live-before/`), changing only:
  product earnings line (main-product +1 line), cart estimate (cart-drawer), portal rewards/overview switch by programme (portal-section),
  public /pages/rewards → V4 section (page.loyalty.json), V4 FAQ answers (page.faq.json), new V4 section/snippets/assets.
  Rollback: re-upload `live-before/` and delete the new files.
