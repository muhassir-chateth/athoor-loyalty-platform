/* Athoor Management Console — Phase 1 (owner dashboard).
 * Talks only to (a) this service's /v1/admin API and (b) the staff Supabase Auth project.
 * Every number shown comes from the server, which re-checks login, MFA and role on each request.
 * Access token: memory only. Refresh token: sessionStorage (this tab only). No innerHTML with data. */
(() => {
  "use strict";
  const IDLE_MS = 30 * 60 * 1000;
  const S = { cfg: null, access: null, refresh: null, expiresAt: 0, me: null, timer: null, lastActive: Date.now() };
  const $ = (id) => document.getElementById(id);
  const main = $("main");

  // ---------- tiny DOM helper (textContent only) ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === false || v == null) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const render = (...nodes) => { main.replaceChildren(...nodes); main.focus({ preventScroll: true }); };
  const say = (t) => { $("live").textContent = t; };
  const gbp = (n) => "£" + Number(n || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const int = (n) => Number(n || 0).toLocaleString("en-GB");
  const pct = (n, scale = 1) => (Number(n || 0) * scale).toLocaleString("en-GB", { maximumFractionDigits: 1 }) + "%";
  const date = (s) => (s ? new Date(s).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
  const day = (s) => (s ? new Date(s).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "—");
  const kpi = (label, value, sub, gold) => h("div", { class: "card kpi" + (gold ? " gold" : "") }, h("div", { class: "l" }, label), h("div", { class: "v" }, value), sub ? h("div", { class: "s" }, sub) : null);
  const table = (cols, rows, onRow) => h("div", { class: "scroll" }, h("table", {},
    h("thead", {}, h("tr", {}, cols.map((c) => h("th", { class: (c.n ? "n " : "") + (c.sm ? "hide-sm" : "") }, c.t)))),
    h("tbody", {}, rows.length ? rows.map((r) => h("tr", onRow ? { class: "rowlink", tabindex: 0, onclick: () => onRow(r), onkeydown: (e) => { if (e.key === "Enter") onRow(r); } } : {},
      cols.map((c) => h("td", { class: (c.n ? "n " : "") + (c.sm ? "hide-sm" : "") }, c.v(r))))) : h("tr", {}, h("td", { colspan: cols.length, class: "muted center" }, "Nothing to show yet.")))));

  // ---------- Supabase Auth (REST, no SDK) ----------
  async function auth(path, { method = "POST", body, token } = {}) {
    const res = await fetch(S.cfg.supabaseUrl + "/auth/v1" + path, {
      method, headers: { apikey: S.cfg.supabaseAnonKey, authorization: "Bearer " + (token || S.access || S.cfg.supabaseAnonKey), "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.msg || data.error_description || data.message || "Request failed (" + res.status + ")");
    return data;
  }
  function setSession(s) {
    S.access = s.access_token; S.refresh = s.refresh_token; S.expiresAt = Date.now() + (Number(s.expires_in || 3600) * 1000);
    try { sessionStorage.setItem("athoor_console_rt", S.refresh); } catch (_) {}
    clearTimeout(S.timer);
    S.timer = setTimeout(refreshSession, Math.max(30_000, S.expiresAt - Date.now() - 120_000));
  }
  async function refreshSession() {
    if (!S.refresh) return signOut();
    try { setSession(await auth("/token?grant_type=refresh_token", { body: { refresh_token: S.refresh }, token: S.cfg.supabaseAnonKey })); }
    catch (_) { signOut("Your session ended. Please sign in again."); }
  }
  function signOut(msg) {
    const t = S.access; S.access = S.refresh = null; S.me = null; clearTimeout(S.timer);
    try { sessionStorage.removeItem("athoor_console_rt"); } catch (_) {}
    if (t) auth("/logout", { token: t }).catch(() => {});
    $("who").hidden = true; $("nav").hidden = true;
    history.replaceState(null, "", "/console");
    loginView(msg);
  }
  const jwtClaims = (t) => { try { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch (_) { return {}; } };

  // ---------- Console API ----------
  async function api(path) {
    if (S.expiresAt - Date.now() < 60_000) await refreshSession();
    const res = await fetch("/v1/admin" + path, { headers: { authorization: "Bearer " + S.access, accept: "application/json" }, cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { signOut(data.error === "mfa_required" ? "Two-step verification is required." : data.error === "not_staff" || data.error === "staff_inactive" ? "This account does not have console access." : "Please sign in again."); throw new Error("unauthorised"); }
    if (res.status === 403) throw new Error("Your role does not permit this section.");
    if (!res.ok) throw new Error(data.message || "Could not load (" + res.status + ")");
    return data;
  }

  // ---------- Views: sign-in, set password, MFA ----------
  function panel(title, intro, fields, submitLabel, onSubmit, extra) {
    const err = h("p", { class: "err", role: "alert" });
    const btn = h("button", { class: "btn", type: "submit" }, submitLabel);
    const form = h("form", { class: "panel", novalidate: true, onsubmit: async (e) => {
      e.preventDefault(); err.textContent = ""; btn.disabled = true;
      try { await onSubmit(new FormData(form)); } catch (x) { err.textContent = x.message; } finally { btn.disabled = false; }
    } }, h("h1", {}, title), intro ? h("p", { class: "muted small" }, intro) : null, extra || null, fields, btn, err);
    render(form);
    const first = form.querySelector("input"); if (first) first.focus();
  }
  const field = (label, name, type, auto, extra = {}) => [h("label", { for: "f_" + name }, label), h("input", { id: "f_" + name, name, type, autocomplete: auto, required: true, ...extra })];

  function loginView(msg) {
    panel("Sign in", msg || "Private access for authorised Athoor staff.", [
      ...field("Email", "email", "email", "username"), ...field("Password", "password", "password", "current-password"),
    ], "Continue", async (fd) => {
      setSession(await auth("/token?grant_type=password", { body: { email: fd.get("email"), password: fd.get("password") }, token: S.cfg.supabaseAnonKey }));
      await mfaStep();
    });
  }

  async function setPasswordView(kind) {
    panel(kind === "recovery" ? "Choose a new password" : "Welcome — set your password", "Use at least 12 characters. You will set up an authenticator app next.", [
      ...field("New password", "password", "password", "new-password", { minlength: 12 }), ...field("Confirm password", "confirm", "password", "new-password", { minlength: 12 }),
    ], "Save password", async (fd) => {
      const p = String(fd.get("password") || "");
      if (p.length < 12) throw new Error("Use at least 12 characters.");
      if (p !== fd.get("confirm")) throw new Error("The passwords do not match.");
      await auth("/user", { method: "PUT", body: { password: p } });
      await mfaStep();
    });
  }

  async function mfaStep() {
    const user = await auth("/user", { method: "GET" });
    const factors = (user.factors || []).filter((f) => f.factor_type === "totp");
    const verified = factors.find((f) => f.status === "verified");
    if (verified) return challengeView(verified.id, false);
    for (const f of factors) await auth("/factors/" + f.id, { method: "DELETE" }).catch(() => {}); // clear abandoned enrolments
    const enrol = await auth("/factors", { body: { factor_type: "totp", friendly_name: "Athoor Console " + new Date().toISOString().slice(0, 16) } });
    challengeView(enrol.id, true, enrol.totp);
  }

  function challengeView(factorId, enrolling, totp) {
    const extra = enrolling ? h("div", {},
      h("p", { class: "small" }, "Scan this code with your authenticator app (for example Google Authenticator, Microsoft Authenticator or 1Password), then enter the 6-digit code."),
      h("div", { class: "qr" }, h("img", { src: totp.qr_code, alt: "Authenticator set-up QR code" })),
      h("p", { class: "small muted" }, "Can't scan? Enter this key manually:"), h("code", { class: "secret" }, totp.secret)) : null;
    panel(enrolling ? "Set up two-step verification" : "Two-step verification", enrolling ? "Required for every console account." : "Enter the 6-digit code from your authenticator app.",
      field("Authenticator code", "code", "text", "one-time-code", { inputmode: "numeric", pattern: "[0-9]{6}", maxlength: 6 }), "Verify", async (fd) => {
        const code = String(fd.get("code") || "").replace(/\s/g, "");
        if (!/^\d{6}$/.test(code)) throw new Error("Enter the 6-digit code.");
        const ch = await auth("/factors/" + factorId + "/challenge", { body: {} });
        setSession(await auth("/factors/" + factorId + "/verify", { body: { challenge_id: ch.id, code } }));
        await enterConsole();
      }, extra);
  }

  // ---------- Shell ----------
  const SECTIONS = [
    { id: "overview", t: "Overview", roles: ["owner", "manager"] },
    { id: "customers", t: "Customers", roles: ["owner", "manager", "support"] },
    { id: "liabilities", t: "Liabilities", roles: ["owner", "manager"] },
    { id: "analytics", t: "Analytics", roles: ["owner", "manager"] },
    { id: "audit", t: "Audit history", roles: ["owner", "manager"] },
  ];
  async function enterConsole() {
    if (jwtClaims(S.access).aal !== "aal2") return mfaStep();
    S.me = await api("/me");
    $("whoName").textContent = S.me.name || S.me.email || "Staff";
    $("whoRole").textContent = S.me.role;
    $("who").hidden = false;
    const nav = $("nav"); nav.replaceChildren(...SECTIONS.filter((s) => s.roles.includes(S.me.role)).map((s) => h("a", { href: "#/" + s.id, "data-s": s.id }, s.t)));
    nav.hidden = false;
    if (!location.hash.startsWith("#/")) location.hash = "#/" + (S.me.role === "support" ? "customers" : "overview"); else route();
  }
  function route() {
    if (!S.me) return;
    const [, sec, arg] = location.hash.split("/");
    for (const a of $("nav").querySelectorAll("a")) a.toggleAttribute("aria-current", false), a.dataset.s === sec && a.setAttribute("aria-current", "page");
    const run = { overview: overviewView, customers: customersView, customer: () => customerView(arg), liabilities: liabilitiesView, analytics: analyticsView, audit: auditView }[sec] || overviewView;
    render(h("p", { class: "muted center pad" }, "Loading…"));
    Promise.resolve(run()).catch((e) => { if (e.message !== "unauthorised") render(h("h1", {}, "Unable to load"), h("p", { class: "err" }, e.message)); });
  }

  // ---------- Views ----------
  function liabilityCards(L) {
    return [
      h("div", { class: "grid" },
        kpi("Current liability", gbp(L.totals.currentLiabilityGBP.low) + " – " + gbp(L.totals.currentLiabilityGBP.high), "Legacy range + V4 + issued vouchers", true),
        kpi("Legacy points", int(L.legacy.points), gbp(L.legacy.valueGBP.low) + " – " + gbp(L.legacy.valueGBP.high) + " · " + int(L.legacy.customers) + " members"),
        kpi("V4 points", int(L.v4.points), gbp(L.v4.valueGBP) + " · " + int(L.v4.customers) + " members"),
        kpi("Pending V4 points", int(L.v4Pending.points), "Potential " + gbp(L.v4Pending.potentialGBP) + " · " + int(L.v4Pending.orders) + " orders"),
        kpi("Issued vouchers", int(L.vouchersIssued.legacy.count + L.vouchersIssued.v4.count), "Legacy " + gbp(L.vouchersIssued.legacy.valueGBP) + " · V4 " + gbp(L.vouchersIssued.v4.valueGBP)),
        kpi("Legacy expiring ≤30 days", int(L.legacy.expiringIn30Days), int(L.legacy.redeemableCustomers) + " members can redeem now")),
    ];
  }
  async function overviewView() {
    const o = await api("/console/overview");
    render(h("h1", {}, "Overview"),
      h("div", { class: "grid" }, kpi("Members", int(o.members.total), int(o.members.joinedLast30Days) + " joined in the last 30 days"),
        ...o.tiers.map((t) => kpi(t.v4Circle, int(t.count), "Legacy tier: " + t.tier))),
      h("h2", {}, "Points & liabilities"), ...liabilityCards(o.liabilities),
      h("p", { class: "small muted" }, "As of " + date(o.asOf) + ". Pending points are potential future exposure, not a current liability. ", h("a", { href: "#/liabilities" }, "Details")),
      h("h2", {}, "Recent audit activity"), auditTable(o.recentAudit));
    say("Overview loaded");
  }
  async function liabilitiesView() {
    const L = await api("/console/liabilities");
    render(h("h1", {}, "Reward liabilities"), ...liabilityCards(L),
      h("h2", {}, "Breakdown"),
      table([{ t: "Bucket", v: (r) => r[0] }, { t: "Points", n: 1, v: (r) => r[1] }, { t: "Value", n: 1, v: (r) => r[2] }, { t: "Treatment", sm: 1, v: (r) => r[3] }], [
        ["Legacy points (available)", int(L.legacy.points), gbp(L.legacy.valueGBP.low) + " – " + gbp(L.legacy.valueGBP.high), "Current liability (range)"],
        ["V4 points (available)", int(L.v4.points), gbp(L.v4.valueGBP), "Current liability"],
        ["Legacy vouchers issued", "—", gbp(L.vouchersIssued.legacy.valueGBP) + " (" + L.vouchersIssued.legacy.count + ")", "Current liability — points already removed"],
        ["V4 vouchers issued", "—", gbp(L.vouchersIssued.v4.valueGBP) + " (" + L.vouchersIssued.v4.count + ")", "Current liability — points already removed"],
        ["V4 pending points", int(L.v4Pending.points), gbp(L.v4Pending.potentialGBP), "Potential exposure only"],
      ]),
      h("ul", { class: "notes" }, L.notes.map((n) => h("li", {}, n))),
      h("p", { class: "small muted" }, "As of " + date(L.asOf)));
  }
  async function customersView() {
    const q = new URLSearchParams(location.hash.split("?")[1] || "").get("q") || "";
    const input = h("input", { type: "search", name: "q", value: q, placeholder: "Email, Shopify customer ID or referral code", "aria-label": "Search customers", maxlength: 120 });
    const form = h("form", { class: "search", onsubmit: (e) => { e.preventDefault(); location.hash = "#/customers?q=" + encodeURIComponent(input.value.trim()); } }, input, h("button", { class: "btn", type: "submit" }, "Search"));
    const res = await api("/console/customers?limit=50&q=" + encodeURIComponent(q));
    render(h("h1", {}, "Customers"), form, table([
      { t: "Email", v: (c) => c.email }, { t: "Circle", v: (c) => c.tier }, { t: "Legacy pts", n: 1, v: (c) => int(c.legacyPoints) },
      { t: "V4 pts", n: 1, v: (c) => int(c.v4Points) }, { t: "Joined", sm: 1, v: (c) => day(c.enrolledAt) },
    ], res.customers, (c) => { location.hash = "#/customer/" + c.id; }), h("p", { class: "small muted" }, res.customers.length + " shown"));
  }
  async function customerView(id) {
    const [c, ledger] = await Promise.all([api("/console/customers/" + encodeURIComponent(id)), api("/customers/" + encodeURIComponent(id) + "/ledger").catch(() => null)]);
    const entries = (ledger && (ledger.entries || ledger.ledger)) || [];
    render(h("a", { href: "#/customers", class: "back" }, "← Customers"), h("h1", {}, c.email),
      h("div", { class: "grid" }, kpi("Circle", c.v4Circle, "Legacy tier: " + c.tier), kpi("Legacy points", int(c.points.legacyAvailable), int(c.points.legacyExpiringIn30Days) + " expiring ≤30 days"),
        kpi("V4 points", int(c.points.v4Available)), kpi("Pending V4", int(c.points.v4Pending), "Awaiting delivery"), kpi("Lifetime spend", gbp(c.lifetimeSpendGBP), int(c.lifetimePoints) + " lifetime points")),
      h("div", { class: "two" },
        h("div", {}, h("h2", {}, "Details"), h("div", { class: "card" }, h("dl", { class: "kv" },
          h("dt", {}, "Shopify ID"), h("dd", {}, c.shopifyCustomerId), h("dt", {}, "Member since"), h("dd", {}, day(c.enrolledAt || c.createdAt)),
          h("dt", {}, "Referral code"), h("dd", {}, c.referralCode || "—"), h("dt", {}, "Referred by"), h("dd", {}, c.referrals.referredBy || "—"),
          h("dt", {}, "Birthday on file"), h("dd", {}, c.birthdayOnFile ? "Yes" : "No")))),
        h("div", {}, h("h2", {}, "Issued rewards"), table([
          { t: "Reward", v: (r) => h("span", {}, r.rewardId, " ", h("span", { class: "tag" + (r.scheme === "v4" ? " v4" : "") }, r.scheme)) },
          { t: "Value", n: 1, v: (r) => gbp(r.valueGBP) }, { t: "Status", v: (r) => h("span", { class: "tag" + (r.status === "failed" ? " bad" : "") }, r.status) }, { t: "Date", sm: 1, v: (r) => day(r.createdAt) },
        ], c.redemptions))),
      h("h2", {}, "V4 orders"), table([{ t: "Order", v: (o) => o.orderId }, { t: "Status", v: (o) => h("span", { class: "tag" + (o.status === "pending" ? " pending" : o.status === "matured" ? " ok" : "") }, o.status) },
        { t: "Points", n: 1, v: (o) => int(o.targetPoints) }, { t: "Credited", n: 1, v: (o) => int(o.creditedPoints) }, { t: "Delivered", sm: 1, v: (o) => day(o.deliveredAt) }], c.v4Orders),
      h("h2", {}, "Referrals made"), table([{ t: "Friend", v: (r) => r.email }, { t: "Joined reward", v: (r) => (r.signupRewarded ? "Yes" : "No") }, { t: "Purchase reward", v: (r) => (r.purchaseRewarded ? "Yes" : "No") }, { t: "Date", sm: 1, v: (r) => day(r.createdAt) }], c.referrals.referred),
      h("h2", {}, "Tier history"), table([{ t: "From", v: (t) => t.from || "—" }, { t: "To", v: (t) => t.to }, { t: "Reason", sm: 1, v: (t) => t.reason }, { t: "Date", v: (t) => day(t.at) }], c.tierHistory),
      h("h2", {}, "Points ledger"), table([{ t: "Type", v: (e) => e.type || e.entryType }, { t: "Points", n: 1, v: (e) => int(e.points ?? e.pointAmount) }, { t: "Reason", sm: 1, v: (e) => e.reason || "—" },
        { t: "By", sm: 1, v: (e) => (e.actingParty && e.actingParty.kind === "admin" ? e.actingParty.id : "system") }, { t: "Date", v: (e) => date(e.timestamp || e.createdAt) }], entries));
  }
  async function analyticsView() {
    const now = new Date(), start = new Date(now.getTime() - 90 * 864e5);
    const a = await api("/analytics?start=" + start.toISOString() + "&end=" + now.toISOString());
    const pop = Object.entries((a.redemption && a.redemption.rewardTierPopularity) || {});
    render(h("h1", {}, "Analytics"), h("p", { class: "small muted" }, "Last 90 days · computed " + date(a.computedAt)),
      h("div", { class: "grid" }, kpi("Customer lifetime value", gbp(a.clv)), kpi("Repeat purchase rate", pct(a.repeatPurchaseRate, 100)),
        kpi("Enrolled", pct(a.engagement.enrolledPct)), kpi("Active", pct(a.engagement.activePct)), kpi("Redemption rate", pct(a.redemption.redemptionRate, 100))),
      h("div", { class: "two" },
        h("div", {}, h("h2", {}, "Most rewarded members"), table([{ t: "Customer", v: (r) => h("a", { href: "#/customer/" + r.customerId }, r.customerId.slice(0, 8) + "…") }, { t: "Points", n: 1, v: (r) => int(r.points) }], a.mostRewardedCustomers || [])),
        h("div", {}, h("h2", {}, "Reward popularity"), table([{ t: "Reward", v: (r) => r[0] }, { t: "Redemptions", n: 1, v: (r) => int(r[1]) }], pop))));
  }
  function auditTable(rows) {
    return table([{ t: "When", v: (r) => date(r.at) }, { t: "Action", v: (r) => r.type.replace(/_/g, " ") }, { t: "By", v: (r) => r.actorName || r.actor },
      { t: "Customer", sm: 1, v: (r) => (r.customerId ? h("a", { href: "#/customer/" + r.customerId }, r.customerId.slice(0, 8) + "…") : "—") }], rows);
  }
  async function auditView() {
    const res = await api("/console/audit?limit=100");
    render(h("h1", {}, "Audit history"), h("p", { class: "small muted" }, "Every adjustment, credit, operation and benefit-request change. Records are permanent."), auditTable(res.entries));
  }

  // ---------- Boot ----------
  ["click", "keydown", "pointermove"].forEach((ev) => document.addEventListener(ev, () => { S.lastActive = Date.now(); }, { passive: true }));
  setInterval(() => { if (S.access && Date.now() - S.lastActive > IDLE_MS) signOut("Signed out after 30 minutes of inactivity."); }, 30_000);
  $("signOut").addEventListener("click", () => signOut("You have signed out."));
  window.addEventListener("hashchange", route);

  (async () => {
    S.cfg = await (await fetch("/console/config.json", { cache: "no-store" })).json();
    if (S.cfg.environment) { $("env").textContent = S.cfg.environment; $("env").hidden = false; }
    // Invitation / password-recovery links arrive as #access_token=…&type=invite|recovery
    const frag = new URLSearchParams(location.hash.startsWith("#access_token") ? location.hash.slice(1) : "");
    if (frag.get("access_token")) {
      setSession({ access_token: frag.get("access_token"), refresh_token: frag.get("refresh_token"), expires_in: frag.get("expires_in") });
      history.replaceState(null, "", "/console");
      const type = frag.get("type");
      return type === "invite" || type === "recovery" ? setPasswordView(type) : mfaStep();
    }
    let rt = null; try { rt = sessionStorage.getItem("athoor_console_rt"); } catch (_) {}
    if (rt) { S.refresh = rt; try { await refreshSession(); if (S.access) return enterConsole(); } catch (_) {} }
    loginView();
  })().catch((e) => render(h("p", { class: "err center pad" }, "The console could not start: " + e.message)));
})();
