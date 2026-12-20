// Food posting: cuisine, category, dish name, and a tap-to-open ingredient sheet.
// Built-in lists come from food-data.js. Anything a vendor types that is not listed is saved
// (POST /catalog/custom) and shows up for every vendor after that. No admin approval.
(function () {
  'use strict';
  var FD = window.FOOD_DATA || { cuisines: [], categories: [], groups: [], ingredients: [], dishes: [] };
  var MIN = 4;
  var S = { cuisine: 'A', dish: null, q: '', open: {} };
  var byLower = {}, names = [], dishes = FD.dishes.slice(), customIng = [];

  var AL = {
    peanut: /peanut|groundnut|kuli/, 'tree nuts': /almond|cashew|walnut|pecan|pistachio|hazelnut|macadamia/,
    shellfish: /shrimp|prawn|crab|lobster|oyster|clam|mussel|squid|calamari|scallop|periwinkle|crayfish|snail|octopus|whelk/,
    fish: /(?<!cray)fish|tilapia|catfish|mackerel|croaker|sardine|herring|stockfish|panla|tuna|salmon|titus|\bcod\b|anchov|bonga|\beel\b|sea bass|snapper|roe\b/,
    egg: /\begg|mayonnaise|salad cream|tartar/, milk: /milk|butter|cheese|cream|yoghurt|yogurt|ghee|whey|paneer|wara|custard|ice cream|alfredo|margarine/,
    gluten: /wheat|flour|bread|pasta|spaghetti|macaroni|penne|fusilli|lasagne|noodle|vermicelli|semo|semovita|semolina|couscous|bulgur|barley|crumb|panko|soy sauce|biscuit|pastry|tortilla|pita|naan|chapati|dough|\bbun\b|croissant|udon|ramen|dumpling|gnocchi|cracker|indomie|amala/,
    soy: /soy|tofu|tempeh|edamame|miso|teriyaki|hoisin|gochujang/, sesame: /sesame|beni|tahini/
  };
  var ALX = { gluten: /yam|cassava|corn|rice|plantain|amala|poundo|fufu|lafun|tapioca|glutinous/, milk: /coconut|tigernut|chocolate spread|cocoa butter/, egg: /eggplant|garden egg/ };

  function E(id) { return document.getElementById(id); }
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function api(m, p, b) { return window.callApi ? window.callApi(m, p, b) : Promise.resolve({ success: false }); }
  function note(i, t, m) { try { showPopupNotif(i, t, m); } catch (e) {} }
  function key(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }
  function sel() { try { return state.selectedIngredients; } catch (e) { return new Set(); } }

  function normalize(s) {
    s = String(s || '').replace(/[^A-Za-z0-9 ()'&\/.\-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
    return s.split(' ').map(function (w) { return (w === w.toLowerCase() || w === w.toUpperCase()) && /^[A-Za-z]/.test(w) ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w; }).join(' ');
  }
  function allergensOf(list) {
    var out = {};
    (list || []).forEach(function (n) {
      var k = String(n).toLowerCase();
      Object.keys(AL).forEach(function (a) { if (AL[a].test(k) && !(ALX[a] && ALX[a].test(k))) out[a] = 1; });
    });
    return Object.keys(out);
  }
  window.fpAllergens = allergensOf;

  function index() {
    byLower = {}; names = [];
    FD.ingredients.forEach(function (x) { byLower[key(x[0])] = x[0]; names.push(x[0]); });
    customIng.forEach(function (n) { if (!byLower[key(n)]) { byLower[key(n)] = n; names.push(n); } });
    // names already used on older posts or in the old list stay available
    try { (state.ingredientsData || []).forEach(function (n) { if (!byLower[key(n)]) { byLower[key(n)] = n; names.push(n); } }); } catch (e) {}
  }
  function groupOf(n) { for (var i = 0; i < FD.ingredients.length; i++) if (FD.ingredients[i][0] === n) return FD.ingredients[i][1]; return 'Added by vendors'; }

  // ---- community additions ----
  function loadCustom() {
    try { var c = JSON.parse(localStorage.getItem('ememart_catalog_v1') || 'null'); if (c && Date.now() - c.t < 6 * 3600e3) { apply(c.d); return; } } catch (e) {}
    pull();
  }
  async function pull() {
    var r = await api('GET', '/catalog/custom'); if (!r || r.success === false) return;
    var d = r.data && r.data.ingredients ? r.data : r;
    if (!d || !d.ingredients) return;
    try { localStorage.setItem('ememart_catalog_v1', JSON.stringify({ t: Date.now(), d: d })); } catch (e) {}
    apply(d);
  }
  function apply(d) {
    customIng = (d.ingredients || []).map(function (x) { return x.name; });
    dishes = FD.dishes.slice();
    (d.dishes || []).forEach(function (x) {
      if (!dishes.some(function (y) { return key(y[0]) === key(x.name); })) dishes.push([x.name, x.cuisine || 'A', x.category || 'rice', x.ingredients || []]);
    });
    index();
  }
  function saveIngredient(name) {
    customIng.push(name); index();
    try { var c = JSON.parse(localStorage.getItem('ememart_catalog_v1') || 'null') || { t: Date.now(), d: { ingredients: [], dishes: [] } }; c.d.ingredients.push({ name: name }); localStorage.setItem('ememart_catalog_v1', JSON.stringify(c)); } catch (e) {}
    api('POST', '/catalog/custom', { kind: 'ingredient', name: name });
  }

  // ---- dish detection and suggestions ----
  function catLabel(k) { var c = FD.categories.filter(function (x) { return x[0] === k; })[0]; return c ? c[1] : ''; }
  function detectDish(name) {
    var n = String(name || '').toLowerCase(), best = null;
    dishes.forEach(function (d) { var dn = d[0].toLowerCase(); if (n.indexOf(dn) >= 0 && (!best || dn.length > best[0].length)) best = d; });
    return best;
  }
  function usualList() {
    var d = S.dish || detectDish(E('food-name') && E('food-name').value);
    if (d) return { title: d[0], list: d[3] };
    var cat = E('food-cat-tag') ? E('food-cat-tag').value : '', freq = {};
    dishes.forEach(function (x) { if (x[2] === cat) x[3].forEach(function (i) { freq[i] = (freq[i] || 0) + 1; }); });
    var arr = Object.keys(freq).sort(function (a, b) { return freq[b] - freq[a]; }).slice(0, 24);
    return { title: catLabel(cat) || 'this food', list: arr, generic: true };
  }
  function suggestDishes(q) {
    q = String(q || '').toLowerCase().trim();
    var toks = q.split(/\s+/).filter(Boolean), cat = E('food-cat-tag') ? E('food-cat-tag').value : '';
    var r = dishes.filter(function (d) {
      var n = d[0].toLowerCase();
      if (S.cuisine !== 'O' && d[1] !== S.cuisine && d[1] !== 'O') return false;
      if (!toks.length) return d[2] === cat;
      return toks.every(function (t) { return n.indexOf(t) >= 0; });
    });
    r.sort(function (a, b) { return (b[1] === S.cuisine) - (a[1] === S.cuisine) || (b[2] === cat) - (a[2] === cat) || a[0].length - b[0].length; });
    return r.slice(0, 8);
  }

  // ---- cuisine -> categories ----
  var CUCATS = {
    A: ['rice','beans','swallow','soups','grills','suya','seafood','snacks','breakfast','drinks','desserts'],
    W: ['fastfood','pasta','grills','soups','breakfast','snacks','seafood','desserts','drinks'],
    S: ['rice','pasta','soups','grills','snacks','seafood','desserts','drinks'],
    O: FD.categories.map(function (c) { return c[0]; })
  };
  var CULAB = {
    W: { pasta: 'Pasta', fastfood: 'Burgers, pizza & sandwiches', breakfast: 'Breakfast & salads' },
    S: { pasta: 'Noodles', soups: 'Soups & broths', grills: 'Grills & skewers', snacks: 'Snacks & dumplings', drinks: 'Drinks & tea' }
  };
  function cuLabel(cu, k) { return (CULAB[cu] && CULAB[cu][k]) || catLabel(k); }
  function paintCats() {
    var sl = E('food-cat-tag'); if (!sl) return;
    var keep = sl.value, ok = CUCATS[S.cuisine] || CUCATS.O;
    sl.innerHTML = ok.map(function (k) { return '<option value="' + k + '">' + esc(cuLabel(S.cuisine, k)) + '</option>'; }).join('');
    sl.value = ok.indexOf(keep) >= 0 ? keep : ok[0];
  }
  // which cuisine a post belongs to (older posts have none saved, so it is guessed from the dish name)
  window.fpPostCuisine = function (p) {
    if (p.foodCuisine) return p.foodCuisine;
    var d = detectDish(p.foodName || '');
    if (d) return d[1];
    var c = p.foodCategory;
    if (c === 'swallow' || c === 'suya' || c === 'beans') return 'A';
    if (c === 'fastfood') return 'W';
    return '';
  };
  window.fpMatchesCuisine = function (p) {
    var cu = state.activeCuisine; if (!cu) return true;
    if (!(p.isFood || p.businessCategory === 'food')) return false;
    var pc = window.fpPostCuisine(p); return pc === cu || pc === 'O';
  };
  window.fpHomeCuisine = function (cu) {
    state.activeCuisine = cu || null;
    var ok = cu ? CUCATS[cu] : null;
    [].forEach.call(document.querySelectorAll('#food-cat-list .cat-card'), function (c) {
      var k = c.id.replace('cat-', ''), lab = c.querySelector('.label');
      if (lab) { if (!lab.dataset.o) lab.dataset.o = lab.innerHTML; lab.innerHTML = cu ? esc(cuLabel(cu, k)) : lab.dataset.o; }
      c.style.display = (!ok || ok.indexOf(k) >= 0) ? '' : 'none';
    });
    if (state.activeCategory && ok && ok.indexOf(state.activeCategory) < 0) { state.activeCategory = null; [].forEach.call(document.querySelectorAll('.cat-card'), function (c) { c.classList.remove('active'); }); var cb = E('clear-cat-btn'); if (cb) cb.classList.add('hidden'); }
    [].forEach.call(document.querySelectorAll('#home-cuisine [data-hc]'), function (b) { b.classList.toggle('on', (b.dataset.hc || '') === (cu || '')); });
    if (window.renderFeed) window.renderFeed();
  };
  function homeCuisineRow() {
    var list = E('food-cat-list'); if (!list || E('home-cuisine')) return;
    var d = document.createElement('div'); d.id = 'home-cuisine'; d.className = 'fp-chips'; d.style.marginBottom = '8px';
    d.innerHTML = '<button type="button" class="fp-chip on" data-hc="">All</button>' + FD.cuisines.slice(0, 3).map(function (c) { return '<button type="button" class="fp-chip" data-hc="' + c[0] + '">' + c[1] + '</button>'; }).join('');
    d.onclick = function (e) { var b = e.target.closest('[data-hc]'); if (b) window.fpHomeCuisine(b.dataset.hc); };
    list.parentNode.insertBefore(d, list);
  }

  // ---- form pieces ----
  function paintCuisine() {
    var w = E('fp-cuisine'); if (!w) return;
    w.innerHTML = FD.cuisines.map(function (c) { return '<button type="button" class="fp-chip' + (S.cuisine === c[0] ? ' on' : '') + '" data-c="' + c[0] + '">' + c[1] + '</button>'; }).join('');
    w.onclick = function (e) { var b = e.target.closest('[data-c]'); if (!b) return; S.cuisine = b.dataset.c; S.dish = null; paintCuisine(); paintCats(); var n = E('food-name'); if (n && n.value) window.fpNameInput(n.value); };
  }
  window.fpNameInput = function (v) {
    S.dish = null;
    var box = E('fp-dish-suggest'); if (!box) return;
    var r = suggestDishes(v);
    if (!r.length) { box.classList.add('hidden'); return; }
    box.innerHTML = r.map(function (d, i) { return '<button type="button" class="fp-sug" data-i="' + i + '"><b>' + esc(d[0]) + '</b><small>' + esc(catLabel(d[2])) + '</small></button>'; }).join('');
    box.classList.remove('hidden');
    box.onclick = function (e) {
      var b = e.target.closest('[data-i]'); if (!b) return; var d = r[+b.dataset.i];
      E('food-name').value = d[0]; S.dish = d; S.cuisine = d[1]; paintCuisine(); paintCats();
      var c = E('food-cat-tag'); if (c) c.value = d[2];
      box.classList.add('hidden'); fpRefresh();
    };
  };
  window.fpCatChanged = function () { S.dish = null; var n = E('food-name'); if (n) window.fpNameInput(n.value); };
  function paintRow() {
    var n = sel().size, c = E('fp-ing-count'), b = E('fp-ing-btn');
    if (c) c.textContent = (n ? n + ' picked' : 'None yet') + ' \u203A';
    if (b) b.classList.toggle('ok', n >= MIN);
    var a = E('fp-allergen'), L = Array.from(sel());
    if (a) a.innerHTML = !L.length ? '<span class="fp-note">Pick at least ' + MIN + '. Buyers see this list before they order.</span>'
      : (n < MIN ? '<span class="fp-warn">Pick ' + (MIN - n) + ' more (minimum ' + MIN + ').</span> ' : '') + (allergensOf(L).length ? '<span class="fp-warn">\u26A0 Contains: ' + allergensOf(L).join(', ') + '</span>' : '<span class="fp-note">No common allergens flagged.</span>');
  }
  window.fpRefresh = function () { paintCuisine(); paintCats(); paintRow(); };
  window.fpReset = function () { S.dish = null; S.cuisine = 'A'; paintCuisine(); paintCats(); paintRow(); };
  var _ric = window.renderIngChips;
  window.renderIngChips = function () {
    var w = E('ing-chips'); if (!w) return;
    var L = Array.from(sel());
    w.innerHTML = L.map(function (i) { return '<span class="fp-chip on">' + esc(i) + ' <button type="button" aria-label="Remove ' + esc(i) + '" data-rm="' + esc(i) + '">\u2715</button></span>'; }).join('');
    w.onclick = function (e) { var b = e.target.closest('[data-rm]'); if (!b) return; sel().delete(b.getAttribute('data-rm')); window.renderIngChips(); if (E('fp-sheet')) drawSheet(); };
    paintRow();
    if (E('fp-sheet')) drawSheet(true);
  };

  // required check used when posting
  window.fpEnough = function (post) {
    var L = Array.from(sel());
    if (L.length < MIN) {
      note('\u26A0\uFE0F', 'Add ingredients', 'List at least ' + MIN + ' ingredients you used. Buyers see them before ordering.');
      window.fpOpenSheet(); return false;
    }
    if (post) {
      post.foodCuisine = S.cuisine;
      var nm = (post.foodName || '').trim(), d = S.dish || detectDish(nm);
      if (d) post.foodDish = d[0];
      else if (nm.length >= 3 && nm.length <= 40 && /^[A-Za-z]/.test(nm)) {   // a dish nobody listed yet: keep it for the next vendor
        var cat = E('food-cat-tag') ? E('food-cat-tag').value : 'rice';
        post.foodDish = normalize(nm);
        api('POST', '/catalog/custom', { kind: 'dish', name: normalize(nm), cuisine: S.cuisine, category: cat, ingredients: L.slice(0, 30) });
      }
      post.allergens = allergensOf(L);
    }
    return true;
  };

  // ---- the sheet ----
  function chip(n, on) { return '<button type="button" class="fp-chip' + (on ? ' on' : '') + '" data-v="' + esc(n) + '">' + esc(n) + (on ? ' \u2713' : '') + '</button>'; }
  function lev(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 9;
    var p = []; for (var j = 0; j <= b.length; j++) p[j] = j;
    for (var i = 1; i <= a.length; i++) { var prev = p[0]; p[0] = i; for (var k = 1; k <= b.length; k++) { var t = p[k]; p[k] = Math.min(p[k] + 1, p[k - 1] + 1, prev + (a.charAt(i - 1) === b.charAt(k - 1) ? 0 : 1)); prev = t; } }
    return p[b.length];
  }
  function openSheet() {
    if (E('fp-sheet')) return;
    var o = document.createElement('div'); o.id = 'fp-sheet';
    var light = document.body.classList.contains('light'); if (light) o.className = 'light';
    o.innerHTML = '<div class="fp-panel"><div class="fp-grab"></div><div class="fp-head"><b id="fp-title"></b><span id="fp-cnt"></span><button type="button" id="fp-x" aria-label="Close">\u2715</button></div>' +
      '<input id="fp-q" class="fp-search" type="text" autocomplete="off" placeholder="Search, or type your own..." maxlength="40"><div id="fp-body" class="fp-bodyx"></div>' +
      '<button type="button" id="fp-done" class="fp-done"></button></div>';
    document.body.appendChild(o);
    o.addEventListener('click', function (e) { if (e.target === o) closeSheet(); });
    E('fp-q').oninput = function () { S.q = this.value; drawSheet(); };
    E('fp-done').onclick = closeSheet; E('fp-x').onclick = closeSheet;
    try { history.pushState({fp:1}, ''); } catch (_) {}
    E('fp-body').addEventListener('click', onBody);
    E('fp-body').addEventListener('toggle', function (e) { var d = e.target; if (d.dataset && d.dataset.g !== undefined) { S.open[d.dataset.g] = d.open; if (d.open && !d.dataset.f) { d.dataset.f = 1; fillGroup(d); } } }, true);
    S.q = ''; drawSheet();
  }
  function closeSheet(fromPop) { var o = E('fp-sheet'); if (o) o.remove(); paintRow(); if (fromPop !== 'pop') { try { if (history.state && history.state.fp) history.back(); } catch (_) {} } }
  window.addEventListener('popstate', function () { if (E('fp-sheet')) closeSheet('pop'); });
  window.fpOpenSheet = function () { index(); openSheet(); };
  function onBody(e) {
    var b = e.target.closest('[data-v]');
    if (b) { var v = b.getAttribute('data-v'), s = sel(); s.has(v) ? s.delete(v) : s.add(v); window.renderIngChips(); return; }
    var a = e.target.closest('[data-add]');
    if (a) { var nm = normalize(a.getAttribute('data-add')); if (nm.length < 2) return; var known = byLower[key(nm)]; if (!known) saveIngredient(nm); sel().add(known || nm); S.q = ''; E('fp-q').value = ''; window.renderIngChips(); note('\u2705', 'Added', (known || nm) + ' is saved for next time.'); return; }
    if (e.target.closest('[data-all]')) { usualList().list.forEach(function (n) { sel().add(n); }); window.renderIngChips(); }
  }
  function fillGroup(d) {
    var g = FD.groups[+d.dataset.g], box = d.querySelector('.fp-grp'), s = sel();
    var list = g === 'Added by vendors' ? names.filter(function (n) { return groupOf(n) === g; }) : FD.ingredients.filter(function (x) { return x[1] === g; }).map(function (x) { return x[0]; });
    box.innerHTML = list.map(function (n) { return chip(n, s.has(n)); }).join('');
  }
  function drawSheet(keepScroll) {
    var body = E('fp-body'); if (!body) return;
    var s = sel(), q = S.q.trim(), u = usualList(), top = body.scrollTop, h = '';
    E('fp-title').textContent = 'Ingredients for ' + u.title;
    E('fp-cnt').textContent = s.size + ' picked';
    var done = E('fp-done'); done.textContent = s.size >= MIN ? 'Done \u00B7 ' + s.size + ' picked' : 'Pick ' + (MIN - s.size) + ' more (minimum ' + MIN + ')';
    done.classList.toggle('dim', s.size < MIN);
    if (q) {
      var ql = q.toLowerCase(), hits = names.filter(function (n) { return n.toLowerCase().indexOf(ql) >= 0; }).slice(0, 40);
      h += hits.length ? '<div class="fp-sec">Matches</div><div class="fp-chips">' + hits.map(function (n) { return chip(n, s.has(n)); }).join('') + '</div>' : '';
      var exact = byLower[key(q)];
      if (!exact) {
        if (!hits.length && q.length >= 4) {
          var near = names.filter(function (n) { return lev(key(n), key(q)) <= 2; }).slice(0, 4);
          if (near.length) h += '<div class="fp-sec">Did you mean</div><div class="fp-chips">' + near.map(function (n) { return chip(n, s.has(n)); }).join('') + '</div>';
        }
        h += '<button type="button" class="fp-add" data-add="' + esc(q) + '">\uFF0B Not listed? Add \u201C' + esc(normalize(q)) + '\u201D</button>';
      }
      body.innerHTML = h; body.scrollTop = keepScroll ? top : 0; return;
    }
    if (s.size) h += '<div class="fp-sec">Your ingredients</div><div class="fp-chips">' + Array.from(s).map(function (n) { return chip(n, true); }).join('') + '</div>';
    var rest = u.list.filter(function (n) { return !s.has(n); });
    h += '<div class="fp-sec">' + (u.generic ? 'Common in ' : 'Usually in ') + esc(u.title) + (rest.length ? ' <a data-all="1">Pick all</a>' : '') + '</div><div class="fp-chips">' + u.list.map(function (n) { return chip(n, s.has(n)); }).join('') + '</div>';
    h += '<div class="fp-sec" style="margin-top:18px">More ingredients</div>';
    var groups = FD.groups.slice(); if (names.some(function (n) { return groupOf(n) === 'Added by vendors'; })) groups.push('Added by vendors');
    groups.forEach(function (g, i) {
      var cnt = 0; s.forEach(function (n) { if (groupOf(n) === g) cnt++; });
      h += '<details class="fp-acc" data-g="' + i + '"' + (S.open[i] ? ' open' : '') + '><summary>' + esc(g) + '<small>' + (cnt ? cnt + ' picked' : '') + '</small></summary><div class="fp-grp fp-chips"></div></details>';
    });
    body.innerHTML = h; body.scrollTop = keepScroll ? top : 0;
    [].forEach.call(body.querySelectorAll('details[open]'), function (d) { d.dataset.f = 1; fillGroup(d); });
  }

  var CSS = '.fp-chips{display:flex;flex-wrap:wrap;gap:7px}.fp-chip{border:1px solid #243044;background:#111827;color:#e5e7eb;border-radius:999px;padding:8px 13px;font-size:13px;font-weight:600;line-height:1.1}' +
    '.fp-chip.on{background:#065f46;border-color:#10b981;color:#fff}.fp-chip button{margin-left:6px;opacity:.8;font-weight:800}' +
    '.fp-row{width:100%;display:flex;justify-content:space-between;align-items:center;border:1px solid #243044;background:#0b1220;border-radius:14px;padding:13px 14px;font-size:14px;color:#e5e7eb;text-align:left}.fp-row span{color:#10b981;font-weight:800}.fp-row.ok{border-color:#10b981}' +
    '.fp-note{font-size:11px;color:#9ca3af}.fp-warn{font-size:11px;color:#fbbf24;font-weight:600}' +
    '.fp-sug{display:flex;justify-content:space-between;align-items:center;gap:10px;width:100%;padding:11px 14px;text-align:left;border-bottom:1px solid #1f2937;font-size:13px;color:#e5e7eb}.fp-sug small{color:#9ca3af;font-size:11px}' +
    '#fp-dish-suggest{position:absolute;left:0;right:0;top:100%;z-index:20;background:#0b1220;border:1px solid #243044;border-radius:14px;max-height:260px;overflow:auto;margin-top:4px}' +
    '#fp-sheet{position:fixed;inset:0;z-index:170;background:rgba(0,0,0,.6);display:flex;align-items:flex-end}' +
    '#fp-sheet .fp-panel{width:100%;height:88vh;background:#0b1220;color:#f3f4f6;border-radius:24px 24px 0 0;padding:12px 16px 16px;display:flex;flex-direction:column}' +
    '#fp-sheet .fp-grab{width:40px;height:4px;border-radius:4px;background:#334155;margin:0 auto 12px}#fp-sheet .fp-head{display:flex;justify-content:space-between;align-items:center;font-size:16px}#fp-sheet .fp-head span{color:#10b981;font-weight:800;font-size:13px}' +
    '#fp-sheet #fp-x{margin-left:12px;width:34px;height:34px;border-radius:50%;background:#1f2937;color:#e5e7eb;font-size:15px;font-weight:800}#fp-sheet.light #fp-x{background:#e2e8f0;color:#0f172a}' +
    '#fp-sheet .fp-search{width:100%;margin:12px 0;background:#030712;border:1px solid #243044;border-radius:999px;padding:12px 16px;font-size:15px;color:inherit;outline:none}' +
    '#fp-sheet .fp-bodyx{flex:1;overflow:auto;padding-bottom:12px}#fp-sheet .fp-sec{font-size:12px;font-weight:800;margin:14px 0 8px}#fp-sheet .fp-sec a{color:#10b981;margin-left:8px;font-weight:700;cursor:pointer}' +
    '#fp-sheet .fp-acc{border:1px solid #1f2937;border-radius:14px;margin-top:8px}#fp-sheet .fp-acc summary{list-style:none;padding:13px 14px;font-size:13px;font-weight:800;display:flex;justify-content:space-between;cursor:pointer}#fp-sheet .fp-acc summary::-webkit-details-marker{display:none}#fp-sheet .fp-acc summary small{color:#10b981}#fp-sheet .fp-acc summary:after{content:"\\2304";margin-left:10px;color:#94a3b8}#fp-sheet .fp-acc[open] summary:after{content:"\\2303"}#fp-sheet .fp-grp{padding:2px 12px 14px}' +
    '#fp-sheet .fp-add{width:100%;margin-top:12px;border:1px dashed #10b981;color:#10b981;border-radius:14px;padding:14px;font-weight:800;font-size:14px;text-align:left}' +
    '#fp-sheet .fp-done{width:100%;background:#10b981;color:#052e1f;border-radius:999px;padding:15px;font-weight:800;font-size:15px}#fp-sheet .fp-done.dim{background:#334155;color:#e2e8f0}' +
    'body.light .fp-chip{background:#f1f5f9;border-color:#cbd5e1;color:#334155}body.light .fp-chip.on{background:#10b981;border-color:#059669;color:#fff}body.light .fp-row{background:#fff;border-color:#cbd5e1;color:#0f172a}' +
    'body.light #fp-dish-suggest{background:#fff;border-color:#cbd5e1}body.light .fp-sug{color:#0f172a;border-color:#e2e8f0}' +
    '#fp-sheet.light .fp-panel{background:#fff;color:#0f172a}#fp-sheet.light .fp-search{background:#f8fafc;border-color:#cbd5e1}#fp-sheet.light .fp-acc{border-color:#e2e8f0}';

  function init() {
    var st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    index(); paintCuisine(); paintCats(); homeCuisineRow(); window.renderIngChips(); loadCustom();
    document.addEventListener('click', function (e) { var b = E('fp-dish-suggest'); if (b && !e.target.closest('#fp-dish-suggest') && e.target.id !== 'food-name') b.classList.add('hidden'); });
    var n = E('food-name'); if (n) n.addEventListener('focus', function () { window.fpNameInput(n.value); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
