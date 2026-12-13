/* THE ATHOOR MANAGEMENT SUITE — console client (Phase 1 + Increment 1: Customer 360).
 * Talks only to this service's /v1/admin API and the staff Supabase Auth project.
 * Server re-checks login, MFA and role on every request. Access token in memory; refresh token in this
 * tab's sessionStorage. All data rendered as text (no innerHTML with data). Missing data shows "Unavailable". */
(() => {
  "use strict";
  const IDLE_MS = 30 * 60 * 1000;
  const S = { cfg: null, access: null, refresh: null, expiresAt: 0, me: null, timer: null, lastActive: Date.now() };
  const $ = (id) => document.getElementById(id);
  const main = $("main");

  // ---------- DOM helpers ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === false || v == null) continue;
      if (k === "class") el.className = v; else if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const ICONS = {
    overview: "M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 9h8V3h-8z", customers: "M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6M22 19v-1a4 4 0 0 0-3-3.9M16 4.1a3 3 0 0 1 0 5.8",
    liabilities: "M12 2v20M17 6H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6", analytics: "M3 3v18h18M7 15l4-4 3 3 6-6", audit: "M9 12l2 2 4-4M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z",
    order: "M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4zM3 6h18M16 10a4 4 0 0 1-8 0", delivery: "M1 3h15v13H1zM16 8h4l3 3v5h-7M5.5 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M18.5 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5",
    points: "M12 2l3 7h7l-5.5 4 2 7L12 16l-6.5 4 2-7L2 9h7z", reward: "M20 12v10H4V12M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z",
    refund: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5", membership: "M12 15a7 7 0 1 0 0-14 7 7 0 0 0 0 14M8.2 13.9 7 23l5-3 5 3-1.2-9.1", referral: "M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M8.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M20 8v6M23 11h-6",
    staff: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8M4 21v-1a6 6 0 0 1 12 0v1M19 8l1.5 1.5L23 7", account: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8",
    search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16M21 21l-4.3-4.3", refresh: "M23 4v6h-6M1 20v-6h6M3.5 9a9 9 0 0 1 14.9-3.4L23 10M1 14l4.6 4.4A9 9 0 0 0 20.5 15", back: "M15 18l-6-6 6-6", sort: "M7 15l5 5 5-5M7 9l5-5 5 5",
  };
  function icon(name) { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"); s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("class", "i"); s.setAttribute("aria-hidden", "true"); const p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", ICONS[name] || ICONS.overview); s.append(p); return s; }
  const render = (...nodes) => { main.replaceChildren(...nodes.flat().filter((n) => n != null && n !== false)); main.focus({ preventScroll: true }); window.scrollTo(0, 0); };
  const say = (t) => { $("live").textContent = t; };
  const UN = () => h("span", { class: "unavail" }, "Unavailable");
  const has = (v) => v !== null && v !== undefined;
  const gbp = (n) => (has(n) ? "£" + Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : UN());
  const int = (n) => (has(n) ? Number(n).toLocaleString("en-GB") : UN());
  const pct = (n, scale = 1) => (has(n) ? (Number(n) * scale).toLocaleString("en-GB", { maximumFractionDigits: 1 }) + "%" : UN());
  const date = (s) => (s ? new Date(s).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
  const day = (s) => (s ? new Date(s).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "—");
  const kpi = (label, value, sub, opts = {}) => h("div", { class: "card kpi" + (opts.feature ? " feature" : "") }, h("div", { class: "l" }, opts.icon ? icon(opts.icon) : null, label), h("div", { class: "v" }, value), sub ? h("div", { class: "s" }, sub) : null);
  const TIERS = { bronze: "Bronze", silver: "Silver", gold: "Gold", royal_vip: "VIP Royal" };
  const tierChip = (t) => (t ? h("span", { class: "tier", "data-t": t }, h("i", {}), TIERS[t] || t) : h("span", { class: "chip ghost" }, "Not a member"));
  const DELIVERY = { awaiting_fulfilment: ["Awaiting fulfilment", "warn"], partially_fulfilled: ["Partly dispatched", "warn"], dispatched: ["Dispatched", "info"], in_transit: ["In transit", "info"],
    out_for_delivery: ["Out for delivery", "info"], delivered_verified: ["Delivered · verified", "ok"], exception: ["Delivery exception", "bad"], cancelled: ["Cancelled", "ghost"], returned: ["Returned", "bad"], not_applicable: ["—", "ghost"] };
  const FLAGS = { refunded_points_not_reversed: "Refunded · points not reversed", cancelled_points_not_reversed: "Cancelled · points not reversed", v4_pending_past_maturity: "Points past maturity date", points_reversed_without_shopify_refund: "Points reversed · no Shopify refund", v4_matured_without_verified_delivery: "Matured without verified delivery", points_on_cancelled_order: "Points on cancelled order", delivery_exception: "Delivery exception", return_open: "Returned" };
  const flagChips = (o) => (o.points && o.points.flags.length ? o.points.flags.map((f) => h("span", { class: "chip bad", title: "Reconciliation check" }, FLAGS[f] || f)) : null);
  const ptsLine = (o) => (!o.points ? "—" : o.points.scheme === "none" ? h("span", { class: "muted" }, "No points") : h("span", {}, "+" + o.points.earned, o.points.reversed ? h("span", { class: "muted" }, " · −" + o.points.reversed + " reversed") : null, o.points.scheme === "v4" ? h("span", { class: "muted" }, " · " + o.points.status.replace(/_/g, " ")) : null));
  const coverageNote = (c) => (c.purchases.coverage && !c.purchases.coverage.complete ? h("div", { class: "notice", role: "status" }, c.purchases.coverage.note) : null);
  const scopeLbl = (c, l) => (c.purchases.computedScope === "visible_orders" ? l + " · visible orders" : l);
  const deliveryChip = (d) => (d ? h("span", { class: "chip " + (DELIVERY[d] || ["", "ghost"])[1] }, (DELIVERY[d] || [d])[0]) : h("span", { class: "unavail" }, "—"));
  const table = (cols, rows, onRow, opts = {}) => h("div", { class: "wrap" }, h("table", { class: "tbl" },
    h("thead", {}, h("tr", {}, cols.map((c) => h("th", { class: (c.n ? "n " : "") + (c.sm ? "hide-sm" : ""), scope: "col" }, c.sortKey && opts.onSort ? h("button", { type: "button", onclick: () => opts.onSort(c.sortKey), "aria-label": "Sort by " + c.t }, c.t, opts.sort === c.sortKey ? (opts.dir === "asc" ? " ↑" : " ↓") : "") : c.t)))),
    h("tbody", {}, rows.length ? rows.map((r) => h("tr", onRow ? { class: "go", tabindex: 0, onclick: () => onRow(r), onkeydown: (e) => { if (e.key === "Enter") onRow(r); } } : {},
      cols.map((c) => h("td", { class: (c.n ? "n " : "") + (c.sm ? "hide-sm" : "") }, c.v(r))))) : h("tr", {}, h("td", { colspan: cols.length, class: "empty" }, opts.empty || "Nothing recorded.")))));
  const head = (title, ...right) => h("div", { class: "head" }, h("div", {}, h("h1", {}, title)), h("div", { class: "meta" }, ...right));

  // ---------- Supabase Auth (REST) ----------
  async function auth(path, { method = "POST", body, token } = {}) {
    const res = await fetch(S.cfg.supabaseUrl + "/auth/v1" + path, { method, headers: { apikey: S.cfg.supabaseAnonKey, authorization: "Bearer " + (token || S.access || S.cfg.supabaseAnonKey), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.msg || data.error_description || data.message || "Request failed (" + res.status + ")");
    return data;
  }
  function setSession(s) {
    S.access = s.access_token; S.refresh = s.refresh_token; S.expiresAt = Date.now() + Number(s.expires_in || 3600) * 1000;
    try { sessionStorage.setItem("athoor_console_rt", S.refresh); } catch (_) {}
    clearTimeout(S.timer); S.timer = setTimeout(refreshSession, Math.max(30_000, S.expiresAt - Date.now() - 120_000));
  }
  async function refreshSession() {
    if (!S.refresh) return signOut();
    try { setSession(await auth("/token?grant_type=refresh_token", { body: { refresh_token: S.refresh }, token: S.cfg.supabaseAnonKey })); } catch (_) { signOut("Your session ended. Please sign in again."); }
  }
  function signOut(msg) {
    const t = S.access; S.access = S.refresh = null; S.me = null; clearTimeout(S.timer);
    try { sessionStorage.removeItem("athoor_console_rt"); } catch (_) {}
    if (t) auth("/logout", { token: t }).catch(() => {});
    $("side").hidden = true; $("topbar").hidden = true; document.body.classList.add("authshell");
    history.replaceState(null, "", "/console"); loginView(msg);
  }
  const jwtClaims = (t) => { try { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); } catch (_) { return {}; } };
  async function api(path) {
    if (S.expiresAt - Date.now() < 60_000) await refreshSession();
    const res = await fetch("/v1/admin" + path, { headers: { authorization: "Bearer " + S.access, accept: "application/json" }, cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { signOut(data.error === "mfa_required" ? "Two-step verification is required." : data.error === "not_staff" || data.error === "staff_inactive" ? "This account does not have console access." : "Please sign in again."); throw new Error("unauthorised"); }
    if (res.status === 403) throw new Error("Your role does not permit this section.");
    if (res.status === 404) throw new Error("Not found.");
    if (!res.ok) throw new Error(data.message || "Could not load (" + res.status + ")");
    return data;
  }

  // ---------- Sign-in, password, MFA (Phase 1) ----------
  function panel(title, intro, fields, submitLabel, onSubmit, extra) {
    const err = h("p", { class: "err", role: "alert" }), btn = h("button", { class: "btn", type: "submit" }, submitLabel);
    const form = h("form", { class: "auth", novalidate: true, onsubmit: async (e) => { e.preventDefault(); err.textContent = ""; btn.disabled = true; try { await onSubmit(new FormData(form)); } catch (x) { err.textContent = x.message; } finally { btn.disabled = false; } } },
      h("div", { class: "eyebrow" }, "The Athoor Management Suite"), h("h1", { style: "margin:6px 0 4px" }, title), intro ? h("p", { class: "muted small" }, intro) : null, extra || null, fields, btn, err);
    render(form); const first = form.querySelector("input"); if (first) first.focus();
  }
  const field = (label, name, type, auto, extra = {}) => [h("label", { for: "f_" + name }, label), h("input", { id: "f_" + name, name, type, autocomplete: auto, required: true, ...extra })];
  function loginView(msg) {
    panel("Sign in", msg || "Private access for authorised Athoor staff.", [...field("Email", "email", "email", "username"), ...field("Password", "password", "password", "current-password")], "Continue", async (fd) => {
      setSession(await auth("/token?grant_type=password", { body: { email: fd.get("email"), password: fd.get("password") }, token: S.cfg.supabaseAnonKey })); await mfaStep();
    });
  }
  function setPasswordView(kind) {
    panel(kind === "recovery" ? "Choose a new password" : "Welcome — set your password", "Use at least 12 characters. You will set up an authenticator app next.",
      [...field("New password", "password", "password", "new-password", { minlength: 12 }), ...field("Confirm password", "confirm", "password", "new-password", { minlength: 12 })], "Save password", async (fd) => {
        const p = String(fd.get("password") || ""); if (p.length < 12) throw new Error("Use at least 12 characters."); if (p !== fd.get("confirm")) throw new Error("The passwords do not match.");
        await auth("/user", { method: "PUT", body: { password: p } }); await mfaStep();
      });
  }
  async function mfaStep() {
    const user = await auth("/user", { method: "GET" });
    const factors = (user.factors || []).filter((f) => f.factor_type === "totp"), verified = factors.find((f) => f.status === "verified");
    if (verified) return challengeView(verified.id, false);
    for (const f of factors) await auth("/factors/" + f.id, { method: "DELETE" }).catch(() => {});
    const enrol = await auth("/factors", { body: { factor_type: "totp", friendly_name: "Athoor Suite " + new Date().toISOString().slice(0, 16) } });
    challengeView(enrol.id, true, enrol.totp);
  }
  function challengeView(factorId, enrolling, totp) {
    const extra = enrolling ? h("div", {}, h("p", { class: "small" }, "Scan this code with your authenticator app, then enter the 6-digit code."), h("div", { class: "qr" }, h("img", { src: totp.qr_code, alt: "Authenticator set-up QR code" })), h("p", { class: "small muted" }, "Can't scan? Enter this key manually:"), h("code", { class: "secret" }, totp.secret)) : null;
    panel(enrolling ? "Set up two-step verification" : "Two-step verification", enrolling ? "Required for every account." : "Enter the 6-digit code from your authenticator app.",
      field("Authenticator code", "code", "text", "one-time-code", { inputmode: "numeric", pattern: "[0-9]{6}", maxlength: 6 }), "Verify", async (fd) => {
        const code = String(fd.get("code") || "").replace(/\s/g, ""); if (!/^\d{6}$/.test(code)) throw new Error("Enter the 6-digit code.");
        const ch = await auth("/factors/" + factorId + "/challenge", { body: {} }); setSession(await auth("/factors/" + factorId + "/verify", { body: { challenge_id: ch.id, code } })); await enterConsole();
      }, extra);
  }

  // ---------- Shell ----------
  const SECTIONS = [
    { id: "overview", t: "Overview", i: "overview", roles: ["owner", "manager"] },
    { id: "customers", t: "Customers", i: "customers", roles: ["owner", "manager", "support"] },
    { id: "liabilities", t: "Liabilities", i: "liabilities", roles: ["owner", "manager"] },
    { id: "analytics", t: "Analytics", i: "analytics", roles: ["owner", "manager"] },
    { id: "audit", t: "Audit history", i: "audit", roles: ["owner", "manager"] },
  ];
  async function enterConsole() {
    if (jwtClaims(S.access).aal !== "aal2") return mfaStep();
    S.me = await api("/me");
    document.body.classList.remove("authshell");
    $("whoName").textContent = S.me.name || S.me.email || "Staff"; $("whoName2").textContent = (S.me.name || "Staff") + " · " + S.me.role; $("whoRole").textContent = S.me.role;
    $("nav").replaceChildren(...SECTIONS.filter((s) => s.roles.includes(S.me.role)).map((s) => h("a", { href: "#/" + s.id, "data-s": s.id }, icon(s.i), s.t)));
    $("side").hidden = false; $("topbar").hidden = false;
    if (!location.hash.startsWith("#/")) location.hash = "#/" + (S.me.role === "support" ? "customers" : "customers"); else route();
  }
  function route() {
    if (!S.me) return;
    const [path, qs] = location.hash.slice(2).split("?"); const [sec, arg] = path.split("/");
    for (const a of $("nav").querySelectorAll("a")) { a.removeAttribute("aria-current"); if (a.dataset.s === (sec === "customer" ? "customers" : sec)) a.setAttribute("aria-current", "page"); }
    const run = { overview: overviewView, customers: () => customersView(new URLSearchParams(qs || "")), customer: () => customerView(decodeURIComponent(arg || ""), new URLSearchParams(qs || "")), liabilities: liabilitiesView, analytics: analyticsView, audit: auditView }[sec] || overviewView;
    render(h("p", { class: "muted center pad" }, "Loading…"));
    Promise.resolve(run()).catch((e) => { if (e.message !== "unauthorised") render(h("h1", {}, "Unable to load"), h("p", { class: "err" }, e.message)); });
  }

  // ---------- Phase 1 views (overview, liabilities, analytics, audit) ----------
  function liabilityCards(L) {
    return h("div", { class: "grid" },
      kpi("Current liability", h("span", {}, gbp(L.totals.currentLiabilityGBP.low), " – ", gbp(L.totals.currentLiabilityGBP.high)), "Legacy range + V4 + issued vouchers", { feature: true, icon: "liabilities" }),
      kpi("Legacy points", int(L.legacy.points), h("span", {}, gbp(L.legacy.valueGBP.low), " – ", gbp(L.legacy.valueGBP.high))),
      kpi("V4 points", int(L.v4.points), h("span", {}, gbp(L.v4.valueGBP))),
      kpi("Pending V4", int(L.v4Pending.points), h("span", {}, "Potential ", gbp(L.v4Pending.potentialGBP))),
      kpi("Issued vouchers", int(L.vouchersIssued.legacy.count + L.vouchersIssued.v4.count), h("span", {}, "Legacy ", gbp(L.vouchersIssued.legacy.valueGBP), " · V4 ", gbp(L.vouchersIssued.v4.valueGBP))),
      kpi("Legacy expiring ≤30d", int(L.legacy.expiringIn30Days), int(L.legacy.redeemableCustomers) + " members can redeem"));
  }
  async function overviewView() {
    const o = await api("/console/overview");
    render(head("Overview", "As of " + date(o.asOf)),
      h("div", { class: "grid" }, kpi("Loyalty members", int(o.members.total), int(o.members.joinedLast30Days) + " joined in 30 days", { icon: "customers" }), ...o.tiers.map((t) => kpi(t.v4Circle, int(t.count), "members", { icon: "membership" }))),
      h("div", { class: "section" }, h("h2", {}, "Points & liabilities"), liabilityCards(o.liabilities), h("p", { class: "small muted" }, "Pending points are potential future exposure, not a current liability. ", h("a", { href: "#/liabilities" }, "Breakdown"))),
      h("div", { class: "section" }, h("h2", {}, "Recent staff activity"), auditTable(o.recentAudit)),
      h("p", { class: "small muted" }, "Commercial and delivery intelligence arrive in the next approved increments."));
  }
  async function liabilitiesView() {
    const L = await api("/console/liabilities");
    render(head("Reward liabilities", "As of " + date(L.asOf)), liabilityCards(L), h("div", { class: "section" }, table([{ t: "Bucket", v: (r) => r[0] }, { t: "Points", n: 1, v: (r) => r[1] }, { t: "Value", n: 1, v: (r) => r[2] }, { t: "Treatment", sm: 1, v: (r) => r[3] }], [
      ["Legacy points (available)", int(L.legacy.points), h("span", {}, gbp(L.legacy.valueGBP.low), " – ", gbp(L.legacy.valueGBP.high)), "Current liability (range)"],
      ["V4 points (available)", int(L.v4.points), gbp(L.v4.valueGBP), "Current liability"],
      ["Legacy vouchers issued", "—", gbp(L.vouchersIssued.legacy.valueGBP), "Current — points already removed"],
      ["V4 vouchers issued", "—", gbp(L.vouchersIssued.v4.valueGBP), "Current — points already removed"],
      ["V4 pending points", int(L.v4Pending.points), gbp(L.v4Pending.potentialGBP), "Potential exposure only"],
    ])), h("ul", { class: "notes" }, L.notes.map((n) => h("li", {}, n))));
  }
  async function analyticsView() {
    const now = new Date(), start = new Date(now.getTime() - 90 * 864e5);
    const a = await api("/analytics?start=" + start.toISOString() + "&end=" + now.toISOString());
    render(head("Analytics", "Last 90 days · computed " + date(a.computedAt)),
      h("div", { class: "grid" }, kpi("Customer lifetime value", gbp(a.clv)), kpi("Repeat purchase rate", pct(a.repeatPurchaseRate, 100)), kpi("Enrolled", pct(a.engagement.enrolledPct)), kpi("Active", pct(a.engagement.activePct)), kpi("Redemption rate", pct(a.redemption.redemptionRate, 100))),
      h("p", { class: "small muted" }, "Interactive commercial analytics arrive in Increment 3."));
  }
  function auditTable(rows) {
    return table([{ t: "When", v: (r) => date(r.at) }, { t: "Action", v: (r) => r.type.replace(/_/g, " ") }, { t: "By", v: (r) => r.actorName || r.actor }, { t: "Customer", sm: 1, v: (r) => (r.customerId ? r.customerId.slice(0, 8) + "…" : "—") }], rows, null, { empty: "No staff actions recorded yet." });
  }
  async function auditView() { const res = await api("/console/audit?limit=100"); render(head("Audit history", "Permanent record of staff actions"), auditTable(res.entries)); }

  // ---------- Customer 360: directory ----------
  async function customersView(p) {
    const st = { q: p.get("q") || "", tier: p.get("tier") || "", member: p.get("member") || "", delivery: p.get("delivery") || "", hasPoints: p.get("hasPoints") || "", sort: p.get("sort") || "joined", dir: p.get("dir") || "desc", page: Number(p.get("page") || 1) };
    const go = (patch) => { const n = { ...st, ...patch }; const qs = new URLSearchParams(); for (const [k, v] of Object.entries(n)) if (v && !(k === "page" && v === 1)) qs.set(k, v); location.hash = "#/customers" + (qs.toString() ? "?" + qs : ""); };
    const api_qs = new URLSearchParams({ q: st.q, sort: st.sort, dir: st.dir, page: String(st.page), pageSize: "25" }); for (const k of ["tier", "member", "delivery", "hasPoints"]) if (st[k]) api_qs.set(k, st[k]); if (p.get("fresh")) api_qs.set("fresh", "1");
    const d = await api("/console/c360?" + api_qs);
    const input = h("input", { type: "search", value: st.q, placeholder: "Name, email, customer ID, order number or referral code", "aria-label": "Search customers", maxlength: 120 });
    const sel = (name, opts, label) => h("select", { "aria-label": label, onchange: (e) => go({ [name]: e.target.value, page: 1 }) }, opts.map(([v, t]) => h("option", { value: v, selected: st[name] === v }, t)));
    const pages = Math.max(1, Math.ceil(d.total / d.pageSize));
    const src = d.sources.shopify;
    render(
      head("Customers", src.available ? h("span", {}, "Shopify refreshed " + date(src.refreshedAt)) : null, h("span", {}, int(d.total) + " customers"),
        h("button", { class: "btn2", type: "button", onclick: () => { location.hash = location.hash.includes("?") ? location.hash + "&fresh=1" : "#/customers?fresh=1"; } }, icon("refresh"), "Refresh")),
      !src.available ? h("div", { class: "notice", role: "status" }, "Shopify data is unavailable (" + src.reason + "). Showing loyalty records only; Shopify fields read “Unavailable”.") : null,
      h("form", { class: "toolbar", onsubmit: (e) => { e.preventDefault(); go({ q: input.value.trim(), page: 1 }); } },
        h("label", { class: "search" }, icon("search"), input),
        sel("tier", [["", "All tiers"], ["bronze", "Bronze"], ["silver", "Silver"], ["gold", "Gold"], ["royal_vip", "VIP Royal"]], "Filter by tier"),
        sel("member", [["", "Members & non-members"], ["yes", "Members"], ["no", "Not members"]], "Filter by membership"),
        sel("delivery", [["", "Any delivery status"], ["awaiting_fulfilment", "Awaiting fulfilment"], ["dispatched", "Dispatched"], ["in_transit", "In transit"], ["delivered_verified", "Delivered · verified"], ["exception", "Exception"], ["returned", "Returned"]], "Filter by latest delivery"),
        sel("hasPoints", [["", "Any points"], ["1", "Has points"]], "Filter by points")),
      table([
        { t: "Customer", sortKey: "name", v: (r) => h("div", { class: "who2" }, h("b", {}, r.name || r.email || "Unnamed"), h("span", {}, r.name && r.email && r.name.toLowerCase() !== r.email.toLowerCase() ? r.email : ""), r.status === "deleted_in_shopify" ? h("span", { class: "chip bad" }, "Deleted in Shopify") : r.status === "anonymised" ? h("span", { class: "chip ghost" }, "Anonymised") : null) },
        { t: "Tier", v: (r) => tierChip(r.tier) },
        { t: "Orders", n: 1, sortKey: "orders", v: (r) => int(r.orders) },
        { t: "Lifetime spend", n: 1, sortKey: "spend", v: (r) => gbp(r.lifetimeSpendGBP) },
        { t: "Points", n: 1, sortKey: "points", v: (r) => (r.member ? int(r.availablePoints) : "—") },
        { t: "Pending", n: 1, sm: 1, v: (r) => (r.member ? int(r.pendingPoints) : "—") },
        { t: "Rewards", n: 1, sm: 1, v: (r) => (r.member ? int(r.outstandingRewards) : "—") },
        { t: "Last purchase", sortKey: "last_purchase", sm: 1, v: (r) => (r.lastPurchaseAt ? h("span", {}, day(r.lastPurchaseAt), h("br"), h("span", { class: "muted small" }, r.lastOrder)) : "—") },
        { t: "Delivery", sm: 1, v: (r) => deliveryChip(r.delivery) },
        { t: "Joined", sortKey: "joined", sm: 1, v: (r) => day(r.joinedAt) },
      ], d.rows, (r) => { location.hash = "#/customer/" + encodeURIComponent(r.shopifyId && r.status !== "deleted_in_shopify" ? r.shopifyId : "l:" + r.loyaltyId); },
      { sort: st.sort, dir: st.dir, onSort: (k) => go({ sort: k, dir: st.sort === k && st.dir === "desc" ? "asc" : "desc", page: 1 }), empty: st.q ? "No customer matches “" + st.q + "”." : "No customers yet." }),
      h("div", { class: "pager" }, "Page " + d.page + " of " + pages,
        h("button", { class: "btn2", type: "button", disabled: d.page <= 1, onclick: () => go({ page: d.page - 1 }) }, "Previous"),
        h("button", { class: "btn2", type: "button", disabled: d.page >= pages, onclick: () => go({ page: d.page + 1 }) }, "Next")));
    say(d.total + " customers");
  }

  // ---------- Customer 360: profile ----------
  const KIND_ICON = { order: "order", delivery: "delivery", points: "points", reward: "reward", refund: "refund", membership: "membership", referral: "referral", staff: "staff", account: "account" };
  async function customerView(key, p) {
    const c = await api("/console/c360/" + encodeURIComponent(key) + (p.get("fresh") ? "?fresh=1" : ""));
    const P = c.personal, M = c.membership, pts = c.points, shopOk = c.sources.shopify.available;
    const initials = (P.name || P.email || "?").split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((x) => x[0].toUpperCase()).join("");
    const tabs = [["summary", "Summary"], ["points", "Points"], ["orders", "Purchases"], ["delivery", "Delivery"], ["rewards", "Rewards & referrals"], ["fragrance", "Fragrance"], ["timeline", "Activity"]];
    let active = p.get("tab") || "summary";
    const body = h("div", {});
    const tabBar = h("div", { class: "tabs", role: "tablist" }, tabs.map(([id, t]) => h("button", { role: "tab", type: "button", "aria-selected": String(id === active), onclick: () => { active = id; for (const b of tabBar.children) b.setAttribute("aria-selected", String(b.textContent === t)); paint(); } }, t)));
    const statusChip = { active: null, shopify_only: h("span", { class: "chip ghost" }, "Shopify customer · not a member"), deleted_in_shopify: h("span", { class: "chip bad" }, "Deleted in Shopify"), anonymised: h("span", { class: "chip ghost" }, "Anonymised"), shopify_unavailable: h("span", { class: "chip warn" }, "Shopify unavailable") }[c.status];
    const hero = h("div", { class: "hero" },
      h("div", { class: "panel" }, h("div", { class: "idcard" }, h("div", { class: "avatar", "aria-hidden": "true" }, initials || "—"),
        h("div", {}, h("h1", {}, P.name || P.email || "Customer"), h("div", { class: "meta" }, P.email ? h("span", {}, P.email) : null, P.phone ? h("span", {}, P.phone) : null, c.shopifyId ? h("span", { class: "mono" }, "Shopify " + c.shopifyId) : null, statusChip))),
        h("div", { class: "grid", style: "margin-top:12px" },
          kpi("Orders", int(c.purchases.count), null, { icon: "order" }), kpi("Lifetime spend", gbp(c.purchases.lifetimeSpendGBP), "Shopify", { icon: "liabilities" }),
          kpi(scopeLbl(c, "Average order"), gbp(c.purchases.averageOrderGBP)), kpi("Available points", pts ? int(pts.available) : "—", pts ? h("span", {}, int(pts.pending), " pending") : "Not a member", { icon: "points" }))),
      h("div", { class: "panel" }, h("div", { class: "eyebrow" }, "Membership"),
        M ? [h("div", { style: "display:flex;justify-content:space-between;align-items:center;margin-top:6px" }, h("span", { style: "font-family:var(--serif);font-size:19px" }, M.circle), tierChip(M.tier)),
          h("div", { class: "prog", role: "progressbar", "aria-valuenow": M.progressPct, "aria-valuemin": 0, "aria-valuemax": 100 }, h("span", { style: "width:" + M.progressPct + "%" })),
          h("div", { class: "small muted" }, M.next ? h("span", {}, gbp(M.remainingGBP), " to " + M.next + " · lifetime ", gbp(M.lifetimeSpendGBP)) : "Highest circle reached"),
          h("dl", { class: "kv", style: "margin-top:10px" }, h("dt", {}, "Member since"), h("dd", {}, day(P.joinedAt)), h("dt", {}, "Referral code"), h("dd", { class: "mono" }, M.referralCode || "—"),
            h("dt", {}, "Email marketing"), h("dd", {}, P.marketing.email ? P.marketing.email.toLowerCase().replace(/_/g, " ") : UN())) ]
          : h("p", { class: "muted small" }, "Not enrolled in The Athoor Privilege.")));
    const paint = () => { body.replaceChildren(...(VIEWS[active] || VIEWS.summary)().flat().filter((n) => n != null && n !== false)); };
    const orderCard = (o) => h("article", { class: "order" },
      h("header", {}, h("div", {}, h("b", {}, o.name), " ", h("span", { class: "muted small" }, date(o.createdAt))), h("div", { class: "meta" }, h("span", { class: "chip" + (o.financial === "PAID" ? " ok" : o.financial === "REFUNDED" || o.financial === "PARTIALLY_REFUNDED" ? " bad" : "") }, (o.financial || "—").toLowerCase().replace(/_/g, " ")), deliveryChip(o.delivery), o.cancelledAt ? h("span", { class: "chip bad" }, "Cancelled") : null, o.test ? h("span", { class: "chip ghost", title: "Shopify test order: excluded from spend and order counts" }, "Test order") : null, flagChips(o))),
      h("div", { class: "body" },
        h("div", { class: "lines" }, o.lines.map((l) => h("div", {}, h("span", {}, l.quantity + " × " + l.title, l.variantTitle ? h("span", { class: "t" }, " · " + l.variantTitle) : null), h("span", {}, l.discounted < l.total ? h("span", {}, h("s", { class: "muted" }, "£" + l.total.toFixed(2)), " £" + l.discounted.toFixed(2)) : "£" + l.total.toFixed(2))))),
        h("div", { class: "sums" }, h("div", {}, h("span", { class: "muted" }, "Subtotal"), gbp(o.subtotal)), h("div", {}, h("span", { class: "muted" }, "Discounts" + (o.discountCodes.length ? " (" + o.discountCodes.join(", ") + ")" : "")), o.discounts ? h("span", {}, "−", gbp(o.discounts)) : "—"),
          h("div", {}, h("span", { class: "muted" }, "Delivery"), gbp(o.shipping)), h("div", { class: "tot" }, h("span", {}, "Paid"), gbp(o.total)), o.refunded ? h("div", {}, h("span", { class: "muted" }, "Refunded"), h("span", {}, "−", gbp(o.refunded))) : null,
          h("div", {}, h("span", { class: "muted" }, "Points"), ptsLine(o)))));
    const VIEWS = {
      summary: () => [h("div", { class: "cols w" },
        h("div", { class: "panel" }, h("h2", {}, "Contact & consent"), h("dl", { class: "kv" },
          h("dt", {}, "Email"), h("dd", {}, P.email || UN()), h("dt", {}, "Phone"), h("dd", {}, P.phone || "—"),
          h("dt", {}, "Address"), h("dd", {}, P.addressRestricted ? h("span", { class: "unavail" }, "Restricted for your role") : P.address ? [P.address.address1, P.address.address2, P.address.city, P.address.zip, P.address.country].filter(Boolean).join(", ") : "—"),
          h("dt", {}, "Birthday"), h("dd", {}, P.birthdayRestricted ? h("span", { class: "unavail" }, P.birthdayOnFile ? "On file · restricted" : "Not on file") : P.birthday ? new Date(2000, P.birthday.month - 1, P.birthday.day).toLocaleDateString("en-GB", { day: "numeric", month: "long" }) : "Not on file"),
          h("dt", {}, "Email marketing"), h("dd", {}, P.marketing.email ? P.marketing.email.toLowerCase().replace(/_/g, " ") : UN()), h("dt", {}, "SMS marketing"), h("dd", {}, P.marketing.sms ? P.marketing.sms.toLowerCase().replace(/_/g, " ") : UN()),
          h("dt", {}, "Shopify account"), h("dd", {}, P.shopifyState ? P.shopifyState.toLowerCase() + " · since " + day(P.shopifyCreatedAt) : UN()))),
        h("div", { class: "panel" }, h("h2", {}, "Points at a glance"), pts ? h("dl", { class: "kv" },
          h("dt", {}, "Available"), h("dd", {}, int(pts.available)), h("dt", {}, "Legacy"), h("dd", {}, int(pts.legacy)), h("dt", {}, "V4"), h("dd", {}, int(pts.v4)), h("dt", {}, "Pending"), h("dd", {}, int(pts.pending)),
          h("dt", {}, "Estimated value"), h("dd", {}, gbp(pts.estimatedValueGBP.low), pts.estimatedValueGBP.high !== pts.estimatedValueGBP.low ? h("span", {}, " – ", gbp(pts.estimatedValueGBP.high)) : null)) : h("p", { class: "muted small" }, "Not a member."))),
        h("div", { class: "section" }, h("h2", {}, "Latest activity"), timelineList(c.timeline.slice(0, 8)))],
      points: () => pts ? [h("div", { class: "grid" }, kpi("Available", int(pts.available), "Redeemable now", { feature: true, icon: "points" }), kpi("Legacy", int(pts.legacy), int(pts.legacyExpiring30d) + " expiring ≤30 days"), kpi("V4", int(pts.v4)), kpi("Pending", int(pts.pending), "Awaiting delivery & maturity"),
          kpi("Lifetime earned", int(pts.earned)), kpi("Redeemed", int(pts.redeemed)), kpi("Reversed", int(pts.reversed), "Refunds / cancellations"), kpi("Adjusted", int(pts.adjusted), "Staff adjustments")),
        h("div", { class: "section" }, h("h2", {}, "Points transactions"), table([{ t: "Date", v: (e) => date(e.at) }, { t: "Type", v: (e) => e.type.replace(/_/g, " ") }, { t: "Points", n: 1, v: (e) => (e.points > 0 ? "+" : "") + int(e.points) }, { t: "Reason", sm: 1, v: (e) => e.reason || "—" }, { t: "Order", sm: 1, v: (e) => e.order || "—" }, { t: "By", sm: 1, v: (e) => e.by }], c.ledger))]
        : [h("p", { class: "muted" }, "This customer is not a loyalty member, so there is no points account.")],
      orders: () => [h("div", { class: "grid" }, kpi("Orders", int(c.purchases.count)), kpi("Lifetime spend", gbp(c.purchases.lifetimeSpendGBP), "Shopify · net of refunds, excl. test orders"), kpi(scopeLbl(c, "Net paid (after refunds)"), gbp(c.purchases.netPaidGBP)), kpi(scopeLbl(c, "Average order"), gbp(c.purchases.averageOrderGBP))), coverageNote(c),
        !shopOk ? h("div", { class: "notice" }, "Shopify data unavailable: " + c.sources.shopify.reason) : c.sources.shopify.ordersTruncated ? h("div", { class: "notice" }, "Showing the latest 100 orders.") : null,
        h("div", { class: "section" }, c.purchases.orders.length ? c.purchases.orders.map(orderCard) : h("p", { class: "muted" }, shopOk ? "No orders visible. Shopify shows orders from the last 60 days unless read_all_orders is granted." : ""))],
      delivery: () => [c.purchases.deliverySummary && Object.keys(c.purchases.deliverySummary).length ? h("div", { class: "meta section" }, Object.entries(c.purchases.deliverySummary).map(([k, n]) => h("span", {}, deliveryChip(k), " " + n))) : null,
        c.purchases.exceptions && c.purchases.exceptions.length ? h("div", { class: "notice", role: "alert" }, c.purchases.exceptions.length + " order(s) need review: " + c.purchases.exceptions.map((e) => e.order + " (" + e.flags.map((f) => FLAGS[f] || f).join(", ") + ")").join("; ")) : null, coverageNote(c),
        h("div", { class: "notice" }, "Delivered means verified: reported by the carrier through Shopify, or confirmed by authorised staff. Dispatch alone is never treated as delivery."),
        table([{ t: "Order", v: (o) => o.name }, { t: "Status", v: (o) => deliveryChip(o.delivery) }, { t: "Dispatched", v: (o) => (o.fulfillments[0] ? day(o.fulfillments[0].createdAt) : "—") },
          { t: "Carrier & tracking", sm: 1, v: (o) => (o.fulfillments.flatMap((f) => f.tracking).length ? o.fulfillments.flatMap((f) => f.tracking).map((t) => h("div", {}, t.company || "Carrier", " ", t.url && /^https:\/\//.test(t.url) ? h("a", { href: t.url, target: "_blank", rel: "noopener noreferrer" }, t.number || "track") : t.number || "")) : "—") },
          { t: "Verified delivery", v: (o) => (o.deliveryVerifiedBy ? h("span", {}, day(o.fulfillments.find((f) => f.deliveredAt)?.deliveredAt || o.v4?.deliveredAt), h("br"), h("span", { class: "muted small" }, o.deliveryVerifiedBy === "carrier" ? "carrier" : "staff confirmed")) : "—") },
          { t: "Return", sm: 1, v: (o) => (o.returns === null ? h("span", { class: "unavail" }, "Unavailable") : o.returns.length ? o.returns.map((r) => r.status.toLowerCase()).join(", ") : "—") },
          { t: "Points mature", sm: 1, v: (o) => (o.v4 ? (o.v4.status === "matured" ? "Matured" : o.v4.maturesAt ? day(o.v4.maturesAt) : "After verified delivery") : "—") }], c.purchases.orders, null, { empty: "No orders to show." }),
        h("div", { class: "section" }, h("h2", {}, "Delivery Privilege"), privilegePanel(c.deliveryPrivilege, shopOk))],
      rewards: () => [h("h2", {}, "Rewards"), table([{ t: "Reward", v: (r) => h("span", {}, r.rewardId.replace(/_/g, " "), " ", h("span", { class: "chip" + (r.scheme === "v4" ? " gold" : "") }, r.scheme)) }, { t: "Value", n: 1, v: (r) => gbp(r.valueGBP) }, { t: "Points", n: 1, v: (r) => int(r.pointsSpent) },
          { t: "Status", v: (r) => h("span", { class: "chip " + (r.usage === "used_verified" ? "ok" : r.usage === "failed" ? "bad" : "warn") }, r.usage === "used_verified" ? "Used on " + r.usedOn : r.usage === "issued_usage_not_verified" ? "Issued · use not verified" : r.usage) }, { t: "Code", sm: 1, v: (r) => h("span", { class: "mono" }, r.code || "—") }, { t: "Issued", sm: 1, v: (r) => day(r.createdAt) }], c.rewards.vouchers, null, { empty: "No rewards issued." }),
        h("div", { class: "cols section" },
          h("div", { class: "panel" }, h("h2", {}, "Referrals"), c.rewards.referrals ? h("div", {}, h("dl", { class: "kv" }, h("dt", {}, "Referred by"), h("dd", {}, c.rewards.referrals.referredBy || "—")),
            table([{ t: "Friend", v: (r) => r.email }, { t: "Joined reward", v: (r) => (r.signupRewarded ? "Yes" : "No") }, { t: "Purchase reward", v: (r) => (r.purchaseRewarded ? "Yes" : "No") }, { t: "Date", v: (r) => day(r.createdAt) }], c.rewards.referrals.referred, null, { empty: "No referrals made." })) : h("p", { class: "muted small" }, "Not a member.")),
          h("div", { class: "panel" }, h("h2", {}, "Birthday & benefits"), h("dl", { class: "kv" }, h("dt", {}, "Birthday on file"), h("dd", {}, c.rewards.birthday.onFile ? "Yes" : "No"), h("dt", {}, "Birthday reward"), h("dd", {}, "Automation not enabled")),
            h("div", { class: "section" }, table([{ t: "Benefit", v: (b) => String(b.benefit).replace(/_/g, " ") }, { t: "Status", v: (b) => b.status }, { t: "Requested", v: (b) => day(b.requested_at) }], c.rewards.benefitRequests, null, { empty: "No benefit requests." }))))],
      fragrance: () => [h("div", { class: "cols" },
        h("div", { class: "panel" }, h("h2", {}, "Purchased fragrances"), c.fragrance.purchased.length ? table([{ t: "Fragrance", v: (f) => f.title }, { t: "Bottles", n: 1, v: (f) => int(f.qty) }], c.fragrance.purchased) : h("p", { class: "muted small" }, shopOk ? "No purchases visible." : "Unavailable"),
          c.fragrance.favourite ? h("p", { class: "small" }, "Most purchased: ", h("b", {}, c.fragrance.favourite)) : null),
        h("div", { class: "panel" }, h("h2", {}, "Saved preferences"), c.fragrance.preferences.length ? h("dl", { class: "kv" }, c.fragrance.preferences.flatMap((x) => [h("dt", {}, x.dimension.replace(/_/g, " ")), h("dd", {}, x.value.replace(/_/g, " "))])) : h("p", { class: "muted small" }, "No fragrance profile saved."),
          h("p", { class: "small muted" }, int(c.fragrance.favourites.length), " favourites · ", int(c.fragrance.wishlist.length), " wishlist items")))],
      timeline: () => [timelineList(c.timeline)],
    };
    function timelineList(items) { return items.length ? h("ul", { class: "timeline" }, items.map((e) => h("li", {}, h("span", { class: "d" }, day(e.at)), h("span", { class: "dot" }, icon(KIND_ICON[e.kind] || "overview")), h("span", {}, e.title, e.detail ? h("div", { class: "x" }, e.detail) : null)))) : h("p", { class: "muted small" }, "No activity recorded."); }
    function privilegePanel(dp, ok) {
      if (!ok) return h("p", { class: "unavail" }, "Unavailable (Shopify not reachable).");
      if (!dp || typeof dp !== "object") return h("p", { class: "muted small" }, "No Delivery Privilege recorded for this customer.");
      const v = (k) => (dp[k] === undefined || dp[k] === null || dp[k] === "" ? "—" : String(dp[k]));
      const use = dp.usage === "used_verified" ? h("span", { class: "chip ok" }, "Used" + (dp.usedOn ? " on " + dp.usedOn : "")) : dp.usage === "unused" ? h("span", { class: "chip info" }, "Not used yet") : h("span", { class: "chip ghost" }, String(dp.usage || dp.status || "—").replace(/_/g, " "));
      return h("div", { class: "panel" }, h("dl", { class: "kv" }, h("dt", {}, "Status"), h("dd", {}, v("status"), " ", use), h("dt", {}, "Issued"), h("dd", {}, dp.issued_at ? day(dp.issued_at) : "—"),
        h("dt", {}, "Expires"), h("dd", {}, dp.expires_at ? day(dp.expires_at) : "—"), h("dt", {}, "Code"), h("dd", { class: "mono" }, v("code")), h("dt", {}, "Minimum order"), h("dd", {}, dp.min_subtotal_gbp != null ? gbp(Number(dp.min_subtotal_gbp)) : "—"),
        h("dt", {}, "Earned from order"), h("dd", { class: "mono" }, v("source_order_id")), h("dt", {}, "Eligible spend"), h("dd", {}, dp.source_eligible_gbp != null ? gbp(Number(dp.source_eligible_gbp)) : "—"),
        h("dt", {}, "Refunded on source"), h("dd", {}, dp.refunded_gbp ? gbp(Number(dp.refunded_gbp)) : "—"), dp.revoked_reason ? [h("dt", {}, "Revoked"), h("dd", {}, v("revoked_reason"))] : null));
    }
    render(h("div", { class: "head" }, h("a", { href: "#/customers", class: "btn2" }, icon("back"), "Customers"),
      h("div", { class: "meta" }, shopOk ? h("span", {}, "Shopify refreshed " + date(c.sources.shopify.refreshedAt)) : h("span", { class: "chip warn" }, "Shopify unavailable"), h("button", { class: "btn2", type: "button", onclick: () => { location.hash = "#/customer/" + encodeURIComponent(key) + "?fresh=1"; } }, icon("refresh"), "Refresh"))),
      hero, tabBar, body);
    paint();
  }

  // ---------- Boot ----------
  ["click", "keydown", "pointermove"].forEach((ev) => document.addEventListener(ev, () => { S.lastActive = Date.now(); }, { passive: true }));
  setInterval(() => { if (S.access && Date.now() - S.lastActive > IDLE_MS) signOut("Signed out after 30 minutes of inactivity."); }, 30_000);
  $("signOut").addEventListener("click", () => signOut("You have signed out.")); $("signOut2").addEventListener("click", () => signOut("You have signed out."));
  window.addEventListener("hashchange", route);
  (async () => {
    document.body.classList.add("authshell");
    S.cfg = await (await fetch("/console/config.json", { cache: "no-store" })).json();
    if (S.cfg.environment) { $("env").textContent = S.cfg.environment; $("env").hidden = false; }
    const frag = new URLSearchParams(location.hash.startsWith("#access_token") ? location.hash.slice(1) : "");
    if (frag.get("access_token")) {
      setSession({ access_token: frag.get("access_token"), refresh_token: frag.get("refresh_token"), expires_in: frag.get("expires_in") });
      history.replaceState(null, "", "/console"); const type = frag.get("type");
      return type === "invite" || type === "recovery" ? setPasswordView(type) : mfaStep();
    }
    let rt = null; try { rt = sessionStorage.getItem("athoor_console_rt"); } catch (_) {}
    if (rt) { S.refresh = rt; try { await refreshSession(); if (S.access) return enterConsole(); } catch (_) {} }
    loginView();
  })().catch((e) => render(h("p", { class: "err center pad" }, "The console could not start: " + e.message)));
})();
