/* ATHOOR REWARDS — guarded reward checkout (earlier-programme rewards).
   Enhances the existing Rewards cards only when GET /v1/reward-checkout answers.
   Otherwise it stays inert and the original redemption keeps working. */
(function () {
  'use strict';
  var cfgNode = document.querySelector('[data-athoor-rc-config]');
  var sheet = document.querySelector('[data-athoor-rc-sheet]');
  if (!cfgNode || !sheet || !window.fetch) return;
  var cfg; try { cfg = JSON.parse(cfgNode.textContent); } catch (e) { return; }
  (document.querySelector('div.athoor-portal') || document.body).appendChild(sheet); // keep portal styles; never trapped in a hidden container
  var base = (cfg.proxy || '/apps/loyalty') + '/v1';
  var eligible = {}; (cfg.eligible || []).forEach(function (id) { eligible[String(id)] = true; });
  var state = null; // 'available' | 'active' | 'pending'
  var gbp = function (p) { return new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(p / 100); };
  var $ = function (s) { return sheet.querySelector(s); };
  var esc = function (s) { var d = document.createElement('div'); d.textContent = String(s); return d.innerHTML; };
  var key = function () { return 'rc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10); };
  var MESSAGES = {
    insufficient_points: 'You no longer have enough points for this reward.',
    active_checkout: 'A reward checkout is already reserved for you. Continue it or release it first.',
    no_eligible_items: 'Your bag needs full-price single bottles worth at least the reward value.',
    reward_minimum: 'This reward is not available for that amount.',
    invalid_basket: 'Your bag could not be used for a reward checkout. Remove gift cards or reduce quantities and try again.',
    checkout_unavailable: 'The reward checkout is unavailable right now. Your points have not been used. Please try again shortly.'
  };
  function getJSON(path, opts) {
    return fetch(base + path, Object.assign({ credentials: 'same-origin', headers: { accept: 'application/json' } }, opts || {}))
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, body: j }; }); });
  }
  function post(path, body) {
    return getJSON(path, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'Idempotency-Key': key() }, body: JSON.stringify(body || {}) });
  }
  function close() { if (sheet.open) sheet.close(); }
  $('[data-rc-dismiss]').addEventListener('click', close);
  sheet.addEventListener('click', function (e) { if (e.target === sheet) close(); });

  function banner(html) {
    var cat = document.querySelector('.athoor-rewards__catalogue');
    var host = cat ? cat.parentElement : document.getElementById('athoor-earlier-rewards');
    if (!host) return;
    var b = document.querySelector('[data-rc-banner]');
    if (!html) { if (b) b.remove(); return; }
    if (!b) { b = document.createElement('div'); b.className = 'athoor-rc-banner'; b.setAttribute('data-rc-banner', ''); b.setAttribute('role', 'status'); host.insertBefore(b, cat || host.firstChild); }
    b.innerHTML = html;
  }
  function paintState(s) {
    state = s.state;
    if (state === 'active' && s.url) {
      var until = s.heldUntil ? new Date(s.heldUntil).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      banner('<p>A reward checkout is reserved for you' + (until ? ' until ' + esc(until) : '') + '. If it is not completed by then, it is released automatically and your points return.</p>' +
        '<a class="athoor-portal__action" href="' + esc(s.url) + '">Continue to secure checkout</a>' +
        '<button type="button" class="athoor-rc__release" data-rc-release>Release reward</button>');
      var rel = document.querySelector('[data-rc-release]');
      if (rel) rel.addEventListener('click', release);
    } else if (state === 'pending') {
      banner('<p>Your last reward checkout is being confirmed with Shopify. This usually takes a few minutes; your points are safe.</p>');
    } else {
      banner('');
    }
  }
  function release(e) {
    var btn = e.currentTarget; btn.disabled = true; btn.textContent = 'Releasing…';
    post('/reward-checkout/cancel').then(function (r) {
      if (r.status === 200) paintState(r.body.state === 'available' ? { state: 'available' } : { state: 'pending' });
      else { btn.disabled = false; btn.textContent = 'Release reward'; }
    }).catch(function () { btn.disabled = false; btn.textContent = 'Release reward'; });
  }

  function open(control) {
    var rewardId = control.dataset.rewardId, cost = Number(control.dataset.cost || 0);
    var valueText = control.dataset.value || ''; var valueP = Math.round(Number(valueText.replace(/[^0-9.]/g, '')) * 100);
    if (!rewardId || !valueP) return;
    $('[data-rc-title]').textContent = 'Your ' + gbp(valueP) + ' reward';
    $('[data-rc-error]').hidden = true; $('[data-rc-confirm]').hidden = true; $('[data-rc-shop]').hidden = true;
    $('[data-rc-body]').innerHTML = '<p class="athoor-rc__muted">Checking your bag…</p>';
    if (typeof sheet.showModal === 'function') sheet.showModal(); else sheet.setAttribute('open', '');
    if (state === 'active' || state === 'pending') {
      $('[data-rc-body]').innerHTML = '<p>' + MESSAGES.active_checkout + '</p>'; return;
    }
    fetch('/cart.js', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (cart) {
      var merged = {}, order = [], lines = '', eligibleP = 0, other = 0, giftCard = false;
      (cart.items || []).forEach(function (it) {
        if (it.gift_card) giftCard = true;
        var id = String(it.variant_id);
        if (!merged[id]) { merged[id] = { qty: 0, title: it.product_title, variant: it.variant_title, unit: it.original_price }; order.push(id); }
        merged[id].qty += it.quantity;
      });
      order.forEach(function (id) {
        var m = merged[id], total = m.unit * m.qty, ok = !!eligible[id];
        if (ok) eligibleP += total; else other += total;
        lines += '<li><span>' + esc(m.title) + (m.variant && m.variant !== 'Default Title' ? ' · ' + esc(m.variant) : '') + ' × ' + m.qty +
          (ok ? '' : ' <span class="athoor-rc__muted">(not eligible)</span>') + '</span><span>' + gbp(total) + '</span></li>';
      });
      var body = $('[data-rc-body]');
      if (!order.length) {
        body.innerHTML = '<p>Your reward is applied at checkout to the full-price single bottles in your bag. Your bag is empty.</p>';
        $('[data-rc-shop]').hidden = false; return;
      }
      if (giftCard || order.length > 20 || order.some(function (id) { return merged[id].qty > 20; })) {
        body.innerHTML = '<ul class="athoor-rc__lines">' + lines + '</ul><p>' + MESSAGES.invalid_basket + '</p>'; return;
      }
      if (eligibleP < valueP) {
        body.innerHTML = '<ul class="athoor-rc__lines">' + lines + '</ul><p>This reward applies to full-price single bottles. Add bottles worth at least ' + gbp(valueP) +
          ' to use it' + (eligibleP ? ' (you have ' + gbp(eligibleP) + ').' : '.') + '</p>';
        $('[data-rc-shop]').hidden = false; return;
      }
      body.innerHTML = '<ul class="athoor-rc__lines">' + lines + '</ul>' +
        '<p class="athoor-rc__total"><span>Reward</span><strong>−' + gbp(valueP) + '</strong></p>' +
        '<p class="athoor-rc__total"><span>Your bag after the reward</span><strong>' + gbp(eligibleP + other - valueP) + '</strong></p>' +
        '<p class="athoor-portal__row-meta">Delivery is shown at checkout. ' + cost + ' points are set aside for this checkout for 48 hours. If you do not complete it, release it on this page, or it is released automatically and your points return. One reward per order; it does not combine with other offers.</p>';
      var c = $('[data-rc-confirm]'); c.hidden = false; c.disabled = false; c.textContent = 'Continue to secure checkout';
      c.onclick = function () {
        c.disabled = true; c.textContent = 'Preparing your checkout…';
        var items = order.map(function (id) { return { variantId: 'gid://shopify/ProductVariant/' + id, quantity: merged[id].qty }; });
        post('/reward-checkout', { rewardId: rewardId, amountGBP: String(valueP / 100), items: items }).then(function (r) {
          if (r.status === 200 && r.body.url) { window.location.assign(r.body.url); return; }
          var err = $('[data-rc-error]'); err.textContent = MESSAGES[r.body.error] || (r.status === 429 ? 'Please wait a moment and try again.' : MESSAGES.checkout_unavailable); err.hidden = false;
          c.disabled = false; c.textContent = 'Try again';
          if (r.body.error === 'active_checkout') refresh();
        }).catch(function () { var err = $('[data-rc-error]'); err.textContent = MESSAGES.checkout_unavailable; err.hidden = false; c.disabled = false; c.textContent = 'Try again'; });
      };
    }).catch(function () { $('[data-rc-body]').innerHTML = '<p>' + MESSAGES.checkout_unavailable + '</p>'; });
  }

  function refresh() { return getJSON('/reward-checkout').then(function (r) { if (r.status === 200) paintState(r.body); return r.status; }); }
  refresh().then(function (status) {
    if (status !== 200) return; // service not offering the checkout: keep the original flow untouched
    document.addEventListener('click', function (e) {
      var control = e.target && e.target.closest && e.target.closest('[data-slot="redeem"][data-reward-id^="reward_"]');
      if (!control || control.disabled) return;
      e.preventDefault(); e.stopImmediatePropagation();
      open(control);
    }, true);
  }).catch(function () { /* inert */ });
})();
