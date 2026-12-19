// Taxi booking inside Riders: the passenger offers a price, nearby drivers accept or counter.
// Passengers: open from the "Book a taxi" bar at the top of the Riders tab.
// Drivers (riders): turn on Taxi mode in the Rider dashboard under Account.
(function () {
  'use strict';
  var page, poll, mode = null;
  var ACTIVE = ['open', 'accepted', 'arrived', 'started'];
  var VEH = { bike: ['\uD83C\uDFCD\uFE0F', 'Bike'], tricycle: ['\uD83D\uDEFA', 'Keke'], car: ['\uD83D\uDE97', 'Car'] };
  var STAT = { open: 'Waiting for a driver', accepted: 'Driver is coming', arrived: 'Driver has arrived', started: 'Trip in progress', completed: 'Trip finished', cancelled: 'Cancelled' };

  function E(id) { return document.getElementById(id); }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function N(kobo) { return '\u20A6' + (Math.round(kobo) / 100).toLocaleString('en-NG'); }
  function api(m, p, b) { return window.callApi ? window.callApi(m, p, b) : Promise.resolve({ success: false, message: 'Not connected' }); }
  function note(i, t, m) { try { showPopupNotif(i, t, m); } catch (e) {} }
  function me() { try { return state.session || null; } catch (e) { return null; } }
  function rides(r) { return (r && (r.rides || (r.data && r.data.rides))) || []; }
  function data(r) { return (r && r.data) ? r.data : r || {}; }

  var CSS = '#tx-page{position:fixed;inset:0;z-index:150;display:none;flex-direction:column;overflow:hidden}' +
    '#tx-page .tx-bar{display:flex;align-items:center;gap:12px;padding:14px 16px;border-bottom:1px solid rgba(128,128,128,.25)}' +
    '#tx-page .tx-body{flex:1;overflow:auto;padding:14px 16px 90px}' +
    '#tx-page .tx-card{border-radius:18px;padding:16px;margin-bottom:12px;border:1px solid rgba(128,128,128,.25)}' +
    '#tx-page .tx-in{width:100%;background:transparent;border:0;border-bottom:1px solid rgba(128,128,128,.35);padding:12px 2px;font-size:16px;color:inherit;outline:none;border-radius:0}' +
    '#tx-page .tx-lbl{font-size:12px;font-weight:700;opacity:.65;margin:12px 0 2px}' +
    '#tx-page .tx-btn{width:100%;border-radius:999px;padding:15px;font-weight:800;font-size:16px;background:#10b981;color:#052e1f;margin-top:8px}' +
    '#tx-page .tx-btn.sec{background:transparent;color:inherit;border:1px solid rgba(128,128,128,.4)}' +
    '#tx-page .tx-btn.bad{background:transparent;color:#ef4444;border:1px solid rgba(239,68,68,.5)}' +
    '#tx-page .tx-btn[disabled]{opacity:.4}' +
    '#tx-page .tx-chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}' +
    '#tx-page .tx-chip{border-radius:14px;padding:10px 14px;font-weight:700;border:1px solid rgba(128,128,128,.35);font-size:14px}' +
    '#tx-page .tx-chip.on{background:#10b981;color:#052e1f;border-color:#10b981}' +
    '#tx-page .tx-row{display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid rgba(128,128,128,.18)}' +
    '#tx-page .tx-pill{display:inline-block;font-size:11px;font-weight:800;border-radius:999px;padding:3px 10px;background:rgba(16,185,129,.18);color:#10b981}' +
    '#tx-page .tx-sw{width:52px;height:30px;border-radius:999px;background:#475569;position:relative;flex-shrink:0}' +
    '#tx-page .tx-sw i{position:absolute;top:3px;left:3px;width:24px;height:24px;border-radius:50%;background:#fff;transition:left .15s}' +
    '#tx-page .tx-sw.on{background:#10b981}#tx-page .tx-sw.on i{left:25px}' +
    '#tx-page .tx-route{display:flex;flex-direction:column;gap:6px;font-size:14px}' +
    '#tx-page .tx-dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:8px;background:#10b981}#tx-page .tx-dot.d{background:#ef4444;border-radius:2px}' +
    '.tx-entry{display:flex;align-items:center;gap:12px;width:100%;text-align:left;border-radius:18px;padding:14px 16px;margin:0 0 12px;background:linear-gradient(135deg,#065f46,#10b981);color:#fff;font-weight:800}' +
    '.tx-entry small{display:block;font-weight:500;opacity:.9;font-size:12px}';

  function ensure() {
    if (page) return;
    var st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    page = document.createElement('div'); page.id = 'tx-page'; document.body.appendChild(page);
  }
  function theme() { return document.body.classList.contains('light') ? 'background:#fff;color:#111' : 'background:#030712;color:#f3f4f6'; }
  function frame(title, body, back) {
    page.setAttribute('style', theme() + ';display:flex');
    page.innerHTML = '<div class="tx-bar"><button type="button" id="tx-back" style="font-size:24px;padding:2px 8px" aria-label="Back">&#8249;</button><b style="font-size:18px;flex:1">' + esc(title) + '</b></div><div class="tx-body">' + body + '</div>';
    E('tx-back').onclick = back || close;
  }
  function close() { stopPoll(); if (page) page.style.display = 'none'; }
  function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }
  function every(fn, ms) { stopPoll(); poll = setInterval(function () { if (!page || page.style.display === 'none') { stopPoll(); return; } fn(); }, ms); }
  function busy(btn, on, label) { if (!btn) return; btn.disabled = on; if (label) btn.textContent = on ? 'Please wait...' : label; }

  async function askAuth() {   // PIN or fingerprint, same as other payments
    try { if (window.Bio && Bio.enabled() && bioPref('pay')) { var r = await Bio.confirm(); if (r && r.success) return { bio: r.bio }; if (r && r.cancelled) return null; } } catch (e) {}
    var pin = await uiPrompt('Enter your transaction PIN', { type: 'password', numeric: true, maxLength: 6, ok: 'Confirm' });
    if (!pin) return null;
    return { pin: String(pin) };
  }

  // ======================= PASSENGER =======================
  window.openTaxi = async function () {
    if (!me()) { note('\uD83D\uDD10', 'Sign in', 'Please sign in to book a taxi.'); return; }
    ensure(); stopPoll();
    frame('Book a taxi', '<div class="tx-card" style="text-align:center;opacity:.7">Loading...</div>');
    var r = await api('GET', '/taxi/rides/mine');
    if (!r || r.success === false) { frame('Book a taxi', '<div class="tx-card">' + esc((r && r.message) || 'Could not load. Check your connection.') + '</div>'); return; }
    var list = rides(r);
    var cur = list.filter(function (x) { return ACTIVE.indexOf(x.status) >= 0 || (x.status === 'completed' && x.pay_method === 'wallet' && !x.paid_out); })[0];
    if (cur) return track(cur);
    form(list.filter(function (x) { return x.status === 'completed' || x.status === 'cancelled'; }).slice(0, 5));
  };

  var F = { vehicle: 'bike', pay: 'wallet', offer: '' };
  function form(past) {
    var s = me() || {}, bal = Number(s.balance || 0);
    var base = [s.town, s.lga].filter(Boolean).join(', ');
    var chips = [500, 1000, 1500, 2000, 3000, 5000];
    frame('Book a taxi',
      '<div class="tx-card"><div class="tx-lbl" style="margin-top:0">Pickup point</div><input id="tx-pu" class="tx-in" maxlength="200" placeholder="Where should the driver meet you?" value="' + esc(window._txPu || '') + '">' +
      '<div class="tx-lbl">Destination</div><input id="tx-de" class="tx-in" maxlength="200" placeholder="Where are you going?" value="' + esc(window._txDe || '') + '">' +
      '<div class="tx-lbl">Ride type</div><div class="tx-chips" id="tx-veh">' + Object.keys(VEH).map(function (k) { return '<button type="button" class="tx-chip' + (F.vehicle === k ? ' on' : '') + '" data-v="' + k + '">' + VEH[k][0] + ' ' + VEH[k][1] + '</button>'; }).join('') + '</div></div>' +
      '<div class="tx-card"><b>Your offer</b><div style="font-size:12px;opacity:.65;margin-top:2px">Drivers can accept it or send you a different price.</div>' +
      '<input id="tx-offer" class="tx-in" inputmode="numeric" maxlength="6" placeholder="\u20A6 amount" value="' + esc(F.offer) + '" style="font-size:26px;font-weight:800">' +
      '<div class="tx-chips" id="tx-quick">' + chips.map(function (c) { return '<button type="button" class="tx-chip" data-a="' + c + '">\u20A6' + c.toLocaleString() + '</button>'; }).join('') + '</div></div>' +
      '<div class="tx-card"><b>Pay with</b><div class="tx-chips" id="tx-pay"><button type="button" class="tx-chip' + (F.pay === 'wallet' ? ' on' : '') + '" data-p="wallet">Wallet (' + N(bal * 100) + ')</button><button type="button" class="tx-chip' + (F.pay === 'cash' ? ' on' : '') + '" data-p="cash">Cash to driver</button></div>' +
      '<div id="tx-payhint" style="font-size:12px;opacity:.65;margin-top:8px"></div></div>' +
      '<div class="tx-card"><div class="tx-lbl" style="margin-top:0">Note for the driver (optional)</div><input id="tx-note" class="tx-in" maxlength="300" placeholder="e.g. I am at the gate, wearing red"></div>' +
      '<button type="button" id="tx-go" class="tx-btn">Find a driver</button>' +
      (past.length ? '<div style="margin-top:18px"><b>Recent trips</b>' + past.map(function (x) { return '<div class="tx-row"><div style="flex:1;min-width:0"><div style="font-size:14px;font-weight:700">' + esc(x.destination) + '</div><div style="font-size:12px;opacity:.6">' + esc(STAT[x.status] || x.status) + ' \u00B7 ' + new Date(x.created_at).toLocaleDateString() + '</div></div><b>' + N(x.agreed_kobo || x.offer_kobo) + '</b></div>'; }).join('') + '</div>' : ''));
    var hint = function () { E('tx-payhint').textContent = F.pay === 'wallet' ? 'The fare is held safely and paid to the driver after you confirm the trip. You get it back if the trip is cancelled.' : 'You pay the driver in cash at the end of the trip. No money is held.'; };
    hint();
    E('tx-veh').onclick = function (e) { var b = e.target.closest('[data-v]'); if (!b) return; F.vehicle = b.dataset.v; [].forEach.call(E('tx-veh').children, function (x) { x.classList.toggle('on', x === b); }); };
    E('tx-pay').onclick = function (e) { var b = e.target.closest('[data-p]'); if (!b) return; F.pay = b.dataset.p; [].forEach.call(E('tx-pay').children, function (x) { x.classList.toggle('on', x === b); }); hint(); };
    E('tx-quick').onclick = function (e) { var b = e.target.closest('[data-a]'); if (!b) return; E('tx-offer').value = b.dataset.a; };
    E('tx-offer').oninput = function () { this.value = this.value.replace(/\D/g, ''); F.offer = this.value; };
    E('tx-go').onclick = async function () {
      var pu = E('tx-pu').value.trim(), de = E('tx-de').value.trim(), amt = parseInt(E('tx-offer').value, 10);
      window._txPu = pu; window._txDe = de;
      if (pu.length < 3 || de.length < 3) { note('\u26A0\uFE0F', 'Fill the trip', 'Enter where you are and where you are going.'); return; }
      if (!(amt >= 200)) { note('\u26A0\uFE0F', 'Offer too low', 'Offer at least \u20A6200.'); return; }
      if (F.pay === 'wallet' && amt > bal) { note('\u26A0\uFE0F', 'Not enough in wallet', 'Fund your wallet, or choose cash to driver.'); return; }
      var btn = E('tx-go'); busy(btn, true, 'Find a driver');
      var r = await api('POST', '/taxi/rides', { pickup: pu, destination: de, vehicle: F.vehicle, offer_naira: amt, pay_method: F.pay, note: E('tx-note').value.trim() || undefined });
      busy(btn, false, 'Find a driver');
      if (!r || r.success === false) { note('\u274C', 'Could not book', (r && r.message) || 'Try again.'); return; }
      window._txPu = window._txDe = ''; window.openTaxi();
    };
    if (!window._txPu && base) E('tx-pu').placeholder = 'Where should the driver meet you? (you are in ' + base + ')';
  }

  function routeHtml(r) { return '<div class="tx-route"><div><span class="tx-dot"></span>' + esc(r.pickup) + '</div><div><span class="tx-dot d"></span>' + esc(r.destination) + '</div></div>'; }

  function track(r) {
    var head = '<div class="tx-card"><span class="tx-pill">' + esc(STAT[r.status] || r.status) + '</span><div style="margin:12px 0">' + routeHtml(r) + '</div>' +
      '<div style="display:flex;justify-content:space-between;font-size:14px"><span style="opacity:.65">' + VEH[r.vehicle][0] + ' ' + VEH[r.vehicle][1] + ' \u00B7 ' + (r.pay_method === 'wallet' ? 'Wallet' : 'Cash') + '</span><b>' + N(r.agreed_kobo || r.offer_kobo) + '</b></div></div>';
    var body = head;
    if (r.status === 'open') {
      body += '<div class="tx-card"><b>Offers from drivers</b>' + ((r.offers || []).length ? r.offers.map(function (o) {
        return '<div class="tx-row"><div style="flex:1;min-width:0"><div style="font-weight:700">' + esc(o.driver_name) + '</div><div style="font-size:12px;opacity:.6">' + (o.vehicle ? VEH[o.vehicle][1] : '') + '</div></div><b>' + N(o.price_kobo) + '</b><button type="button" class="tx-chip on" data-o="' + esc(o.id) + '">Accept</button></div>';
      }).join('') : '<div style="font-size:13px;opacity:.65;margin-top:6px">Waiting for drivers near you. Your request of ' + N(r.offer_kobo) + ' stays open for 1 hour.</div>') + '</div>' +
        '<button type="button" id="tx-cancel" class="tx-btn bad">Cancel request</button>';
    } else if (r.status === 'accepted' || r.status === 'arrived') {
      body += '<div class="tx-card"><b>' + esc(r.driver_name || 'Your driver') + '</b>' + (r.driver_phone ? '<div style="margin-top:8px"><a href="tel:' + esc(r.driver_phone) + '" class="tx-chip on" style="display:inline-block">Call driver</a></div>' : '') + '</div><button type="button" id="tx-cancel" class="tx-btn bad">Cancel trip</button>';
    } else if (r.status === 'started') {
      body += '<div class="tx-card">Enjoy your trip. When you arrive, your driver will finish the trip here.</div>';
    } else if (r.status === 'completed') {
      body += r.pay_method === 'wallet'
        ? '<div class="tx-card">Your driver finished the trip. Confirm to pay <b>' + N(r.agreed_kobo) + '</b> from the held fare.</div><button type="button" id="tx-confirm" class="tx-btn">Confirm and pay driver</button>'
        : '<div class="tx-card">Pay your driver <b>' + N(r.agreed_kobo) + '</b> in cash.</div><button type="button" id="tx-done" class="tx-btn">Done</button>';
    }
    frame('Your taxi', body);
    var cancel = E('tx-cancel');
    if (cancel) cancel.onclick = async function () {
      if (!confirm('Cancel this trip?')) return; busy(cancel, true, 'Cancel');
      var x = await api('POST', '/taxi/rides/' + r.id + '/cancel', {});
      if (!x || x.success === false) { note('\u274C', 'Could not cancel', (x && x.message) || ''); busy(cancel, false, 'Cancel'); return; }
      note('\u2705', 'Cancelled', r.pay_method === 'wallet' && r.status !== 'open' ? 'Your held fare was returned to your wallet.' : 'Trip cancelled.'); try { syncAccountDisplay(); } catch (e) {} window.openTaxi();
    };
    var done = E('tx-done'); if (done) done.onclick = close;
    var conf = E('tx-confirm'); if (conf) conf.onclick = async function () {
      busy(conf, true, 'Confirm and pay driver');
      var x = await api('POST', '/taxi/rides/' + r.id + '/confirm', {});
      busy(conf, false, 'Confirm and pay driver');
      if (!x || x.success === false) { note('\u274C', 'Could not confirm', (x && x.message) || ''); return; }
      note('\u2705', 'Driver paid', 'Thank you for riding with Ememart.'); close();
    };
    [].forEach.call(page.querySelectorAll('[data-o]'), function (b) {
      b.onclick = async function () {
        var auth = r.pay_method === 'wallet' ? await askAuth() : {}; if (auth === null) return;
        busy(b, true);
        var body2 = { offer_id: b.dataset.o }; if (auth.pin) body2.pin = auth.pin; if (auth.bio) body2.bio = auth.bio;
        var x = await api('POST', '/taxi/rides/' + r.id + '/accept-offer', body2);
        busy(b, false);
        if (!x || x.success === false) { note('\u274C', 'Could not accept', (x && x.message) || 'Try again.'); return; }
        try { syncAccountDisplay(); } catch (e) {} window.openTaxi();
      };
    });
    every(async function () {
      var x = await api('GET', '/taxi/rides/mine'); if (!x || x.success === false) return;
      var again = rides(x).filter(function (y) { return y.id === r.id; })[0];
      if (!again) return;
      if (again.status === 'completed' && again.pay_method === 'cash' || again.status === 'cancelled') { if (r.status !== again.status) { stopPoll(); if (again.status === 'cancelled') note('\u2139\uFE0F', 'Trip cancelled', again.cancel_reason || ''); window.openTaxi(); } return; }
      if (again.status !== r.status || (again.offers || []).length !== (r.offers || []).length) { r = again; track(again); }
    }, 6000);
  }

  // ======================= DRIVER =======================
  window.openTaxiDriver = async function () {
    if (!me() || me().role !== 'rider') { note('\u26A0\uFE0F', 'Riders only', 'Taxi trips are for riders. Apply to become a rider from your account.'); return; }
    ensure(); stopPoll();
    frame('Taxi mode', '<div class="tx-card" style="text-align:center;opacity:.7">Loading...</div>');
    var r = await api('GET', '/taxi/mode');
    mode = data(r);
    driverHome('requests');
  };

  function driverHome(tab) {
    var on = !!(mode && mode.on), veh = (mode && mode.vehicle) || 'bike';
    var top = '<div class="tx-card"><div style="display:flex;align-items:center;gap:12px"><div style="flex:1"><b>Taxi mode</b><div style="font-size:12px;opacity:.65">' + (on ? 'You get trip requests for ' + VEH[veh][1] + '.' : 'Turn on to see passengers near you.') + '</div></div><button type="button" id="tx-sw" class="tx-sw' + (on ? ' on' : '') + '" role="switch" aria-checked="' + on + '" aria-label="Taxi mode"><i></i></button></div>' +
      '<div class="tx-lbl">You drive a</div><div class="tx-chips" id="tx-dveh">' + Object.keys(VEH).map(function (k) { return '<button type="button" class="tx-chip' + (veh === k ? ' on' : '') + '" data-v="' + k + '">' + VEH[k][0] + ' ' + VEH[k][1] + '</button>'; }).join('') + '</div></div>' +
      '<div class="tx-chips" style="margin:0 0 12px"><button type="button" class="tx-chip' + (tab === 'requests' ? ' on' : '') + '" id="tx-t1">Requests</button><button type="button" class="tx-chip' + (tab === 'trips' ? ' on' : '') + '" id="tx-t2">My trips</button></div><div id="tx-list"></div>';
    frame('Taxi mode', top);
    var setMode = async function (nextOn, nextVeh) {
      var x = await api('POST', '/taxi/mode', { on: nextOn, vehicle: nextVeh });
      if (!x || x.success === false) { note('\u274C', 'Could not change', (x && x.message) || ''); return; }
      mode = { on: nextOn, vehicle: nextVeh }; driverHome(tab);
    };
    E('tx-sw').onclick = function () { setMode(!on, veh); };
    E('tx-dveh').onclick = function (e) { var b = e.target.closest('[data-v]'); if (b) setMode(on, b.dataset.v); };
    E('tx-t1').onclick = function () { driverHome('requests'); }; E('tx-t2').onclick = function () { driverHome('trips'); };
    if (tab === 'requests') loadRequests(on); else loadTrips();
  }

  async function loadRequests(on) {
    var box = E('tx-list'); if (!box) return;
    if (!on) { box.innerHTML = '<div class="tx-card" style="opacity:.7">Taxi mode is off. Turn it on to see requests.</div>'; stopPoll(); return; }
    async function pull() {
      var r = await api('GET', '/taxi/rides/open'); box = E('tx-list'); if (!box) return;
      if (!r || r.success === false) { box.innerHTML = '<div class="tx-card">' + esc((r && r.message) || 'Could not load requests.') + '</div>'; return; }
      var list = rides(r);
      if (!list.length) { box.innerHTML = '<div class="tx-card" style="opacity:.7">No requests right now for a ' + VEH[mode.vehicle][1] + ' in your area. New ones appear here by themselves.</div>'; return; }
      box.innerHTML = list.map(function (x) {
        var cash = x.pay_method === 'cash';
        return '<div class="tx-card" data-r="' + esc(x.id) + '"><div style="display:flex;justify-content:space-between;margin-bottom:10px"><span class="tx-pill">' + (cash ? 'Cash' : 'Wallet') + '</span><b>' + N(x.offer_kobo) + '</b></div>' + routeHtml(x) +
          (x.note ? '<div style="font-size:12px;opacity:.7;margin-top:8px">\u201C' + esc(x.note) + '\u201D</div>' : '') +
          (x.my_offer_kobo ? '<div style="font-size:12px;margin-top:8px;color:#10b981">You offered ' + N(x.my_offer_kobo) + '. Waiting for the passenger.</div>' : '') +
          (cash ? '<button type="button" class="tx-btn" data-acc="' + (x.offer_kobo / 100) + '">Accept ' + N(x.offer_kobo) + '</button>' : '') +
          '<div style="font-size:12px;opacity:.65;margin-top:12px">' + (cash ? 'Or ask for a different price' : 'Send the price you want for this trip') + '</div><div style="display:flex;gap:8px;margin-top:6px;align-items:center">' +
          '<input class="tx-in" inputmode="numeric" maxlength="6" placeholder="Your price \u20A6" style="flex:1;border:1px solid rgba(128,128,128,.4);border-radius:12px;padding:10px 12px;min-width:0" data-p="' + esc(x.id) + '"><button type="button" class="tx-chip on" style="flex-shrink:0" data-send="' + esc(x.id) + '">Send offer</button></div></div>';
      }).join('');
      [].forEach.call(box.querySelectorAll('[data-acc]'), function (b) { b.onclick = function () { sendOffer(b.closest('[data-r]').dataset.r, parseInt(b.dataset.acc, 10), b); }; });
      [].forEach.call(box.querySelectorAll('[data-send]'), function (b) { b.onclick = function () { var inp = box.querySelector('[data-p="' + b.dataset.send + '"]'); sendOffer(b.dataset.send, parseInt(inp.value, 10), b); }; });
      [].forEach.call(box.querySelectorAll('input[data-p]'), function (i) { i.oninput = function () { this.value = this.value.replace(/\D/g, ''); }; });
    }
    await pull();
    every(function () { var a = document.activeElement; if (a && a.matches && a.matches('input[data-p]')) return; pull(); }, 7000);
  }
  async function sendOffer(id, naira, btn) {
    if (!(naira >= 200)) { note('\u26A0\uFE0F', 'Price needed', 'Type your price, at least \u20A6200.'); return; }
    busy(btn, true);
    var x = await api('POST', '/taxi/rides/' + id + '/offer', { price_naira: naira });
    busy(btn, false);
    if (!x || x.success === false) { note('\u274C', 'Could not send', (x && x.message) || 'Try again.'); return; }
    var d = data(x);
    note('\u2705', d.accepted ? 'Trip is yours' : 'Offer sent', d.accepted ? 'Go to the pickup point. Open My trips to follow the steps.' : 'The passenger will see your price.');
    driverHome(d.accepted ? 'trips' : 'requests');
  }

  async function loadTrips() {
    stopPoll();
    var box = E('tx-list'); if (!box) return;
    box.innerHTML = '<div class="tx-card" style="opacity:.7">Loading...</div>';
    var r = await api('GET', '/taxi/rides/driving'); box = E('tx-list'); if (!box) return;
    if (!r || r.success === false) { box.innerHTML = '<div class="tx-card">' + esc((r && r.message) || 'Could not load trips.') + '</div>'; return; }
    var d = data(r), list = rides(r), bps = d.fee_bps || 1000;
    if (!list.length) { box.innerHTML = '<div class="tx-card" style="opacity:.7">No trips yet.</div>'; return; }
    var NEXT = { accepted: ['arrived', "I've arrived"], arrived: ['started', 'Start trip'], started: ['completed', 'Finish trip'] };
    box.innerHTML = list.map(function (x) {
      var act = ACTIVE.indexOf(x.status) >= 0;
      var earn = x.pay_method === 'wallet' ? x.agreed_kobo - Math.floor(x.agreed_kobo * bps / 10000) : x.agreed_kobo;
      return '<div class="tx-card"><div style="display:flex;justify-content:space-between;margin-bottom:10px"><span class="tx-pill">' + esc(STAT[x.status] || x.status) + '</span><b>' + N(x.agreed_kobo || x.offer_kobo) + '</b></div>' + routeHtml(x) +
        '<div style="font-size:12px;opacity:.65;margin-top:8px">' + esc(x.passenger_name || 'Passenger') + ' \u00B7 ' + (x.pay_method === 'wallet' ? 'Wallet, you receive ' + N(earn) + (x.status === 'completed' ? (x.paid_out ? ' (paid)' : ' after the passenger confirms') : '') : 'Cash, collect ' + N(x.agreed_kobo)) + '</div>' +
        (act && x.passenger_phone ? '<a href="tel:' + esc(x.passenger_phone) + '" class="tx-chip on" style="display:inline-block;margin-top:10px">Call passenger</a>' : '') +
        (NEXT[x.status] ? '<button type="button" class="tx-btn" data-st="' + NEXT[x.status][0] + '" data-id="' + esc(x.id) + '">' + NEXT[x.status][1] + '</button>' : '') +
        (['accepted', 'arrived'].indexOf(x.status) >= 0 ? '<button type="button" class="tx-btn bad" data-cx="' + esc(x.id) + '">Cancel trip</button>' : '') + '</div>';
    }).join('');
    [].forEach.call(box.querySelectorAll('[data-st]'), function (b) { b.onclick = async function () {
      busy(b, true);
      var x = await api('POST', '/taxi/rides/' + b.dataset.id + '/status', { status: b.dataset.st });
      if (!x || x.success === false) { busy(b, false); note('\u274C', 'Could not update', (x && x.message) || ''); return; }
      loadTrips();
    }; });
    [].forEach.call(box.querySelectorAll('[data-cx]'), function (b) { b.onclick = async function () {
      if (!confirm('Cancel this trip? The passenger will be told.')) return;
      var x = await api('POST', '/taxi/rides/' + b.dataset.cx + '/cancel', {});
      if (!x || x.success === false) { note('\u274C', 'Could not cancel', (x && x.message) || ''); return; }
      loadTrips();
    }; });
    if (list.some(function (x) { return ACTIVE.indexOf(x.status) >= 0; })) every(function () { loadTrips(); }, 10000);
  }

  // ======================= entry points =======================
  function addEntry() {
    var tab = ''; try { tab = state.activeFeedTab; } catch (e) {}
    var c = E('feed-container'); if (!c) return;
    var old = E('tx-entry');
    if (tab !== 'rider') { if (old) old.remove(); return; }
    if (old) return;
    var b = document.createElement('button'); b.type = 'button'; b.id = 'tx-entry'; b.className = 'tx-entry';
    b.innerHTML = '<span style="font-size:28px">\uD83D\uDE95</span><span style="flex:1">Book a taxi<small>Offer your price. Nearby drivers accept or counter.</small></span><span style="font-size:22px">&#8250;</span>';
    b.onclick = function () { window.openTaxi(); };
    c.insertBefore(b, c.firstChild);
  }
  function addDriverCard() {
    var host = E('acc-rider-portal'); if (!host || E('tx-driver-card')) return;
    var head = host.firstElementChild; if (!head) return;
    var d = document.createElement('div'); d.id = 'tx-driver-card'; d.style.cssText = 'padding:12px 16px;border-bottom:1px solid rgba(128,128,128,.25)';
    d.innerHTML = '<button type="button" class="tx-entry" style="margin:0">' + '<span style="font-size:26px">\uD83D\uDE95</span><span style="flex:1">Taxi mode<small>Take passengers. Turn on, then see trip requests.</small></span><span style="font-size:22px">&#8250;</span></button>';
    d.firstChild.onclick = function () { window.openTaxiDriver(); };
    head.insertAdjacentElement('afterend', d);
  }
  var _rf = window.renderFeed;
  if (typeof _rf === 'function') window.renderFeed = function () { var r = _rf.apply(this, arguments); try { addEntry(); } catch (e) {} return r; };
  document.addEventListener('DOMContentLoaded', function () { ensure(); });
  setInterval(function () { try { addEntry(); addDriverCard(); } catch (e) {} }, 1200);
})();
