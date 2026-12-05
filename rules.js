// rules.js  (save in the SAME folder as app.html)
// Ememart posting rules, blue tick, freshness reminders and pre-order bookings.
//  - Food posts disappear after 8 hours. Verified vendors may choose "leave open".
//  - Open food posts get freshness reminders at 6h, 8h, then every 8h.
//  - Every post is deleted after 30 days, with warnings 3 days and 1 day before.
//  - Pre-order bookings: customers book a date ahead and pay a deposit or in full into escrow.
// The server enforces the same rules once the app is connected; this file makes the app show and follow them.
(function () {
  'use strict';

  var H = 3600000, DAY = 24 * H;
  var FOOD_HOURS = 8, FOOD_REMOVE_HOURS = 24, POST_DAYS = 30;
  window.FOOD_HOURS = FOOD_HOURS; window.FOOD_REMOVE_HOURS = FOOD_REMOVE_HOURS;

  function $(id) { return document.getElementById(id); }
  function naira(n) { return '₦' + Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 0 }); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function notify(icon, title, body) {
    try { showPopupNotif(icon, title, body); } catch (e) {}
    try { if (typeof _swSendLocal === 'function') _swSendLocal(icon, title, body, 'ememart-rule'); } catch (e) {}
  }
  function backend() { return window.EMEMART_BACKEND || { mode: 'dev' }; }

  // ------------------------------------------------------------------------------------------
  // Blue tick
  // ------------------------------------------------------------------------------------------
  // X-style seal: a wavy badge with a white check. Gold = Verified business, blue = Verified user. One badge per person.
  var SEAL = '23.39,12.00 23.37,12.30 23.31,12.59 23.21,12.88 23.07,13.16 22.90,13.44 22.71,13.70 22.50,13.95 22.29,14.19 22.07,14.42 21.85,14.64 21.65,14.86 21.47,15.08 21.31,15.30 21.17,15.52 21.06,15.75 20.97,16.00 20.91,16.25 20.87,16.52 20.85,16.80 20.84,17.10 20.83,17.41 20.82,17.73 20.80,18.05 20.77,18.37 20.72,18.69 20.65,19.01 20.55,19.30 20.42,19.58 20.25,19.83 20.06,20.06 19.83,20.25 19.58,20.42 19.30,20.55 19.01,20.65 18.69,20.72 18.37,20.77 18.05,20.80 17.73,20.82 17.41,20.83 17.10,20.84 16.80,20.85 16.52,20.87 16.25,20.91 16.00,20.97 15.75,21.06 15.52,21.17 15.30,21.31 15.08,21.47 14.86,21.65 14.64,21.85 14.42,22.07 14.19,22.29 13.95,22.50 13.70,22.71 13.44,22.90 13.16,23.07 12.88,23.21 12.59,23.31 12.30,23.37 12.00,23.39 11.70,23.37 11.41,23.31 11.12,23.21 10.84,23.07 10.56,22.90 10.30,22.71 10.05,22.50 9.81,22.29 9.58,22.07 9.36,21.85 9.14,21.65 8.92,21.47 8.70,21.31 8.48,21.17 8.25,21.06 8.00,20.97 7.75,20.91 7.48,20.87 7.20,20.85 6.90,20.84 6.59,20.83 6.27,20.82 5.95,20.80 5.63,20.77 5.31,20.72 4.99,20.65 4.70,20.55 4.42,20.42 4.17,20.25 3.94,20.06 3.75,19.83 3.58,19.58 3.45,19.30 3.35,19.01 3.28,18.69 3.23,18.37 3.20,18.05 3.18,17.73 3.17,17.41 3.16,17.10 3.15,16.80 3.13,16.52 3.09,16.25 3.03,16.00 2.94,15.75 2.83,15.52 2.69,15.30 2.53,15.08 2.35,14.86 2.15,14.64 1.93,14.42 1.71,14.19 1.50,13.95 1.29,13.70 1.10,13.44 0.93,13.16 0.79,12.88 0.69,12.59 0.63,12.30 0.61,12.00 0.63,11.70 0.69,11.41 0.79,11.12 0.93,10.84 1.10,10.56 1.29,10.30 1.50,10.05 1.71,9.81 1.93,9.58 2.15,9.36 2.35,9.14 2.53,8.92 2.69,8.70 2.83,8.48 2.94,8.25 3.03,8.00 3.09,7.75 3.13,7.48 3.15,7.20 3.16,6.90 3.17,6.59 3.18,6.27 3.20,5.95 3.23,5.63 3.28,5.31 3.35,4.99 3.45,4.70 3.58,4.42 3.75,4.17 3.94,3.94 4.17,3.75 4.42,3.58 4.70,3.45 4.99,3.35 5.31,3.28 5.63,3.23 5.95,3.20 6.27,3.18 6.59,3.17 6.90,3.16 7.20,3.15 7.48,3.13 7.75,3.09 8.00,3.03 8.25,2.94 8.48,2.83 8.70,2.69 8.92,2.53 9.14,2.35 9.36,2.15 9.58,1.93 9.81,1.71 10.05,1.50 10.30,1.29 10.56,1.10 10.84,0.93 11.12,0.79 11.41,0.69 11.70,0.63 12.00,0.61 12.30,0.63 12.59,0.69 12.88,0.79 13.16,0.93 13.44,1.10 13.70,1.29 13.95,1.50 14.19,1.71 14.42,1.93 14.64,2.15 14.86,2.35 15.08,2.53 15.30,2.69 15.52,2.83 15.75,2.94 16.00,3.03 16.25,3.09 16.52,3.13 16.80,3.15 17.10,3.16 17.41,3.17 17.73,3.18 18.05,3.20 18.37,3.23 18.69,3.28 19.01,3.35 19.30,3.45 19.58,3.58 19.83,3.75 20.06,3.94 20.25,4.17 20.42,4.42 20.55,4.70 20.65,4.99 20.72,5.31 20.77,5.63 20.80,5.95 20.82,6.27 20.83,6.59 20.84,6.90 20.85,7.20 20.87,7.48 20.91,7.75 20.97,8.00 21.06,8.25 21.17,8.48 21.31,8.70 21.47,8.92 21.65,9.14 21.85,9.36 22.07,9.58 22.29,9.81 22.50,10.05 22.71,10.30 22.90,10.56 23.07,10.84 23.21,11.12 23.31,11.41 23.37,11.70 23.39,12.00';
  var CHECK = '<path d="M7.3 12.4l3.1 3.1 6.3-6.6" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/>';
  window.blueTick = function (size) {
    size = size || 14;
    return '<svg class="inline-block ml-0.5" style="vertical-align:-3px" width="' + size + '" height="' + size +
      '" viewBox="0 0 24 24" role="img" aria-label="Verified"><title>Verified</title><polygon points="' + SEAL + '" fill="#1d9bf0"/>' + CHECK + '</svg>';
  };
  window.goldTick = function (size) {
    size = size || 14;
    return '<svg class="inline-block ml-0.5" style="vertical-align:-3px" width="' + size + '" height="' + size +
      '" viewBox="0 0 24 24" role="img" aria-label="Verified business"><title>Verified business</title>' +
      '<defs><linearGradient id="emGoldG" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffe082"/><stop offset=".5" stop-color="#f5b700"/><stop offset="1" stop-color="#c47f00"/></linearGradient></defs>' +
      '<polygon points="' + SEAL + '" fill="url(#emGoldG)"/>' + CHECK + '</svg>';
  };
  window.vTicks = function (user, business, size) {
    return business ? window.goldTick(size) : (user ? window.blueTick(size) : '');
  };
  window.vFlags = function (id, rec) {
    var m = (window.EM_VERIFY || {})[id] || {};
    return { u: !!(m.v || (rec && rec.verified)), b: !!(m.b || (rec && (rec.businessVerified || rec.business_verified))) };
  };
  function paintStaticTicks() {
    var a = $('vp-verified-badge'); if (a) a.innerHTML = window.blueTick(16);
    var b = $('pd-seller-verified'); if (b) { b.innerHTML = window.blueTick(12) + ' Verified user'; b.className = b.className.replace(/bg-emerald-900\/50|text-emerald-400|border-emerald-800\/50/g, '') + ' text-sky-300'; }
  }

  // ------------------------------------------------------------------------------------------
  // Composer: how long should a food post stay up, and the pre-order option
  // ------------------------------------------------------------------------------------------
  function injectComposerBits() {
    var box = $('food-delivery-inputs');
    if (!box || $('food-retention-box')) return;
    var w = document.createElement('div');
    w.id = 'food-retention-box';
    w.className = 'bg-gray-950 border border-gray-800 rounded-xl p-3 flex flex-col gap-2';
    w.innerHTML =
      '<div id="food-retention-part" class="flex flex-col gap-2">' +
        '<label class="label-sm">How long should this post stay up?</label>' +
        '<label class="flex items-center gap-2 text-xs text-gray-200 cursor-pointer"><input type="radio" name="food-retention" value="delete_24h" checked class="accent-emerald-500"> Delete after 8 hours</label>' +
        '<label id="food-ret-open-label" class="flex items-center gap-2 text-xs text-gray-200 cursor-pointer"><input type="radio" name="food-retention" value="open" id="food-ret-open" class="accent-emerald-500"> Leave open</label>' +
        '<p id="food-retention-note" class="text-[10px] leading-relaxed text-gray-400"></p>' +
      '</div>' +
      '<div class="border-t border-gray-800 pt-2 flex flex-col gap-2">' +
        '<label class="flex items-center gap-2 cursor-pointer select-none"><input type="checkbox" id="food-is-booking" class="accent-sky-500">' +
        '<span class="text-xs font-black text-sky-300">📅 This is a pre-order (customers book a date ahead)</span></label>' +
        '<div id="food-booking-fields" class="hidden grid grid-cols-3 gap-2">' +
          '<div class="flex flex-col gap-1"><label class="label-sm text-[9px]">Book at least</label><select id="food-book-lead" class="inp py-1 text-xs"><option value="12">12 hours ahead</option><option value="24" selected>24 hours ahead</option><option value="48">2 days ahead</option><option value="72">3 days ahead</option></select></div>' +
          '<div class="flex flex-col gap-1"><label class="label-sm text-[9px]">Deposit</label><select id="food-book-deposit" class="inp py-1 text-xs"><option value="30" selected>30%</option><option value="50">50%</option><option value="100">Full payment</option></select></div>' +
          '<div class="flex flex-col gap-1"><label class="label-sm text-[9px]">Minimum portions</label><input type="number" id="food-book-minqty" min="1" value="1" class="inp py-1 text-xs"></div>' +
        '</div>' +
        '<p id="food-booking-note" class="hidden text-[10px] leading-relaxed text-gray-400">Pre-orders stay up for 30 days. Customers pay the deposit into escrow when they book. You accept or decline each request.</p>' +
      '</div>';
    box.appendChild(w);
    $('food-is-booking').addEventListener('change', updateFoodRetentionUI);
  }

  window.updateFoodRetentionUI = function () {
    injectComposerBits();
    var note = $('food-retention-note'); if (!note) return;
    var verified = !!(typeof state !== 'undefined' && state.session && state.session.businessVerified);   // only a Verified business (gold tick) may leave food posts open
    var open = $('food-ret-open'), label = $('food-ret-open-label');
    var booking = $('food-is-booking') && $('food-is-booking').checked;
    $('food-retention-part').classList.toggle('hidden', booking);
    $('food-booking-fields').classList.toggle('hidden', !booking);
    $('food-booking-note').classList.toggle('hidden', !booking);
    open.disabled = !verified;
    label.classList.toggle('opacity-50', !verified);
    if (!verified) {
      if (open.checked) document.querySelector('input[name="food-retention"][value="delete_24h"]').checked = true;
      note.textContent = 'Food posts disappear after 8 hours. Only a Verified business (gold tick, CAC) can leave posts open. Verify your business from your account.';
    } else {
      note.textContent = 'Open posts have no timer. We remind you to check freshness after 6 hours, at 8 hours, and every 8 hours after. Only keep food up if it is safe to eat. Bad complaints can lead to account suspension.';
    }
  };

  // Called by the app when it builds a food post. Decides expiry; the server applies the same rule.
  window.applyFoodRetention = function (post) {
    var now = Date.now();
    var verified = !!(typeof state !== 'undefined' && state.session && state.session.businessVerified);   // only a Verified business (gold tick) may leave food posts open
    var isBooking = !!($('food-is-booking') && $('food-is-booking').checked);
    var sel = document.querySelector('input[name="food-retention"]:checked');
    var wantsOpen = sel && sel.value === 'open';
    post.deleteAt = now + POST_DAYS * DAY;
    post.expired = false;
    post.isBooking = false;
    delete post.bookingMeta;
    if (isBooking) {
      post.isBooking = true; post.retention = 'booking'; post.expiresAt = null;
      post.bookingMeta = {
        leadHours: +($('food-book-lead') || {}).value || 24,
        depositPct: +($('food-book-deposit') || {}).value || 30,
        minQty: Math.max(1, +($('food-book-minqty') || {}).value || 1)
      };
    } else if (verified && wantsOpen) {
      post.retention = 'open'; post.expiresAt = null;
      post.openSince = now; post.reminderStage = 0; post.nextReminderAt = now + 6 * H;
    } else {
      post.retention = 'delete_24h'; post.expiresAt = now + FOOD_HOURS * H; post.removeAt = now + FOOD_REMOVE_HOURS * H;
    }
  };

  // ------------------------------------------------------------------------------------------
  // Expiry, deletion, freshness reminders
  // ------------------------------------------------------------------------------------------
  var _isVendorOpen = window.isVendorOpen;
  window.isVendorOpen = function (post) {
    if (post && post.isFood && (post.retention === 'open' || post.isBooking)) return 'open';
    return _isVendorOpen(post);
  };

  function mineId() { return typeof state !== 'undefined' && state.session ? state.session.id : null; }

  function remindersAndWarnings() {
    if (window.EMEMART_BACKEND && window.EMEMART_BACKEND.mode === 'live') return false;   // the server sends these
    var now = Date.now(), me = mineId(); if (!me) return false;
    var changed = false;
    state.posts.forEach(function (p) {
      if (p.authorId !== me) return;
      // 30-day deletion warnings
      if (p.deleteAt && !p.expiresAt) {
        var left = p.deleteAt - now;
        if (!p.warn3 && left <= 3 * DAY && left > DAY) { p.warn3 = true; changed = true; notify('🗓️', 'Post deleted in 3 days', '"' + (p.foodName || p.bizServiceName || 'Your post') + '" will be removed automatically in 3 days.'); }
        if (!p.warn1 && left <= DAY && left > 0) { p.warn1 = true; changed = true; notify('⏰', 'Post deleted tomorrow', '"' + (p.foodName || p.bizServiceName || 'Your post') + '" will be removed automatically in 1 day.'); }
      }
      // freshness reminders for open food posts: 6h, 8h, then every 8h
      if (p.isFood && p.retention === 'open' && p.nextReminderAt && now >= p.nextReminderAt) {
        notify('🍲', p.reminderStage === 0 ? 'Is this food still fresh?' : 'Final freshness reminder',
          '"' + (p.foodName || 'Your food post') + '" has been open for a while. Only keep it up if the food is safe to eat. Bad complaints can lead to account suspension.');
        p.nextReminderAt = p.reminderStage === 0 ? p.openSince + 8 * H : now + 8 * H;
        p.reminderStage = (p.reminderStage || 0) + 1;
        changed = true;
      }
    });
    return changed;
  }

  window.checkExpirations = function () {
    var now = Date.now(), before = state.posts.length;
    state.posts = state.posts.filter(function (p) {
      if (p.deleteAt && now > p.deleteAt) return false;                                        // 30-day rule
      if (p.isFood && !p.isBooking && p.retention !== 'open' && p.expiresAt && now > (p.removeAt || (p.expiresAt + (FOOD_REMOVE_HOURS - FOOD_HOURS) * H))) return false; // closes at 8h, removed at 24h
      return true;
    });
    var changed = remindersAndWarnings() || state.posts.length !== before;
    if (changed) { try { localStorage.setItem('ememart_posts', JSON.stringify(state.posts)); } catch (e) {} }
    if (state.posts.length !== before && state.activePanel === 'home' && $('feed-view-panel') && !$('feed-view-panel').classList.contains('hidden')) {
      try { renderFeed(); } catch (e) {}
    }
  };

  // ------------------------------------------------------------------------------------------
  // Pre-order bookings
  // ------------------------------------------------------------------------------------------
  var LOCAL_KEY = 'ememart_bookings';
  function localBookings() { try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || '[]'); } catch (e) { return []; } }
  function saveLocal(list) { try { localStorage.setItem(LOCAL_KEY, JSON.stringify(list)); } catch (e) {} }

  function ensureModal(id, inner) {
    var m = $(id);
    if (!m) {
      m = document.createElement('div');
      m.id = id; m.className = 'modal-overlay hidden';
      m.addEventListener('click', function (e) { if (e.target === m) m.classList.add('hidden'); });
      document.body.appendChild(m);
    }
    m.innerHTML = '<div class="modal-sheet flex flex-col gap-4">' + inner + '</div>';
    return m;
  }

  var _bookingPostId = null;
  function minDateTime(post) {
    var lead = (post.bookingMeta && post.bookingMeta.leadHours) || 24;
    var d = new Date(Date.now() + lead * H);
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 16);
  }

  window.openBookingModal = function (postId) {
    if (!state.session) { notify('🔐', 'Sign In Required', 'Please sign in to book.'); return; }
    var post = state.posts.find(function (p) { return p.id === postId; });
    if (!post || !post.isBooking) return;
    if (post.authorId === state.session.id) { notify('⚠️', 'Your own post', 'You cannot book your own pre-order.'); return; }
    _bookingPostId = postId;
    var meta = post.bookingMeta || {};
    var m = ensureModal('booking-modal',
      '<div class="flex justify-between items-center"><div><h3 class="text-base font-black text-white">📅 Book ' + esc(post.foodName || 'pre-order') + '</h3>' +
      '<p class="text-[10px] text-gray-400">From ' + esc(post.authorName) + window.vTicks(post.verified, post.businessVerified, 12) + '</p></div>' +
      '<button onclick="document.getElementById(\'booking-modal\').classList.add(\'hidden\')" class="text-gray-400 text-lg font-black">✕</button></div>' +
      '<div class="flex flex-col gap-3">' +
        '<div class="flex flex-col gap-1"><label class="label-sm">Date and time you need it</label><input type="datetime-local" id="bk-when" class="inp" min="' + minDateTime(post) + '"><p class="text-[10px] text-gray-500">Book at least ' + (meta.leadHours || 24) + ' hours ahead.</p></div>' +
        '<div class="flex flex-col gap-1"><label class="label-sm">Portions</label><input type="number" id="bk-qty" class="inp" min="' + (meta.minQty || 1) + '" value="' + (meta.minQty || 1) + '" oninput="bookingSummary()"></div>' +
        '<div class="flex flex-col gap-1"><label class="label-sm">Pay now</label><select id="bk-pay" class="inp" onchange="bookingSummary()"><option value="deposit">Deposit (' + (meta.depositPct == null ? 30 : meta.depositPct) + '%)</option><option value="full">Full amount</option></select></div>' +
        '<div class="flex flex-col gap-1"><label class="label-sm">Note for the vendor (optional)</label><textarea id="bk-note" rows="2" class="inp" placeholder="Event, address, special requests"></textarea></div>' +
        (backend().mode === 'live' ? '<div class="flex flex-col gap-1"><label class="label-sm">Transaction PIN</label><input type="password" id="bk-pin" inputmode="numeric" maxlength="6" class="inp" autocomplete="off"></div>' : '') +
        '<div id="bk-summary" class="bg-gray-950 border border-gray-800 rounded-xl p-3 text-xs text-gray-300"></div>' +
        '<p class="text-[10px] text-gray-500">Your payment is held in escrow. If the vendor declines, you are refunded in full.</p>' +
      '</div>' +
      '<button id="bk-submit" onclick="submitBooking()" class="btn-primary py-3">Request booking</button>');
    m.classList.remove('hidden');
    window.bookingSummary();
  };

  window.bookingSummary = function () {
    var post = state.posts.find(function (p) { return p.id === _bookingPostId; }); if (!post) return;
    var qty = Math.max(1, +($('bk-qty') || {}).value || 1);
    var unit = post.flashSale && post.flashPrice ? post.flashPrice : (post.price || 0);
    var total = unit * qty, pct = post.bookingMeta && post.bookingMeta.depositPct != null ? post.bookingMeta.depositPct : 30;
    var pay = ($('bk-pay') || {}).value === 'full' ? total : Math.max(1, Math.floor(total * pct / 100));
    $('bk-summary').innerHTML = '<div class="flex justify-between"><span>Total</span><b>' + naira(total) + '</b></div>' +
      '<div class="flex justify-between mt-1"><span>You pay now</span><b class="text-emerald-400">' + naira(pay) + '</b></div>' +
      (pay < total ? '<div class="flex justify-between mt-1 text-gray-500"><span>Balance, paid to vendor on the day</span><span>' + naira(total - pay) + '</span></div>' : '');
  };

  window.submitBooking = async function () {
    var post = state.posts.find(function (p) { return p.id === _bookingPostId; }); if (!post) return;
    var when = ($('bk-when') || {}).value, qty = +($('bk-qty') || {}).value || 1;
    var meta = post.bookingMeta || {};
    if (!when) { notify('⚠️', 'Date needed', 'Choose the date and time you need it.'); return; }
    var whenDate = new Date(when);
    if (whenDate.getTime() < Date.now() + (meta.leadHours || 24) * H) { notify('⚠️', 'Too soon', 'Book at least ' + (meta.leadHours || 24) + ' hours ahead.'); return; }
    if (qty < (meta.minQty || 1)) { notify('⚠️', 'Too few portions', 'Minimum is ' + (meta.minQty || 1) + ' portions.'); return; }
    var btn = $('bk-submit'); btn.disabled = true; btn.textContent = 'Sending...';
    try {
      var payFull = ($('bk-pay') || {}).value === 'full', note = ($('bk-note') || {}).value || '';
      var res;
      if (backend().mode === 'live') {
        res = await backend().createBooking({ post_id: post.id, event_at: whenDate.toISOString(), quantity: qty, pay: payFull ? 'full' : 'deposit', note: note, pin: ($('bk-pin') || {}).value || '' });
      } else {
        var unit = post.flashSale && post.flashPrice ? post.flashPrice : (post.price || 0), total = unit * qty;
        var pct = meta.depositPct == null ? 30 : meta.depositPct;
        var list = localBookings();
        list.unshift({ id: 'bk-' + Date.now(), post_id: post.id, title: post.foodName, buyer_id: state.session.id, vendor_id: post.authorId, vendor_name: post.authorName,
          event_at: whenDate.toISOString(), quantity: qty, total_kobo: total * 100, deposit_kobo: (payFull ? total : Math.max(1, Math.floor(total * pct / 100))) * 100, note: note, status: 'requested' });
        saveLocal(list);
        res = { success: true };
      }
      if (!res.success) { notify('❌', 'Booking failed', res.message || 'Try again.'); return; }
      $('booking-modal').classList.add('hidden');
      notify('📅', 'Booking requested', 'The vendor will accept or decline. Your payment is held safely in escrow.');
    } catch (e) { notify('❌', 'Booking failed', 'Connection problem. Try again.'); }
    finally { btn.disabled = false; btn.textContent = 'Request booking'; }
  };

  // My bookings (as customer and as vendor)
  var STATUS = { requested: 'Waiting for vendor', accepted: 'Accepted', declined: 'Declined (refunded)', fulfilled: 'Delivered, confirm to pay vendor', cancelled: 'Cancelled', refunded: 'Refunded' };

  async function loadBookings() {
    if (backend().mode === 'live') { var r = await backend().listBookings(); return r.success ? (r.bookings || []) : []; }
    return localBookings();
  }

  window.openMyBookings = async function () {
    if (!state.session) { notify('🔐', 'Sign In Required', 'Please sign in to see your bookings.'); return; }
    var m = ensureModal('mybookings-modal',
      '<div class="flex justify-between items-center"><h3 class="text-base font-black text-white">📅 My bookings</h3>' +
      '<button onclick="document.getElementById(\'mybookings-modal\').classList.add(\'hidden\')" class="text-gray-400 text-lg font-black">✕</button></div>' +
      '<div id="mybookings-list" class="flex flex-col gap-2 max-h-[60vh] overflow-y-auto"><div class="text-xs text-gray-500 italic">Loading...</div></div>');
    m.classList.remove('hidden');
    var list = await loadBookings(), box = $('mybookings-list'), me = state.session.id;
    if (!list.length) { box.innerHTML = '<div class="text-center py-8 text-xs text-gray-500 italic">No bookings yet. Find a pre-order post and tap Book.</div>'; return; }
    box.innerHTML = list.map(function (b) {
      var isVendor = b.vendor_id === me, title = b.title || (b.vendor_snapshot && b.vendor_snapshot.title) || 'Pre-order';
      var actions = '';
      if (isVendor && b.status === 'requested') actions = '<button class="btn-sm-primary" onclick="bookingAct(\'' + b.id + '\',\'accept\')">Accept</button><button class="btn-sm-outline" onclick="bookingAct(\'' + b.id + '\',\'decline\')">Decline</button>';
      else if (isVendor && b.status === 'accepted') actions = '<button class="btn-sm-primary" onclick="bookingAct(\'' + b.id + '\',\'fulfil\')">Mark delivered</button>';
      else if (!isVendor && b.status === 'fulfilled') actions = '<button class="btn-sm-primary" onclick="bookingAct(\'' + b.id + '\',\'confirm\')">Confirm received</button><button class="btn-sm-outline" onclick="bookingAct(\'' + b.id + '\',\'dispute\')">Report a problem</button>';
      return '<div class="bg-gray-950 border border-gray-800 rounded-xl p-3 flex flex-col gap-1">' +
        '<div class="flex justify-between gap-2"><b class="text-sm text-white">' + esc(title) + '</b><span class="text-[10px] font-black text-sky-300">' + (STATUS[b.status] || esc(b.status)) + '</span></div>' +
        '<div class="text-[10px] text-gray-400">' + (isVendor ? 'You are the vendor' : 'You booked' + (b.vendor_name ? ' from ' + esc(b.vendor_name) : '')) + ' · ' + new Date(b.event_at).toLocaleString() + ' · ' + b.quantity + ' portions</div>' +
        '<div class="text-[10px] text-gray-400">Total ' + naira(b.total_kobo / 100) + ' · deposit ' + naira(b.deposit_kobo / 100) + '</div>' +
        (b.note ? '<div class="text-[10px] text-gray-500">Note: ' + esc(b.note) + '</div>' : '') +
        (actions ? '<div class="flex gap-2 mt-2">' + actions + '</div>' : '') + '</div>';
    }).join('');
  };

  window.bookingAct = async function (id, action) {
    try {
      var res;
      if (backend().mode === 'live') {
        var B = backend(), list = await B.listBookings(), bk = (list.bookings || []).find(function (x) { return x.id === id; });
        if (action === 'accept' || action === 'decline') res = await B.respondBooking(id, action === 'accept');
        else if (action === 'fulfil') res = await B.fulfilBooking(id);
        else if (action === 'confirm') res = await B.confirmOrder(bk.order_id);
        else if (action === 'dispute') {
          var reason = await uiPrompt('What went wrong? (at least 10 characters)');
          if (!reason) return;
          res = await B.disputeOrder(bk.order_id, reason);
        }
      } else {
        var local = localBookings(), b = local.find(function (x) { return x.id === id; });
        var next = { accept: 'accepted', decline: 'declined', fulfil: 'fulfilled', confirm: 'refunded', dispute: 'cancelled' }[action];
        if (action === 'confirm') next = 'accepted'; // dev stand-in; the real flow releases escrow
        if (b) { b.status = action === 'confirm' ? 'accepted' : next; saveLocal(local); }
        res = { success: true };
      }
      if (!res.success) notify('❌', 'Could not do that', res.message || 'Try again.');
      window.openMyBookings();
    } catch (e) { notify('❌', 'Error', 'Connection problem. Try again.'); }
  };

  // Tapping Order on a pre-order post opens the booking form instead of the normal checkout
  var _placeOrder = window.placeOrder;
  window.placeOrder = function (postId) {
    var p = typeof state !== 'undefined' && state.posts.find(function (x) { return x.id === postId; });
    if (p && p.isBooking) { window.openBookingModal(postId); return; }
    return _placeOrder(postId);
  };

  // ------------------------------------------------------------------------------------------
  function start() {
    paintStaticTicks();
    window.updateFoodRetentionUI();
    setInterval(window.updateFoodRetentionUI, 2000);   // keeps the notes right after sign-in or verification
    setInterval(window.checkExpirations, 10000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
