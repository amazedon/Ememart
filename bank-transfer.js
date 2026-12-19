// Transfer to bank account: one screen for withdrawing to your own bank and sending to another person's account.
// Tap a saved recipient and the details fill in by themselves. Every recipient can be deleted.
(function () {
  'use strict';
  var page, S = { bank: '', bankName: '', acct: '', name: '', own: false, step: 1, recipients: [], banks: [], q: '', seq: 0, busy: false };
  var QUICK = [500, 1000, 2000, 5000, 10000];

  function E(id) { return document.getElementById(id); }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function N(kobo) { return '\u20A6' + (Math.round(kobo) / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 }); }
  function api(m, p, b) { return window.callApi ? window.callApi(m, p, b) : Promise.resolve({ success: false, message: 'Not connected' }); }
  function note(i, t, m) { try { showPopupNotif(i, t, m); } catch (e) {} }
  function initials(n) { var p = String(n || '?').trim().split(/\s+/); return ((p[0] || '?')[0] + ((p[1] || '')[0] || '')).toUpperCase(); }
  var COLORS = ['#065f46', '#1d4ed8', '#9333ea', '#b45309', '#be123c', '#0f766e', '#4338ca'];
  function color(s) { var h = 0; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return COLORS[h % COLORS.length]; }
  function spaced(a) { return String(a || '').replace(/^(\d{3})(\d{3})(\d{4})$/, '$1 $2 $3'); }

  var CSS = '#bt-page{position:fixed;inset:0;z-index:150;display:flex;flex-direction:column;overflow:hidden}' +
    '#bt-page .bt-bar,#bt-sheet .bt-bar{display:flex;align-items:center;gap:12px;padding:14px 16px;border-bottom:1px solid rgba(128,128,128,.25)}' +
    '#bt-page .bt-body,#bt-sheet .bt-body{flex:1;overflow:auto;padding:14px 16px 90px}' +
    '#bt-page .bt-card,#bt-sheet .bt-card{border-radius:18px;padding:16px;margin-bottom:12px;border:1px solid rgba(128,128,128,.25)}' +
    '#bt-page .bt-in,#bt-sheet .bt-in{width:100%;background:transparent;border:0;border-bottom:1px solid rgba(128,128,128,.35);padding:12px 2px;font-size:16px;color:inherit;outline:none}' +
    '#bt-page .bt-btn,#bt-sheet .bt-btn{width:100%;border-radius:999px;padding:15px;font-weight:800;font-size:16px;background:#10b981;color:#052e1f}' +
    '#bt-page .bt-btn[disabled],#bt-sheet .bt-btn[disabled]{opacity:.4}' +
    '#bt-page .bt-row,#bt-sheet .bt-row{display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid rgba(128,128,128,.18)}' +
    '#bt-page .bt-av,#bt-sheet .bt-av{width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:800;flex-shrink:0}' +
    '#bt-page .bt-chip,#bt-sheet .bt-chip{border-radius:12px;padding:10px 12px;font-weight:700;border:1px solid rgba(128,128,128,.3)}' +
    '#bt-page .bt-tag,#bt-sheet .bt-tag{display:inline-block;white-space:nowrap;font-size:10px;font-weight:800;border-radius:6px;padding:2px 6px;margin-left:6px;background:rgba(16,185,129,.18);color:#10b981}' +
    '#bt-sheet{position:fixed;inset:0;z-index:160;background:rgba(0,0,0,.55);display:flex;align-items:flex-end}' +
    '#bt-sheet input.bt-in{box-shadow:none;border-radius:0;border-width:0 0 1px 0}' +
    '#bt-sheet>div{width:100%;max-height:85vh;overflow:auto;border-radius:22px 22px 0 0;padding:18px 16px 28px}';

  function theme() {   // follow the app's light / dark colours
    var light = document.body.classList.contains('light');
    return light ? 'background:#fff;color:#111' : 'background:#030712;color:#f3f4f6';
  }

  function ensure() {
    if (page) return;
    var st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    page = document.createElement('div'); page.id = 'bt-page'; page.style.display = 'none';
    document.body.appendChild(page);
  }

  function frame(title, back, rightLabel, rightFn, body) {
    page.setAttribute('style', theme() + ';display:flex');
    page.innerHTML = '<div class="bt-bar"><button type="button" id="bt-back" style="font-size:24px;padding:2px 8px" aria-label="Back">&#8249;</button>' +
      '<b style="font-size:18px;flex:1">' + esc(title) + '</b>' +
      (rightLabel ? '<button type="button" id="bt-right" style="color:#10b981;font-weight:800">' + esc(rightLabel) + '</button>' : '') + '</div><div class="bt-body">' + body + '</div>';
    E('bt-back').onclick = back;
    if (rightLabel) E('bt-right').onclick = rightFn;
  }

  // ---------- step 1: who to pay ----------
  function step1() {
    S.step = 1;
    frame('Transfer to bank account', close, 'History', function () { try { openWithdrawHistory(); } catch (e) {} },
      '<div class="bt-card"><b style="font-size:17px">Recipient account</b>' +
      '<input id="bt-acct" class="bt-in" inputmode="numeric" maxlength="10" placeholder="Enter 10 digit account number" value="' + esc(S.acct) + '" style="margin-top:6px">' +
      '<button type="button" id="bt-bank" class="bt-in" style="text-align:left;display:flex;justify-content:space-between;align-items:center;opacity:' + (S.bankName ? 1 : .6) + '"><span>' + esc(S.bankName || 'Select bank') + '</span><span>&#8250;</span></button>' +
      '<div id="bt-who" style="min-height:44px;margin:12px 0 4px;font-size:14px"></div>' +
      '<button type="button" id="bt-next" class="bt-btn" disabled>Next</button></div>' +
      '<div class="bt-card" style="padding:0 16px"><div style="padding:14px 0 6px;display:flex;justify-content:space-between;align-items:center"><b style="font-size:17px;color:#10b981">Recents</b>' +
      '<input id="bt-search" class="bt-in" style="width:55%;font-size:14px;padding:6px 2px" placeholder="Search name or number" value="' + esc(S.q) + '"></div><div id="bt-list"></div></div>');
    E('bt-acct').oninput = function () { S.acct = this.value.replace(/\D/g, '').slice(0, 10); this.value = S.acct; S.name = ''; S.own = false; paintWho(); lookup(); };
    E('bt-bank').onclick = pickBank;
    E('bt-next').onclick = function () { if (S.name) step2(); };
    E('bt-search').oninput = function () { S.q = this.value; paintList(); };
    paintWho(); paintList();
    if (S.acct.length === 10 && S.bank && !S.name) lookup();
  }

  function paintWho(msg, bad) {
    var w = E('bt-who'); if (!w) return;
    if (S.name) w.innerHTML = '<b style="font-size:16px;text-transform:uppercase">' + esc(S.name) + '</b>' + (S.own ? '<span class="bt-tag">Own account</span>' : '<span class="bt-tag" style="background:rgba(245,158,11,.18);color:#f59e0b">Another person</span>');
    else w.innerHTML = '<span style="color:' + (bad ? '#f87171' : '#9ca3af') + '">' + esc(msg || '') + '</span>';
    var nx = E('bt-next'); if (nx) nx.disabled = !S.name;
  }

  async function lookup() {
    if (S.acct.length !== 10) { paintWho(''); return; }
    if (!S.bank) { paintWho('Select the bank to see the account name.', false); return; }
    var mine = ++S.seq; paintWho('Checking account...');
    var r = await api('POST', '/wallet/lookup', { bank_code: S.bank, account_number: S.acct });
    if (mine !== S.seq) return;
    if (r && r.success && r.account_name) { S.name = r.account_name; S.own = !!r.name_match; paintWho(); }
    else paintWho((r && r.message) || 'Could not verify that account. Check the bank and number.', true);
  }

  // ---------- bank picker ----------
  async function loadBanks() {
    if (S.banks.length) return;
    var r = await api('GET', '/wallet/banks');
    if (r && r.success && r.banks) S.banks = r.banks;
  }
  async function pickBank() {
    await loadBanks();
    sheet('<div style="display:flex;justify-content:space-between;align-items:center"><b style="font-size:18px">Select bank</b><button type="button" id="bt-sx" style="font-size:24px;padding:4px 10px">&times;</button></div>' +
      '<input id="bt-bq" class="bt-in" placeholder="Search bank" style="margin:8px 0"><div id="bt-bl"></div>');
    function paint() {
      var q = (E('bt-bq').value || '').toLowerCase();
      E('bt-bl').innerHTML = S.banks.filter(function (b) { return !q || b.name.toLowerCase().indexOf(q) >= 0; }).map(function (b) {
        return '<button type="button" data-c="' + esc(b.code) + '" data-n="' + esc(b.name) + '" class="bt-row" style="width:100%;text-align:left"><span class="bt-av" style="background:' + color(b.name) + ';width:38px;height:38px;font-size:13px">' + esc(initials(b.name)) + '</span><span style="flex:1;font-size:15px">' + esc(b.name) + '</span></button>';
      }).join('') || '<p style="padding:16px;color:#9ca3af">No bank found.</p>';
    }
    paint(); E('bt-bq').oninput = paint; E('bt-sx').onclick = closeSheet;
    E('bt-bl').onclick = function (e) { var b = e.target.closest('[data-c]'); if (!b) return; S.bank = b.dataset.c; S.bankName = b.dataset.n; S.name = ''; closeSheet(); step1(); };
  }

  // ---------- recents ----------
  async function loadRecipients() {
    var r = await api('GET', '/wallet/recipients');
    S.recipients = (r && r.recipients) || [];
    paintList();
  }
  function paintList() {
    var box = E('bt-list'); if (!box) return;
    var q = (S.q || '').toLowerCase().replace(/\s/g, '');
    var list = S.recipients.filter(function (r) { return !q || (r.account_name || '').toLowerCase().replace(/\s/g, '').indexOf(q) >= 0 || r.account_number.indexOf(q) >= 0 || (r.nickname || '').toLowerCase().indexOf(q) >= 0; });
    if (!list.length) { box.innerHTML = '<p style="padding:18px 0;color:#9ca3af;text-align:center">' + (S.recipients.length ? 'No match.' : 'People you pay will show here.') + '</p>'; return; }
    box.innerHTML = list.map(function (r) {
      return '<div class="bt-row" data-id="' + esc(r.id) + '"><button type="button" data-pick="' + esc(r.id) + '" style="display:flex;align-items:center;gap:12px;flex:1;text-align:left;min-width:0">' +
        '<span class="bt-av" style="background:' + color(r.bank_name) + '">' + esc(initials(r.bank_name)) + '</span>' +
        '<span style="min-width:0"><b style="display:block;font-size:15px;text-transform:uppercase;overflow:hidden;text-overflow:ellipsis">' + esc(r.nickname || r.account_name) + '</b>' +
        '<span style="font-size:13px;color:#9ca3af">' + esc(spaced(r.account_number)) + ' | ' + esc(r.bank_name) + '</span>' + (r.own ? '<span class="bt-tag">Own account</span>' : '') + '</span></button>' +
        '<button type="button" data-more="' + esc(r.id) + '" aria-label="More" style="font-size:22px;padding:8px 10px;color:#9ca3af">&#8942;</button></div>';
    }).join('');
    box.onclick = function (e) {
      var pk = e.target.closest('[data-pick]'), mo = e.target.closest('[data-more]');
      if (pk) { var r = S.recipients.filter(function (x) { return x.id === pk.dataset.pick; })[0]; if (r) useRecipient(r); }
      else if (mo) { var r2 = S.recipients.filter(function (x) { return x.id === mo.dataset.more; })[0]; if (r2) moreMenu(r2); }
    };
  }
  function useRecipient(r) {
    S.bank = r.bank_code; S.bankName = r.bank_name; S.acct = r.account_number; S.name = r.account_name; S.own = !!r.own;
    step2();                       // nothing to type again: straight to the amount
    verifyQuietly(r);
  }
  async function verifyQuietly(r) {   // the bank is asked again in the background in case the account changed
    var mine = ++S.seq;
    var x = await api('POST', '/wallet/lookup', { bank_code: r.bank_code, account_number: r.account_number });
    if (mine !== S.seq) return;
    if (x && x.success && x.account_name) { S.name = x.account_name; S.own = !!x.name_match; paintWho2(); }
  }
  function moreMenu(r) {
    sheet('<div style="display:flex;justify-content:space-between;align-items:center"><b style="font-size:18px;text-transform:uppercase">' + esc(r.account_name) + '</b><button type="button" id="bt-sx" style="font-size:24px;padding:4px 10px">&times;</button></div>' +
      '<p style="color:#9ca3af;margin:2px 0 14px">' + esc(spaced(r.account_number)) + ' | ' + esc(r.bank_name) + '</p>' +
      '<button type="button" id="bt-del" style="width:100%;text-align:center;padding:14px;border-radius:14px;border:1px solid rgba(248,113,113,.5);color:#f87171;font-weight:800">Delete this recipient</button>');
    E('bt-sx').onclick = closeSheet;
    E('bt-del').onclick = async function () {
      var r2 = await api('DELETE', '/wallet/recipients/' + encodeURIComponent(r.id));
      if (r2 && (r2.success || r2.ok)) { S.recipients = S.recipients.filter(function (x) { return x.id !== r.id; }); closeSheet(); paintList(); }
      else note('\u274C', 'Not deleted', (r2 && r2.message) || 'Try again.');
    };
  }

  // ---------- step 2: amount ----------
  function feeParts(naira) {
    var R = window.RULES || {}, k = Math.round(naira * 100), sq = R.wdSquadKobo == null ? 5000 : R.wdSquadKobo, own = Math.round((R.wdFlatKobo || 0) + k * (R.wdPct || 0) / 100);
    return { squad: sq, own: own, total: sq + own, charged: k + sq + own, k: k };
  }
  function bal() { return (typeof state !== 'undefined' && state.session && Number(state.session.balance)) || 0; }
  function step2() {
    S.step = 2;
    var minW = (window.RULES && window.RULES.minWithdraw) || 1000;
    frame('Transfer to bank account', step1, 'History', function () { try { openWithdrawHistory(); } catch (e) {} },
      '<div style="display:flex;align-items:center;gap:12px;margin-bottom:14px"><span class="bt-av" style="background:' + color(S.bankName) + ';width:52px;height:52px">' + esc(initials(S.bankName)) + '</span>' +
      '<div><b id="bt-who2" style="font-size:17px;text-transform:uppercase"></b><div style="color:#9ca3af">' + esc(S.acct) + ' ' + esc(S.bankName) + '</div></div></div>' +
      '<div class="bt-card"><b>Amount</b><div style="display:flex;align-items:center;gap:6px;margin-top:8px"><span style="font-size:28px;font-weight:800">\u20A6</span>' +
      '<input id="bt-amt" class="bt-in" inputmode="decimal" placeholder="' + minW.toLocaleString() + ' and above" style="font-size:28px;font-weight:800;border:0"></div>' +
      '<div style="border-top:1px solid rgba(128,128,128,.3);padding-top:12px;display:flex;gap:8px;flex-wrap:wrap">' +
      QUICK.map(function (q) { return '<button type="button" class="bt-chip" data-q="' + q + '">\u20A6' + q.toLocaleString() + '</button>'; }).join('') + '</div>' +
      '<div id="bt-fee" style="margin-top:12px;font-size:12px;color:#9ca3af"></div></div>' +
      '<div class="bt-card"><b>Remark</b><input id="bt-remark" class="bt-in" maxlength="60" placeholder="What is this for? (optional)"></div>' +
      '<div style="color:#9ca3af;font-size:13px;margin:0 4px 14px">Wallet balance: <b>' + esc(N(bal() * 100)) + '</b></div>' +
      '<button type="button" id="bt-go" class="bt-btn" disabled>Confirm</button>');
    paintWho2();
    var amt = E('bt-amt');
    amt.oninput = function () { this.value = this.value.replace(/[^\d.]/g, ''); upd(); };
    page.querySelectorAll('[data-q]').forEach(function (b) { b.onclick = function () { amt.value = b.dataset.q; upd(); }; });
    E('bt-go').onclick = confirmSheet;
    upd(); setTimeout(function () { try { amt.focus(); } catch (e) {} }, 100);
    function upd() {
      var a = parseFloat(amt.value) || 0, f = feeParts(a), fee = E('bt-fee'), go = E('bt-go');
      if (!a) { fee.textContent = 'Minimum \u20A6' + minW.toLocaleString() + '. Charges are added to the amount.'; go.disabled = true; return; }
      fee.textContent = 'Charges ' + N(f.total) + ' are added. Your wallet pays ' + N(f.charged) + '. They receive ' + N(f.k) + '.';
      var bad = a < minW ? 'Minimum is \u20A6' + minW.toLocaleString() + '.' : f.charged > bal() * 100 ? 'Your wallet balance is not enough.' : '';
      if (bad) fee.innerHTML = '<span style="color:#f87171">' + esc(bad) + '</span>';
      go.disabled = !!bad;
    }
  }
  function paintWho2() {
    var w = E('bt-who2'); if (!w) return;
    w.innerHTML = esc(S.name) + (S.own ? '<span class="bt-tag">Own account</span>' : '');
  }

  // ---------- confirm with PIN or fingerprint ----------
  function confirmSheet() {
    var a = parseFloat(E('bt-amt').value) || 0, f = feeParts(a), remark = (E('bt-remark').value || '').trim();
    var bioOk = false; try { bioOk = !!(window.Bio && Bio.enabled() && bioPref('pay')); } catch (e) {}
    sheet('<div style="display:flex;justify-content:space-between;align-items:center"><b style="font-size:18px">Confirm ' + (S.own ? 'withdrawal' : 'transfer') + '</b><button type="button" id="bt-sx" style="font-size:24px;padding:4px 10px">&times;</button></div>' +
      '<div style="text-align:center;margin:12px 0"><div style="font-size:30px;font-weight:800">' + esc(N(f.k)) + '</div><div style="color:#9ca3af">to <b style="text-transform:uppercase">' + esc(S.name) + '</b><br>' + esc(S.acct) + ' ' + esc(S.bankName) + '</div></div>' +
      '<div style="font-size:13px;color:#9ca3af;margin-bottom:10px">Charges ' + esc(N(f.total)) + '. Your wallet pays <b>' + esc(N(f.charged)) + '</b>.' + (remark ? '<br>Remark: ' + esc(remark) : '') + '</div>' +
      (S.own ? '' : '<div style="font-size:12px;color:#f59e0b;margin-bottom:10px">This account is not in your name. Check the name above. A transfer to the wrong person cannot be undone by us.</div>') +
      '<input id="bt-pin" type="password" inputmode="numeric" maxlength="6" placeholder="Transaction PIN" class="bt-in" style="text-align:center;font-size:22px;letter-spacing:6px">' +
      (bioOk ? '<button type="button" id="bt-bio" style="width:100%;margin-top:10px;padding:12px;border-radius:14px;border:1px solid rgba(128,128,128,.4);font-weight:800">Use fingerprint</button>' : '') +
      '<button type="button" id="bt-pay" class="bt-btn" style="margin-top:14px">Pay ' + esc(N(f.k)) + '</button>');
    E('bt-sx').onclick = closeSheet;
    E('bt-pay').onclick = function () { var p = E('bt-pin').value; if (!/^\d{4,6}$/.test(p)) { note('\u26A0\uFE0F', 'PIN needed', 'Enter your transaction PIN.'); return; } send({ pin: p }, f, remark); };
    if (bioOk) E('bt-bio').onclick = async function () { var r = await Bio.confirm(); if (r && r.success) send({ bio: r.bio }, f, remark); else if (r && !r.cancelled) note('\u274C', 'Fingerprint', r.message || 'Use your PIN instead.'); };
  }
  async function send(auth, f, remark) {
    if (S.busy) return; S.busy = true;
    var pay = E('bt-pay'); if (pay) { pay.disabled = true; pay.textContent = 'Processing...'; }
    var body = { amount_kobo: f.k, bank_code: S.bank, account_number: S.acct }; if (remark) body.remark = remark;
    if (auth.pin) body.pin = auth.pin; if (auth.bio) body.bio = auth.bio;
    var r;
    try { r = await api('POST', '/wallet/withdraw', body); } catch (e) { r = { success: false, message: 'Connection failed. Please try again.' }; }
    S.busy = false;
    if (r && r.success) {
      try { state.session.balance = Math.max(0, bal() - (r.charged_kobo || f.charged) / 100); syncAccountDisplay(); } catch (e) {}
      closeSheet(); done(r, f);
    } else {
      if (pay) { pay.disabled = false; pay.textContent = 'Pay ' + N(f.k); }
      note('\u274C', 'Not sent', (r && r.message) || 'Please try again. Your money was not touched.');
    }
  }
  function done(r, f) {
    var ok = r.status === 'success';
    frame(ok ? 'Sent' : 'Processing', close, '', null,
      '<div style="text-align:center;padding:36px 10px"><div style="font-size:56px">' + (ok ? '\u2705' : '\u23F3') + '</div>' +
      '<div style="font-size:28px;font-weight:800;margin:10px 0">' + esc(N(f.k)) + '</div>' +
      '<div style="color:#9ca3af">' + (ok ? 'Sent to' : 'On its way to') + ' <b style="text-transform:uppercase">' + esc(S.name) + '</b><br>' + esc(S.acct) + ' ' + esc(S.bankName) + '</div>' +
      '<div style="color:#9ca3af;margin-top:12px;font-size:13px">' + (ok ? 'Your bank has it.' : 'Your bank is still confirming. You will see the result in History.') + '</div>' +
      '<button type="button" id="bt-done" class="bt-btn" style="margin-top:28px">Done</button></div>');
    E('bt-done').onclick = close;
    S.acct = ''; S.name = ''; S.own = false; S.bank = ''; S.bankName = '';
    try { if (typeof loadWallet === 'function') loadWallet(); } catch (e) {}
  }

  // ---------- helpers ----------
  function sheet(html) {
    closeSheet();
    var o = document.createElement('div'); o.id = 'bt-sheet';
    o.innerHTML = '<div style="' + theme() + '">' + html + '</div>';
    o.addEventListener('click', function (e) { if (e.target === o) closeSheet(); });
    document.body.appendChild(o);
  }
  function closeSheet() { var o = E('bt-sheet'); if (o) o.remove(); }
  function close() { closeSheet(); if (page) page.style.display = 'none'; document.body.style.overflow = ''; }

  window.openBankTransfer = async function () {
    if (typeof state === 'undefined' || !state.session) { note('\uD83D\uDD10', 'Sign In', 'Please sign in first.'); return; }
    ensure();
    S.q = ''; S.acct = ''; S.name = ''; S.bank = ''; S.bankName = '';
    document.body.style.overflow = 'hidden';
    step1();
    loadBanks(); loadRecipients();
    try { if (window.Bio && Bio.enabled() && bioPref('pay')) Bio.prefetch('confirm'); } catch (e) {}   // the fingerprint challenge is ready before you tap
  };
  // the Withdraw buttons open this screen
  window.openWithdrawModal = window.openBankTransfer;
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && page && page.style.display !== 'none') { if (E('bt-sheet')) closeSheet(); else close(); } });
})();
