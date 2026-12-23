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
      if (k === "class") el.className = v; else if (k === "style") el.style.cssText = String(v); /* CSSOM: allowed under style-src 'self' */ else if (k.startsWith("on")) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? "" : String(v));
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
    out_for_delivery: ["Out for delivery", "info"], delivered_verified: ["Delivered · verified", "ok"], exception: ["Delivery exception", "bad"], cancelled: ["Cancelled", "ghost"], return_in_progress: ["Return in progress", "warn"], returned: ["Returned · completed", "bad"], not_applicable: ["—", "ghost"] };
  const FLAGS = { refunded_points_not_reversed: "Refunded · points not reversed", cancelled_points_not_reversed: "Cancelled · points not reversed", v4_pending_past_maturity: "Points past maturity date", points_reversed_without_shopify_refund: "Points reversed · no Shopify refund", v4_matured_without_verified_delivery: "Matured without verified delivery", points_on_cancelled_order: "Points on cancelled order", delivery_exception: "Delivery exception", return_open: "Return open" };
  const flagChips = (o) => (o.points && o.points.flags.length ? o.points.flags.map((f) => h("span", { class: "chip bad", title: "Reconciliation check" }, FLAGS[f] || f)) : null);
  const ptsLine = (o) => (!o.points ? "—" : o.points.scheme === "none" ? h("span", { class: "muted" }, "No points") : h("span", {}, "+" + o.points.earned, o.points.reversed ? h("span", { class: "muted" }, " · −" + o.points.reversed + " reversed") : null, o.points.scheme === "v4" ? h("span", { class: "muted" }, " · " + o.points.status.replace(/_/g, " ")) : null));
  const coverageNote = (c) => (c.purchases.coverage && !c.purchases.coverage.complete ? h("div", { class: "notice", role: "status" }, c.purchases.coverage.note) : null);
  const scopeLbl = (c, l) => (c.purchases.computedScope === "visible_orders" ? l + " · visible orders" : l);
  const deliveryChip = (d) => (d ? h("span", { class: "chip " + (DELIVERY[d] || ["", "ghost"])[1] }, (DELIVERY[d] || [d])[0]) : h("span", { class: "unavail" }, "—"));
  // Tables without sortable columns become stacked cards on small screens (labels from column titles).
  /** Clickable rows get an accessible name from their visible content (also when inside a collapsed panel). */
  const nameRow = (tr, clickable) => { if (clickable) tr.setAttribute("aria-label", "Open: " + tr.textContent.replace(/\s+/g, " ").trim().slice(0, 90)); return tr; };
  const table = (cols, rows, onRow, opts = {}) => h("div", { class: "wrap" + (!opts.noStack && !cols.some((c) => c.sortKey) ? " stackable" : "") }, h("table", { class: "tbl" },
    h("thead", {}, h("tr", {}, cols.map((c) => h("th", { class: (c.n ? "n " : "") + (c.sm ? "hide-sm" : ""), scope: "col" }, c.sortKey && opts.onSort ? h("button", { type: "button", onclick: () => opts.onSort(c.sortKey), "aria-label": "Sort by " + c.t }, c.t, opts.sort === c.sortKey ? (opts.dir === "asc" ? " ↑" : " ↓") : "") : c.t)))),
    h("tbody", {}, rows.length ? rows.map((r) => nameRow(h("tr", onRow ? { class: "go", tabindex: 0, role: "button", onclick: () => onRow(r), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onRow(r); } } } : {},
      cols.map((c) => h("td", { class: (c.n ? "n " : "") + (c.sm ? "hide-sm" : ""), "data-label": typeof c.t === "string" ? c.t : null }, c.v(r)))), onRow)) : h("tr", {}, h("td", { colspan: cols.length, class: "empty" }, opts.empty || "Nothing recorded.")))));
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
    const forgot = h("button", { class: "btn2", type: "button", style: "margin-top:12px", onclick: () => resetView() }, "Forgot your password?");
    panel("Sign in", msg || "Private access for authorised Athoor staff.", [...field("Email", "email", "email", "username"), ...field("Password", "password", "password", "current-password")], "Continue", async (fd) => {
      const email = String(fd.get("email") || "").trim().toLowerCase();
      try { setSession(await auth("/token?grant_type=password", { body: { email, password: fd.get("password") }, token: S.cfg.supabaseAnonKey })); }
      catch (x) { if (/invalid login credentials/i.test(x.message)) throw new Error("The email or password is not correct. Check both, or use \u201cForgot your password?\u201d below."); throw x; }
      await mfaStep();
    });
    const form = document.querySelector("form.auth"); if (form) form.appendChild(forgot);
  }
  // Password reset: Supabase emails a one-time link back to /console (handled as type=recovery below).
  // The response is identical whether or not the email has an account, and MFA is still required afterwards.
  function resetView() {
    panel("Reset your password", "Enter your staff email. If it has an account, we will email a secure link to choose a new password.", [...field("Email", "email", "email", "username")], "Send reset link", async (fd) => {
      const email = String(fd.get("email") || "").trim().toLowerCase();
      await auth("/recover?redirect_to=" + encodeURIComponent(location.origin + "/console"), { body: { email }, token: S.cfg.supabaseAnonKey });
      loginView("If that email belongs to a staff account, a reset link is on its way. Open it on this device, choose a new password, then sign in.");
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
  // Supabase returns the QR as raw SVG markup (or an unescaped SVG data URL), which browsers will
  // not load as an <img> source. Encode it as a well-formed data URL (allowed by img-src data:).
  function qrSource(qr) {
    const s = String(qr || "").trim();
    if (s.startsWith("<")) return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(s); // raw SVG markup
    const comma = s.indexOf(",");
    if (!s.startsWith("data:image/svg+xml") || comma < 0) return s;
    if (/;base64,/.test(s.slice(0, comma + 1))) return s;
    let svg = s.slice(comma + 1); try { if (/%3C/i.test(svg)) svg = decodeURIComponent(svg); } catch (_) {}
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }
  // RFC 4648 Base32 as authenticator apps expect it: A–Z and 2–7, no padding or spaces.
  function totpKey(secret) {
    const k = String(secret || "").toUpperCase().replace(/[\s=-]/g, "");
    return /^[A-Z2-7]{16,128}$/.test(k) ? k : null;
  }
  async function restartEnrolment(factorId) {
    await auth("/factors/" + factorId, { method: "DELETE" }).catch(() => {});
    await mfaStep();
  }
  function challengeView(factorId, enrolling, totp) {
    let extra = null;
    if (enrolling) {
      const key = totpKey(totp && totp.secret);
      if (!key) { restartEnrolment(factorId).catch((e) => render(h("p", { class: "err center pad" }, "Set-up could not start: " + e.message))); return; }
      const img = h("img", { src: qrSource(totp.qr_code), alt: "Authenticator set-up QR code", width: 176, height: 176 });
      const qrNote = h("p", { class: "small muted", hidden: true }, "The QR code could not be shown. Use the set-up key below instead.");
      img.addEventListener("error", () => { img.hidden = true; qrNote.hidden = false; });
      const copied = h("span", { class: "small muted", role: "status", "aria-live": "polite" });
      const copy = h("button", { class: "btn2", type: "button", onclick: async () => {
        try { await navigator.clipboard.writeText(key); copied.textContent = " Copied. Paste it into your authenticator app, then clear your clipboard."; }
        catch (_) { copied.textContent = " Copy is not available in this browser; type the key shown above."; }
      } }, "Copy key");
      const fresh = h("button", { class: "btn2", type: "button", style: "margin-left:8px", onclick: () => restartEnrolment(factorId) }, "Start again with a new key");
      extra = h("div", {},
        h("p", { class: "small" }, "Scan this code with your authenticator app, then enter the 6-digit code."),
        h("div", { class: "qr" }, img), qrNote,
        h("p", { class: "small muted" }, "Can't scan? In your authenticator app choose “Enter a setup key”, type of key “Time based”, and enter:"),
        h("code", { class: "secret", "aria-label": "Set-up key" }, key.replace(/(.{4})/g, "$1 ").trim()),
        h("p", {}, copy, fresh, copied),
        h("p", { class: "small muted" }, "Keep this key private. Do not screenshot or share it."));
    }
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
    { id: "operations", t: "Operations", i: "reward", roles: ["owner", "manager", "support"] },
    { id: "audit", t: "Audit history", i: "audit", roles: ["owner", "manager"] },
    { id: "staff", t: "Staff", i: "staff", roles: ["owner"] },
    { id: "finance", t: "Finance", i: "analytics", roles: ["owner"] },
    { id: "inventory", t: "Inventory", i: "order", roles: ["owner", "manager"] },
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
    const run = { overview: () => overviewView(new URLSearchParams(qs || "")), customers: () => customersView(new URLSearchParams(qs || "")), customer: () => customerView(decodeURIComponent(arg || ""), new URLSearchParams(qs || "")), liabilities: liabilitiesView, analytics: () => analyticsView(new URLSearchParams(qs || "")), audit: auditView, staff: staffView, operations: operationsView, finance: financeView, inventory: inventoryView }[sec] || (() => overviewView(new URLSearchParams()));
    render(h("p", { class: "muted center pad" }, "Loading…"));
    Promise.resolve(run()).catch((e) => { if (e.message !== "unauthorised") render(h("h1", {}, "Unable to load"), h("p", { class: "err" }, e.message)); });
  }

  // ---------- Owner-only financial model (Addendum 02 §5) ----------
  const WARN = { ok: ["OK", "ok"], low: ["Low margin", "warn"], loss: ["Loss-making", "bad"], below_minimum: ["Below approved minimum", "bad"] };
  const OFFER_ST = { approved_active: ["Live", "ok"], approved_inactive: ["Approved · not active", "ghost"], approved_until: ["Live until 11 Jan", "info"] };
  const chipOf = (m, k) => h("span", { class: "chip " + ((m[k] || [k, "ghost"])[1]) }, (m[k] || [k])[0]);
  async function financeView() {
    const F = await api("/console/finance");
    const c = F.config;
    render(head("Finance", "Owner only · provisional figures · " + date(F.generatedAt)),
      F.configSource === "defaults" ? h("div", { class: "notice", role: "status" }, (F.configError ? F.configError + ". " : "") + "Showing the Addendum 02 figures. Edit them in Render → FINANCE_MODEL_CONFIG (owner only).") : null,
      h("div", { class: "section" }, h("h2", {}, "Assumptions"), table([{ t: "Input", v: (r) => r[0] }, { t: "Value", n: 1, v: (r) => r[1] }], [
        ["Landed cost · Identity / Old Money / Gissah D’Aura", gbp(c.landedCostGBP.identity) + " / " + gbp(c.landedCostGBP.oldMoney) + " / " + gbp(c.landedCostGBP.gissah)],
        ["Packaging per bottle (stress)", gbp(c.packagingPerBottleGBP) + " (" + gbp(c.packagingStressPerBottleGBP) + ")"],
        ["Postage per order", gbp(c.postagePerOrderGBP)], ["Delivery charged · free from", gbp(c.deliveryChargeGBP) + " · " + gbp(c.freeDeliveryFromGBP)],
        ["Payment fee", (c.paymentFeePct * 100).toFixed(1) + "% + " + gbp(c.paymentFeeFixedGBP)], ["VAT", (c.vatRate * 100) + "% (price ÷ 6)"],
        ["Reward provision", "5p per point × " + Math.round(c.redemptionRate * 100) + "% redeemed"], ["Low-margin warning below", gbp(c.warnBelowContributionGBP)],
      ])),
      h("div", { class: "section" }, h("h2", {}, "Contribution per order"), table([
        { t: "Product", v: (r) => r.product }, { t: "Offer", v: (r) => r.offer }, { t: "Status", sm: 1, v: (r) => chipOf(OFFER_ST, r.status) },
        { t: "Price", n: 1, v: (r) => gbp(r.priceGBP) }, { t: "Delivery", n: 1, sm: 1, v: (r) => gbp(r.economics.deliveryCollectedGBP) },
        { t: "Points", n: 1, sm: 1, v: (r) => int(r.economics.pointsEarned) }, { t: "Contribution", n: 1, v: (r) => gbp(r.economics.contributionGBP) },
        { t: "At £3 packaging", n: 1, sm: 1, v: (r) => gbp(r.economics.contributionStressGBP) }, { t: "Check", v: (r) => chipOf(WARN, r.warning) },
      ], F.offers)),
      h("div", { class: "section" }, h("h2", {}, "Active Shopify discount codes"),
        F.discounts === null ? h("p", { class: "unavail" }, F.discountsError || "Unavailable") : F.discounts.length === 0 ? h("p", { class: "muted small" }, "No active codes.") :
        table([{ t: "Code", v: (d) => d.code }, { t: "Plan", v: (d) => h("span", { class: "chip " + (d.approved ? "ok" : "bad") }, d.approved ? "Approved" : "Not approved") },
          { t: "Detail", v: (d) => d.reason + (d.flags.length ? " · " + d.flags.join(" · ") : "") },
          { t: "Lowest price", sm: 1, v: (d) => d.lowestPrices.length ? d.lowestPrices.filter((p) => /50ML$/.test(p.sku)).map((p) => p.sku.replace("MAL-", "").replace("-50ML", "") + " " + gbp(p.priceGBP)).join(", ") : "—" },
          { t: "Used", n: 1, sm: 1, v: (d) => int(d.used) }, { t: "Ends", sm: 1, v: (d) => (d.endsAt ? date(d.endsAt) : h("span", { class: "chip warn" }, "No end date")) }], F.discounts)),
      h("div", { class: "section" }, h("h2", {}, "Break-even"), h("p", { class: "small" }, "Monthly overhead " + gbp(F.breakEven.monthlyOverheadGBP) + ": about " +
        Object.entries(F.breakEven.ordersPerMonthAtFullPrice).map(([k, v]) => v + " full-price " + ({ "MAL-IDE-50ML": "Identity", "MAL-OLM-50ML": "Old Money", "MAL-GDA-50ML": "Gissah D’Aura" }[k] || k) + " orders").join(", or ") + " a month."),
        h("ul", { class: "small muted" }, ...F.notes.map((n) => h("li", {}, n)))));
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
  // ---------- Increment 3: executive overview & analytics ----------
  const SVGNS = "http://www.w3.org/2000/svg";
  const sv = (tag, attrs, ...kids) => { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs || {})) if (v != null) e.setAttribute(k, v); for (const k of kids.flat(Infinity)) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(String(k))); return e; };
  const PRESETS = [["today", "Today"], ["7d", "7D"], ["30d", "30D"], ["90d", "90D"], ["12m", "12M"], ["mtd", "MTD"], ["ytd", "YTD"], ["all", "All time"]];
  const dshort = (d) => new Date(d + (d.length === 7 ? "-01" : "") + "T12:00:00Z").toLocaleDateString("en-GB", d.length === 7 ? { month: "short", year: "2-digit" } : { day: "numeric", month: "short" });
  const dlong = (d) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const rangeLbl = (r) => (r.from === r.to ? dlong(r.from) : dlong(r.from) + " – " + dlong(r.to));
  function execState(p) {
    const saved = JSON.parse(sessionStorage.getItem("athoor.range") || "{}");
    const st = { preset: p.get("preset") || saved.preset || "30d", from: p.get("from") || saved.from || "", to: p.get("to") || saved.to || "" };
    sessionStorage.setItem("athoor.range", JSON.stringify(st)); return st;
  }
  const execQs = (st, fresh) => { const q = new URLSearchParams({ preset: st.preset }); if (st.preset === "custom") { q.set("from", st.from); q.set("to", st.to); } if (fresh) q.set("fresh", "1"); return q.toString(); };
  function filterBar(page, st, data) {
    const go = (patch) => { const n = { ...st, ...patch }; location.hash = "#/" + page + "?" + execQs(n); };
    const f = h("input", { type: "date", value: st.from || data.range.from, max: data.range.to, "aria-label": "From" }), t = h("input", { type: "date", value: st.to || data.range.to, "aria-label": "To" });
    return h("div", { class: "filters", role: "group", "aria-label": "Date range" },
      h("div", { class: "seg" }, PRESETS.map(([k, l]) => h("button", { type: "button", class: st.preset === k ? "on" : "", "aria-pressed": String(st.preset === k), onclick: () => go({ preset: k }) }, l))),
      h("form", { class: "custom", onsubmit: (e) => { e.preventDefault(); if (f.value && t.value && f.value <= t.value) go({ preset: "custom", from: f.value, to: t.value }); } }, f, h("span", { class: "muted" }, "to"), t, h("button", { class: "btn2", type: "submit" }, "Apply")),
      h("button", { class: "btn2", type: "button", onclick: () => { location.hash = "#/" + page + "?" + execQs(st, true); } }, icon("refresh"), "Refresh"));
  }
  const delta = (k, invert) => {
    if (!k || k.value === null || k.value === undefined) return h("span", { class: "delta none" }, "—");
    if (k.previous === null || k.previous === undefined) return h("span", { class: "delta none" }, "No comparison");
    if (k.change === null || k.change === undefined) return h("span", { class: "delta " + (k.value === 0 ? "flat" : "none") }, k.value === 0 ? "No change" : "New · previous 0");
    const up = k.change > 0, good = invert ? !up : up;
    return h("span", { class: "delta " + (k.change === 0 ? "flat" : good ? "good" : "bad") }, (k.change > 0 ? "▲ " : k.change < 0 ? "▼ " : "") + Math.abs(k.change).toLocaleString("en-GB", { maximumFractionDigits: 1 }) + "%");
  };
  const NONE = () => h("span", { class: "none-v" }, "No orders in period");
  const mk = (label, k, fmtv, sub, opts = {}) => kpi(label, k && k.value !== null && k.value !== undefined ? fmtv(k.value) : k ? NONE() : UN(), h("span", { class: "kpisub" }, delta(k, opts.invert), sub ? h("span", { class: "muted" }, " ", sub) : null), opts);
  const ctx = (d) => h("p", { class: "ctx muted small" }, rangeLbl(d.range), d.previous ? " · compared with " + rangeLbl(d.previous) : " · no comparison period", " · Europe/London · GBP");
  function covNotices(d) {
    const c = d.commerce;
    return [!d.sources.shopify.available ? h("div", { class: "notice", role: "status" }, "Shopify data is unavailable (" + d.sources.shopify.reason + "). Commercial figures read “Unavailable”; membership figures come from the loyalty ledger.") : null,
      c && !c.coverage.complete ? h("div", { class: "notice", role: "status" }, c.coverage.note) : null,
      c && c.coverage.complete && d.previous && c.coverage.previousComplete === false ? h("div", { class: "notice", role: "status" }, "The comparison period reaches before Shopify's visible order window, so comparisons are withheld.") : null];
  }
  function lineChart(points, opts) {
    const narrow = window.innerWidth < 600, W = narrow ? 360 : 640, H = narrow ? 230 : 220, P = { l: narrow ? 44 : 52, r: 10, t: 14, b: 28 }, n = points.length;
    const vals = points.flatMap((p) => [p.v, p.p]).filter((v) => v !== null && v !== undefined);
    const max = Math.max(...vals, 0), min = Math.min(0, ...vals); const raw = Math.max((max - min) / 2, 1e-9), mag = Math.pow(10, Math.floor(Math.log10(raw))); const step = max === min ? 1 : [1, 2, 5, 10].map((m) => m * mag).find((x) => x >= raw); const top = max === min ? min + 2 : Math.ceil(max / step) * step;
    const x = (i) => P.l + (n === 1 ? (W - P.l - P.r) / 2 : (i * (W - P.l - P.r)) / (n - 1)), y = (v) => P.t + (H - P.t - P.b) * (1 - (v - min) / (top - min || 1));
    const path = (k) => points.map((p, i) => (p[k] === null || p[k] === undefined ? null : (i ? "L" : "M") + x(i).toFixed(1) + " " + y(p[k]).toFixed(1))).filter(Boolean).join(" ").replace(/^L/, "M");
    const ticks = []; for (let v = min; v <= top + step / 1e6; v += max === min ? 1 : step) ticks.push(v); const grid = ticks.map((v) => [sv("line", { x1: P.l, x2: W - P.r, y1: y(v), y2: y(v), class: "gl" }), sv("text", { x: P.l - 8, y: y(v) + 4, class: "ax", "text-anchor": "end" }, opts.axis(v, step))]);
    const every = Math.max(1, Math.ceil(n / (narrow ? 4 : 7)));
    const tip = h("div", { class: "tip", hidden: true });
    const tipSet = (...k) => tip.replaceChildren(...k.filter((x) => x != null && x !== false)); // replaceChildren would render null as text
    const svg = sv("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": opts.label },
      grid, points.map((p, i) => (i % every === 0 || i === n - 1 ? sv("text", { x: x(i), y: H - 8, class: "ax", "text-anchor": "middle" }, dshort(p.key)) : null)),
      points.some((p) => p.p !== null && p.p !== undefined) ? sv("path", { d: path("p"), class: "prev" }) : null,
      n > 1 ? sv("path", { d: path("v") + ` L${x(n - 1)} ${y(Math.max(min, 0))} L${x(0)} ${y(Math.max(min, 0))} Z`, class: "area" }) : null,
      sv("path", { d: path("v"), class: "line" }), n === 1 ? sv("circle", { cx: x(0), cy: y(points[0].v), r: 4, class: "dot" }) : null);
    const hit = sv("rect", { x: P.l, y: P.t, width: W - P.l - P.r, height: H - P.t - P.b, fill: "transparent", class: "hit" });
    const idxAt = (ev) => { const r = svg.getBoundingClientRect(); const px = ((ev.clientX - r.left) / r.width) * W; return Math.max(0, Math.min(n - 1, Math.round(((px - P.l) / (W - P.l - P.r)) * (n - 1)))); };
    const cursor = sv("line", { class: "cur", y1: P.t, y2: H - P.b, visibility: "hidden" });
    svg.append(cursor, hit);
    let cur = n - 1;
    const showAt = (i) => { cur = i; const p = points[i]; cursor.setAttribute("x1", x(i)); cursor.setAttribute("x2", x(i)); cursor.setAttribute("visibility", "visible");
      tipSet(h("b", {}, dshort(p.key)), h("div", {}, opts.label.split(" ")[0] + " ", opts.fmt(p.v)), p.p !== null && p.p !== undefined ? h("div", { class: "muted" }, (opts.pLabel || "Previous") + " ", opts.fmt(p.p)) : null, p.n !== undefined ? h("div", { class: "muted" }, p.n + " order" + (p.n === 1 ? "" : "s")) : null);
      tip.hidden = false; const r = svg.getBoundingClientRect(); tip.style.left = Math.min(r.width - 150, Math.max(0, (x(i) / W) * r.width - 60)) + "px"; };
    hit.addEventListener("mousemove", (ev) => showAt(idxAt(ev)));
    // Keyboard and screen readers: focus the chart, move with ←/→ (Home/End), Enter opens the drill-down.
    svg.setAttribute("tabindex", "0"); svg.setAttribute("aria-description", "Use the left and right arrow keys to read each period; press Enter to open its orders.");
    svg.addEventListener("keydown", (ev) => { const k = ev.key; if (!["ArrowLeft", "ArrowRight", "Home", "End", "Enter"].includes(k)) return; ev.preventDefault();
      if (k === "Enter") { if (opts.onPick) opts.onPick(points[cur]); return; }
      const i = k === "Home" ? 0 : k === "End" ? n - 1 : Math.max(0, Math.min(n - 1, cur + (k === "ArrowRight" ? 1 : -1))); showAt(i);
      const p = points[i]; say(dshort(p.key) + ": " + opts.label + " " + opts.fmt(p.v) + (p.p !== null && p.p !== undefined ? ", " + (opts.pLabel || "previous") + " " + opts.fmt(p.p) : "")); });
    svg.addEventListener("blur", () => { tip.hidden = true; cursor.setAttribute("visibility", "hidden"); });
    hit.addEventListener("mouseleave", () => { tip.hidden = true; cursor.setAttribute("visibility", "hidden"); });
    if (opts.onPick) hit.addEventListener("click", (ev) => opts.onPick(points[idxAt(ev)]));
    const legend = h("div", { class: "legend small muted" }, h("span", { class: "k line" }), " This period ", points.some((p) => p.p !== null && p.p !== undefined) ? [h("span", { class: "k prev" }), " " + (opts.pLabel || "Previous period")] : null);
    const data = h("details", { class: "data" }, h("summary", {}, "View as table"), table([{ t: "Period", v: (p) => dshort(p.key) }, { t: opts.label, n: 1, v: (p) => opts.fmt(p.v) }, { t: opts.pLabel || "Previous", n: 1, sm: 1, v: (p) => (p.p === null || p.p === undefined ? "—" : opts.fmt(p.p)) }],
      points, opts.onPick ? (p) => opts.onPick(p) : null));
    return h("div", { class: "chartbox" }, h("div", { class: "chartwrap" }, svg, tip), legend, data);
  }
  function bars(rows, opts) { // rows: {label, value, sub?, href?}
    const max = Math.max(1, ...rows.map((r) => r.value || 0));
    if (!rows.length) return h("p", { class: "muted small" }, opts.empty || "Nothing in this period.");
    return h("ul", { class: "bars" }, rows.map((r) => h("li", {}, (r.href ? (c) => h("a", { href: r.href, title: "Open matching customers" }, c) : (c) => c)(h("span", { class: "bl" }, r.label)),
      h("span", { class: "bt", "aria-hidden": "true" }, (() => { const i = h("i", {}); i.style.width = Math.max(2, (100 * (r.value || 0)) / max).toFixed(1) + "%"; return i; })()), h("span", { class: "bv" }, opts.fmt(r.value), r.sub ? h("span", { class: "muted" }, " · " + r.sub) : null))));
  }
  function drillList(d, bucketKey) {
    const rows = d.commerce.orders.filter((o) => o.bucket === bucketKey);
    return h("div", { class: "panel drill" }, h("h3", {}, "Orders · " + dshort(bucketKey)), table([{ t: "Order", v: (o) => o.name }, { t: "Placed", sm: 1, v: (o) => date(o.createdAt) },
      { t: "After discounts", n: 1, v: (o) => (o.cancelled ? h("span", { class: "chip bad" }, "Cancelled") : gbp(o.netGBP)) }, { t: "Delivery", sm: 1, v: (o) => deliveryChip(o.delivery) }],
      rows, (o) => { if (o.customerId) location.hash = "#/customer/" + o.customerId; }, { empty: "No orders in this period." }), h("p", { class: "small muted" }, "Select an order to open the customer’s profile. Refunds are dated when issued, so a day’s net sales can differ from its orders."));
  }
  const tierRows = (d) => d.membership.tiers.map((t) => ({ label: TIERS[t.tier] || t.tier, value: t.count, href: "#/customers?member=yes&tier=" + t.tier }));
  const DEF = (d) => h("details", { class: "defs small" }, h("summary", {}, "How figures are calculated"), h("dl", { class: "kv" }, Object.entries({ "Gross sales": d.definitions.grossSales, "Net sales": d.definitions.netSales, "Average order value": d.definitions.aov, Exclusions: d.definitions.excluded, "New customer": d.definitions.newCustomer, "Lifetime spend": d.definitions.lifetimeSpend }).map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])));
  function bridge(c) {
    const k = c.kpis, row = (l, v, cls) => h("div", { class: "br " + (cls || "") }, h("span", {}, l), h("span", {}, v));
    return h("div", { class: "panel" }, h("h2", {}, "Gross to net"),
      row("Gross sales", gbp(k.grossSales.value)), row("Discounts", h("span", {}, "−", gbp(k.discounts.value)), "neg"), row("Refunds", h("span", {}, "−", gbp(k.refunds.value)), "neg"),
      row("Net sales", gbp(k.netSales.value), "tot"), row("Delivery charges", gbp(k.delivery.value), "aside"), row("Tax", gbp(k.tax.value), "aside"),
      h("p", { class: "small muted" }, int(k.cancelled.value) + " cancelled · " + int(c.coverage.testOrdersExcluded) + " test and " + int(c.coverage.syntheticOrdersExcluded || 0) + " synthetic QA order(s) excluded · refund rate " + (k.refundRate.value === null ? "—" : k.refundRate.value + "%")));
  }
  async function overviewView(p) {
    const st = execState(p || new URLSearchParams()); const d = await api("/console/executive?" + execQs(st, p && p.get("fresh")));
    const c = d.commerce, k = c ? c.kpis : {}, L = d.liabilities;
    const drill = h("div", {});
    const pts = c ? c.series.points.map((s) => ({ key: s.key, v: s.netSales, p: s.previousNetSales, n: s.orders })) : [];
    render(head("Executive overview", d.sources.shopify.available && d.sources.shopify.refreshedAt ? "Shopify refreshed " + date(d.sources.shopify.refreshedAt) : ""), filterBar("overview", st, d), ctx(d), covNotices(d),
      h("div", { class: "grid kpis" }, mk("Net sales", k.netSales, gbp, null, { feature: true, icon: "liabilities" }), mk("Orders", k.orders, int, null, { icon: "order" }), mk("Average order", k.aov, gbp),
        mk("New customers", k.newCustomers, int, null, { icon: "customers" }), mk("Returning customers", k.returningRate, (v) => v + "%", k.purchasingCustomers && k.purchasingCustomers.value !== null ? "of " + k.purchasingCustomers.value + " buyers" : null),
        kpi("Outstanding liability", h("span", {}, gbp(L.totals.currentLiabilityGBP.low), " – ", gbp(L.totals.currentLiabilityGBP.high)), h("span", { class: "muted" }, "Points + issued vouchers · as of now"), { icon: "points" })),
      c ? h("div", { class: "cols w" }, h("div", { class: "panel" }, h("h2", {}, "Net sales"), lineChart(pts, { label: "Net sales", fmt: gbp, axis: (v, st) => "£" + v.toLocaleString("en-GB", { maximumFractionDigits: st < 1 ? 2 : 0 }), onPick: (pt) => { drill.replaceChildren(drillList(d, pt.key)); drill.scrollIntoView({ behavior: "smooth", block: "nearest" }); } }), drill), bridge(c)) : null,
      h("div", { class: "cols" },
        h("div", { class: "panel" }, h("h2", {}, "Top fragrances"), c ? bars(c.fragrances.slice(0, 5).map((f) => ({ label: f.title, value: f.netGBP, sub: f.quantity + " bottle" + (f.quantity === 1 ? "" : "s") })), { fmt: gbp }) : UN(), h("p", { class: "small" }, h("a", { href: "#/analytics?" + execQs(st) }, "Full analytics"))),
        h("div", { class: "panel" }, h("h2", {}, "The Athoor Privilege"), h("div", { class: "mini" }, mk("New members", d.membership.newMembers, int), mk("Points earned", d.membership.earned, int), mk("Points redeemed", d.membership.redeemed, int)),
          bars(tierRows(d), { fmt: int, empty: "No members yet." }), h("p", { class: "small muted" }, "Tier mix is current, not period-based. Liability is valued under the approved rules; pending V4 points are potential exposure only. ", h("a", { href: "#/liabilities" }, "Breakdown")))),
      DEF(d));
  }
  function retentionSection(c) {
    const R = c.retention, F = R.frequency, known = F.one + F.two + F.threePlus;
    const tr = R.trend.map((t) => ({ key: t.key, v: t.rate, n: t.buyers }));
    return h("div", { class: "section" }, h("h2", {}, "Retention & repeat purchase"),
      h("div", { class: "grid kpis" }, kpi("Repeat-purchase rate", R.repeatRate === null ? NONE() : R.repeatRate + "%", "buyers with 2+ visible orders"), kpi("Median days between orders", R.medianDaysBetween === null ? h("span", { class: "none-v" }, "No repeat orders") : int(R.medianDaysBetween)),
        kpi("Unknown history", int(F.unknownHistory), "older orders hidden by Shopify")),
      h("div", { class: "cols" },
        h("div", { class: "panel" }, h("h3", {}, "Order frequency (visible orders)"), known ? bars([["1 order", F.one], ["2 orders", F.two], ["3+ orders", F.threePlus]].map(([l, v]) => ({ label: l, value: v })), { fmt: int }) : h("p", { class: "muted small" }, "No orders in period."),
          h("p", { class: "small muted" }, "Customers whose older orders Shopify hides are excluded from frequency and cohorts until read_all_orders is granted.")),
        h("div", { class: "panel" }, h("h3", {}, "Monthly cohorts"), table([{ t: "First order", v: (r) => dshort(r.month) }, { t: "Customers", n: 1, v: (r) => int(r.size) }, ...[1, 2, 3].map((m) => ({ t: "M+" + m, n: 1, v: (r) => r.retained[m - 1].pct + "%" }))], R.cohorts, null, { empty: "No new-customer cohorts in this period." }),
          h("p", { class: "small muted" }, "Share of each first-order cohort that ordered again 1, 2 or 3 months later. Recent cohorts have not had time to return."))),
      h("div", { class: "panel" }, h("h3", {}, "Returning-customer share"), tr.some((t) => t.n) ? lineChart(tr, { label: "Returning share", fmt: (v) => (v === null ? "—" : v + "%"), axis: (v) => Math.round(v) + "%" }) : h("p", { class: "muted small" }, "No orders in period.")));
  }
  function liabilityTrend(L) {
    if (!L) return null;
    const pts = L.points.map((p) => ({ key: p.month, v: Math.round((p.legacyGBP.high + p.v4GBP) * 100) / 100, p: p.pendingPotentialGBP }));
    const R = L.reconciliation, ok = R.ledgerLegacy === R.liveLegacy && R.ledgerV4 === R.liveV4;
    return h("div", { class: "section" }, h("h2", {}, "Liability trend (month-end)"),
      h("div", { class: "panel" }, lineChart(pts, { label: "Points liability", pLabel: "Pending potential", fmt: gbp, axis: (v, st) => "£" + v.toLocaleString("en-GB", { maximumFractionDigits: st < 1 ? 2 : 0 }) }),
        table([{ t: "Month end", v: (p) => dshort(p.month) }, { t: "Legacy points", n: 1, sm: 1, v: (p) => int(p.legacyPoints) }, { t: "Legacy value", n: 1, v: (p) => h("span", {}, gbp(p.legacyGBP.low), " – ", gbp(p.legacyGBP.high)) }, { t: "V4 value", n: 1, v: (p) => gbp(p.v4GBP) },
          { t: "Vouchers issued in month", n: 1, sm: 1, v: (p) => gbp(p.vouchersIssuedGBP) }, { t: "Pending potential", n: 1, sm: 1, v: (p) => gbp(p.pendingPotentialGBP) }], L.points.slice().reverse()),
        h("p", { class: "small muted" }, "Rebuilt from the points ledger at each Europe/London month end; scheme is taken from the lot an earn created, the reward a spend bought, or the V4 order a clawback reversed. Line shows legacy (upper value) + V4 points; dashed line shows pending V4 potential (an upper bound: return dates are not recorded). Issued vouchers are shown as issued in each month, because their later use dates are not recorded. ",
          ok ? "The latest month end reconciles exactly with today's point lots." : h("b", {}, "The latest month end differs from today's lots (ledger " + R.ledgerLegacy + "/" + R.ledgerV4 + " vs lots " + R.liveLegacy + "/" + R.liveV4 + ")."))));
  }
  async function analyticsView(p) {
    const st = execState(p || new URLSearchParams()); const d = await api("/console/executive?" + execQs(st, p && p.get("fresh")));
    const c = d.commerce, k = c ? c.kpis : {}, m = d.membership;
    let loyalty = null; try { loyalty = await api("/analytics?start=" + encodeURIComponent(d.range.from + "T00:00:00.000Z") + "&end=" + encodeURIComponent(d.range.to + "T23:59:59.999Z")); } catch { loyalty = null; }
    const memPts = m.series.map((s) => ({ key: s.key, v: s.earned, p: s.redeemed }));
    const DL = (x) => (DELIVERY[x] || [x])[0];
    render(head("Analytics", d.sources.shopify.available && d.sources.shopify.refreshedAt ? "Shopify refreshed " + date(d.sources.shopify.refreshedAt) : ""), filterBar("analytics", st, d), ctx(d), covNotices(d),
      h("div", { class: "section" }, h("h2", {}, "Sales"), h("div", { class: "grid kpis" }, mk("Gross sales", k.grossSales, gbp), mk("Discounts", k.discounts, gbp, null, { invert: true }), mk("Refunds", k.refunds, gbp, null, { invert: true }), mk("Net sales", k.netSales, gbp, null, { feature: true }), mk("Delivery charges", k.delivery, gbp), mk("Average order", k.aov, gbp))),
      h("div", { class: "section" }, h("h2", {}, "Customers"), h("div", { class: "grid kpis" }, mk("Buying customers", k.purchasingCustomers, int), mk("New customers", k.newCustomers, int), mk("Returning", k.returningCustomers, int), mk("Returning rate", k.returningRate, (v) => v + "%"),
        mk("New Shopify accounts", k.newAccounts, int, "acquisition"), kpi("Guest orders", c ? int(c.guestOrders) : UN(), "No customer account")), h("p", { class: "small" }, h("a", { href: "#/customers?sort=joined&dir=desc" }, "Newest customers in Customer 360"))),
      h("div", { class: "cols" },
        h("div", { class: "panel" }, h("h2", {}, "Fragrance performance"), c ? table([{ t: "Fragrance", v: (f) => f.title }, { t: "Bottles", n: 1, v: (f) => int(f.quantity) }, { t: "Orders", n: 1, sm: 1, v: (f) => int(f.orders) }, { t: "Net (after discounts)", n: 1, v: (f) => gbp(f.netGBP) }], c.fragrances, null, { empty: "No fragrance sales in this period." }) : UN()),
        h("div", { class: "panel" }, h("h2", {}, "Discount codes"), c ? table([{ t: "Code", v: (x) => h("span", { class: "mono" }, x.code) }, { t: "Orders", n: 1, v: (x) => int(x.orders) }, { t: "Discount given", n: 1, v: (x) => h("span", {}, gbp(x.amountGBP), x.estimated ? h("span", { class: "muted" }, " est.") : null) }], c.discountCodes, null, { empty: "No discount codes used in this period." }) : UN(),
          c ? h("p", { class: "small muted" }, "Amounts use Shopify’s own discount allocations. “est.” marks multi-code orders where Shopify returned no code allocation, split evenly. Automatic discounts appear in the total only.") : null)),
      h("div", { class: "cols" },
        h("div", { class: "panel" }, h("h2", {}, "Points earned vs redeemed"), lineChart(memPts, { pLabel: "Redeemed", label: "Earned points", fmt: (v) => int(v), axis: (v, st) => v.toLocaleString("en-GB", { maximumFractionDigits: st < 1 ? 1 : 0 }) }), h("p", { class: "small muted" }, "From the loyalty ledger (complete history). Expired " + m.expired.value + " · reversed " + m.reversed.value + ".")),
        h("div", { class: "panel" }, h("h2", {}, "Delivery status"), c ? bars(Object.entries(c.delivery).map(([s, n]) => ({ label: DL(s), value: n, href: "#/customers?delivery=" + s })), { fmt: int, empty: "No orders in this period." }) : UN(), h("p", { class: "small muted" }, "Orders placed in the period. Delivered means verified by the carrier or confirmed by staff. Returns read from Shopify."))),
      h("div", { class: "section" }, h("h2", {}, "The Athoor Privilege"), h("div", { class: "grid kpis" }, mk("New members", m.newMembers, int), mk("Points earned", m.earned, int), mk("Points redeemed", m.redeemed, int),
        kpi("Redemption rate", loyalty ? pct(loyalty.redemption.redemptionRate, 100) : UN(), "members who redeemed"), kpi("Enrolled", loyalty ? pct(loyalty.engagement.enrolledPct) : UN(), "of customers"), kpi("Active", loyalty ? pct(loyalty.engagement.activePct) : UN(), "in period")),
        h("div", { class: "panel" }, h("h3", {}, "Tier mix (current)"), bars(tierRows(d), { fmt: int, empty: "No members yet." }))),
      c ? retentionSection(c) : null, liabilityTrend(d.liabilityHistory),
      DEF(d));
  }

  // ---------- Shared bottle pool (inventory) ----------
  const INV_KIND = { seed: "Physical count set", stock_take: "Stock take", manual_adjustment: "Adjustment", shopify_decrease: "Left stock (dispatch / cancellation)", return_restock: "Return restocked", quarantine_add: "Held for review", quarantine_accept: "Held bottles accepted", quarantine_discard: "Held bottles discarded" };
  const INV_RUN = { settled: ["Up to date", "ok"], paused: ["Paused", "ghost"], busy: ["Busy", "ghost"], not_seeded: ["Not started", "warn"], catalogue_invalid: ["Stopped: Shopify set-up", "bad"], unsettled: ["Retrying", "warn"], lease_lost: ["Interrupted", "warn"], error: ["Failed · will retry", "bad"] };
  const FR = [["GDA", "Gissah D’Aura"], ["OLM", "Old Money"], ["IDE", "Identity"]];
  async function inventoryView() {
    const I = await api("/console/inventory");
    const reload = () => route();
    const acts = [];
    if (!S.me.operationsEnabled) acts.push(h("span", { class: "chip ghost" }, "Read-only"));
    if (I.seeded && canAct("owner", "manager")) {
      acts.push(h("button", { class: "btn2", type: "button", onclick: () => actionDialog({ title: "Stock take or adjustment",
        intro: "Count every bottle on the shelf, including bottles packed for orders not yet dispatched. Buy 2, Buy 3 and House Collection stock is calculated from these counts automatically.",
        fields: [{ name: "fragrance", label: "Fragrance", type: "select", options: FR }, { name: "mode", label: "Change", type: "select", options: [["set", "Stock take: set the count to"], ["add", "Add bottles (delivery, return restocked by hand)"], ["remove", "Remove bottles (damaged, samples, lost)"]] },
          { name: "bottles", label: "Bottles", type: "number", step: 1, inputmode: "numeric" }, { name: "reason", label: "Reason (required)", type: "textarea" }], confirm: "Record",
        submit: async (fd, k) => { const n = Number(fd.bottles); if (!Number.isInteger(n) || n < 0) throw new Error("Enter a whole number of bottles."); await apiPost("/console/inventory/adjust", { fragrance: fd.fragrance, mode: fd.mode, bottles: n, reason: fd.reason }, k); reload(); } }) }, icon("points"), "Stock take / adjust"));
      acts.push(h("button", { class: "btn2", type: "button", onclick: async () => { await apiPost("/console/inventory/run", {}, newKey()); say("Rebalance queued."); setTimeout(reload, 4000); } }, icon("refresh"), "Rebalance now"));
    }
    if (I.seeded && canAct("owner")) {
      acts.push(h("button", { class: "btn2", type: "button", onclick: () => actionDialog({ title: I.paused ? "Resume automatic rebalancing" : "Pause automatic rebalancing",
        intro: I.paused ? "Pools will be moved in Shopify to match the targets below. Check the targets first." : "Stock keeps being tracked, but nothing is written to Shopify until you resume.", confirm: I.paused ? "Resume" : "Pause",
        submit: async (_fd, k) => { await apiPost("/console/inventory/rules", { version: I.rulesVersion, rules: { ...I.rules, paused: !I.paused } }, k); reload(); } }) }, I.paused ? "Resume" : "Pause"));
      acts.push(h("button", { class: "btn2", type: "button", onclick: () => rulesDialog(I, reload) }, "Allocation rules"));
    }
    const fr = (k) => (FR.find((f) => f[0] === k) || [k, k])[1];
    render(head("Inventory", I.seeded ? (I.paused ? h("span", { class: "chip ghost" }, "Paused · tracking only") : h("span", { class: "chip ok" }, "Automatic")) : h("span", { class: "chip warn" }, "Not started")),
      h("p", { class: "muted small" }, "One shared stock of bottles. Every purchase option has its own pool in Shopify; the pools never add up to more bottles than you hold, so nothing can be oversold. Pools refill automatically after each sale."),
      I.previewError ? h("div", { class: "notice", role: "status" }, "Shopify could not be read: " + I.previewError) : null,
      I.alerts.length ? h("div", { class: "section" }, I.alerts.map((a) => h("div", { class: "notice" + (a.level === "critical" ? " bad" : ""), role: "status" }, a.message))) : null,
      acts.length ? h("div", { class: "rowacts" }, acts) : null,
      !I.seeded ? seedPanel(I, reload) : null,
      h("div", { class: "section" }, h("h2", {}, "Bottles"), table([{ t: "Fragrance", v: (r) => r.name }, { t: "Physical count", n: 1, v: (r) => int(r.physical) }, { t: "In open orders", n: 1, v: (r) => int(r.unavailable) }, { t: "Free to sell", n: 1, v: (r) => int(r.free) },
        { t: "Held for review", n: 1, v: (r) => r.quarantined ? h("span", {}, int(r.quarantined), canAct("owner") ? h("button", { class: "btn2", type: "button", style: "margin-left:8px", onclick: () => quarantineDialog(r, reload) }, "Review") : null) : "0" }], I.fragrances)),
      h("div", { class: "section" }, h("h2", {}, "Purchase options"), table([{ t: "Option", v: (r) => r.label }, { t: "On sale in Shopify", n: 1, v: (r) => int(r.available) }, { t: "Target", n: 1, v: (r) => (has(r.target) ? int(r.target) : "—") }, { t: "SKU", sm: 1, v: (r) => h("span", { class: "mono" }, r.sku) }], I.options),
        I.problems.length ? h("p", { class: "err" }, "Not safe to write: " + I.problems.join("; ")) : I.pendingWrites ? h("p", { class: "small muted" }, I.pendingWrites + " pool change(s) waiting" + (I.paused ? " (paused)." : ".")) : null),
      h("div", { class: "section" }, h("h2", {}, "Count history"), table([{ t: "When", v: (r) => date(r.at) }, { t: "Fragrance", v: (r) => fr(r.fragrance) }, { t: "Change", v: (r) => INV_KIND[r.kind] || r.kind }, { t: "Bottles", n: 1, v: (r) => (r.physicalDelta > 0 ? "+" : "") + r.physicalDelta + (r.quarantineDelta ? " (held " + (r.quarantineDelta > 0 ? "+" : "") + r.quarantineDelta + ")" : "") }, { t: "Count after", n: 1, v: (r) => int(r.physicalAfter) }, { t: "By · reason", sm: 1, v: (r) => r.actor + (r.reason ? " · " + r.reason : "") }], I.ledger, null, { empty: "No changes yet." })),
      h("div", { class: "section" }, h("h2", {}, "Recent rebalances"), table([{ t: "When", v: (r) => date(r.startedAt) }, { t: "Trigger", sm: 1, v: (r) => r.trigger }, { t: "Result", v: (r) => chipOf(INV_RUN, r.outcome) }, { t: "Pool writes", n: 1, v: (r) => int(r.writes) }], I.runs, null, { empty: "No runs yet." })));
  }
  function seedPanel(I, reload) {
    if (!canAct("owner")) return h("div", { class: "notice", role: "status" }, "The owner must set the physical count to start the bottle pool.");
    return h("div", { class: "panel section" }, h("h3", {}, "Start: set the physical count"), h("p", { class: "small muted" }, "Count every bottle you hold, including bottles packed for orders not yet dispatched. Rebalancing stays paused until you resume it."),
      h("button", { class: "btn", type: "button", onclick: () => actionDialog({ title: "Set the physical count", intro: "These become the authoritative bottle counts. Shopify’s current pools are kept until you resume rebalancing.",
        fields: [...FR.map(([k, n]) => ({ name: k, label: n + " bottles", type: "number", step: 1, inputmode: "numeric" })), { name: "reason", label: "Reason (required)", type: "textarea" }], confirm: "Set count",
        submit: async (fd, k) => { const c = {}; for (const [kk] of FR) { const n = Number(fd[kk]); if (!Number.isInteger(n) || n < 0) throw new Error("Enter whole numbers of bottles."); c[kk] = n; } await apiPost("/console/inventory/seed", { counts: c, reason: fd.reason }, k); reload(); } }) }, "Set physical count"));
  }
  function quarantineDialog(r, reload) {
    actionDialog({ title: "Bottles held for review · " + r.name, intro: r.quarantined + " bottle(s) appeared in Shopify without a recorded restock (for example a stock edit in Shopify admin, or a return restocked from the Returns screen). They are not on sale. Accept only if they are physically on the shelf.",
      fields: [{ name: "action", label: "Decision", type: "select", options: [["discard", "Not real: discard"], ["accept", "Real: add to the physical count"]] }, { name: "bottles", label: "Bottles", type: "number", step: 1, value: String(r.quarantined) }, { name: "reason", label: "Reason (required)", type: "textarea" }], confirm: "Confirm",
      submit: async (fd, k) => { await apiPost("/console/inventory/quarantine", { fragrance: r.key, action: fd.action, bottles: Number(fd.bottles), reason: fd.reason }, k); reload(); } });
  }
  function rulesDialog(I, reload) {
    const R = I.rules; const packs = [["HOUSE", "House Collection sets"], ["GDA-2", "Gissah D’Aura · Buy 2"], ["OLM-2", "Old Money · Buy 2"], ["IDE-2", "Identity · Buy 2"], ["GDA-3", "Gissah D’Aura · Buy 3"], ["OLM-3", "Old Money · Buy 3"], ["IDE-3", "Identity · Buy 3"]];
    actionDialog({ title: "Allocation rules", intro: "Targets are the pool sizes kept on sale while bottles allow; singles always get the rest. Recent sales can raise a target up to its maximum.",
      fields: [...packs.map(([k, l]) => ({ name: "t_" + k, label: l + " · target", type: "number", step: 1, value: String(R.pools[k].target) })),
        ...FR.map(([k, n]) => ({ name: "r_" + k, label: n + " · bottles always kept for singles", type: "number", step: 1, value: String(R.singlesReserve[k]) })),
        { name: "low", label: "Below this many free bottles of a fragrance, sell it as singles only", type: "number", step: 1, value: String(R.lowStockBottles) },
        { name: "alert", label: "Low-stock alert at (free bottles)", type: "number", step: 1, value: String(R.alertBottles) }], confirm: "Save rules",
      submit: async (fd, k) => {
        const num = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 0) throw new Error("Enter whole numbers."); return n; };
        const rules = JSON.parse(JSON.stringify(R));
        for (const [p] of packs) { const t = num(fd["t_" + p]); rules.pools[p].target = t; if (rules.pools[p].max < t) rules.pools[p].max = t; }
        for (const [f] of FR) rules.singlesReserve[f] = num(fd["r_" + f]);
        rules.lowStockBottles = num(fd.low); rules.alertBottles = num(fd.alert);
        await apiPost("/console/inventory/rules", { version: I.rulesVersion, rules }, k); reload();
      } });
  }
  // ---------- Increment 5: staff operations ----------
  const ntxt = (v) => (has(v) ? Number(v).toLocaleString("en-GB") : "unavailable");
  const can = (...roles) => Boolean(S.me && roles.includes(S.me.role));
  /** Write actions also need STAFF_OPERATIONS_ENABLED (the API refuses them otherwise). */
  const canAct = (...roles) => can(...roles) && Boolean(S.me && S.me.operationsEnabled);
  const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
  async function apiPost(path, body, key) {
    if (S.expiresAt - Date.now() < 60_000) await refreshSession();
    const res = await fetch("/v1/admin" + path, { method: "POST", cache: "no-store", headers: { authorization: "Bearer " + S.access, "content-type": "application/json", accept: "application/json", "idempotency-key": key }, body: JSON.stringify(body || {}) });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { signOut("Your session ended. Please sign in again."); throw new Error("unauthorised"); }
    if (!res.ok) { const e = new Error(data.message || (res.status === 403 ? "Your role does not permit this action." : "The action could not be completed (" + res.status + ").")); e.code = data.error; throw e; }
    return data;
  }
  /** Confirmation dialog. One Idempotency-Key per opening: a double submit replays the first result. */
  function actionDialog({ title, intro, fields = [], confirm = "Confirm", danger = false, info = false, typed = null, submit }) {
    const key = newKey(); let dupOk = false;
    const err = h("p", { class: "err", role: "alert" });
    const inputs = fields.map((f) => { const id = "f_" + f.name + "_" + key.slice(0, 6);
      const el = f.type === "select" ? h("select", { id, name: f.name, required: true }, f.options.map(([v, l]) => h("option", { value: v, selected: v === f.value }, l)))
        : f.type === "textarea" ? h("textarea", { id, name: f.name, required: true, minlength: f.min || 3, maxlength: f.max || 500, rows: 3 })
        : h("input", { id, name: f.name, type: f.type || "text", required: f.required !== false, inputmode: f.inputmode || null, value: f.value ?? "", step: f.step || null, autocomplete: "off" });
      return h("div", { class: "fld" }, h("label", { for: id }, f.label), el, f.hint ? h("p", { class: "small muted" }, f.hint) : null); });
    const btn = h("button", { class: "btn" + (danger ? " danger" : ""), type: "submit" }, confirm);
    const typedIn = typed ? h("input", { name: "__typed", autocomplete: "off", spellcheck: "false", "aria-label": "Type " + typed + " to confirm" }) : null;
    if (typedIn) { btn.disabled = true; typedIn.addEventListener("input", () => { btn.disabled = typedIn.value !== typed; }); }
    const form = h("form", { class: "dlg-body", novalidate: false }, h("h2", {}, title), intro ? h("div", { class: "dlg-intro" }, intro) : null, inputs,
      typed ? h("div", { class: "fld" }, h("label", {}, "Type ", h("span", { class: "mono" }, typed), " to confirm"), typedIn) : null, err,
      h("div", { class: "dlg-actions" }, info ? null : h("button", { class: "btn2", type: "button", onclick: () => dlg.close() }, "Cancel"), btn));
    const dlg = h("dialog", { class: "dlg", "aria-label": title }, form);
    form.addEventListener("submit", async (e) => { e.preventDefault(); const fd = Object.fromEntries(new FormData(form)); delete fd.__typed; btn.disabled = true; err.textContent = "";
      try { await submit(fd, key, dupOk); dlg.close(); say(title + " — done."); }
      catch (x) { if (x.message === "unauthorised") return; if (x.code === "possible_duplicate") { dupOk = true; err.textContent = x.message + " Select " + confirm + " again to proceed."; } else err.textContent = x.message; btn.disabled = false; } });
    dlg.addEventListener("close", () => dlg.remove()); document.body.append(dlg); dlg.showModal(); (form.querySelector("input,select,textarea") || btn).focus();
  }
  const reloadFresh = () => { const [p, q] = location.hash.split("?"); const qs = new URLSearchParams(q || ""); qs.set("fresh", "1"); location.hash = p + "?" + qs; if (location.hash === p + "?" + qs) route(); };
  function profileActions(c, key) {
    const out = [];
    if (!S.me.operationsEnabled && can("owner", "manager")) out.push(h("span", { class: "chip ghost", title: "Staff operations are disabled on this environment" }, "Read-only"));
    if (c.loyaltyId && canAct("owner", "manager")) {
      out.push(h("button", { class: "btn2", type: "button", onclick: () => actionDialog({ title: "Adjust points", intro: "Signed change to " + (c.personal.name || "this customer") + "’s balance (available " + ntxt(c.points ? c.points.available : null) + "). Recorded permanently in the ledger and audit history.",
        fields: [{ name: "points", label: "Points (e.g. 50 or −50)", type: "number", step: 1, inputmode: "numeric" }, { name: "pool", label: "Balance", type: "select", value: "v4", options: [["v4", "Athoor Privilege points (new rewards, never expire)"], ["legacy", "Correction to earlier-programme points (original rewards kept)"]] }, { name: "reason", label: "Reason (required)", type: "textarea" }], confirm: "Post adjustment",
        submit: async (fd, k, dup) => { const n = Number(fd.points); if (!Number.isInteger(n) || n === 0) throw new Error("Enter a whole, non-zero number of points."); await apiPost("/adjustments", { customerId: c.loyaltyId, points: n, pool: fd.pool === "legacy" ? "legacy" : "v4", reason: fd.reason, confirmDuplicate: dup }, k); reloadFresh(); } }) }, icon("points"), "Adjust points"));
      out.push(h("button", { class: "btn2", type: "button", onclick: () => actionDialog({ title: "Manual credit", intro: "For actions Shopify cannot verify (for example an Instagram follow). Points are added once; the action is recorded.",
        fields: [{ name: "action", label: "Action", type: "select", options: [["instagram_follow", "Instagram follow"], ["social_share", "Social share"], ["in_store_event_attendance", "In-store event"], ["offline_action", "Other offline action"]] }, { name: "points", label: "Points", type: "number", step: 1, inputmode: "numeric" }, { name: "reason", label: "Reason (required)", type: "textarea" }], confirm: "Credit points",
        submit: async (fd, k, dup) => { const n = Number(fd.points); if (!Number.isInteger(n) || n <= 0) throw new Error("Enter a whole number of points above zero."); await apiPost("/credits", { customerId: c.loyaltyId, points: n, action: fd.action, reason: fd.reason, confirmDuplicate: dup }, k); reloadFresh(); } }) }, icon("reward"), "Credit"));
    }
    if (canAct("owner") && c.status !== "anonymised") out.push(h("button", { class: "btn2 danger", type: "button", onclick: () => eraseFlow(key) }, "Erase customer"));
    return out;
  }
  async function eraseFlow(key) {
    let p; try { p = await api("/console/c360/" + encodeURIComponent(key) + "/erasure"); } catch (e) { say(e.message); return; }
    const sh = p.shopify, L = p.loyalty, R = p.retained;
    const lines = [h("p", {}, "This permanently removes personal data. It cannot be undone."),
      h("ul", { class: "notes" },
        h("li", {}, sh ? (sh.method === "customerDelete" ? "Shopify: customer deleted (no orders, so Shopify allows deletion)." : sh.method === "customerRequestDataErasure" ? "Shopify: has " + sh.numberOfOrders + " order(s), so a data-erasure request is sent to Shopify. Shopify completes it on its own schedule and then confirms; the status stays “Pending at Shopify” until then." : "Shopify: not found (already deleted).") : "Shopify: unavailable."),
        h("li", {}, !L ? "Loyalty: no membership record." : sh && sh.method === "customerRequestDataErasure" ? "Loyalty: anonymised automatically when Shopify confirms the erasure (never before)." : (() => { const t = Object.entries(L.deleted).filter(([, n]) => n).map(([k, n]) => k.replace(/_/g, " ") + " (" + n + ")"); return "Loyalty: " + (t.length ? "personal data removed from " + t.join(", ") + "; " : "") + (L.emailRedacted ? "email and profile anonymised." : "profile anonymised."); })()),
        h("li", {}, "Retained by law and for audit: " + ntxt(R.ledgerEntries) + " ledger entries (balance " + ntxt(R.pointsBalance) + " points), " + ntxt(R.issuedVouchers) + " issued voucher(s), audit history and erasure requests."))];
    const blocked = false;
    actionDialog({ title: blocked ? "Erasure not available yet" : "Erase customer", intro: lines, danger: !blocked, info: blocked, typed: blocked ? null : p.confirmPhrase, confirm: blocked ? "Close" : "Erase permanently",
      submit: async (_fd, k) => { if (blocked) return; const r = await apiPost("/console/c360/" + encodeURIComponent(key) + "/erasure", { confirm: p.confirmPhrase }, k); say(r.status === "pending_shopify" ? "Erasure requested — pending at Shopify." : "Erasure completed."); location.hash = r.status === "pending_shopify" ? "#/operations" : "#/customers?fresh=1"; } });
  }
  function deliveryConfirm(c, key) {
    if (!canAct("owner", "manager")) return null;
    const open = c.purchases.orders.filter((o) => o.v4 && !o.v4.deliveredAt && o.delivery !== "delivered_verified" && !o.cancelledAt);
    if (!open.length) return null;
    return h("div", { class: "panel section" }, h("h3", {}, "Confirm delivery"), h("p", { class: "small muted" }, "Only when delivery is verified outside the carrier feed (for example a signed receipt). V4 points still mature 30 days after the delivery date."),
      h("div", { class: "rowacts" }, open.map((o) => h("button", { class: "btn2", type: "button", onclick: () => actionDialog({ title: "Confirm delivery · " + o.name, intro: "Recorded with your name and the note below.",
        fields: [{ name: "deliveredAt", label: "Delivered on", type: "date", value: new Date().toISOString().slice(0, 10) }, { name: "note", label: "Evidence (required)", type: "textarea" }], confirm: "Confirm delivery",
        submit: async (fd, k, dup) => { if (!fd.deliveredAt) throw new Error("Choose the delivery date."); await apiPost("/v4/orders/" + encodeURIComponent(o.id) + "/delivered", { deliveredAt: new Date(fd.deliveredAt + "T12:00:00Z").toISOString(), note: fd.note }, k); reloadFresh(); } }) }, icon("delivery"), o.name))));
  }
  const ROLE_LBL = { owner: "Owner", manager: "Manager", support: "Support" };
  async function staffView() {
    const d = await api("/console/staff");
    const role = (s) => h("span", { class: "chip " + (s.role === "owner" ? "gold" : s.role === "manager" ? "info" : "ghost") }, ROLE_LBL[s.role]);
    const acts = (s) => h("div", { class: "rowacts" },
      s.id === S.me.staffId ? h("span", { class: "muted small" }, "You") : !S.me.operationsEnabled ? h("span", { class: "muted small" }, "Read-only") : [
        s.active ? h("button", { class: "btn2 sm", type: "button", onclick: (e) => { e.stopPropagation(); actionDialog({ title: "Change role · " + s.displayName, intro: "Takes effect on their next request. Permissions are enforced by the server.",
          fields: [{ name: "role", label: "Role", type: "select", value: s.role, options: [["owner", "Owner"], ["manager", "Manager"], ["support", "Support"]] }], confirm: "Change role", submit: async (fd, k) => { await apiPost("/console/staff/" + s.id, { role: fd.role }, k); route(); } }); } }, "Role") : null,
        h("button", { class: "btn2 sm" + (s.active ? " danger" : ""), type: "button", onclick: (e) => { e.stopPropagation(); actionDialog({ title: (s.active ? "Deactivate " : "Reactivate ") + s.displayName, danger: s.active, typed: s.active ? "DEACTIVATE" : null,
          intro: s.active ? "Access ends immediately: their next request is refused, even with a valid session. Their audit history is kept." : "They regain access at their next sign-in. Two-step verification is still required.",
          confirm: s.active ? "Deactivate" : "Reactivate", submit: async (_fd, k) => { await apiPost("/console/staff/" + s.id, { active: !s.active }, k); route(); } }); } }, s.active ? "Deactivate" : "Reactivate")]);
    render(head("Staff", !S.me.operationsEnabled ? h("span", { class: "chip ghost" }, "Read-only") : h("button", { class: "btn2", type: "button", onclick: () => actionDialog({ title: "Add staff member",
        intro: "First invite the email in Supabase Auth (Authentication → Users). They set a password and must enrol an authenticator app at first sign-in.",
        fields: [{ name: "email", label: "Email", type: "email" }, { name: "displayName", label: "Name" }, { name: "role", label: "Role", type: "select", value: "support", options: [["support", "Support"], ["manager", "Manager"], ["owner", "Owner"]] }], confirm: "Add staff member",
        submit: async (fd, k) => { await apiPost("/console/staff", fd, k); route(); } }) }, icon("staff"), "Add staff")),
      h("p", { class: "ctx muted small" }, "Owner-only. Roles: Owner (everything), Manager (operations, analytics, no staff or erasure), Support (customer service; personal data masked)."),
      table([{ t: "Name", v: (s) => h("div", { class: "who2" }, h("b", {}, s.displayName), h("span", {}, s.email), s.isTest ? h("span", { class: "chip ghost", title: "Temporary QA account (classified test data)" }, "Test account") : null) }, { t: "Role", v: role },
        { t: "Two-step", v: (s) => (s.mfa === null ? h("span", { class: "unavail" }, "Unknown") : s.mfa ? h("span", { class: "chip ok" }, "Enrolled") : h("span", { class: "chip warn" }, "Not enrolled")) },
        { t: "Status", v: (s) => h("span", { class: "chip " + (s.active ? "ok" : "ghost") }, s.active ? "Active" : "Inactive") }, { t: "Last sign-in", sm: 1, v: (s) => date(s.lastSignInAt) }, { t: "Actions", v: acts }], d.staff, null, { empty: "No staff yet." }));
  }
  async function operationsView() {
    const b = await api("/benefit-requests"); let f = null, er = null; if (can("owner")) { try { er = await api("/console/erasure-requests"); } catch { er = null; } } if (can("owner", "manager")) { try { f = await api("/fraud-review"); } catch { f = null; } }
    const NEXT = { requested: ["confirmed", "declined", "cancelled"], confirmed: ["fulfilled", "cancelled"] };
    const LBL = { confirmed: "Confirm", fulfilled: "Mark fulfilled", declined: "Decline", cancelled: "Cancel" };
    const st = (s) => h("span", { class: "chip " + ({ requested: "warn", confirmed: "info", fulfilled: "ok", declined: "bad", cancelled: "ghost" }[s] || "ghost") }, s);
    const acts = (r) => h("div", { class: "rowacts" }, (S.me.operationsEnabled ? NEXT[r.status] || [] : []).map((to) => h("button", { class: "btn2 sm" + (to === "declined" || to === "cancelled" ? " danger" : ""), type: "button", onclick: () => actionDialog({ title: LBL[to] + " · " + r.benefitName,
      intro: "Request from customer " + r.customerId.slice(0, 8) + "… made " + day(r.requestedAt) + ". The change is recorded in the audit history.", fields: [{ name: "reason", label: "Note (optional)", type: "text", required: false }], confirm: LBL[to], danger: to === "declined" || to === "cancelled",
      submit: async (fd, k, dup) => { await apiPost("/benefit-requests/" + r.id + "/transition", { status: to, ...(fd.reason ? { reason: fd.reason } : {}), confirmDuplicate: dup }, k); route(); } }) }, LBL[to])));
    const cols = [{ t: "Benefit", v: (r) => r.benefitName }, { t: "Status", v: (r) => st(r.status) }, { t: "Requested", v: (r) => day(r.requestedAt) }, { t: "Customer", sm: 1, v: (r) => h("span", { class: "mono" }, r.customerId.slice(0, 8) + "…") }];
    render(head("Operations"),
      h("div", { class: "section" }, h("h2", {}, "Benefit requests · open"), table([...cols, { t: "Actions", v: acts }], b.open, null, { empty: "No open requests." })),
      h("div", { class: "section" }, h("h2", {}, "Benefit requests · closed"), table([...cols, { t: "Closed", sm: 1, v: (r) => day(r.statusChangedAt) }], b.closed.slice(0, 50), null, { empty: "No closed requests." })),
      er ? h("div", { class: "section" }, h("h2", {}, "Erasure requests"), h("p", { class: "small muted" }, "Completed only after the personal data is actually removed. Pending at Shopify means Shopify accepted the request and has not confirmed yet."),
        table([{ t: "Requested", v: (x) => date(x.requestedAt) }, { t: "Status", v: (x) => h("span", { class: "chip " + ({ received: "warn", in_progress: "warn", pending_shopify: "info", completed: "ok", failed: "bad", rejected: "ghost" }[x.status] || "ghost") }, ({ received: "Requested", in_progress: "In progress", pending_shopify: "Pending at Shopify", completed: "Completed", failed: "Failed", rejected: "Rejected" })[x.status] || x.status) },
          { t: "Source", sm: 1, v: (x) => ({ operator: "Management Suite", shopify_redaction: "Shopify", portal: "Customer portal" })[x.source] || x.source }, { t: "Shopify customer", sm: 1, v: (x) => h("span", { class: "mono" }, x.shopifyId || "—") },
          { t: "Completed", v: (x) => date(x.completedAt) }, { t: "Detail", sm: 1, v: (x) => (x.detail && (x.detail.error || (x.detail.shopify && x.detail.shopify.join && x.detail.shopify.join("; ")))) || "—" }], er.requests, null, { empty: "No erasure requests." })) : null,
      f ? h("div", { class: "section" }, h("h2", {}, "Referral & reward review"), h("p", { class: "small muted" }, "Read-only review of staged referral rewards and redemptions. Reverse a reward with a signed points adjustment on the customer’s profile."),
        h("div", { class: "cols" }, table([{ t: "Referral", v: (x) => h("span", { class: "mono" }, x.id.slice(0, 8)) }, { t: "Status", v: (x) => x.status.replace(/_/g, " ") }, { t: "Points", n: 1, v: (x) => int(x.amount) }, { t: "When", sm: 1, v: (x) => day(x.timestamp) }], f.referrals, (x) => { location.hash = "#/customer/l:" + x.customerId; }, { empty: "No referrals." }),
          table([{ t: "Reward", v: (x) => x.rewardId.replace(/_/g, " ") }, { t: "Status", v: (x) => x.status }, { t: "Points", n: 1, v: (x) => int(x.amount) }, { t: "When", sm: 1, v: (x) => day(x.timestamp) }], f.redemptions, (x) => { location.hash = "#/customer/l:" + x.customerId; }, { empty: "No redemptions." }))) : null);
  }
  function auditTable(rows) {
    return table([{ t: "When", v: (r) => date(r.at) }, { t: "Action", v: (r) => r.type.replace(/_/g, " ") }, { t: "By", v: (r) => r.actorName || r.actor }, { t: "Customer", sm: 1, v: (r) => (r.customerId ? r.customerId.slice(0, 8) + "…" : "—") }], rows, null, { empty: "No staff actions recorded yet." });
  }
  async function auditView() { const res = await api("/console/audit?limit=100"); render(head("Audit history", "Permanent record of staff actions"), auditTable(res.entries)); }

  // ---------- Customer 360: directory ----------
  async function customersView(p) {
    const st = { test: p.get("test") || "", q: p.get("q") || "", tier: p.get("tier") || "", member: p.get("member") || "", delivery: p.get("delivery") || "", hasPoints: p.get("hasPoints") || "", sort: p.get("sort") || "joined", dir: p.get("dir") || "desc", page: Number(p.get("page") || 1) };
    const go = (patch) => { const n = { ...st, ...patch }; const qs = new URLSearchParams(); for (const [k, v] of Object.entries(n)) if (v && !(k === "page" && v === 1)) qs.set(k, v); location.hash = "#/customers" + (qs.toString() ? "?" + qs : ""); };
    const api_qs = new URLSearchParams({ q: st.q, sort: st.sort, dir: st.dir, page: String(st.page), pageSize: "25" }); for (const k of ["tier", "member", "delivery", "hasPoints", "test"]) if (st[k]) api_qs.set(k, st[k]); if (p.get("fresh")) api_qs.set("fresh", "1");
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
        can("owner", "manager") ? sel("test", [["", "Operational records"], ["show", "Include test data"]], "Test data") : null,
        sel("delivery", [["", "Any delivery status"], ["awaiting_fulfilment", "Awaiting fulfilment"], ["dispatched", "Dispatched"], ["in_transit", "In transit"], ["delivered_verified", "Delivered · verified"], ["exception", "Exception"], ["returned", "Returned"]], "Filter by latest delivery"),
        sel("hasPoints", [["", "Any points"], ["1", "Has points"]], "Filter by points")),
      table([
        { t: "Customer", sortKey: "name", v: (r) => h("div", { class: "who2" }, h("b", {}, r.name || r.email || "Unnamed"), h("span", {}, r.name && r.email && r.name.toLowerCase() !== r.email.toLowerCase() ? r.email : ""), r.test ? h("span", { class: "chip ghost", title: "Classified synthetic test record — excluded from operational figures" }, "Test data") : r.status === "deleted_in_shopify" ? h("span", { class: "chip bad" }, "Deleted in Shopify") : r.status === "anonymised" ? h("span", { class: "chip ghost" }, "Anonymised") : null) },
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
          { t: "Points mature", sm: 1, v: (o) => (o.v4 ? (o.v4.status === "matured" ? "Matured" : o.v4.maturesAt ? day(o.v4.maturesAt) : "After verified delivery") : "—") }], c.purchases.orders, null, { empty: "No orders to show." }), deliveryConfirm(c, key),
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
      h("div", { class: "meta" }, shopOk ? h("span", {}, "Shopify refreshed " + date(c.sources.shopify.refreshedAt)) : h("span", { class: "chip warn" }, "Shopify unavailable"), h("button", { class: "btn2", type: "button", onclick: () => { location.hash = "#/customer/" + encodeURIComponent(key) + "?fresh=1"; } }, icon("refresh"), "Refresh"), profileActions(c, key))),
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
