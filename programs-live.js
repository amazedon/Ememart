// programs-live.js  (save in the SAME folder as app.html)
// Referral rewards, loyalty points, rider tips, transfers between users and spoiled-food reports.
// Every number here comes from the admin dashboard (Settings tab). Works when backend.js is in live mode.
(function () {
  'use strict';
  var api = window.callApi, sb = window.sb;
  if (!api || !sb) return;

  function me() { return typeof state !== 'undefined' && state.session ? state.session : null; }
  function toast(i, t, m) { try { showPopupNotif(i, t, m); } catch (e) {} }
  function E(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function naira(k) { return '₦' + Math.round(Number(k) / 100).toLocaleString('en-NG'); }
  function each(sel, fn) { Array.prototype.forEach.call(document.querySelectorAll(sel), fn); }

  // ---- settings from the admin dashboard ---------------------------------------------------
  var P = window.PROGRAMS = {
    referral: { enabled: false, reward_kobo: 50000, min_deposit_kobo: 100000 },
    loyalty: { enabled: false, spend_kobo_per_point: 10000, redeem_points: 100, redeem_kobo: 5000 },
    tips: { enabled: true, amounts_kobo: [10000, 20000, 50000] },
    quality: { enabled: true, suspend_after: 5, penalty_kobo: 1000000 },
    disputes: { ack_hours: 24, resolve_hours: 48 },
    retention: { food_hours: 24 },
    rules: { min_transfer_kobo: 10000 }
  };
  var FAQ0 = null;

  function applyText() {
    var r = P.referral, l = P.loyalty, d = P.disputes;
    each('[data-prog="ref-step2"]', function (n) { n.textContent = 'Friend signs up and deposits ' + naira(r.min_deposit_kobo) + ' or more'; });
    each('[data-prog="ref-step3"]', function (n) { n.innerHTML = '<strong class="text-white">You earn ' + naira(r.reward_kobo) + '</strong> credited to your wallet'; });
    each('[data-prog="ref-tip"]', function (n) {
      n.textContent = r.enabled ? '💡 No limit on referrals. Refer 10 friends = ' + naira(10 * r.reward_kobo) + ' in your wallet!' : 'Referral rewards are switched off right now. Check back soon.';
    });
    var per = naira(l.spend_kobo_per_point);
    each('[data-prog="loy-rate"]', function (n) { n.textContent = l.redeem_points + ' pts = ' + naira(l.redeem_kobo) + ' in your wallet'; });
    each('[data-prog="loy-short"]', function (n) { n.textContent = l.enabled ? 'Earn 1pt per ' + per + ' · Redeem for wallet credit' : 'Points are switched off right now'; });
    each('[data-prog="loy-about"]', function (n) {
      n.textContent = l.enabled ? 'Earn 1 point for every ' + per + ' you spend on completed orders. Redeem ' + l.redeem_points + ' points for ' + naira(l.redeem_kobo) + ' in your wallet. Points never expire.' : 'Points are switched off right now. Your points are kept safe.';
    });
    each('[data-prog="q-penalty"]', function (n) { n.textContent = 'Store is suspended and pays ' + window.QPEN() + ' penalty to Ememart.'; });
    each('[data-prog="q-title"]', function (n) { n.textContent = 'Report number ' + window.QLIM() + ' on a Store'; });
    each('[data-sla="ack"]', function (n) { n.textContent = d.ack_hours; });
    each('[data-sla="resolve"]', function (n) { n.textContent = d.resolve_hours; });
    each('[data-ret="food_hours"]', function (n) { n.textContent = P.retention.food_hours; });
    try {
      if (typeof FAQ_ANSWERS !== 'undefined') {
        if (!FAQ0) FAQ0 = Object.assign({}, FAQ_ANSWERS);
        Object.keys(FAQ0).forEach(function (k) { FAQ_ANSWERS[k] = FAQ0[k].replace(/within 48 hours/g, 'within ' + d.resolve_hours + ' hours').replace(/in 24-48 hours/g, 'in ' + d.ack_hours + '-' + d.resolve_hours + ' hours'); });
      }
    } catch (e) {}
  }

  async function loadSettings() {
    try {
      var r = await sb.from('app_settings').select('key,value').in('key', ['referral', 'loyalty', 'tips', 'quality', 'disputes', 'retention', 'rules']);
      (r.data || []).forEach(function (x) { if (x.value) P[x.key] = Object.assign({}, P[x.key], x.value); });
      window.RULES = window.RULES || {};
      window.RULES.minTransfer = Math.round((P.rules.min_transfer_kobo || 10000) / 100);
    } catch (e) {}
    applyText();
  }

  // ---- 1. referrals -------------------------------------------------------------------------
  var REFKEY = 'ememart_ref_code';
  (function captureRef() {
    try {
      var m = /[?&]ref=([0-9a-f-]{36})/i.exec(location.search) || /\/ref\/([0-9a-f-]{36})/i.exec(location.pathname);
      if (m) {
        localStorage.setItem(REFKEY, m[1].toLowerCase());
        localStorage.setItem('ememart_ref_clicks_in', String((parseInt(localStorage.getItem('ememart_ref_clicks_in') || '0', 10) || 0) + 1));
      }
    } catch (e) {}
  })();
  async function claimRef() {
    var u = me(), code = null;
    try { code = localStorage.getItem(REFKEY); } catch (e) {}
    if (!u || !code) return;
    var r = await api('POST', '/referral/claim', { code: code });
    if (r.success || (r.message && !/connection|too long/i.test(r.message))) { try { localStorage.removeItem(REFKEY); } catch (e) {} }
  }
  function refLink() { return 'https://www.ememart.com/?ref=' + (me() ? me().id : ''); }
  window.copyReferralLink = function () {
    if (!me()) { toast('🔐', 'Sign in', 'Please sign in first.'); return; }
    try { navigator.clipboard && navigator.clipboard.writeText(refLink()); } catch (e) {}
    toast('🔗', 'Referral link copied', P.referral.enabled ? 'Earn ' + naira(P.referral.reward_kobo) + ' when a friend adds ' + naira(P.referral.min_deposit_kobo) + ' or more.' : 'Share it with your friends.');
  };
  window.shareReferralLink = function () {
    if (!me()) { toast('🔐', 'Sign in', 'Please sign in first.'); return; }
    var text = "Join Ememart, Nigeria's hyperlocal marketplace. Order food, hire artisans and book riders near you: " + refLink();
    if (navigator.share) { navigator.share({ title: 'Ememart', text: text, url: refLink() }).catch(function () {}); return; }
    window.copyReferralLink();
  };
  window.renderReferralTab = async function () {
    var u = me(); if (!u) return;
    var ld = E('ref-link-display'); if (ld) ld.textContent = refLink().replace('https://', '');
    var clicks = E('ref-stat-clicks'); if (clicks) clicks.textContent = '—';
    var r = await api('GET', '/referral/me');
    if (!r.success) return;
    var sg = E('ref-stat-signups'); if (sg) sg.textContent = r.invited;
    var er = E('ref-stat-earned'); if (er) er.textContent = naira(r.earned_kobo);
    if (clicks) { clicks.textContent = r.rewarded; var lab = clicks.nextElementSibling; if (lab) lab.textContent = 'Rewarded'; }
    var list = E('ref-history-list'), empty = E('ref-history-empty');
    if (list) list.innerHTML = r.rewarded ? '<div class="text-[10px] text-gray-300 bg-gray-900 border border-gray-800 rounded-xl p-3">' + r.rewarded + ' friend' + (r.rewarded > 1 ? 's' : '') + ' earned you ' + naira(r.earned_kobo) + ' so far.</div>' : '';
    if (empty) empty.classList.toggle('hidden', !!r.rewarded);
  };

  // ---- 2. loyalty points --------------------------------------------------------------------
  var LOY = { points: 0 };
  window.getLoyaltyPoints = function () { return LOY.points; };
  window.addLoyaltyPoints = function () {};   // points are added by the server when an order completes
  async function loadLoyalty() {
    if (!me()) return;
    var r = await api('GET', '/loyalty/me');
    if (r.success) { LOY.points = r.points || 0; if (r.settings) P.loyalty = Object.assign({}, P.loyalty, r.settings); applyText(); try { updateLoyaltyDisplay(); } catch (e) {} }
  }
  var _olm = window.openLoyaltyModal;
  window.openLoyaltyModal = async function () { await loadLoyalty(); return _olm ? _olm() : null; };
  window.redeemLoyaltyPoints = async function () {
    var inp = E('loyalty-redeem-pts'), pts = parseInt(inp && inp.value, 10), l = P.loyalty;
    if (!l.enabled) { toast('ℹ️', 'Points are off', 'Points cannot be redeemed right now.'); return; }
    if (!pts || pts < l.redeem_points) { toast('⚠️', 'Too few points', 'The smallest redemption is ' + l.redeem_points + ' points.'); return; }
    if (pts > LOY.points) { toast('❌', 'Not enough points', 'You only have ' + LOY.points + ' points.'); return; }
    var r = await api('POST', '/loyalty/redeem', { points: pts });
    if (!r.success) { toast('❌', 'Not redeemed', r.message); return; }
    await loadLoyalty(); try { await window.refreshWalletNow(); } catch (e) {}
    var m = E('loyalty-modal'); if (m) m.classList.add('hidden');
    toast('🎖️', 'Redeemed', 'The money is now in your wallet.');
  };
  (function () {
    var i = E('loyalty-redeem-pts'); if (!i) return;
    i.addEventListener('input', function () {
      var v = parseInt(this.value, 10) || 0, l = P.loyalty, t = E('loyalty-redeem-val');
      if (t) t.textContent = '= ' + naira(Math.floor(v / l.redeem_points) * l.redeem_kobo) + ' in your wallet';
    });
  })();

  // ---- 3. sending money to another person ---------------------------------------------------
  window.processTransfer = async function () {
    var recipient = (E('transfer-recipient') || {}).value; recipient = (recipient || '').trim();
    var amount = parseFloat((E('transfer-amount') || {}).value) || 0;
    var min = (window.RULES && window.RULES.minTransfer) || 100;
    if (!recipient) { toast('⚠️', 'Who gets it?', 'Enter an account ID, email or phone number.'); return; }
    if (!amount || amount < min) { toast('⚠️', 'Invalid amount', 'The smallest transfer is ₦' + min.toLocaleString('en-NG') + '.'); return; }
    var body = { recipient: recipient, amount_kobo: Math.round(amount * 100) };
    var typed = ((E('transfer-pin') || {}).value || '').trim();
    if (/^\d{4}$/.test(typed)) body.pin = typed;
    else { var c = await window._askPin('Send ₦' + amount.toLocaleString('en-NG') + ' to ' + recipient); if (!c) return; Object.assign(body, c); }
    var btn = E('transfer-submit-btn'); if (btn) { btn.textContent = 'Sending...'; btn.disabled = true; }
    var r = await api('POST', '/wallet/transfer', body);
    if (btn) { btn.textContent = 'Send'; btn.disabled = false; }
    if (!r.success) { toast('❌', 'Not sent', r.message); return; }
    try { await window.refreshWalletNow(); } catch (e) {}
    ['transfer-recipient', 'transfer-amount', 'transfer-pin'].forEach(function (id) { var n = E(id); if (n) n.value = ''; });
    var m = E('transfer-modal'); if (m) m.classList.add('hidden');
    toast('✅', 'Money sent', '₦' + amount.toLocaleString('en-NG') + ' went to ' + (r.to_name || 'the recipient') + '.');
  };

  // ---- 4. Store quality reports (counts and suspensions come from the server) ---------------
  var QUAL = {};
  window.getSpoilCounts = function () { var o = {}; Object.keys(QUAL).forEach(function (k) { o[k] = QUAL[k].reports; }); return o; };
  window.getSuspendedVendors = function () { return Object.keys(QUAL).filter(function (k) { return QUAL[k].suspended; }); };
  window.saveSpoilCounts = function () {}; window.saveSuspendedVendors = function () {};
  async function loadQuality() {
    try {
      var r = await sb.from('store_quality').select('store_id,reports,suspended');
      var q = {}; (r.data || []).forEach(function (x) { q[x.store_id] = { reports: x.reports, suspended: !!x.suspended }; });
      QUAL = q;
    } catch (e) {}
  }

  // ---- 5. tip the rider and report food, both from the order window ------------------------
  function ask(msg) { return typeof window.uiPrompt === 'function' ? window.uiPrompt(msg, { ok: 'Send' }) : Promise.resolve(window.prompt(msg)); }
  function decorate(orderId) {
    var box = E('ot-extra-row'), u = me(); if (!box || !u) return;
    box.innerHTML = '';
    var rec = typeof window.getTrackingRecord === 'function' ? window.getTrackingRecord(orderId) : null;
    if (!rec || rec.buyerId !== u.id || rec.currentStep !== 'delivered') return;
    if (rec.riderId && P.tips.enabled) {
      if (rec.tipKobo > 0) {
        box.insertAdjacentHTML('beforeend', '<div class="text-[10px] text-emerald-400 font-black">🙏 You tipped your rider ' + naira(rec.tipKobo) + '. Thank you!</div>');
      } else {
        var w = document.createElement('div'); w.className = 'flex flex-col gap-1';
        w.innerHTML = '<div class="text-[10px] text-gray-400 font-black">🙏 Tip your rider (optional)</div><div class="flex gap-2 flex-wrap" id="ot-tip-btns"></div>';
        box.appendChild(w);
        var sendTip = async function (kobo) {
          var pin = await window._askPin('Tip your rider ' + naira(kobo)); if (!pin) return;
          var r = await api('POST', '/orders/' + orderId + '/tip', Object.assign({ amount_kobo: kobo }, pin));
          if (!r.success) { toast('❌', 'Tip not sent', r.message); return; }
          try { await window.refreshWalletNow(); } catch (e) {}
          toast('🙏', 'Tip sent', 'Your rider got ' + naira(kobo) + '. Thank you!');
          try { renderOrderTrackingModal(orderId); } catch (e) {}
        };
        var holder = w.querySelector('#ot-tip-btns');
        (P.tips.amounts_kobo || []).forEach(function (k) {
          var b = document.createElement('button'); b.type = 'button'; b.className = 'tab-pill'; b.textContent = naira(k); b.onclick = function () { sendTip(k); }; holder.appendChild(b);
        });
        var cb = document.createElement('button'); cb.type = 'button'; cb.className = 'tab-pill'; cb.textContent = 'Other';
        cb.onclick = async function () {
          var v = await ask('How much would you like to tip (naira)?'); var n = Math.round(parseFloat(v) * 100);
          if (!n || n < 1000) { if (v != null) toast('⚠️', 'Too small', 'The smallest tip is ₦10.'); return; }
          sendTip(n);
        };
        holder.appendChild(cb);
      }
    }
    if (rec.isFood && rec.sellerId !== u.id) {
      var rb = document.createElement('button'); rb.type = 'button'; rb.className = 'btn-sm-outline text-[10px] py-2 text-red-400';
      rb.textContent = '🤢 Report spoiled food';
      rb.onclick = async function () {
        var note = await ask('What was wrong with the food? (short note)'); if (note == null) return;
        var r = await api('POST', '/quality/report', { order_id: orderId, note: note });
        if (!r.success) { toast('❌', 'Not sent', r.message); return; }
        await loadQuality();
        toast('✅', 'Report received', r.suspended ? 'This store has been suspended.' : 'Thank you. Our team is informed.');
        rb.disabled = true; rb.textContent = 'Reported';
      };
      box.appendChild(rb);
    }
  }
  var _rotm = window.renderOrderTrackingModal;
  if (typeof _rotm === 'function') window.renderOrderTrackingModal = function (id) { var out = _rotm.apply(this, arguments); try { decorate(id || window._trackingOrderId); } catch (e) {} return out; };

  // ---- ID verification status comes from the server (so a rejection and its reason show up) ----
  async function syncKyc() {
    if (!me()) return;
    var r = await api('GET', '/verification');
    if (!r.success || !r.requests) return;
    var idReqs = r.requests.filter(function (x) { return x.kind !== 'cac'; }), bizReqs = r.requests.filter(function (x) { return x.kind === 'cac'; });
    var latest = idReqs[0], lbl = E('kyc-status-label'), btn = E('kyc-btn'), st = 'unverified';
    // business (gold tick) status
    var bl = bizReqs[0], bLbl = E('kyc-biz-label'), bBtn = E('kyc-biz-btn');
    if (bLbl && bBtn) {
      var bs = bl ? bl.status : 'none', isBiz = false; try { isBiz = !!state.session.businessVerified; } catch (e) {}
      if (isBiz || bs === 'approved') { bLbl.textContent = '\u2705 Verified business (gold tick)'; bLbl.className = 'text-[10px] text-amber-400 font-bold'; bBtn.textContent = '\u2705 Verified'; bBtn.disabled = true; }
      else if (bs === 'pending') { bLbl.textContent = '\u23F3 Business under review. 24-48hrs'; bLbl.className = 'text-[10px] text-sky-400 font-bold'; bBtn.textContent = 'Pending'; bBtn.disabled = true; }
      else if (bs === 'rejected') { bLbl.textContent = '\u274C Business not accepted: ' + (bl.reject_reason || 'please submit clearer documents') + '. Tap to try again.'; bLbl.className = 'text-[10px] text-red-400 font-bold'; bBtn.textContent = 'Try again'; bBtn.disabled = false; }
      else { bLbl.textContent = 'Registered with CAC? Get the gold Verified business tick.'; bLbl.className = 'text-[10px] text-gray-400 font-bold'; bBtn.textContent = 'Verify business'; bBtn.disabled = false; }
    }
    if (latest) st = latest.status === 'approved' ? 'verified' : latest.status === 'pending' ? 'pending' : latest.status === 'rejected' ? 'rejected' : 'unverified';
    try { localStorage.setItem('ememart_kyc_status', st); } catch (e) {}
    try { state.session.kycStatus = st; if (st === 'verified') state.session.verified = true; if (bizReqs[0] && bizReqs[0].status === 'approved') state.session.businessVerified = true; } catch (e) {}
    if (!lbl || !btn) return;
    if (st === 'rejected') {
      lbl.textContent = '\u274C ID not accepted: ' + (latest.reject_reason || 'please submit a clearer ID') + '. Tap to submit again.';
      lbl.className = 'text-[10px] text-red-400 font-bold'; btn.textContent = 'Try again'; btn.disabled = false;
    } else if (st === 'pending') {
      lbl.textContent = '\u23F3 ID under review. 24-48hrs'; lbl.className = 'text-[10px] text-sky-400 font-bold'; btn.textContent = 'Pending'; btn.disabled = true;
    } else if (st === 'verified') {
      lbl.textContent = '\u2705 Verified user (blue tick)'; lbl.className = 'text-[10px] text-emerald-400 font-bold'; btn.textContent = '\u2705 Verified'; btn.disabled = true;
    }
  }
  window.syncKyc = syncKyc;
  var _okm = window.openKYCModal;
  if (typeof _okm === 'function') window.openKYCModal = function () { syncKyc(); return _okm.apply(this, arguments); };

  // ---- start ---------------------------------------------------------------------------------
  function start() { loadSettings(); loadQuality(); if (me()) { claimRef(); loadLoyalty(); syncKyc(); } }
  window.addEventListener('load', function () { setTimeout(start, 1300); });
  setInterval(function () { if (!document.hidden && me()) { loadLoyalty(); syncKyc(); } }, 60000);
  setInterval(claimRef, 10000);
  setInterval(function () { if (!document.hidden) { loadSettings(); loadQuality(); } }, 300000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden && me()) loadLoyalty(); });
})();
