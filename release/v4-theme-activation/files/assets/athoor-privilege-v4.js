/* THE ATHOOR PRIVILEGE V4.0 — progressive enhancement for the member page.
   Reads /apps/loyalty/v1/privilege (verified by the App Proxy signature). On any
   error or a 3s timeout the server-rendered values stay as they are. */
(function () {
  var root = document.querySelector('[data-apv4]');
  if (!root) return;
  var base = (root.getAttribute('data-proxy') || '/apps/loyalty') + '/v1';
  var $ = function (sel) { return root.querySelector('[data-apv4="' + sel + '"]'); };
  var gbp = function (pence) { return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(pence / 100); };
  var date = function (iso) { return iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) : null; };
  var greet = root.querySelector('[data-apv4-greeting]');
  if (greet) { var h = new Date().getHours(); greet.textContent = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; }

  function timed(promise) { return Promise.race([promise, new Promise(function (_, r) { setTimeout(function () { r(new Error('timeout')); }, 3000); })]); }
  function set(sel, text) { var el = $(sel); if (el && text != null) el.textContent = text; }

  function render(p) {
    set('tier', p.tier); set('multiplier', String(p.multiplier));
    set('available', String(p.points.available)); set('available-value', gbp(p.points.valuePence));
    set('pending', String(p.points.pending));
    var fill = $('reward-fill'); if (fill) fill.style.width = Math.min(100, p.points.available / 2) + '%';
    var cap = p.points.available >= 200 ? 'Your £10 reward is ready.' : p.points.available >= 100 ? 'Your £5 reward is ready · ' + (200 - p.points.available) + ' points to £10.' : (100 - p.points.available) + ' points to your first £5 reward.';
    set('reward-caption', cap);
    root.querySelectorAll('[data-apv4-reward]').forEach(function (card) {
      var ready = p.points.available >= Number(card.getAttribute('data-cost'));
      card.classList.toggle('is-ready', ready);
      var b = card.querySelector('[data-apv4-redeem]');
      if (b) { b.disabled = !ready; b.setAttribute('aria-disabled', String(!ready)); }
    });
    var list = $('pending-list');
    if (list && p.pendingOrders && p.pendingOrders.length) {
      list.innerHTML = '';
      p.pendingOrders.forEach(function (o) {
        var li = document.createElement('li');
        li.textContent = o.points + ' points · ' + (o.availableFrom ? 'available from ' + date(o.availableFrom) : 'available 30 days after delivery');
        list.appendChild(li);
      });
      root.querySelector('[data-apv4-pending-list]').hidden = false;
    }
    var codes = $('codes');
    if (codes && p.codes && p.codes.length) {
      codes.innerHTML = '';
      p.codes.forEach(function (c) { var el = document.createElement('p'); el.textContent = gbp(c.valuePence) + ' reward · ' + c.code; codes.appendChild(el); });
      codes.hidden = false;
    }
    if (p.legacy) set('legacy', String(p.legacy.points));
  }

  function load() {
    return timed(fetch(base + '/privilege', { credentials: 'same-origin', headers: { Accept: 'application/json' } }))
      .then(function (r) { if (!r.ok) throw new Error('status ' + r.status); return r.json(); })
      .then(render).catch(function () { /* keep the server-rendered values */ });
  }
  load();

  root.addEventListener('click', function (e) {
    var copy = e.target.closest('[data-apv4-copy]');
    if (copy) {
      var code = $('referral-code');
      if (code && !code.hasAttribute('data-pending') && navigator.clipboard) navigator.clipboard.writeText(code.textContent.trim()).then(function () { copy.textContent = 'Copied'; setTimeout(function () { copy.textContent = 'Copy'; }, 2000); });
      return;
    }
    var btn = e.target.closest('[data-apv4-redeem]');
    if (!btn || btn.disabled) return;
    var card = btn.closest('[data-apv4-reward]');
    var out = card.querySelector('[data-apv4-code]');
    var amount = Number(card.getAttribute('data-amount'));
    var key = 'apv4-' + amount + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    btn.disabled = true; out.textContent = 'Preparing your code…';
    fetch(base + '/privilege/redeem', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ amount: amount, idempotencyKey: key }),
    }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (res.ok && res.j.code) { out.textContent = 'Your code: ' + res.j.code + ' — enter it at checkout.'; load(); return; }
        out.textContent = res.j && res.j.error === 'insufficient_points' ? 'Not enough points yet.' : 'We could not prepare your code. Your points are unchanged — please try again.';
        btn.disabled = false;
      }).catch(function () { out.textContent = 'We could not prepare your code. Your points are unchanged — please try again.'; btn.disabled = false; });
  });
})();
