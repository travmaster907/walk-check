/* Monthly Check app. Static, no framework. State lives in localStorage; photos in IndexedDB. */
(function () {
  'use strict';

  var VERSION = '1.4.0';
  var KEY = 'smc.v1';
  var EXT = 'Extinguisher', AED = 'AED';
  var WARN_DAYS = 60;
  var GROUPS = ['Buildings', 'Fleet', 'Storage'];

  var CHIPS = {};
  CHIPS[EXT] = ['low pressure', 'pin/seal missing', 'damaged', 'blocked', 'missing', 'wrong spot', 'other'];
  CHIPS[AED] = ['not showing ready', 'pads expired', 'pediatric pads expired', 'battery expired/low', 'pads missing', 'cabinet alarm not working', 'damaged', 'missing', 'blocked', 'other'];

  var PASS_TEXT = {};
  PASS_TEXT[EXT] = 'PASS means: in its place, easy to reach, pin and seal intact, gauge in the green, no damage or corrosion, tag present.';
  PASS_TEXT[AED] = 'PASS means: status light or screen shows ready, pads sealed and in date (pediatric pads in date, if kept), battery in date, cabinet and alarm OK, rescue kit present.';

  var EXT_TYPES = ['ABC', 'CO2', 'Class K', 'Halotron', 'Water', 'Other'];

  // ---------- state ----------
  function defaults() {
    return { items: [], buildings: [], places: [], checks: [], queue: [], problems: [], settings: { url: '', token: '', name: '' }, lastSync: null, lastError: '', ui: { open: {}, last: '' } };
  }
  function load() {
    try {
      var s = JSON.parse(localStorage.getItem(KEY));
      if (s) return Object.assign(defaults(), s);
    } catch (e) { /* fall through to defaults */ }
    return defaults();
  }
  var S = load();
  function save() { localStorage.setItem(KEY, JSON.stringify(S)); }

  // ---------- helpers ----------
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function todayStr(d) { d = d || new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function timeStr(d) { d = d || new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function monthStr() { return todayStr().slice(0, 7); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function kindOf(it) { return it.kind === AED ? AED : EXT; }
  function byLabel(a, b) { return a.localeCompare(b, undefined, { sensitivity: 'base' }); }
  // Numbers sort as numbers (FE-2 before FE-10).
  function byNum(a, b) { return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }); }
  // Walk order inside a place: floor first (no floor last), then unit number.
  function byWalk(a, b) { return (a.floor ? a.floor : '\uffff').localeCompare(b.floor ? b.floor : '\uffff') || byNum(a.id, b.id); }
  // Saved screen choices (which sections are open, last place checked). Local only, never sent to the Sheet.
  function uiState() { if (!S.ui || !S.ui.open) S.ui = { open: {}, last: S.ui && S.ui.last || '' }; return S.ui; }
  function isOpen(scope, key, dflt) { var o = uiState().open[scope]; return o && key in o ? o[key] : dflt; }
  function setOpen(scope, key, v) { var u = uiState(); u.open[scope] = u.open[scope] || {}; u.open[scope][key] = v; save(); }
  function findItem(id) { return S.items.filter(function (i) { return i.id === id; })[0]; }
  function connected() { return !!(S.settings.url && S.settings.token); }

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === false || v == null) return;
      if (k === 'class') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return el;
  }

  function daysUntil(dateStr) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return null;
    var p = dateStr.split('-');
    var t = new Date(+p[0], +p[1] - 1, +p[2]).getTime();
    var n = new Date(); n = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
    return Math.round((t - n) / 86400000);
  }
  function isPack(it) { return !!it.padExpires && it.padExpires === it.batteryExpires; }
  // Returns warning strings for an AED's pads/battery, or [] if fine.
  function expiryWarnings(it) {
    var out = [];
    if (kindOf(it) !== AED) return out;
    // One cartridge (pad and battery dates match) reads as a single "Pack".
    var pack = isPack(it);
    var dates = pack ? [['Pack', it.padExpires, 'expires']] : [['Pads', it.padExpires, 'expire'], ['Battery', it.batteryExpires, 'expire']];
    dates.push(['Pediatric pads', it.pedPadsExpires, 'expire']);
    dates.forEach(function (p) {
      var d = daysUntil(p[1]);
      if (d === null) return;
      if (d < 0) out.push(p[0] + ' expired ' + p[1] + ' (' + (-d) + ' days ago)');
      else if (d <= WARN_DAYS) out.push(p[0] + ' ' + p[2] + ' ' + (d === 0 ? 'today' : 'in ' + d + ' days') + ' (' + p[1] + ')');
    });
    return out;
  }

  // Extinguisher annual: due one year after the date on the tag. Returns {over, text} when overdue or within 60 days, else null.
  function annualInfo(it) {
    if (kindOf(it) !== EXT || daysUntil(it.lastAnnual) === null) return null;
    var p = it.lastAnnual.split('-'), due = new Date(+p[0] + 1, +p[1] - 1, +p[2]);
    var dueStr = todayStr(due), d = daysUntil(dueStr);
    if (d < 0) return { over: true, text: 'Annual OVERDUE: was due ' + dueStr + ' (' + (-d) + ' days ago)' };
    if (d <= WARN_DAYS) return { over: false, text: 'Annual due soon: due ' + dueStr + (d === 0 ? ' (today)' : ' (in ' + d + ' days)') };
    return null;
  }
  // Every warning for a unit as {over, text}: AED pads/battery, extinguisher annual.
  function unitWarnings(it) {
    var out = [], ex = expiryWarnings(it);
    if (ex.length) out.push({ over: ex.some(function (w) { return /expired/.test(w); }), text: 'Check dates: ' + ex.join('; ') });
    var a = annualInfo(it);
    if (a) out.push(a);
    return out;
  }

  // ---------- done map (this month, latest check wins) ----------
  function doneMap() {
    var m = {}, pre = monthStr();
    S.checks.forEach(function (c) { if ((c.date || '').indexOf(pre) === 0) m[c.id] = c.result; });
    return m;
  }
  function pruneChecks() {
    var pre = monthStr();
    S.checks = S.checks.filter(function (c) { return (c.date || '').indexOf(pre) === 0; });
  }

  // ---------- toast ----------
  var toastTimer;
  function toast(msg) {
    var t = document.getElementById('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 2500);
  }

  // ---------- photos (IndexedDB) ----------
  function idb() {
    return new Promise(function (res, rej) {
      var r = indexedDB.open('smc-photos', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('photos'); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function photoPut(name, blob) {
    return idb().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('photos', 'readwrite');
        tx.objectStore('photos').put(blob, name);
        tx.oncomplete = res; tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  function shrink(file) {
    return createImageBitmap(file).then(function (bmp) {
      var max = 1280, sc = Math.min(1, max / Math.max(bmp.width, bmp.height));
      var c = document.createElement('canvas');
      c.width = Math.round(bmp.width * sc); c.height = Math.round(bmp.height * sc);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      return new Promise(function (res) { c.toBlob(res, 'image/jpeg', 0.8); });
    });
  }

  // ---------- network ----------
  function api(method, payload) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, 20000);
    var opts = { method: method, redirect: 'follow', signal: ctl.signal };
    var url = S.settings.url;
    if (method === 'POST') {
      // text/plain keeps this a "simple" request, so the browser skips the CORS preflight Apps Script can't answer.
      opts.headers = { 'Content-Type': 'text/plain;charset=utf-8' };
      opts.body = JSON.stringify(Object.assign({ token: S.settings.token }, payload));
    } else {
      url += (url.indexOf('?') < 0 ? '?' : '&') + 'action=items&month=' + encodeURIComponent(monthStr()) + '&token=' + encodeURIComponent(S.settings.token);
    }
    return fetch(url, opts).then(function (r) { return r.json(); }).then(function (j) {
      clearTimeout(timer);
      if (!j || j.ok !== true) { var e = new Error((j && j.error) || 'Bad reply'); e.fatal = true; throw e; }
      return j;
    }, function (e) { clearTimeout(timer); throw e; });
  }

  var flushing = false;
  function flush() {
    if (flushing || !connected() || !S.queue.length) return Promise.resolve();
    flushing = true; renderBadge();
    function loop() {
      var batch = S.queue.slice(0, 25);
      if (!batch.length) return Promise.resolve();
      return api('POST', { entries: batch.map(function (q) { return { qid: q.qid, kind: q.kind, row: q.row }; }) }).then(function (j) {
        var done = {};
        (j.results || []).forEach(function (r) {
          done[r.qid] = true;
          if (r.status === 'conflict') {
            var q = batch.filter(function (b) { return b.qid === r.qid; })[0];
            S.problems.push({ qid: r.qid, kind: q.kind, row: q.row, msg: r.message || 'Conflict' });
          }
        });
        S.queue = S.queue.filter(function (q) { return !done[q.qid]; });
        S.lastError = '';
        save();
        if (batch.every(function (b) { return done[b.qid]; })) return loop();
      });
    }
    return loop().catch(function (e) { S.lastError = e.message || 'Offline'; save(); })
      .then(function () { flushing = false; softRender(); });
  }

  function pull() {
    if (!connected()) return Promise.resolve();
    return api('GET').then(function (j) {
      var ids = {};
      var items = (j.items || []).map(function (i) { ids[i.id] = true; return i; });
      S.queue.forEach(function (q) { if (q.kind === 'item' && !ids[q.row.id]) items.push(q.row); });
      S.queue.forEach(function (q) { if (q.kind === 'move') items.forEach(function (i) { if (i.id === q.row.itemId) { i.building = q.row.toPlace; i.location = q.row.toLocation; i.floor = q.row.toFloor || ''; } }); });
      S.items = items;
      var places = (j.places && j.places.length) ? j.places.slice() : (j.buildings || []).map(function (n) { return { name: n, group: 'Buildings' }; });
      var have = {}; places.forEach(function (p) { have[p.name.toLowerCase()] = true; });
      S.queue.forEach(function (q) { if (q.kind === 'place' && !have[q.row.name.toLowerCase()]) places.push(q.row); });
      if (places.length) S.places = places;
      var server = (j.month || []).map(function (m) { return { id: m.id, result: m.result, date: m.date }; });
      S.checks = server.concat(S.checks.filter(function (c) { return S.queue.some(function (q) { return q.kind === 'check' && q.row.itemId === c.id; }); }));
      pruneChecks();
      S.lastSync = new Date().toISOString(); S.lastError = '';
      save(); softRender();
    }).catch(function (e) { S.lastError = e.message || 'Offline'; save(); renderBadge(); });
  }
  function syncAll() { return flush().then(function () { if (!S.queue.length) return pull(); }); }

  // ---------- badge ----------
  function renderBadge() {
    var b = document.getElementById('badge');
    var n = S.queue.length, p = S.problems.length;
    b.className = 'badge';
    if (p) { b.textContent = p + ' stuck'; b.classList.add('stuck'); }
    else if (n) { b.textContent = 'Waiting to send: ' + n; b.classList.add('waiting'); }
    else if (!connected()) b.textContent = 'Not connected';
    else b.textContent = 'All sent';
    b.onclick = function () { navTo('#/settings'); };
  }

  // ---------- views ----------
  var main = document.getElementById('main');
  var titleEl = document.getElementById('title');
  var backEl = document.getElementById('back');
  var homeEl = document.getElementById('home');
  var failDraft = null; // {id, chips:[], photoName, photoBlob, note}

  // ---------- navigation ----------
  // Screens form a tree: Home > Place > Unit (> Move), Home > Add, Home > Settings. Back always goes to the
  // logical parent. The browser history holds at most two of our entries, [Home, current screen]: moving between
  // screens replaces the current entry, so 10 checks never leave 10 entries for the phone's back button to walk through.
  // Phone/browser back from a deep screen is caught in onPop and shown as the parent. Why: Travis 12/18, "hit Back over and over".
  var HOME = '#/';
  var KNOWN = { b: 1, u: 1, add: 1, place: 1, move: 1, settings: 1, done: 1 };
  var curHash = null; // the screen on show
  var goingHome = false; // set while our own Home/Back button steps back to the Home entry
  var scrollMem = {}; // list screens remember where you were
  function enc(s) { return encodeURIComponent(s); }
  function hashParts(hash) { var p = (hash || HOME).replace(/^#\/?/, '').split('/'); return { name: p[0], arg: p[1] ? decodeURIComponent(p[1]) : '' }; }
  function isHome(hash) { return !KNOWN[hashParts(hash).name]; }
  function isList(hash) { var n = hashParts(hash).name; return !n || n === 'b' || !KNOWN[n]; }
  function parentOf(hash) {
    var p = hashParts(hash);
    switch (p.name) {
      case 'b': case 'place': case 'settings': return HOME;
      case 'u': var it = findItem(p.arg); return it ? '#/b/' + enc(it.building) : HOME;
      case 'move': return '#/u/' + enc(p.arg);
      case 'add': return p.arg ? '#/b/' + enc(p.arg) : HOME;
      case 'done': return '#/b/' + enc(p.arg);
      default: return null;
    }
  }
  function stateD() { return history.state && history.state.smc ? history.state.d : 9; }
  // Go to a screen. From Home it adds one history entry; from any other screen it replaces the current one.
  function navTo(hash) {
    if (isHome(hash)) return navHome();
    if (hash === curHash) return;
    if (isHome(curHash || HOME)) history.pushState({ smc: 1, d: 1 }, '', hash);
    else history.replaceState({ smc: 1, d: stateD() }, '', hash);
    route();
  }
  function navHome() {
    if (isHome(curHash || HOME)) { route(); return; }
    if (stateD() === 1) { goingHome = true; history.go(-1); return; } // the entry behind us is Home
    history.replaceState({ smc: 1, d: 0 }, '', HOME);
    route();
  }
  function navUp() { var par = parentOf(curHash); if (par) navTo(par); }
  function rememberScroll() { if (curHash && isList(curHash)) scrollMem[curHash] = window.scrollY; }
  function route(force) {
    var hash = location.hash || HOME;
    if (!force && hash === curHash) return;
    rememberScroll();
    curHash = hash; searchQ = '';
    render();
    main.focus({ preventScroll: true });
    window.scrollTo(0, isList(hash) ? (scrollMem[hash] || 0) : 0);
  }
  // Re-draw the list on screen without losing the scroll spot (filter taps, background sync).
  function rerender() { var y = window.scrollY; render(); window.scrollTo(0, y); }
  function onPop(e) {
    var landed = location.hash || HOME;
    var viaHome = goingHome; goingHome = false;
    // Phone back button from a deep screen lands on our Home entry: show that screen's parent instead of Home.
    if (!viaHome && e && e.state && e.state.smc && e.state.d === 0 && isHome(landed) && curHash && !isHome(curHash)) {
      var par = parentOf(curHash);
      if (par && !isHome(par)) { rememberScroll(); history.pushState({ smc: 1, d: 1 }, '', par); route(); return; }
    }
    route();
  }

  function setHead(title, parent) {
    titleEl.textContent = title; document.title = title + ' - Extinguisher Check';
    backEl.hidden = !parent; backEl.onclick = navUp;
    homeEl.hidden = !parent; homeEl.onclick = navHome;
  }

  // All places as {name, group}. Older saved data (a plain buildings list) and units whose place is missing from the list count as Buildings.
  function placeList() {
    var seen = {}, out = [];
    function add(name, group) { if (name && !seen[name.toLowerCase()]) { seen[name.toLowerCase()] = true; out.push({ name: name, group: group || 'Buildings' }); } }
    S.places.forEach(function (p) { add(p.name, p.group); });
    S.buildings.forEach(function (b) { add(b, 'Buildings'); });
    S.items.forEach(function (i) { add(i.building, 'Buildings'); });
    return out.sort(function (a, b) { return byLabel(a.name, b.name); });
  }
  function buildingNames() { return placeList().map(function (p) { return p.name; }); }
  function groupNames(list) {
    var set = {};
    list.forEach(function (p) { set[p.group] = true; });
    return GROUPS.filter(function (g) { return set[g]; }).concat(Object.keys(set).filter(function (g) { return GROUPS.indexOf(g) < 0; }).sort(byLabel));
  }
  function groupOf(name) {
    var p = placeList().filter(function (x) { return x.name === name; })[0];
    return p ? p.group : 'Buildings';
  }
  // Storage holds spares: they are not part of the monthly walk, so no done count or progress bar.
  function isStorage(name) { return groupOf(name) === 'Storage'; }
  function itemsIn(b) { return S.items.filter(function (i) { return i.building === b; }); }

  // Search: one query shared by the home and place screens, cleared on every navigation. Every word must match somewhere on the unit.
  var searchQ = '';
  function matchUnit(it, q) {
    var hay = [it.id, it.location, it.type, it.size, it.model, it.building, it.floor ? 'floor ' + it.floor : ''].join(' ').toLowerCase();
    return q.toLowerCase().split(/\s+/).filter(Boolean).every(function (w) { return hay.indexOf(w) >= 0; });
  }
  function searchBox(label, onChange) {
    var inp = h('input', { id: 'search', type: 'text', inputmode: 'search', autocomplete: 'off', autocapitalize: 'off', 'aria-label': label, placeholder: label, value: searchQ });
    var clr = h('button', { id: 'search-clear', class: 'search-clear', type: 'button', 'aria-label': 'Clear search', onclick: function () { inp.value = ''; searchQ = ''; sync(); onChange(); inp.focus(); } }, '\u2715');
    function sync() { clr.hidden = !inp.value; }
    inp.addEventListener('input', function () { searchQ = inp.value.trim(); sync(); onChange(); });
    sync();
    return h('div', { class: 'searchbar', role: 'search' }, inp, clr);
  }
  function unitRow(it, dm, stor, showPlace, hideFloor) {
    var r = dm[it.id], warns = unitWarnings(it);
    var sub = [showPlace ? it.building : '', it.floor && !hideFloor ? 'Floor ' + it.floor : '', it.location, kindOf(it) === AED ? (it.model || 'AED') : [it.type, it.size].filter(Boolean).join(' ')].filter(Boolean).join(' - ');
    var ucol = h('span', { class: 'ucol' }, h('strong', { class: 'uid' }, it.id), sub ? h('span', { class: 'usub' }, sub) : null);
    warns.forEach(function (w) { ucol.appendChild(h('small', { class: 'uwarn' + (w.over ? ' over' : '') }, '⚠︎ ' + w.text)); });
    return h('button', { class: 'btn', type: 'button', onclick: function () { navTo('#/u/' + enc(it.id)); } },
      ucol,
      (stor && !r) ? null : h('span', { class: 'status ' + (r === 'PASS' ? 'pass' : r === 'FAIL' ? 'fail' : '') }, r === 'PASS' ? 'PASS' : r === 'FAIL' ? 'FAIL' : 'not done'));
  }
  function noMatch() { return h('div', { class: 'empty', role: 'status' }, h('strong', null, 'No units match'), h('span', null, 'Try fewer letters, or clear the search.')); }

  // A section you can fold shut: one big button (chevron, name, tail text) over a body. open state is saved by onToggle.
  function section(name, tail, open, body, onToggle) {
    var chev = h('span', { class: 'chev2', 'aria-hidden': 'true' });
    var btn = h('button', { class: 'sec-btn', type: 'button' }, chev, h('span', { class: 'sec-name' }, h('strong', null, name), tail));
    function paint() { chev.textContent = open ? '▾' : '▸'; btn.setAttribute('aria-expanded', open ? 'true' : 'false'); body.hidden = !open; }
    btn.addEventListener('click', function () { open = !open; paint(); onToggle(open); });
    paint();
    return h('div', { class: 'sec' }, h('h2', { class: 'sec-h' }, btn), body);
  }

  // Home: one compact line per place (name, count, thin progress bar).
  function placeCard(p, dm) {
    var b = p.name, its = itemsIn(b);
    var go = function () { navTo('#/b/' + enc(b)); };
    var chev = h('span', { class: 'chev', 'aria-hidden': 'true' }, '›');
    if (p.group === 'Storage') {
      return h('button', { class: 'bcard compact', type: 'button', onclick: go },
        h('span', { class: 'brow' }, h('span', { class: 'bname' }, b), h('span', { class: 'count' }, its.length + (its.length === 1 ? ' unit' : ' units') + ' stored'), chev));
    }
    var done = its.filter(function (i) { return dm[i.id]; }).length;
    var pct = its.length ? Math.round(100 * done / its.length) : 0, all = its.length && done === its.length;
    return h('button', { class: 'bcard compact', type: 'button', onclick: go },
      h('span', { class: 'brow' }, h('span', { class: 'bname' }, b), all ? h('span', { class: 'tag ok' }, '✓ All done') : h('span', { class: 'count' }, done + ' of ' + its.length + ' done'), chev),
      h('span', { class: 'bar', 'aria-hidden': 'true' }, h('span', { style: 'width:' + pct + '%' })));
  }

  function viewHome() {
    setHead('Pick a place', null);
    var dm = doneMap(), root = h('div');
    if (!connected()) root.appendChild(h('div', { class: 'note' }, 'Sync is not set up yet. You can still check and add units; they wait on this phone. Set it up in Settings.'));
    var list = placeList();
    var body = h('div'), results = h('div', { 'aria-live': 'polite' });
    function fill() {
      var q = searchQ;
      body.hidden = !!q; results.replaceChildren();
      if (!q) return;
      var hits = S.items.filter(function (i) { return matchUnit(i, q); }).sort(function (a, c) { return byLabel(a.building, c.building) || byNum(a.id, c.id); });
      if (!hits.length) results.appendChild(noMatch());
      else { results.appendChild(h('div', { class: 'count big-count' }, hits.length + (hits.length === 1 ? ' unit' : ' units') + ' found')); hits.forEach(function (i) { results.appendChild(unitRow(i, dm, isStorage(i.building), true)); }); }
    }
    root.appendChild(searchBox('Search units (number, location, type)', fill));
    root.appendChild(results);
    root.appendChild(body);
    var top = root; root = body; // the rest of the screen hides while a search is showing
    // One tap back to the place you were walking.
    var last = uiState().last, lastPlace = last && list.filter(function (p) { return p.name === last && p.group !== 'Storage'; })[0];
    if (lastPlace) {
      var lits = itemsIn(last), lleft = lits.length - lits.filter(function (i) { return dm[i.id]; }).length;
      if (lleft > 0) root.appendChild(h('button', { class: 'btn primary', type: 'button', style: 'margin:0 0 6px', onclick: function () { navTo('#/b/' + enc(last)); } }, 'Continue in ' + last + ' (' + lleft + ' left)'));
    }
    if (!list.length) root.appendChild(h('div', { class: 'empty' }, h('strong', null, 'No places yet'), h('span', null, 'Open Settings, then tap Sync now to load your places from the Sheet.')));
    groupNames(list).forEach(function (g) {
      var inG = list.filter(function (p) { return p.group === g; }), gb = h('div'), tot = 0, dn = 0, units = 0;
      inG.forEach(function (p) {
        var its = itemsIn(p.name); units += its.length;
        if (g !== 'Storage') { tot += its.length; dn += its.filter(function (i) { return dm[i.id]; }).length; }
        gb.appendChild(placeCard(p, dm));
      });
      var tail = g === 'Storage' ? ' - ' + units + (units === 1 ? ' unit' : ' units') : (tot ? ' - ' + dn + ' of ' + tot + ' done' : ' - no units yet');
      root.appendChild(section(g, tail, isOpen('home', g, true), gb, function (v) { setOpen('home', g, v); }));
    });
    root.appendChild(h('button', { class: 'btn primary', type: 'button', onclick: function () { navTo('#/add'); } }, 'Add extinguisher or AED'));
    root.appendChild(h('button', { class: 'btn', type: 'button', style: 'justify-content:center', onclick: function () { navTo('#/place'); } }, 'Add a place'));
    root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { navTo('#/settings'); } }, 'Settings'));
    fill();
    main.replaceChildren(top);
  }

  // Place screen: filter (All / Not done / Fails), floors you can fold, finished units tucked into one group at the bottom.
  var viewFilter = {}; // place name -> 'all' | 'notdone' | 'fails'; kept while the app stays open
  var FILTERS = [['all', 'All'], ['notdone', 'Not done'], ['fails', 'Fails']];
  function filterFor(b, left) {
    var f = viewFilter[b];
    if (!f || (f === 'notdone' && !left)) f = left ? 'notdone' : 'all';
    return f;
  }
  function viewBuilding(b) {
    setHead(b, HOME);
    var dm = doneMap(), its = itemsIn(b).sort(byWalk);
    var done = its.filter(function (i) { return dm[i.id]; }).length, left = its.length - done;
    var fails = its.filter(function (i) { return dm[i.id] === 'FAIL'; }).length;
    var root = h('div');
    var stor = isStorage(b);
    if (stor) root.appendChild(h('div', { class: 'count big-count' }, its.length + (its.length === 1 ? ' unit' : ' units') + ' stored. Checking these is optional.'));
    else {
      root.appendChild(h('div', { class: 'count big-count', 'aria-live': 'polite' }, done + ' of ' + its.length + ' done'));
      root.appendChild(h('div', { class: 'bar', 'aria-hidden': 'true' }, h('span', { style: 'width:' + (its.length ? Math.round(100 * done / its.length) : 0) + '%' })));
    }
    if (!its.length) root.appendChild(h('div', { class: 'empty' }, h('strong', null, 'Nothing here yet'), h('span', null, stor ? 'Move a unit here from its own screen, or tap Add at the bottom.' : 'Tap Add at the bottom to enter the first extinguisher or AED.')));
    var list = h('div', { 'aria-live': 'polite' }), fbar = null, fbtns = [];
    function paintFilters() {
      var cur = filterFor(b, left), n = { all: its.length, notdone: left, fails: fails };
      fbtns.forEach(function (bt) { var on = bt.dataset.f === cur; bt.setAttribute('aria-pressed', on ? 'true' : 'false'); bt.replaceChildren((on ? '✓ ' : '') + bt.dataset.l + ' ', h('small', { class: 'seg-n' }, n[bt.dataset.f])); });
    }
    function row(it, hideFloor) { return unitRow(it, dm, stor, false, hideFloor); }
    function fill() {
      list.replaceChildren();
      var q = searchQ, f = stor ? 'all' : filterFor(b, left);
      if (fbar) fbar.hidden = !!q; // a search looks through the whole place, so the filter steps aside
      var shown = its;
      if (q) shown = its.filter(function (i) { return matchUnit(i, q); });
      else if (f === 'notdone') shown = its.filter(function (i) { return !dm[i.id]; });
      else if (f === 'fails') shown = its.filter(function (i) { return dm[i.id] === 'FAIL'; });
      if (its.length && !shown.length) {
        list.appendChild(q ? noMatch() : h('div', { class: 'empty', role: 'status' }, h('strong', null, f === 'fails' ? 'No fails this month' : 'Nothing left to check here'), h('span', null, 'Tap All to see every unit.')));
      }
      var anyFloor = its.some(function (i) { return i.floor; });
      if (!anyFloor || (f === 'fails' && !q)) shown.forEach(function (it) { list.appendChild(row(it)); });
      else {
        var keys = [], by = {};
        shown.forEach(function (i) { var k = i.floor || ''; if (!by[k]) { by[k] = []; keys.push(k); } by[k].push(i); });
        keys.forEach(function (k) {
          var all = its.filter(function (i) { return (i.floor || '') === k; }), dn = all.filter(function (i) { return dm[i.id]; }).length;
          var fb = h('div'); by[k].forEach(function (it) { fb.appendChild(row(it, true)); }); // the floor heading says the floor
          list.appendChild(section(k ? 'Floor ' + k : 'No floor set', stor ? ' - ' + all.length + (all.length === 1 ? ' unit' : ' units') : ' - ' + dn + ' of ' + all.length + ' done', q ? true : isOpen(b, 'f:' + k, stor || all.length - dn > 0), fb, function (v) { if (!q) setOpen(b, 'f:' + k, v); }));
        });
      }
      if (!q && !stor && f === 'notdone' && done) {
        var db = h('div'); its.filter(function (i) { return dm[i.id]; }).forEach(function (it) { db.appendChild(row(it)); });
        list.appendChild(section('Done this month', ' (' + done + ')', isOpen(b, 'done', false), db, function (v) { setOpen(b, 'done', v); }));
      }
    }
    if (its.length) root.appendChild(searchBox('Search this place', fill));
    if (its.length && !stor) {
      fbar = h('div', { class: 'floors seg', role: 'group', 'aria-label': 'Show which units' });
      FILTERS.forEach(function (f) {
        var bt = h('button', { class: 'floor-btn', type: 'button', 'data-f': f[0], 'data-l': f[1], onclick: function () {
          viewFilter[b] = f[0]; paintFilters(); fill();
        } });
        fbtns.push(bt); fbar.appendChild(bt);
      });
      root.appendChild(fbar); paintFilters();
    }
    root.appendChild(list);
    fill();
    root.appendChild(h('button', { class: 'btn primary', type: 'button', onclick: function () { navTo('#/add/' + enc(b)); } }, 'Add to ' + b));
    main.replaceChildren(root);
  }

  // The next unit still to check in the same place: same floor first, then the following floors, by number. Never the unit passed in.
  function nextToCheck(cur) {
    var dm = doneMap(), O = itemsIn(cur.building).sort(byWalk), n = O.length, i = O.findIndex(function (u) { return u.id === cur.id; });
    function scan(sameFloor) {
      for (var k = 1; k < n; k++) {
        var u = O[(i + k) % n];
        if (!dm[u.id] && (!sameFloor || (u.floor || '') === (cur.floor || ''))) return u;
      }
      return null;
    }
    return scan(true) || scan(false);
  }
  function prevUnit(cur) {
    var O = itemsIn(cur.building).sort(byWalk), i = O.findIndex(function (u) { return u.id === cur.id; });
    return i > 0 ? O[i - 1] : null;
  }
  // After PASS/FAIL is saved: show the next unit to check, or the "All done" screen. Stored spares just go back to their list.
  function afterCheck(it, result) {
    uiState().last = it.building; save();
    toast(it.id + ' ' + result + ' saved');
    if (isStorage(it.building)) { navTo('#/b/' + enc(it.building)); return; }
    var nx = nextToCheck(it);
    navTo(nx ? '#/u/' + enc(nx.id) : '#/done/' + enc(it.building));
  }

  function viewDone(b) {
    var its = itemsIn(b), dm = doneMap();
    var left = its.filter(function (i) { return !dm[i.id]; }).length;
    if (left && !isStorage(b)) { navTo('#/b/' + enc(b)); return; } // still units to check: back to the list
    setHead('All done', HOME);
    var failed = its.filter(function (i) { return dm[i.id] === 'FAIL'; });
    var root = h('div');
    root.appendChild(h('div', { class: 'card', role: 'status' },
      h('h2', null, '✓ All done in ' + b),
      h('div', null, its.length + ' of ' + its.length + ' checked this month.'),
      h('div', null, failed.length ? failed.length + ' failed: ' + failed.map(function (i) { return i.id; }).join(', ') : 'No fails.')));
    root.appendChild(h('button', { class: 'btn primary', type: 'button', onclick: navHome }, 'Back to places'));
    root.appendChild(h('button', { class: 'btn', type: 'button', style: 'justify-content:center', onclick: function () { navTo('#/b/' + enc(b)); } }, 'Stay here'));
    main.replaceChildren(root);
  }

  function enqueue(kind, row) {
    S.queue.push({ qid: uid(), kind: kind, row: row });
    save(); renderBadge(); flush();
  }

  function recordCheck(it, result, reason, photoName, note) {
    var now = new Date(), d = todayStr(now), t = timeStr(now);
    var row = { date: d, time: t, itemId: it.id, building: it.building, location: it.location, result: result,
      failReason: reason || '', photoName: photoName || '', checkedBy: S.settings.name || '', note: note || '', kind: kindOf(it) };
    S.checks.push({ id: it.id, result: result, date: d });
    enqueue('check', row);
  }

  function viewUnit(id) {
    var it = findItem(id);
    if (!it) { navTo(HOME); return; }
    var kind = kindOf(it);
    setHead(it.id, parentOf('#/u/' + enc(it.id)));
    if (!failDraft || failDraft.id !== id) failDraft = null;
    var root = h('div'), dm = doneMap();
    var detail = kind === AED
      ? [it.model && ('Model: ' + it.model)].concat(isPack(it) ? ['Pack expires ' + it.padExpires] : [it.padExpires && ('Pads expire: ' + it.padExpires), it.batteryExpires && ('Battery expires: ' + it.batteryExpires)], [it.pedPadsExpires && ('Pediatric pads expire: ' + it.pedPadsExpires)])
      : [[it.type, it.size].filter(Boolean).join(' '), it.lastAnnual && ('Last annual: ' + it.lastAnnual)];
    var card = h('div', { class: 'card' }, h('h2', null, it.location || '(no location)'), h('div', { class: 'muted' }, it.building));
    detail.filter(Boolean).forEach(function (d) { card.appendChild(h('div', null, d)); });
    if (it.floor) card.insertBefore(h('div', null, 'Floor ' + it.floor), card.children[2] || null);
    if (dm[it.id]) card.appendChild(h('div', { class: 'muted' }, 'This month: ' + dm[it.id]));
    var stor = isStorage(it.building), nextU = stor ? null : nextToCheck(it), prevU = stor ? null : prevUnit(it);
    if (!stor) {
      var leftN = itemsIn(it.building).filter(function (u) { return !dm[u.id]; }).length;
      card.appendChild(h('div', { class: 'muted' }, leftN + (leftN === 1 ? ' unit' : ' units') + ' left to check in ' + it.building));
    }
    root.appendChild(card);
    expiryWarnings(it).forEach(function (w) { root.appendChild(h('div', { class: 'note', role: 'alert' }, '\u26A0\uFE0E Warning: ' + w)); });
    var an = annualInfo(it);
    if (an) root.appendChild(h('div', { class: 'note', role: 'alert' }, '\u26A0\uFE0E Warning: ' + an.text));
    root.appendChild(h('p', { class: 'muted' }, PASS_TEXT[kind]));

    if (!failDraft) {
      var noteIn = h('input', { id: 'note', type: 'text', autocomplete: 'off' });
      root.appendChild(h('label', { for: 'note' }, 'Note (optional)'));
      root.appendChild(noteIn);
      root.appendChild(h('div', { class: 'big-row' },
        h('button', { class: 'big pass', type: 'button', onclick: function () {
          recordCheck(it, 'PASS', '', '', noteIn.value.trim());
          afterCheck(it, 'PASS');
        } }, '✓ PASS'),
        h('button', { class: 'big fail', type: 'button', onclick: function () {
          failDraft = { id: id, chips: [], photoName: '', photoBlob: null, note: noteIn.value.trim() }; viewUnit(id);
        } }, '✕ FAIL')));
      if (prevU || nextU) {
        // Walk buttons: Prev goes back one unit, Skip jumps to the next unit that still needs a check, without saving this one.
        var walk = h('div', { class: 'nav-row' });
        walk.appendChild(prevU ? h('button', { class: 'btn', type: 'button', onclick: function () { navTo('#/u/' + enc(prevU.id)); } }, h('span', null, '‹ Prev', h('small', null, prevU.id))) : h('span'));
        walk.appendChild(nextU ? h('button', { class: 'btn', type: 'button', onclick: function () { navTo('#/u/' + enc(nextU.id)); } }, h('span', null, 'Skip ›', h('small', null, nextU.id))) : h('span'));
        root.appendChild(walk);
      }
      root.appendChild(h('button', { class: 'btn', type: 'button', style: 'justify-content:center;margin-top:6px', onclick: function () { navTo('#/move/' + enc(id)); } }, 'Move'));
    } else {
      root.appendChild(h('h2', null, 'Why did it fail?'));
      var chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Fail reasons' });
      CHIPS[kind].forEach(function (c) {
        var on = failDraft.chips.indexOf(c) >= 0;
        chips.appendChild(h('button', { class: 'chip', type: 'button', 'aria-pressed': on ? 'true' : 'false', onclick: function () {
          var i = failDraft.chips.indexOf(c);
          if (i >= 0) failDraft.chips.splice(i, 1); else failDraft.chips.push(c);
          viewUnit(id);
        } }, c));
      });
      root.appendChild(chips);
      var photoIn = h('input', { id: 'photo', type: 'file', accept: 'image/*', capture: 'environment' });
      photoIn.addEventListener('change', function () {
        var f = photoIn.files && photoIn.files[0]; if (!f) return;
        shrink(f).then(function (blob) {
          var n = new Date();
          failDraft.photoName = it.id + '_' + todayStr(n) + '_' + timeStr(n).replace(/:/g, '') + '.jpg';
          failDraft.photoBlob = blob; viewUnit(id);
        }).catch(function () { toast('Could not read that photo'); });
      });
      root.appendChild(h('label', { for: 'photo' }, 'Photo (optional, stays on this phone)'));
      root.appendChild(photoIn);
      if (failDraft.photoBlob) {
        var url = URL.createObjectURL(failDraft.photoBlob);
        root.appendChild(h('img', { class: 'thumb', src: url, alt: 'Photo of ' + it.id + ' for the fail report' }));
        root.appendChild(h('div', { class: 'muted' }, 'Saved as ' + failDraft.photoName));
      }
      var noteIn2 = h('input', { id: 'note2', type: 'text', value: failDraft.note, autocomplete: 'off' });
      root.appendChild(h('label', { for: 'note2' }, 'Note (optional)'));
      root.appendChild(noteIn2);
      root.appendChild(h('button', { class: 'btn primary', type: 'button', style: 'margin-top:14px;min-height:64px', onclick: function () {
        if (!failDraft.chips.length) { toast('Tap at least one reason'); return; }
        var d = failDraft, go = function () {
          recordCheck(it, 'FAIL', d.chips.join('; '), d.photoName, noteIn2.value.trim());
          failDraft = null;
          afterCheck(it, 'FAIL');
        };
        if (d.photoBlob) photoPut(d.photoName, d.photoBlob).then(go, function () { d.photoName = ''; toast('Photo not saved, check saved without it'); go(); });
        else go();
      } }, 'Save FAIL'));
      root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { failDraft = null; viewUnit(id); } }, 'Cancel'));
    }
    main.replaceChildren(root);
  }

  // Floor: three big buttons (1, 2, 3), optional. Tap the chosen one again to clear it. The word "Floor" and a check mark show the choice, not color alone.
  var FLOORS = ['1', '2', '3'];
  function floorPicker(selected, onChange) {
    var cur = selected || '', btns = [];
    var wrap = h('div', { class: 'floors', role: 'group', 'aria-label': 'Floor (optional)' });
    function paint() { btns.forEach(function (b) { var on = b.dataset.f === cur; b.setAttribute('aria-pressed', on ? 'true' : 'false'); b.textContent = (on ? '\u2713 ' : '') + 'Floor ' + b.dataset.f; }); }
    FLOORS.forEach(function (f) {
      var b = h('button', { class: 'floor-btn', type: 'button', 'data-f': f, onclick: function () { cur = (cur === f) ? '' : f; paint(); if (onChange) onChange(cur); } });
      btns.push(b); wrap.appendChild(b);
    });
    paint();
    return { el: h('div', null, h('div', { class: 'lbl' }, 'Floor (optional, tap again to clear)'), wrap), get: function () { return cur; } };
  }

  function placePicker(id, selected) {
    var sel = h('select', { id: id }), list = placeList();
    groupNames(list).forEach(function (g) {
      var og = h('optgroup', { label: g });
      list.filter(function (p) { return p.group === g; }).forEach(function (p) { og.appendChild(h('option', { value: p.name }, p.name)); });
      sel.appendChild(og);
    });
    if (selected) sel.value = selected;
    return sel;
  }

  function viewMove(id) {
    var it = findItem(id);
    if (!it) { navTo(HOME); return; }
    setHead('Move ' + it.id, '#/u/' + enc(it.id));
    var root = h('div'), msg = h('div', { id: 'movemsg', 'aria-live': 'polite' });
    root.appendChild(h('div', { class: 'card' }, h('h2', null, 'Now: ' + (it.location || '(no location)')), h('div', { class: 'muted' }, [it.building, it.floor ? 'Floor ' + it.floor : ''].filter(Boolean).join(' - '))));
    var sel = placePicker('mplace', it.building), loc = h('input', { id: 'mloc', type: 'text', autocomplete: 'off' });
    root.appendChild(h('label', { for: 'mplace' }, 'Move to (place)')); root.appendChild(sel);
    var fl = floorPicker(it.floor); root.appendChild(fl.el);
    root.appendChild(h('label', { for: 'mloc' }, 'New location (like "Shelf 2" or "Hall by room 12")')); root.appendChild(loc);
    root.appendChild(msg);
    root.appendChild(h('button', { class: 'btn primary', type: 'button', style: 'margin-top:14px', onclick: function () {
      var to = sel.value, where = loc.value.trim().replace(/\s+/g, ' ');
      if (!to) { msg.textContent = 'Pick a place first.'; return; }
      if (!where) { msg.textContent = 'Type where it will be.'; loc.focus(); return; }
      if (to === it.building && where.toLowerCase() === (it.location || '').toLowerCase() && fl.get() === (it.floor || '')) { msg.textContent = 'It is already there.'; return; }
      var now = new Date();
      enqueue('move', { date: todayStr(now), time: timeStr(now), itemId: it.id, toPlace: to, toLocation: where, toFloor: fl.get(), movedBy: S.settings.name || '' });
      it.building = to; it.location = where; it.floor = fl.get();
      toast(it.id + ' moved to ' + to);
      navTo('#/b/' + enc(to));
    } }, 'Save move'));
    root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { navTo('#/u/' + enc(it.id)); } }, 'Cancel'));
    main.replaceChildren(root);
  }

  function nextId(prefix) {
    var max = 0;
    S.items.concat(S.queue.filter(function (q) { return q.kind === 'item'; }).map(function (q) { return q.row; })).forEach(function (i) {
      var m = new RegExp('^' + prefix + '-(\\d+)$').exec(i.id || '');
      if (m) max = Math.max(max, +m[1]);
    });
    return prefix + '-' + pad(max + 1);
  }

  // Where a unit number is already used ("Healing House, Hall"), or '' if free. Checks the list and the waiting queue.
  function idTaken(id) {
    var all = S.items.concat(S.queue.filter(function (q) { return q.kind === 'item'; }).map(function (q) { return q.row; }));
    var hit = all.filter(function (i) { return String(i.id).trim().toUpperCase() === id; })[0];
    return hit ? [hit.building, hit.location].filter(Boolean).join(', ') : '';
  }

  // On/off button with a check mark and words (not color alone). Used for the AED pack and pediatric pad choices.
  function toggleBtn(text, on, onChange) {
    var b = h('button', { class: 'floor-btn toggle-btn', type: 'button', 'aria-pressed': on ? 'true' : 'false' });
    function paint() { b.textContent = (on ? '\u2713 ' : '') + text + (on ? ': yes' : ': no'); b.setAttribute('aria-pressed', on ? 'true' : 'false'); }
    b.addEventListener('click', function () { on = !on; paint(); onChange(on); });
    paint();
    return b;
  }
  function dateField(id, label) {
    var inp = h('input', { id: id, type: 'date' });
    return { input: inp, el: h('div', null, h('label', { for: id }, label), inp) };
  }

  // What the Add screen remembers between units: place, floor, kind, type/size/model (the same row of units is usually added in one go), and the location while you switch kinds.
  var addDraft = { kind: EXT, pack: true, ped: false, type: 'ABC', size: '', model: '', loc: '' };
  function viewAddPlace() {
    setHead('Add a place', HOME);
    var root = h('div'), msg = h('div', { id: 'placemsg', 'aria-live': 'polite' });
    var nameIn = h('input', { id: 'pname', type: 'text', autocomplete: 'off' });
    var gSel = h('select', { id: 'pgroup' });
    GROUPS.slice().sort(byLabel).forEach(function (g) { gSel.appendChild(h('option', { value: g }, g)); });
    root.appendChild(h('label', { for: 'pname' }, 'Name of the place')); root.appendChild(nameIn);
    root.appendChild(h('label', { for: 'pgroup' }, 'Group')); root.appendChild(gSel);
    root.appendChild(msg);
    root.appendChild(h('button', { class: 'btn primary', type: 'button', style: 'margin-top:14px', onclick: function () {
      var name = nameIn.value.trim().replace(/\s+/g, ' ');
      if (!name) { msg.textContent = 'Type the name of the place.'; nameIn.focus(); return; }
      var clash = placeList().filter(function (p) { return p.name.toLowerCase() === name.toLowerCase(); })[0];
      if (clash) { msg.textContent = clash.name + ' is already on the list (' + clash.group + ').'; nameIn.focus(); return; }
      var row = { name: name, group: gSel.value };
      S.places.push(row); enqueue('place', row);
      toast('Saved ' + name);
      navTo(HOME);
    } }, 'Save place'));
    root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { navTo(HOME); } }, 'Cancel'));
    main.replaceChildren(root);
  }
  function viewAdd(preBuilding) {
    setHead('Add a unit', HOME);
    if (preBuilding) addDraft.building = preBuilding;
    var root = h('div'), msg = h('div', { id: 'addmsg', 'aria-live': 'polite' });
    var kind = addDraft.kind;
    var kSel = h('select', { id: 'kind' }, h('option', { value: EXT }, 'Extinguisher'), h('option', { value: AED }, 'AED'));
    kSel.value = kind;
    kSel.addEventListener('change', function () { addDraft.kind = kSel.value; viewAdd(); });
    var bSel = placePicker('bld', addDraft.building);
    bSel.addEventListener('change', function () { addDraft.building = bSel.value; });
    var idIn = h('input', { id: 'unitid', type: 'text', value: nextId(kind === AED ? 'AED' : 'FE'), autocomplete: 'off', autocapitalize: 'characters' });
    var loc = h('input', { id: 'loc', type: 'text', value: addDraft.loc, autocomplete: 'off' });
    loc.addEventListener('input', function () { addDraft.loc = loc.value; });
    root.appendChild(h('label', { for: 'kind' }, 'What is it?')); root.appendChild(kSel);
    root.appendChild(h('label', { for: 'bld' }, 'Place')); root.appendChild(bSel);
    var fl = floorPicker(addDraft.floor, function (v) { addDraft.floor = v; }); root.appendChild(fl.el);
    root.appendChild(h('label', { for: 'unitid' }, 'Unit number (change it to match the number painted on the unit)')); root.appendChild(idIn);
    root.appendChild(h('label', { for: 'loc' }, 'Location (like "Hall by room 12")')); root.appendChild(loc);
    var typeSel, sizeIn, modelIn, padIn, batIn, annIn, packIn, pedIn;
    if (kind === EXT) {
      typeSel = h('select', { id: 'typ' }); EXT_TYPES.forEach(function (t) { typeSel.appendChild(h('option', { value: t }, t)); });
      typeSel.value = addDraft.type;
      sizeIn = h('input', { id: 'siz', type: 'text', value: addDraft.size, placeholder: '5 lb', autocomplete: 'off' });
      root.appendChild(h('label', { for: 'typ' }, 'Type')); root.appendChild(typeSel);
      root.appendChild(h('label', { for: 'siz' }, 'Size (like 5 lb)')); root.appendChild(sizeIn);
      annIn = h('input', { id: 'ann', type: 'date' });
      root.appendChild(h('label', { for: 'ann' }, 'Last annual (from the tag, optional)')); root.appendChild(annIn);
    } else {
      modelIn = h('input', { id: 'mdl', type: 'text', value: addDraft.model, autocomplete: 'off' });
      root.appendChild(h('label', { for: 'mdl' }, 'Model')); root.appendChild(modelIn);
      var packF = dateField('pack', 'Pad/battery pack expires'), padF = dateField('pad', 'Pad expiration date'), batF = dateField('bat', 'Battery expiration date'), pedF = dateField('ped', 'Pediatric pads expire');
      padIn = padF.input; batIn = batF.input; packIn = packF.input; pedIn = pedF.input;
      function showDates() { packF.el.hidden = !addDraft.pack; padF.el.hidden = batF.el.hidden = addDraft.pack; pedF.el.hidden = !addDraft.ped; }
      root.appendChild(h('div', { style: 'margin-top:16px' }, toggleBtn('Pads and battery are one pack', addDraft.pack, function (v) { addDraft.pack = v; showDates(); })));
      root.appendChild(packF.el); root.appendChild(padF.el); root.appendChild(batF.el);
      root.appendChild(h('div', { style: 'margin-top:16px' }, toggleBtn('Has pediatric pads', addDraft.ped, function (v) { addDraft.ped = v; showDates(); })));
      root.appendChild(pedF.el);
      showDates();
    }
    root.appendChild(msg);
    function addSave(finish) {
      if (!bSel.value) { msg.textContent = 'Pick a place first. Open Settings and tap Sync now if the list is empty.'; return; }
      var newId = idIn.value.trim().toUpperCase();
      if (!newId) { msg.textContent = 'Type the unit number.'; idIn.focus(); return; }
      var used = idTaken(newId);
      if (used) { msg.textContent = newId + ' is already used (' + used + '). Pick a different number.'; idIn.focus(); return; }
      if (!loc.value.trim()) { msg.textContent = 'Type where it is.'; loc.focus(); return; }
      var row = { id: newId, building: bSel.value, floor: fl.get(), location: loc.value.trim(), kind: kind, added: todayStr(),
        type: kind === AED ? 'AED' : typeSel.value, size: kind === AED ? '' : sizeIn.value.trim(),
        model: kind === AED ? modelIn.value.trim() : '', lastAnnual: kind === AED ? '' : annIn.value, padExpires: kind === AED ? (addDraft.pack ? packIn.value : padIn.value) : '', batteryExpires: kind === AED ? (addDraft.pack ? packIn.value : batIn.value) : '',
        pedPadsExpires: kind === AED && addDraft.ped ? pedIn.value : '' };
      S.items.push(row); enqueue('item', row);
      addDraft.building = row.building; addDraft.floor = row.floor; addDraft.loc = '';
      if (kind === EXT) { addDraft.type = row.type; addDraft.size = row.size; } else addDraft.model = row.model;
      if (finish) { toast('Saved ' + row.id); navTo('#/b/' + enc(row.building)); return; }
      toast('Saved ' + row.id + '. Add the next one.');
      viewAdd();
      var nextIn = document.getElementById('unitid'); window.scrollTo(0, 0); nextIn.focus(); nextIn.select();
    }
    root.appendChild(h('button', { class: 'btn primary', type: 'button', style: 'margin-top:14px', onclick: function () { addSave(false); } }, 'Save and add another'));
    root.appendChild(h('button', { class: 'btn', type: 'button', style: 'justify-content:center', onclick: function () { addSave(true); } }, 'Save and finish'));
    root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { navTo(bSel.value ? '#/b/' + enc(bSel.value) : HOME); } }, 'Done adding'));
    main.replaceChildren(root);
  }

  function viewSettings() {
    setHead('Settings', HOME);
    var root = h('div');
    var url = h('input', { id: 's-url', type: 'url', value: S.settings.url, autocomplete: 'off', autocapitalize: 'off' });
    var tok = h('input', { id: 's-tok', type: 'text', value: S.settings.token, autocomplete: 'off', autocapitalize: 'off' });
    var nm = h('input', { id: 's-name', type: 'text', value: S.settings.name, autocomplete: 'name' });
    var status = h('div', { class: 'muted', 'aria-live': 'polite' },
      (S.lastSync ? 'Last sync: ' + new Date(S.lastSync).toLocaleString() : 'Never synced') + (S.lastError ? '. Last problem: ' + S.lastError : ''));
    root.appendChild(h('label', { for: 's-url' }, 'Sync address (Web app URL)')); root.appendChild(url);
    root.appendChild(h('label', { for: 's-tok' }, 'Passcode')); root.appendChild(tok);
    root.appendChild(h('label', { for: 's-name' }, 'Checked by (your name)')); root.appendChild(nm);
    root.appendChild(h('button', { class: 'btn primary', type: 'button', style: 'margin-top:14px', onclick: function () {
      S.settings = { url: url.value.trim(), token: tok.value.trim(), name: nm.value.trim() }; save();
      status.textContent = 'Saved. Syncing...'; renderBadge();
      syncAll().then(function () { viewSettings(); });
    } }, 'Save and sync now'));
    root.appendChild(h('div', { style: 'margin-top:12px' }, status));
    root.appendChild(h('p', null, 'Waiting to send: ' + S.queue.length));
    if (S.problems.length) {
      root.appendChild(h('div', { class: 'note', role: 'alert' }, 'These could not be added to the Sheet (the number or name is already used there with different details). Fix the Sheet, then clear this list.'));
      S.problems.forEach(function (p) { root.appendChild(h('div', { class: 'card' }, p.kind + ' ' + (p.row.id || p.row.itemId || p.row.name) + ': ' + p.msg)); });
      root.appendChild(h('button', { class: 'btn', type: 'button', onclick: function () { S.problems = []; save(); renderBadge(); viewSettings(); } }, 'Clear this list'));
    }
    root.appendChild(h('p', { class: 'muted' }, 'Version ' + VERSION));
    main.replaceChildren(root);
  }

  function render() {
    renderBadge();
    var p = hashParts(curHash || location.hash), arg = p.arg;
    switch (p.name) {
      case 'b': viewBuilding(arg); break;
      case 'done': viewDone(arg); break;
      case 'u': viewUnit(arg); break;
      case 'add': viewAdd(arg); break;
      case 'place': viewAddPlace(); break;
      case 'move': viewMove(arg); break;
      case 'settings': viewSettings(); break;
      default: viewHome();
    }
  }

  // After a background sync, redraw only list screens (same scroll spot) so a half-typed note or form is never wiped.
  function softRender() {
    var typing = document.activeElement && document.activeElement.id === 'search';
    if (!typing && curHash && isList(curHash)) rerender(); else renderBadge();
  }

  // Phone back button / browser back, and a hand-typed address, both come through here.
  window.addEventListener('popstate', onPop);
  window.addEventListener('hashchange', function () { route(); });
  window.addEventListener('online', syncAll);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') syncAll(); });
  setInterval(function () { if (S.queue.length) flush(); }, 30000);

  // Test hook: lets the browser tests read state without poking at storage.
  window.__smc = { state: function () { return S; }, flush: flush, pull: pull, version: VERSION };

  // First screen. A fresh open on a deep screen (reload, saved link) gets a Home entry put behind it so Back has somewhere to go.
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  if (!history.state || !history.state.smc) {
    var first = location.hash || HOME;
    if (isHome(first)) history.replaceState({ smc: 1, d: 0 }, '', HOME);
    else { history.replaceState({ smc: 1, d: 0 }, '', HOME); history.pushState({ smc: 1, d: 1 }, '', first); }
  }
  pruneChecks(); save(); route(true);
  syncAll();

  if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
    navigator.serviceWorker.register('sw.js').catch(function () { /* app still works, just no offline start */ });
  }
})();
