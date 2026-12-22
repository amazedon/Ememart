// rider-services.js — rider listing: how the rider charges (per drop / per km / per hour), places with prices,
// base town, "taking bookings" switch, and a place/service/price search on the Riders tab.
// Needs ng-places.js (window.NG_PLACES). Safe to load without it.
(function () {
  'use strict';
  var NG = window.NG_PLACES || {};
  function E(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function naira(n) { return '\u20A6' + Number(n || 0).toLocaleString('en-NG'); }
  function toast(i, t, m) { try { window.showPopupNotif(i, t, m); } catch (e) {} }
  function key(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }
  function myState() { try { return (state.session && state.session.state) || ''; } catch (e) { return ''; } }
  function api(m, p, b) { try { return window.callApi(m, p, b); } catch (e) { return Promise.resolve(null); } }

  // ---------- places ----------
  var EXTRA = []; // places riders added themselves (shared through the catalog)
  try { EXTRA = JSON.parse(localStorage.getItem('ememart_places_v1') || '[]'); } catch (e) {}
  var ALL = null;
  function allPlaces() {
    if (ALL) return ALL;
    ALL = []; var seen = {};
    Object.keys(NG).forEach(function (st) { NG[st].forEach(function (n) { var k = key(n) + '|' + st; if (!seen[k]) { seen[k] = 1; ALL.push({ n: n, s: st, k: key(n) }); } }); });
    EXTRA.forEach(function (n) { var k = key(n); if (k && !seen[k + '|']) { seen[k + '|'] = 1; ALL.push({ n: n, s: '', k: k }); } });
    return ALL;
  }
  function knownKey(n) { var k = key(n); return allPlaces().some(function (p) { return p.k === k; }); }
  function matches(q) {
    var k = key(q); if (k.length < 1) return [];
    var mine = myState(), out = [];
    allPlaces().forEach(function (p) {
      var at = p.k.indexOf(k); if (at < 0) return;
      out.push({ p: p, score: (at === 0 ? 0 : 10) + (p.s === mine ? 0 : 5) + p.k.length / 100 });
    });
    out.sort(function (a, b) { return a.score - b.score; });
    return out.slice(0, 8).map(function (x) { return x.p; });
  }
  (async function loadShared() {
    try {
      var r = await api('GET', '/catalog/custom'); if (!r) return;
      var d = r.data || r; var list = (d.places || []).map(function (x) { return x.name; }).filter(Boolean);
      if (list.length) { EXTRA = list; ALL = null; try { localStorage.setItem('ememart_places_v1', JSON.stringify(list)); } catch (e) {} }
    } catch (e) {}
  })();

  // ---------- css ----------
  var css = '' +
    '#rs-box{display:flex;flex-direction:column;gap:10px;margin-top:6px}' +
    '.rs-sv{border:1.5px solid #dfe6ee;border-radius:16px;overflow:hidden;background:#fff}' +
    '.rs-sv.on{border-color:#10b981}' +
    '.rs-h{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:12px 14px;font-weight:800;font-size:14px;cursor:pointer;color:#0f172a}' +
    '.rs-h small{display:block;font-weight:500;font-size:11px;color:#64748b}' +
    '.rs-sv.on .rs-h{background:#ecfdf5}' +
    '.rs-b{display:none;padding:6px 14px 14px;color:#334155}.rs-sv.on .rs-b{display:block}' +
    '.rs-sw{flex:0 0 auto;width:40px;height:24px;border-radius:999px;background:#cbd5e1;position:relative}' +
    '.rs-sw:after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;transition:transform .18s}' +
    '.rs-sv.on .rs-sw{background:#10b981}.rs-sv.on .rs-sw:after{transform:translateX(16px)}' +
    '.rs-row{display:flex;gap:6px;margin-top:8px;align-items:flex-start}' +
    '.rs-row .rs-w{flex:2;position:relative}.rs-row .rs-p{flex:1;min-width:0}' +
    '.rs-x{flex:0 0 36px;height:42px;border-radius:12px;background:#f1f5f9;color:#64748b;font-weight:800}' +
    '.rs-in{width:100%;border:1.5px solid #dfe6ee;background:#f8fafc;border-radius:12px;padding:10px 12px;font-size:14px;color:#0f172a;outline:none}' +
    '.rs-in:focus{border-color:#10b981}' +
    '.rs-whole{display:flex;gap:6px;align-items:center;font-size:11px;color:#64748b;margin-top:4px}' +
    '.rs-add{margin-top:10px;width:100%;border:1.5px dashed #10b981;color:#047857;border-radius:12px;padding:10px;font-weight:800;font-size:13px;background:transparent}' +
    '.rs-sg{position:absolute;left:0;right:0;top:100%;z-index:60;background:#fff;border:1.5px solid #dfe6ee;border-radius:12px;margin-top:3px;box-shadow:0 8px 24px rgba(15,23,42,.14);overflow:hidden}' +
    '.rs-sg div{padding:10px 12px;font-size:13px;color:#0f172a;border-bottom:1px solid #eef2f6;cursor:pointer}.rs-sg div:last-child{border:0}.rs-sg i{font-style:normal;color:#64748b;font-size:11px}' +
    '.rs-sg .rs-new{color:#047857;font-weight:800}' +
    '.rs-lab{font-size:11px;font-weight:800;color:#475569;margin:10px 0 4px;display:block}' +
    '.rs-two{display:grid;grid-template-columns:1fr 1fr;gap:8px}' +
    '.rs-note{font-size:11px;color:#64748b;margin-top:6px}' +
    '#rs-bar{border:1.5px solid #dfe6ee;background:#fff;border-radius:18px;padding:12px;margin:0 0 12px;color:#0f172a}' +
    '#rs-bar .rs-two{margin-top:8px}' +
    '#rs-bar select,#rs-bar input{font-size:13px}' +
    '.rs-chip{display:inline-block;border:1.5px solid #dfe6ee;border-radius:999px;padding:6px 12px;font-size:12px;font-weight:800;margin:8px 6px 0 0;background:#fff;color:#334155}' +
    '.rs-chip.on{background:#10b981;border-color:#10b981;color:#fff}' +
    '#rs-avail{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-top:1px solid #e5e7eb}' +
    '@media (prefers-color-scheme:dark){html[data-theme="dark"] .rs-sv,html[data-theme="dark"] #rs-bar{background:#111827;border-color:#243044}html[data-theme="dark"] .rs-h,html[data-theme="dark"] #rs-bar{color:#e5e7eb}html[data-theme="dark"] .rs-in{background:#0b1220;border-color:#243044;color:#e5e7eb}html[data-theme="dark"] .rs-sg{background:#111827;border-color:#243044}html[data-theme="dark"] .rs-sg div{color:#e5e7eb;border-color:#1f2937}html[data-theme="dark"] .rs-b{color:#cbd5e1}html[data-theme="dark"] .rs-sv.on .rs-h{background:#064e3b}html[data-theme="dark"] .rs-x{background:#1f2937;color:#cbd5e1}}' +
    'html[data-theme="dark"] .rs-sv,html[data-theme="dark"] #rs-bar{background:#111827;border-color:#243044}html[data-theme="dark"] .rs-h,html[data-theme="dark"] #rs-bar{color:#e5e7eb}html[data-theme="dark"] .rs-in{background:#0b1220;border-color:#243044;color:#e5e7eb}html[data-theme="dark"] .rs-sg{background:#111827;border-color:#243044}html[data-theme="dark"] .rs-sg div{color:#e5e7eb;border-color:#1f2937}html[data-theme="dark"] .rs-b{color:#cbd5e1}html[data-theme="dark"] .rs-sv.on .rs-h{background:#064e3b}html[data-theme="dark"] .rs-x{background:#1f2937;color:#cbd5e1}html[data-theme="dark"] .rs-chip{background:#111827;border-color:#243044;color:#cbd5e1}';
  var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  // ---------- place picker (pick or type) ----------
  var openSg = null;
  function closeSg() { if (openSg) { openSg.remove(); openSg = null; } }
  function attachPicker(input, onPick) {
    var wrap = input.parentNode;
    function show() {
      closeSg();
      var q = input.value.trim(); if (q.length < 1) return;
      var list = matches(q), exact = list.some(function (p) { return p.k === key(q); });
      var box = document.createElement('div'); box.className = 'rs-sg';
      box.innerHTML = list.map(function (p, i) { return '<div data-i="' + i + '"><b>' + esc(p.n) + '</b>' + (p.s ? ' <i>\u00B7 ' + esc(p.s) + '</i>' : '') + '</div>'; }).join('') +
        (!exact && q.length >= 2 ? '<div class="rs-new" data-new="1">\uFF0B Add \u201C' + esc(q) + '\u201D as a new place</div>' : '');
      box.onmousedown = box.ontouchstart = function (e) {
        var d = e.target.closest('div'); if (!d) return; e.preventDefault();
        if (d.dataset.new) { input.dataset.fresh = '1'; } else { var p = list[+d.dataset.i]; input.value = p.n; input.dataset.fresh = ''; input.dataset.state = p.s; }
        closeSg(); if (onPick) onPick();
      };
      wrap.appendChild(box); openSg = box;
    }
    input.addEventListener('input', function () { input.dataset.fresh = ''; show(); });
    input.addEventListener('focus', show);
    input.addEventListener('blur', function () { setTimeout(closeSg, 180); });
  }

  // ---------- the form ----------
  var MAXROWS = 20;
  function dropRow(d) {
    d = d || {};
    var row = document.createElement('div'); row.className = 'rs-row-wrap';
    row.innerHTML = '<div class="rs-row"><div class="rs-w"><input class="rs-in rs-place" maxlength="40" placeholder="Type or pick a place" autocomplete="off"></div>' +
      '<div class="rs-p"><input class="rs-in rs-price" type="number" inputmode="numeric" placeholder="\u20A6 price"></div>' +
      '<button type="button" class="rs-x" aria-label="Remove">\u2715</button></div>' +
      '<label class="rs-whole"><input type="checkbox" class="rs-area"> Same price to anywhere in this town or LGA</label>';
    row.querySelector('.rs-place').value = d.place || '';
    row.querySelector('.rs-price').value = d.price || '';
    row.querySelector('.rs-area').checked = !!d.area;
    row.querySelector('.rs-x').onclick = function () { row.remove(); };
    attachPicker(row.querySelector('.rs-place'));
    return row;
  }
  function build() {
    var host = E('pf-rider-extra'); if (!host || E('rs-box')) return;
    // the old free-text area box is replaced by the base town; keep the field so old code keeps working
    var oldRoute = E('pf-route'); if (oldRoute && oldRoute.parentNode) oldRoute.parentNode.style.display = 'none';
    var box = document.createElement('div'); box.id = 'rs-box';
    box.innerHTML =
      '<div><label class="rs-lab" style="margin-top:0">BASE TOWN (where you start from)*</label><div style="position:relative"><input id="rs-base" class="rs-in" maxlength="40" placeholder="e.g. Nnewi" autocomplete="off"></div></div>' +
      '<label class="rs-lab">HOW DO YOU CHARGE? Switch on one or more*</label>' +
      '<div class="rs-sv" data-s="drop"><div class="rs-h"><span>Per drop<small>A fixed price to each place you deliver to</small></span><span class="rs-sw"></span></div><div class="rs-b">' +
        '<div class="rs-note">Add every place you deliver to with its price. Buyers see this list, so be exact.</div><div id="rs-drops"></div>' +
        '<button type="button" class="rs-add" id="rs-adddrop">\uFF0B Add another place</button></div></div>' +
      '<div class="rs-sv" data-s="km"><div class="rs-h"><span>Per kilometre<small>A rate for each km, with a minimum fare</small></span><span class="rs-sw"></span></div><div class="rs-b">' +
        '<div class="rs-two"><div><label class="rs-lab">PRICE PER KM (\u20A6)*</label><input id="rs-perkm" class="rs-in" type="number" inputmode="numeric" placeholder="e.g. 200"></div>' +
        '<div><label class="rs-lab">MINIMUM FARE (\u20A6)</label><input id="rs-kmmin" class="rs-in" type="number" inputmode="numeric" placeholder="e.g. 1000"></div></div>' +
        '<label class="rs-lab">LONGEST DISTANCE YOU TAKE (KM, OPTIONAL)</label><input id="rs-kmmax" class="rs-in" type="number" inputmode="numeric" placeholder="e.g. 30"></div></div>' +
      '<div class="rs-sv" data-s="hour"><div class="rs-h"><span>Per hour<small>Hire you by the hour</small></span><span class="rs-sw"></span></div><div class="rs-b">' +
        '<div class="rs-two"><div><label class="rs-lab">PRICE PER HOUR (\u20A6)*</label><input id="rs-perhr" class="rs-in" type="number" inputmode="numeric" placeholder="e.g. 2500"></div>' +
        '<div><label class="rs-lab">MINIMUM HOURS</label><input id="rs-hrmin" class="rs-in" type="number" inputmode="numeric" placeholder="e.g. 2"></div></div></div></div>';
    host.appendChild(box);
    box.addEventListener('click', function (e) { var h = e.target.closest('.rs-h'); if (h) { var s = h.parentNode; s.classList.toggle('on'); if (s.dataset.s === 'drop' && s.classList.contains('on') && !E('rs-drops').children.length) E('rs-drops').appendChild(dropRow()); } });
    E('rs-adddrop').onclick = function () { if (E('rs-drops').children.length >= MAXROWS) { toast('\u26A0\uFE0F', 'Enough places', 'You can add up to ' + MAXROWS + ' places. Use \u201Csame price to anywhere in this town\u201D for the rest.'); return; } E('rs-drops').appendChild(dropRow()); };
    attachPicker(E('rs-base'));
    document.addEventListener('click', function (e) { if (!e.target.closest('.rs-w') && !e.target.closest('#rs-base')) closeSg(); });
    sync();
  }
  function sync() {
    var host = E('pf-rider-extra'); var rider = host && !host.classList.contains('hidden');
    // hide the single price + price type for riders (the services replace them)
    [E('biz-price'), E('pf-price-type')].forEach(function (x) { if (x && x.parentNode) x.parentNode.style.display = rider ? 'none' : ''; });
    var h = E('pf-price-hint'); if (h && rider) h.classList.add('hidden');
    var ra = E('pf-route'); if (ra && ra.parentNode) ra.parentNode.style.display = rider ? 'none' : '';
  }
  window.rsReset = function () {
    if (!E('rs-box')) return;
    [].forEach.call(document.querySelectorAll('#rs-box .rs-sv'), function (s) { s.classList.remove('on'); });
    E('rs-drops').innerHTML = ''; ['rs-base', 'rs-perkm', 'rs-kmmin', 'rs-kmmax', 'rs-perhr', 'rs-hrmin'].forEach(function (i) { E(i).value = ''; });
  };

  // ---------- read, check and apply to the post ----------
  function num(id) { var v = parseFloat(E(id) && E(id).value); return isNaN(v) ? 0 : v; }
  function on(s) { var n = document.querySelector('#rs-box .rs-sv[data-s="' + s + '"]'); return !!(n && n.classList.contains('on')); }
  window.rsApply = function (post, quiet) {
    if (!E('rs-box')) return true;
    var bad = function (t, m) { if (!quiet) toast('\u26A0\uFE0F', t, m); return false; };
    var base = E('rs-base').value.trim();
    var svc = {}, prices = [], newPlaces = [];
    if (!on('drop') && !on('km') && !on('hour')) { if (!quiet) return bad('Choose how you charge', 'Switch on Per drop, Per kilometre or Per hour.'); return true; }
    if (!base || base.length < 2) { if (!quiet) return bad('Add your base town', 'Tell buyers where you start from.'); }
    if (on('drop')) {
      var seen = {}, rows = [];
      var items = document.querySelectorAll('#rs-drops .rs-row-wrap');
      for (var i = 0; i < items.length; i++) {
        var pl = items[i].querySelector('.rs-place').value.trim().replace(/\s+/g, ' '), pr = parseFloat(items[i].querySelector('.rs-price').value), area = items[i].querySelector('.rs-area').checked;
        if (!pl && !pr) continue;
        if (pl.length < 2 || pl.length > 40) return bad('Check the places', 'Each place needs a name of 2 to 40 letters.');
        if (!(pr >= 100 && pr <= 100000)) return bad('Check the price for ' + pl, 'Each drop price must be between \u20A6100 and \u20A6100,000.');
        if (seen[key(pl)]) return bad('Place listed twice', pl + ' appears more than once.');
        seen[key(pl)] = 1; rows.push({ place: pl, price: Math.round(pr), area: area ? 1 : 0 }); prices.push(Math.round(pr));
        if (!knownKey(pl)) newPlaces.push(pl);
      }
      if (!rows.length) return bad('Add a place', 'Per drop needs at least one place with its price.');
      svc.drop = rows;
    }
    if (on('km')) {
      var perKm = num('rs-perkm'), kmMin = num('rs-kmmin'), kmMax = num('rs-kmmax');
      if (!(perKm >= 20 && perKm <= 5000)) return bad('Check the km price', 'Price per km must be between \u20A620 and \u20A65,000.');
      if (kmMin && !(kmMin >= 100 && kmMin <= 100000)) return bad('Check the minimum fare', 'Minimum fare must be between \u20A6100 and \u20A6100,000.');
      if (kmMax && !(kmMax >= 1 && kmMax <= 1000)) return bad('Check the distance', 'Longest distance must be between 1 and 1,000 km.');
      svc.km = { perKm: Math.round(perKm), min: Math.round(kmMin) || 0, max: Math.round(kmMax) || 0 }; prices.push(kmMin ? Math.round(kmMin) : Math.round(perKm));
    }
    if (on('hour')) {
      var perHr = num('rs-perhr'), hrMin = num('rs-hrmin') || 1;
      if (!(perHr >= 100 && perHr <= 100000)) return bad('Check the hourly price', 'Price per hour must be between \u20A6100 and \u20A6100,000.');
      if (!(hrMin >= 1 && hrMin <= 24)) return bad('Check the minimum hours', 'Minimum hours must be between 1 and 24.');
      svc.hour = { perHour: Math.round(perHr), minHours: Math.round(hrMin) }; prices.push(Math.round(perHr));
    }
    if (!quiet && (!base || base.length < 2)) return bad('Add your base town', 'Tell buyers where you start from.');
    post.riderServices = svc; post.riderBase = base;
    post.bizPrice = prices.length ? Math.min.apply(null, prices) : 0; post.priceType = 'From';
    var pls = (svc.drop || []).map(function (r) { return r.area ? 'Anywhere in ' + r.place : r.place; });
    post.route = [base ? 'Based in ' + base : ''].concat(pls.length ? ['Drops: ' + pls.join(', ')] : []).filter(Boolean).join('. ');
    if (!post.availStatus) post.availStatus = 'Available now';
    if (!quiet && newPlaces.length) newPlaces.forEach(function (n) { api('POST', '/catalog/custom', { kind: 'place', name: n }); if (EXTRA.indexOf(n) < 0) { EXTRA.push(n); ALL = null; } });
    return true;
  };

  // ---------- what buyers see ----------
  window.rsDetailItems = function (post) {
    var s = post && post.riderServices; var out = [];
    if (post && post.riderBase) out.push({ label: 'Based in', value: post.riderBase });
    if (post && post.authorVerified) out.push({ label: 'Identity', value: 'Verified' });
    if (!s) return out;
    if (s.drop && s.drop.length) out.push({ label: 'Drop prices', wide: true, chips: true, value: s.drop.map(function (r) { return (r.area ? 'Anywhere in ' : '') + r.place + ' \u2014 ' + naira(r.price); }) });
    if (s.km) out.push({ label: 'Per kilometre', wide: true, value: naira(s.km.perKm) + ' per km' + (s.km.min ? ' \u00B7 minimum ' + naira(s.km.min) : '') + (s.km.max ? ' \u00B7 up to ' + s.km.max + ' km' : '') });
    if (s.hour) out.push({ label: 'Per hour', wide: true, value: naira(s.hour.perHour) + ' per hour \u00B7 minimum ' + s.hour.minHours + (s.hour.minHours > 1 ? ' hours' : ' hour') });
    return out;
  };

  // ---------- search on the Riders tab ----------
  var F = { place: '', svc: '', max: 0, avail: false, focus: '' };
  function riderMatches(p) {
    if (F.avail && /busy|closed/i.test(p.availStatus || '')) return false;
    var s = p.riderServices;
    if (F.svc) { if (!s) { if (F.svc !== 'drop') return false; } else if (!s[F.svc]) return false; }
    if (F.max > 0) {
      var low = null;
      if (s) { var arr = []; if (F.svc === 'drop' || !F.svc) (s.drop || []).forEach(function (r) { arr.push(r.price); }); if ((F.svc === 'km' || !F.svc) && s.km) arr.push(s.km.min || s.km.perKm); if ((F.svc === 'hour' || !F.svc) && s.hour) arr.push(s.hour.perHour); low = arr.length ? Math.min.apply(null, arr) : null; }
      else low = Number(p.bizPrice) || null;
      if (low == null || low > F.max) return false;
    }
    if (F.place) {
      var q = key(F.place), hit = false;
      if (s && s.drop) s.drop.forEach(function (r) { var k = key(r.place); if (k.indexOf(q) >= 0 || q.indexOf(k) >= 0) hit = true; });
      if (!hit && key(p.riderBase).indexOf(q) >= 0) hit = true;
      if (!hit && key(p.route || '').indexOf(q) >= 0) hit = true;
      if (!hit) return false;
    }
    return true;
  }
  window.rsFilter = function (p) {
    if (!(F.place || F.svc || F.max || F.avail)) return true;
    return riderMatches(p);
  };
  var timer = null;
  function refeed() { clearTimeout(timer); timer = setTimeout(function () { try { window.renderFeed(); } catch (e) {} }, 350); }
  function addBar() {
    var tab = ''; try { tab = state.activeFeedTab; } catch (e) {}
    var c = E('feed-container'); if (!c) return;
    var old = E('rs-bar');
    if (tab !== 'rider') { if (old) old.remove(); return; }
    if (old) return;
    var b = document.createElement('div'); b.id = 'rs-bar';
    b.innerHTML = '<div style="position:relative"><input id="rs-q" class="rs-in" placeholder="Who delivers to\u2026 e.g. Onitsha" autocomplete="off"></div>' +
      '<div class="rs-two"><select id="rs-svc" class="rs-in"><option value="">Any service</option><option value="drop">Per drop</option><option value="km">Per kilometre</option><option value="hour">Per hour</option></select>' +
      '<input id="rs-max" class="rs-in" type="number" inputmode="numeric" placeholder="Highest price \u20A6"></div>' +
      '<span class="rs-chip" id="rs-av">Available now</span><span class="rs-chip" id="rs-clear" style="display:none">Clear</span>';
    var after = E('tx-entry'); if (after && after.parentNode === c) c.insertBefore(b, after.nextSibling); else c.insertBefore(b, c.firstChild);
    var q = E('rs-q'), sv = E('rs-svc'), mx = E('rs-max'), av = E('rs-av'), cl = E('rs-clear');
    q.value = F.place; sv.value = F.svc; mx.value = F.max || ''; av.classList.toggle('on', F.avail);
    function chg() { cl.style.display = (F.place || F.svc || F.max || F.avail) ? '' : 'none'; }
    chg();
    attachPicker(q, function () { F.place = q.value.trim(); chg(); refeed(); });
    q.addEventListener('input', function () { F.place = q.value.trim(); F.focus = 'rs-q'; chg(); refeed(); });
    sv.onchange = function () { F.svc = sv.value; chg(); refeed(); };
    mx.addEventListener('input', function () { F.max = parseFloat(mx.value) || 0; F.focus = 'rs-max'; chg(); refeed(); });
    av.onclick = function () { F.avail = !F.avail; av.classList.toggle('on', F.avail); chg(); refeed(); };
    cl.onclick = function () { F.place = ''; F.svc = ''; F.max = 0; F.avail = false; q.value = ''; sv.value = ''; mx.value = ''; av.classList.remove('on'); chg(); refeed(); };
    if (F.focus && E(F.focus)) { var f = E(F.focus); f.focus(); try { var l = f.value.length; f.setSelectionRange(l, l); } catch (e) {} F.focus = ''; }
  }

  // ---------- "taking bookings" switch in the rider portal ----------
  async function myRiderPosts() {
    var sb = window.sb, u = state.session; if (!sb || !u) return [];
    var r = await sb.from('posts').select('id, extra').eq('author_id', u.id).eq('type', 'service');
    return ((r && r.data) || []).filter(function (x) { return x.extra && x.extra.bizType === 'rider'; });
  }
  async function addAvailCard() {
    var host = E('acc-rider-portal'); if (!host || E('rs-avail') || !window.sb) return;
    var posts = await myRiderPosts(); if (!posts.length || E('rs-avail')) return;
    var busy = posts.every(function (x) { return /busy|closed/i.test(x.extra.availStatus || ''); });
    var d = document.createElement('div'); d.id = 'rs-avail';
    d.innerHTML = '<span style="font-weight:800;font-size:14px">Taking bookings<small style="display:block;font-weight:500;font-size:11px;color:#64748b">Turn off when you are busy. Your listing shows as busy.</small></span><button type="button" class="sw" role="switch" aria-checked="' + (!busy) + '"></button>';
    host.appendChild(d);
    var btn = d.querySelector('button');
    btn.onclick = async function () {
      var nowOn = btn.getAttribute('aria-checked') !== 'true'; btn.disabled = true;
      var ps = await myRiderPosts(), fail = 0;
      for (var i = 0; i < ps.length; i++) {
        var ex = Object.assign({}, ps[i].extra, { availStatus: nowOn ? 'Available now' : 'Busy' });
        var r = await window.sb.from('posts').update({ extra: ex }).eq('id', ps[i].id); if (r && r.error) fail++;
      }
      btn.disabled = false;
      if (fail) { toast('\u274C', 'Not updated', 'Please try again.'); return; }
      btn.setAttribute('aria-checked', String(nowOn));
      toast(nowOn ? '\uD83D\uDFE2' : '\uD83D\uDD34', nowOn ? 'Taking bookings' : 'Marked as busy', nowOn ? 'Buyers see you as available.' : 'Buyers see you as busy until you turn this back on.');
      try { if (window.EMEMART_BACKEND && window.EMEMART_BACKEND.reloadPosts) window.EMEMART_BACKEND.reloadPosts(); } catch (e) {}
    };
  }

  // ---------- hooks ----------
  var _rf = window.renderFeed;
  if (typeof _rf === 'function') window.renderFeed = function () { var r = _rf.apply(this, arguments); try { addBar(); } catch (e) {} return r; };
  var _rp = window.refreshPostFormRoleFields;
  if (typeof _rp === 'function') window.refreshPostFormRoleFields = function () { var r = _rp.apply(this, arguments); try { build(); sync(); } catch (e) {} return r; };
  var tries = 0, iv = setInterval(function () { build(); try { addAvailCard(); } catch (e) {} if (++tries > 120) clearInterval(iv); }, 1500);
  document.addEventListener('DOMContentLoaded', function () { build(); sync(); });
  build();
})();
