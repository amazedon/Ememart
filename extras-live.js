// extras-live.js  (save in the SAME folder as app.html)
// Things that used to live only on the phone now live on your account:
//   saved posts, emergency contacts, spending limits, saved addresses, rider settings, profile photo, blocked people, artisan Available/Busy.
(function () {
  'use strict';
  var B = window.EMEMART_BACKEND;
  if (!B || B.mode !== 'live' || !window.sb) return;
  var sb = window.sb;
  function me() { return typeof state !== 'undefined' && state.session && /^[0-9a-f-]{36}$/.test(state.session.id || '') ? state.session : null; }
  function E(id) { return document.getElementById(id); }
  function toast(i, t, m) { try { showPopupNotif(i, t, m); } catch (e) {} }
  var rawSet = localStorage.setItem.bind(localStorage), rawRemove = localStorage.removeItem.bind(localStorage);

  // ---------- 1. synced storage ----------------------------------------------------------------
  var KEYS = ['ememart_saved_v1', 'ememart_emergency_contacts', 'ememart_spend_limits', 'ememart_addresses', 'ememart_rider_data_v1'];
  var serverSaved = [];          // saved-post ids as the server has them
  var ready = false, timers = {};
  function readLocal(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function forServer(k, v) {
    if (k !== 'ememart_saved_v1') return v;
    var local = (v || []).map(function (x) { return { id: x.id, savedAt: x.savedAt || Date.now() }; });
    var have = {}; local.forEach(function (x) { have[x.id] = 1; });
    // keep saved posts that are not loaded on this screen right now, so they are not lost
    serverSaved.forEach(function (x) { if (!have[x.id] && !(state.posts || []).some(function (p) { return p.id === x.id; })) local.push(x); });
    return local.slice(0, 300);
  }
  async function push(k) {
    var u = me(); if (!u || !ready) return;
    var v = readLocal(k);
    if (v === null) { await sb.from('user_data').delete().eq('user_id', u.id).eq('key', k); if (k === 'ememart_saved_v1') serverSaved = []; return; }
    var out = forServer(k, v);
    if (k === 'ememart_saved_v1') serverSaved = out;
    var r = await sb.from('user_data').upsert({ user_id: u.id, key: k, value: out, updated_at: new Date().toISOString() });
    if (r.error) console.warn('could not save ' + k, r.error.message);
  }
  function schedule(k) { clearTimeout(timers[k]); timers[k] = setTimeout(function () { push(k); }, 700); }
  localStorage.setItem = function (k, v) { rawSet(k, v); if (KEYS.indexOf(k) >= 0) schedule(k); };
  localStorage.removeItem = function (k) { rawRemove(k); if (KEYS.indexOf(k) >= 0) schedule(k); };

  function hydrateSaved() {
    var ids = serverSaved; if (!ids.length || !(state.posts || []).length) return;
    var items = [];
    ids.forEach(function (x) { var p = state.posts.find(function (q) { return q.id === x.id; }); if (p) items.push(Object.assign({}, p, { savedAt: x.savedAt })); });
    rawSet('ememart_saved_v1', JSON.stringify(items));
    try { updateSavedBadge(); if (state.activePanel === 'saved') renderSavedItems(); } catch (e) {}
  }

  async function pull() {
    var u = me(); if (!u) return;
    var r = await sb.from('user_data').select('key,value').eq('user_id', u.id);
    if (r.error) return;
    var rows = {}; (r.data || []).forEach(function (x) { rows[x.key] = x.value; });
    var owner = localStorage.getItem('ememart_sync_owner');
    var sameOwner = owner === u.id;
    rawSet('ememart_sync_owner', u.id);
    KEYS.forEach(function (k) {
      if (rows[k] !== undefined) {
        if (k === 'ememart_saved_v1') serverSaved = rows[k] || [];
        else rawSet(k, JSON.stringify(rows[k]));
      } else if (!sameOwner) {
        rawRemove(k);                         // another person used this phone before: do not copy their data into this account
      }
    });
    ready = true;
    if (sameOwner) KEYS.forEach(function (k) { if (rows[k] === undefined && readLocal(k) !== null) push(k); });   // first time: move what is on this phone up to the account
    if (serverSaved.length) hydrateSaved(); else if (!sameOwner) { rawRemove('ememart_saved_v1'); try { updateSavedBadge(); } catch (e) {} }
    try { renderCustomEmergencyContacts(); } catch (e) {}
  }
  var _t = setInterval(function () { if (me()) { clearInterval(_t); pull(); } }, 1200);
  setInterval(function () { if (ready) hydrateSaved(); }, 15000);     // posts finish loading after sign-in: fill in the saved list

  // ---------- 2. profile photo -----------------------------------------------------------------
  var avatars = {};            // user id -> public photo address
  var oldGetAvatar = window.getAvatar;
  window.getAvatar = function (userId) { return avatars[userId] || (oldGetAvatar ? oldGetAvatar(userId) : null); };
  B.setAvatarMap = function (id, url) { if (id && url) avatars[id] = url; };
  function resizeToBlob(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        var max = 512, w = img.width, h = img.height, k = Math.min(1, max / Math.max(w, h));
        var c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        c.toBlob(function (b) { b ? resolve(b) : reject(new Error('Could not read that picture.')); }, 'image/jpeg', 0.85);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('That file is not a picture.')); };
      img.src = url;
    });
  }
  window.handleAvatarUpload = async function (event) {
    var file = event.target.files && event.target.files[0], u = me();
    event.target.value = '';
    if (!file || !u) return;
    if (!/^image\//.test(file.type)) { toast('⚠️', 'Not a picture', 'Please choose a photo.'); return; }
    if (file.size > 8 * 1024 * 1024) { toast('⚠️', 'File too large', 'Please choose a picture under 8 MB.'); return; }
    try {
      toast('📸', 'Uploading', 'Saving your profile picture...');
      var blob = await resizeToBlob(file);
      var path = u.id + '/avatar-' + Date.now() + '.jpg';
      var up = await sb.storage.from('avatars').upload(path, blob, { contentType: 'image/jpeg' });
      if (up.error) throw up.error;
      var url = sb.storage.from('avatars').getPublicUrl(path).data.publicUrl;
      var r = await sb.from('profiles').update({ avatar_url: url }).eq('id', u.id);
      if (r.error) throw r.error;
      avatars[u.id] = url;
      try { renderAccAvatar(); renderFeed(); } catch (e) {}
      toast('📸', 'Profile picture updated', 'Everyone can see it now.');
    } catch (e) { toast('❌', 'Not saved', (e && e.message) || 'Please try again.'); }
  };
  async function loadMyAvatar() {
    var u = me(); if (!u) return;
    var r = await sb.from('profiles').select('avatar_url').eq('id', u.id).maybeSingle();
    if (r.data && r.data.avatar_url) { avatars[u.id] = r.data.avatar_url; try { renderAccAvatar(); } catch (e) {} }
  }
  var _a = setInterval(function () { if (me()) { clearInterval(_a); loadMyAvatar(); } }, 1300);

  // ---------- 3. block people ------------------------------------------------------------------
  var blocked = {};
  window.EM_BLOCKED = blocked;
  async function loadBlocks() {
    var u = me(); if (!u) return;
    var r = await sb.from('blocks').select('blocked_id').eq('blocker_id', u.id);
    if (r.error) return;
    Object.keys(blocked).forEach(function (k) { delete blocked[k]; });
    (r.data || []).forEach(function (x) { blocked[x.blocked_id] = 1; });
    try { renderFeed(); if (!state.activeChatPartnerId) renderInbox(); } catch (e) {}
  }
  var _b = setInterval(function () { if (me()) { clearInterval(_b); loadBlocks(); } }, 1400);
  window.emBlockToggle = async function (userId) {
    var u = me(); if (!u) { toast('🔐', 'Sign in', 'Please sign in first.'); return; }
    if (!userId || userId === u.id) return;
    var on = !!blocked[userId];
    var ok = await uiConfirm(on ? 'Unblock this person?' : 'Block this person? They will not be able to message you, and you will not see their posts. You can unblock them any time from their profile.');
    if (!ok) return;
    var r = on ? await sb.from('blocks').delete().eq('blocker_id', u.id).eq('blocked_id', userId)
               : await sb.from('blocks').insert({ blocker_id: u.id, blocked_id: userId });
    if (r.error) { toast('❌', 'Not saved', r.error.message); return; }
    if (on) delete blocked[userId]; else blocked[userId] = 1;
    toast(on ? '✅' : '🚫', on ? 'Unblocked' : 'Blocked', on ? 'You can message each other again.' : 'They can no longer message you.');
    try { renderFeed(); renderInbox(); var bb = E('vp-block-btn'); if (bb) bb.textContent = blocked[userId] ? 'Unblock' : 'Block'; } catch (e) {}
    if (!on && state.activeChatPartnerId) { try { closeActiveChat(); } catch (e) {} }
  };
  window.emBlockActiveChat = function () {
    var u = me(), pid = state.activeChatPartnerId; if (!u || !pid) return;
    var other = pid.slice(0, 36) === u.id ? pid.slice(37) : pid.slice(0, 36);
    window.emBlockToggle(other);
  };
  // hide chats with people you blocked
  var oldInbox = window.renderInbox;
  window.renderInbox = function () {
    var u = me(), saved = state.chats;
    if (u && saved) {
      var f = {}; Object.keys(saved).forEach(function (pid) { var o = pid.slice(0, 36) === u.id ? pid.slice(37) : pid.slice(0, 36); if (!blocked[o]) f[pid] = saved[pid]; });
      state.chats = f;
      try { return oldInbox.apply(this, arguments); } finally { state.chats = saved; }
    }
    return oldInbox.apply(this, arguments);
  };

  // ---------- 4. artisan: Available / Busy ------------------------------------------------------
  B.available = true;
  async function loadAvailability() {
    var u = me(); if (!u) return;
    var r = await sb.from('profiles').select('available').eq('id', u.id).maybeSingle();
    if (r.data) { B.available = r.data.available !== false; paintAvail(); }
  }
  function paintAvail() {
    var b = E('artisan-avail-btn'); if (!b) return;
    b.textContent = B.available ? '🟢 Available for work' : '🔴 Busy right now';
    b.className = 'w-full py-2.5 rounded-xl text-xs font-black border ' + (B.available ? 'border-emerald-700 text-emerald-300 bg-emerald-950/40' : 'border-red-800 text-red-300 bg-red-950/40');
  }
  window.toggleArtisanAvailable = async function () {
    var u = me(); if (!u) return;
    var next = !B.available;
    var r = await sb.rpc('set_my_availability', { p_available: next });
    if (r.error) { toast('❌', 'Not saved', r.error.message); return; }
    B.available = next; paintAvail();
    toast(next ? '🟢' : '🔴', next ? 'You are Available' : 'You are Busy', next ? 'People see you are taking new work.' : 'People see you are busy. Switch back when you are free.');
  };
  var _c = setInterval(function () { if (me()) { clearInterval(_c); loadAvailability(); } }, 1500);
  document.addEventListener('click', function (e) { if (e.target && e.target.closest && e.target.closest('#nav-account')) setTimeout(paintAvail, 300); });

  // ---------- 5. saved addresses ----------------------------------------------------------------
  window.emGetAddresses = function () { var a = readLocal('ememart_addresses'); return Array.isArray(a) ? a : []; };
  window.emSaveAddress = function (label, address) {
    address = String(address || '').trim(); if (address.length < 5) return;
    var list = window.emGetAddresses().filter(function (a) { return a.address !== address; });
    list.unshift({ label: String(label || 'Home').slice(0, 30), address: address.slice(0, 300) });
    localStorage.setItem('ememart_addresses', JSON.stringify(list.slice(0, 8)));
  };
  window.emRemoveAddress = function (i) {
    var list = window.emGetAddresses(); list.splice(i, 1);
    localStorage.setItem('ememart_addresses', JSON.stringify(list)); try { emRenderAddressChips(); } catch (e) {}
  };
  window.emRenderAddressChips = function () {
    var box = E('order-addr-chips'); if (!box) return;
    var list = window.emGetAddresses();
    box.innerHTML = list.map(function (a, i) {
      return '<span class="inline-flex items-center gap-1 text-[10px] font-black bg-gray-800 border border-gray-700 rounded-full pl-2.5 pr-1.5 py-1 text-gray-200">' +
        '<button type="button" onclick="emUseAddress(' + i + ')" class="max-w-[170px] truncate">' + String(a.label).replace(/[<>&"]/g, '') + ': ' + String(a.address).replace(/[<>&"]/g, '') + '</button>' +
        '<button type="button" onclick="emRemoveAddress(' + i + ')" class="text-gray-500 px-1" aria-label="Remove address">✕</button></span>';
    }).join('');
  };
  window.emUseAddress = function (i) { var a = window.emGetAddresses()[i], inp = E('order-address'); if (a && inp) inp.value = a.address; };

  // ---------- 9. rider online / offline (the server only shows jobs to online riders) ----------
  var callApi = window.callApi;
  function paintOnline(on) {
    var t = E('rider-online-toggle'), l = E('rider-online-label');
    if (t) t.checked = !!on;
    if (l) { l.textContent = on ? 'ONLINE' : 'OFFLINE'; l.className = 'text-[10px] font-black ' + (on ? 'text-emerald-400' : 'text-red-400'); }
  }
  async function setOnline(on) {
    var u = me();
    if (!u || u.role !== 'rider') { toast('⚠️', 'Riders only', 'Only registered riders can go online.'); paintOnline(false); return; }
    var r = await callApi('POST', '/rider/online', { online: !!on });
    if (r && r.success === false) { toast('❌', 'Could not change status', r.message || 'Try again.'); paintOnline(!on); return; }
    paintOnline(on);
    if (on) { toast('🟢', 'You are online', 'Delivery requests will show up now.'); if (window.refreshAvailableOrders) window.refreshAvailableOrders(); }
    else { toast('🔴', 'You are offline', 'You will not see new delivery requests.'); var w = E('rider-available-list'); if (w) w.innerHTML = '<div class="text-center py-8 text-xs text-gray-500 italic">You are offline. Go online to see jobs.</div>'; }
  }
  window.toggleRiderOnline = setOnline; window.setRiderOnlineStatus = setOnline;
  var _init = window.initRiderDashboard;
  window.initRiderDashboard = async function () {
    if (_init) _init.apply(this, arguments);
    var u = me(); if (!u || u.role !== 'rider') return;
    var r = await callApi('GET', '/rider/online');
    paintOnline(!!(r && r.online));
    if (!(r && r.online)) { var w = E('rider-available-list'); if (w) w.innerHTML = '<div class="text-center py-8 text-xs text-gray-500 italic">You are offline. Go online to see jobs.</div>'; }
  };
  var _raj = window.refreshAvailableOrders;
  window.refreshAvailableOrders = async function () {
    var t = E('rider-online-toggle');
    if (t && !t.checked) { var w = E('rider-available-list'); if (w) w.innerHTML = '<div class="text-center py-8 text-xs text-gray-500 italic">You are offline. Go online to see jobs.</div>'; return; }
    return _raj && _raj.apply(this, arguments);
  };

  // ---------- 10. group orders ----------------------------------------------------------------
  var myGroup = null;
  function groupLink(id) { return location.origin + location.pathname + '?group=' + id; }
  async function paintMembers() {
    var w = E('group-order-members'), cb = E('group-close-btn'), mk = E('group-create-btn');
    if (!w) return;
    if (!myGroup) { w.innerHTML = ''; if (cb) cb.classList.add('hidden'); if (mk) mk.classList.remove('hidden'); return; }
    var r = await callApi('GET', '/groups/' + myGroup);
    if (r && r.success === false) return;
    w.innerHTML = '<div class="text-[10px] text-gray-400">Link: ' + groupLink(myGroup) + '</div>' +
      (r.members || []).map(function (m) { return '<div class="text-xs text-gray-200">' + (m.ordered ? '✅ ' : '⏳ ') + (m.name || 'Member') + '</div>'; }).join('') +
      '<button class="btn-sm-outline py-2 text-xs" onclick="emCopyGroupLink()">Copy link again</button>';
    if (cb) cb.classList.toggle('hidden', r.status !== 'open'); if (mk) mk.classList.toggle('hidden', r.status === 'open');
  }
  window.emCopyGroupLink = function () { if (myGroup) { try { navigator.clipboard.writeText(groupLink(myGroup)); } catch (e) {} toast('📋', 'Link copied', 'Send it to your friends.'); } };
  window.createGroupOrder = async function () {
    if (!me()) { toast('🔐', 'Sign in required', 'Please sign in first.'); return; }
    var name = (E('group-order-name').value || '').trim(), pid = E('group-order-post').value, addr = (E('group-order-address').value || '').trim();
    if (!name) { toast('⚠️', 'Name required', 'Enter a group name.'); return; }
    if (!/^[0-9a-f-]{36}$/.test(pid || '')) { toast('⚠️', 'Pick an item', 'Choose the food everyone will order.'); return; }
    if (addr.length < 3) { toast('⚠️', 'Address required', 'Enter the delivery address for the group.'); return; }
    var r = await callApi('POST', '/groups', { name: name, post_id: pid, address: addr });
    if (!r || r.success === false) { toast('❌', 'Could not create group', (r && r.message) || 'Try again.'); return; }
    myGroup = r.id;
    try { navigator.clipboard.writeText(groupLink(r.id)); } catch (e) {}
    toast('👥', 'Group created', 'Link copied. Now place your own order below, then share the link.');
    window._activeGroup = { id: r.id, postId: pid, address: addr };
    E('group-order-modal').classList.add('hidden');
    startGroupOrder(pid, addr);
  };
  function startGroupOrder(pid, addr) {
    var p = (state.posts || []).find(function (x) { return x.id === pid; });
    if (!p) { toast('⚠️', 'Item not found', 'Open the post again.'); return; }
    window.placeOrder(pid);
    var a = E('order-address'); if (a) { a.value = addr; a.readOnly = true; }
  }
  window.emCloseGroup = async function () {
    if (!myGroup) return;
    var r = await callApi('POST', '/groups/' + myGroup + '/close');
    if (r && r.success === false) { toast('❌', 'Could not close', r.message || 'Try again.'); return; }
    toast('✅', 'Group closed', 'No one else can join.'); myGroup = null; paintMembers();
  };
  var _og = window.openGroupOrderModal;
  window.openGroupOrderModal = function () { if (_og) _og.apply(this, arguments); paintMembers(); };
  async function joinFromLink() {
    var id = (new URLSearchParams(location.search).get('group') || '');
    if (!/^[0-9a-f-]{36}$/.test(id) || !me()) return;
    history.replaceState(null, '', location.pathname);
    var g = await callApi('GET', '/groups/' + id);
    if (!g || g.success === false) { toast('⚠️', 'Group not found', 'The link may be wrong.'); return; }
    if (g.status !== 'open') { toast('⚠️', 'Group closed', g.host_name + ' closed this group order.'); return; }
    if (g.host_id === me().id) { myGroup = id; return; }
    var go = function () { window._activeGroup = { id: id, postId: g.post_id, address: g.address }; startGroupOrder(g.post_id, g.address); };
    var msg = g.host_name + ' invited you to "' + g.name + '". It is delivered to one address and you only pay for your own order.';
    if (typeof uiConfirm === 'function') uiConfirm('👥 Join group order? '+msg,{ok:'Order now'}).then(function (ok) { if (ok) go(); }); else go();
  }
  var gt = setInterval(function () { if (me() && state.posts && state.posts.length) { clearInterval(gt); joinFromLink(); } }, 800);
  setTimeout(function () { clearInterval(gt); }, 30000);

  // ---------- 11. shared post links (?post=<id>) open that post ----------
  (function () {
    var id = new URLSearchParams(location.search).get('post') || '';
    if (!/^[0-9a-f-]{36}$/.test(id)) return;
    var n = 0, t = setInterval(function () {
      n++;
      if ((state.posts || []).some(function (p) { return p.id === id; })) { clearInterval(t); history.replaceState(null, '', location.pathname); try { openPostDetail(id); } catch (e) {} }
      else if (n > 40) { clearInterval(t); history.replaceState(null, '', location.pathname); toast('⚠️', 'Post not found', 'It may have been removed.'); }
    }, 800);
  })();
})();
