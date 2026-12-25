/* Monthly Check app. Static, no framework. State lives in localStorage; photos in IndexedDB. */
(function () {
  'use strict';

  var VERSION = '1.8.0';
  var KEY = 'smc.v1';
  var EXT = 'Extinguisher', AED = 'AED';
  var WARN_DAYS = 60;
  // A new check stays on the phone this long, with Undo showing, before it is sent. The Sheet script can only add
  // check rows, never remove one, so Undo is only honest while the check has not left the phone (Travis 12/22).
  var UNDO_MS = 6000;
  // After a save, ignore PASS / FAIL this long so a double tap cannot record the next unit.
  var GUARD_MS = 700;
  var GROUPS = ['Buildings', 'Fleet', 'Storage'];
  // Building column for a note made from Home with no place picked. It is not a place: nothing adds it to the list.
  var GENERAL = 'General';

  var CHIPS = {};
  CHIPS[EXT] = ['low pressure', 'pin/seal missing', 'damaged', 'blocked', 'missing', 'wrong spot', 'other'];
  CHIPS[AED] = ['not showing ready', 'pads expired', 'pediatric pads expired', 'battery expired/low', 'pads missing', 'cabinet alarm not working', 'damaged', 'missing', 'blocked', 'other'];

  var PASS_TEXT = {};
  PASS_TEXT[EXT] = 'PASS means: in its place, easy to reach, pin and seal intact, gauge in the green, no damage or corrosion, tag present.';
  PASS_TEXT[AED] = 'PASS means: status light or screen shows ready, pads sealed and in date (pediatric pads in date, if kept), battery in date, cabinet and alarm OK, rescue kit present.';

  var EXT_TYPES = ['ABC', 'CO2', 'Class K', 'Halotron', 'Water', 'Other'];

  // ---------- state ----------
  function defaults() {
    return { items: [], buildings: [], places: [], checks: [], queue: [], problems: [], settings: { url: '', token: '', name: '' }, lastSync: null, lastError: '', ui: { open: {}, last: '' }, walk: [], notes: [], drafts: {}, noteTag: '', edits: {}, noteBlock: '' };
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

  // ---------- toast + Undo ----------
  var toastTimer;
  var held = null; // {qid, id}: the one check still inside its Undo window. In memory only: a reload just sends it.
  var lockUntil = 0;
  function tooSoon() { return Date.now() < lockUntil; }
  function showToast(ms, kids) {
    var t = document.getElementById('toast');
    t.replaceChildren.apply(t, kids); t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; release(); }, ms);
  }
  // Ends the Undo window. The check may be sent from here on.
  function endWindow() {
    if (!held) return false;
    held = null;
    clearTimeout(toastTimer);
    document.getElementById('toast').hidden = true;
    return true;
  }
  function release() { if (endWindow()) flush(); }
  // Any other message replaces the Undo pill, so it ends the Undo window first.
  function toast(msg) { release(); showToast(2500, [h('span', null, msg)]); }
  function savedPill(it, result) {
    showToast(UNDO_MS, [h('span', null, it.id + ' ' + result + ' saved'), h('button', { class: 'undo', type: 'button', onclick: undo }, 'Undo')]);
  }
  // Takes the held check off the phone as if it was never tapped. An earlier result this month shows again on its own.
  function undo() {
    var u = held;
    if (!u) return;
    held = null;
    function mine(x) { return x.qid === u.qid; }
    if (!S.queue.some(mine)) { toast('Already sent. Open the unit to change it.'); return; }
    S.queue = S.queue.filter(function (q) { return !mine(q); });
    S.checks = S.checks.filter(function (c) { return !mine(c); });
    save(); renderBadge();
    lockUntil = 0; failDraft = null;
    toast('Undone: ' + u.id);
    var hash = '#/u/' + enc(u.id);
    if (curHash === hash) render(); else navTo(hash);
    flush();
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
  // What may be sent now: everything in order, stopping at a check that can still be undone.
  function sendable() {
    var out = [];
    for (var i = 0; i < S.queue.length && out.length < 25; i++) {
      if (held && S.queue[i].qid === held.qid) break;
      if (notesBlocked && S.queue[i].kind === 'note') continue;
      out.push(S.queue[i]);
    }
    return out;
  }
  function flush() {
    if (flushing || !connected() || !sendable().length) return Promise.resolve();
    flushing = true; renderBadge();
    function loop() {
      var batch = sendable();
      if (!batch.length) return Promise.resolve();
      return api('POST', { entries: batch.map(function (q) { return { qid: q.qid, kind: q.kind, row: q.row }; }) }).then(function (j) {
        var done = {}, refused = '', took = false;
        (j.results || []).forEach(function (r) {
          var q = batch.filter(function (b) { return b.qid === r.qid; })[0];
          // A note leaves the queue only when the Sheet says it has it. Anything else (an older script answers
          // "Unknown kind note") keeps it waiting instead of dropping it into the stuck list.
          if (q && q.kind === 'note') {
            if (/^(added|updated|duplicate)$/.test(r.status)) { done[r.qid] = true; took = true; }
            else refused = /^Unknown kind/.test(r.message || '') ? 'old' : (r.message || 'Not saved');
            return;
          }
          done[r.qid] = true;
          if (r.status === 'conflict') {
            S.problems.push({ qid: r.qid, kind: q.kind, row: q.row, msg: r.message || 'Conflict' });
          }
        });
        S.queue = S.queue.filter(function (q) { return !done[q.qid]; });
        S.lastError = '';
        if (refused) { notesBlocked = true; S.noteBlock = refused; } else if (took) S.noteBlock = '';
        save();
        if (batch.every(function (b) { return done[b.qid] || (notesBlocked && b.kind === 'note'); })) return loop();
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
      if (j.notes) mergeNotes(j.notes);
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
  // A waiting note never stops the pull: notes do not change units, places or checks, and one could wait for days.
  function syncAll() {
    notesBlocked = false;
    return flush().then(function () { if (!S.queue.some(function (q) { return q.kind !== 'note'; })) return pull(); });
  }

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
  var moreEl = document.getElementById('more');
  var failDraft = null; // {id, chips:[], photoName, photoBlob, note}

  // ---------- navigation ----------
  // Screens form a tree: Home > Place > Unit (> Move), Home > Place > Notes, Home > Notes, Home > Find, Home > Add, Home > Settings. Back always goes to the
  // logical parent. The browser history holds at most two of our entries, [Home, current screen]: moving between
  // screens replaces the current entry, so 10 checks never leave 10 entries for the phone's back button to walk through.
  // Phone/browser back from a deep screen is caught in onPop and shown as the parent. Why: Travis 12/18, "hit Back over and over".
  var HOME = '#/';
  var KNOWN = { b: 1, u: 1, add: 1, place: 1, move: 1, settings: 1, done: 1, find: 1, notes: 1 };
  var curHash = null; // the screen on show
  var goingHome = false; // set while our own Home/Back button steps back to the Home entry
  var scrollMem = {}; // list screens remember where you were
  function enc(s) { return encodeURIComponent(s); }
  function hashParts(hash) { var p = (hash || HOME).replace(/^#\/?/, '').split('/'); return { name: p[0], arg: p[1] ? decodeURIComponent(p[1]) : '' }; }
  function isHome(hash) { return !KNOWN[hashParts(hash).name]; }
  function isList(hash) { var n = hashParts(hash).name; return !n || n === 'b' || n === 'find' || !KNOWN[n]; }
  function parentOf(hash) {
    var p = hashParts(hash);
    switch (p.name) {
      case 'b': case 'place': case 'settings': case 'find': return HOME;
      case 'u': var it = findItem(p.arg); return it ? '#/b/' + enc(it.building) : HOME;
      case 'move': return '#/u/' + enc(p.arg);
      case 'add': return p.arg ? '#/b/' + enc(p.arg) : HOME;
      case 'done': return '#/b/' + enc(p.arg);
      case 'notes': return p.arg ? '#/b/' + enc(p.arg) : HOME;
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
    curHash = hash; searchQ = ''; detailsOpen = false; noteUndo = {}; noteListFill = null;
    closeSheet();
    render();
    main.focus({ preventScroll: true });
    if (hashParts(hash).name === 'find') document.getElementById('search').focus();
    if (hashParts(hash).name === 'notes') { var nt = document.getElementById('nt-new'); nt.focus(); nt.setSelectionRange(nt.value.length, nt.value.length); }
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

  // Home button: every deep screen except a place and its All done screen, where Back already leads there.
  function setHead(title, parent, more) {
    var name = hashParts(curHash).name;
    titleEl.textContent = title; titleEl.classList.toggle('long', title.length > 22); document.title = title + ' - Extinguisher Check';
    backEl.hidden = !parent; backEl.onclick = navUp;
    homeEl.hidden = !parent || name === 'b' || name === 'done'; homeEl.onclick = navHome;
    moreEl.hidden = !more; moreEl.onclick = more || null;
  }

  // ---------- the "..." sheet ----------
  var sheetEl = document.getElementById('sheet');
  function closeSheet() { sheetEl.hidden = true; sheetEl.replaceChildren(); }
  function openSheet(title, kids) {
    var box = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title }, h('h2', null, title));
    kids.forEach(function (k) { box.appendChild(k); });
    box.appendChild(h('button', { class: 'btn primary', type: 'button', onclick: closeSheet }, 'Close'));
    sheetEl.replaceChildren(box); sheetEl.hidden = false;
    box.querySelector('button').focus();
  }
  sheetEl.addEventListener('click', function (e) { if (e.target === sheetEl) closeSheet(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeSheet(); });
  function sheetBtn(label, hash) { return h('button', { class: 'btn', type: 'button', onclick: function () { closeSheet(); navTo(hash); } }, label); }
  function homeMenu() {
    var kids = [sheetBtn('Find a unit', '#/find'), sheetBtn('Add a unit', '#/add'), sheetBtn('Add a place', '#/place'), sheetBtn('Settings', '#/settings')];
    var stored = walkPlaces().filter(function (p) { return p.group === 'Storage'; });
    if (stored.length) kids.push(h('h3', null, 'Stored spares'));
    stored.forEach(function (p) {
      var n = itemsIn(p.name).length;
      kids.push(sheetBtn(p.name + ' (' + (n ? n + (n === 1 ? ' unit' : ' units') : 'No units yet') + ')', '#/b/' + enc(p.name)));
    });
    openSheet('More', kids);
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

  // Walk order: the Home tiles follow the order set in Settings (saved on this phone only). Storage is never
  // walked and stays A to Z. Places not in the saved order (new ones) come after it, A to Z. No saved order = A to Z.
  function walkPlaces() {
    var saved = S.walk || [];
    function rank(p) { var i = saved.indexOf(p.name); return i < 0 || p.group === 'Storage' ? saved.length : i; }
    var list = placeList(); // already A to Z, and sort keeps that for equal ranks
    var out = [];
    groupNames(list).forEach(function (g) {
      out = out.concat(list.filter(function (p) { return p.group === g; }).sort(function (a, b) { return rank(a) - rank(b); }));
    });
    return out;
  }
  // Search: one query, cleared on every navigation. Every word must match somewhere on the unit.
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
  // Short date warnings for a list row. The unit screen spells them out in full.
  function flags(it) {
    var out = [];
    if (kindOf(it) === AED) {
      var dates = isPack(it) ? [['Pack', it.padExpires]] : [['Pads', it.padExpires], ['Battery', it.batteryExpires]];
      dates.concat([['Ped pads', it.pedPadsExpires]]).forEach(function (p) {
        var d = daysUntil(p[1]);
        if (d !== null && d <= WARN_DAYS) out.push({ over: d < 0, text: p[0] + (d < 0 ? ' expired' : ' due') });
      });
    }
    var a = annualInfo(it);
    if (a) out.push({ over: a.over, text: a.over ? 'Annual overdue' : 'Annual due' });
    return out;
  }
  function tag(result) { return h('span', { class: 'status ' + (result === 'PASS' ? 'pass' : 'fail') }, result); }
  function unitRow(it, dm, where) {
    var r = dm[it.id], fl = flags(it), box = fl.length ? h('span', { class: 'flags' }) : null;
    fl.forEach(function (f) { box.appendChild(h('span', { class: 'flag' + (f.over ? ' over' : '') }, '\u26A0\uFE0E ' + f.text)); });
    return h('button', { class: 'row', type: 'button', onclick: function () { navTo('#/u/' + enc(it.id)); } },
      h('strong', { class: 'uid' }, it.id), h('span', { class: 'where' }, where, box), r ? tag(r) : null);
  }
  function noMatch() { return h('div', { class: 'empty', role: 'status' }, h('strong', null, 'No units match'), h('span', null, 'Try fewer letters, or clear the search.')); }

  function monthName() { return new Date().toLocaleString('en-US', { month: 'long' }); }
  function progressBar(done, total) { return h('div', { class: 'bar', 'aria-hidden': 'true' }, h('span', { style: 'width:' + (total ? Math.round(100 * done / total) : 0) + '%' })); }

  // Home: one tile per place with how many are left. Storage is not part of the walk, so it sits under "...".
  function placeTile(p, dm) {
    var its = itemsIn(p.name);
    var left = its.filter(function (i) { return !dm[i.id]; }).length;
    var fails = its.filter(function (i) { return dm[i.id] === 'FAIL'; }).length;
    var finished = its.length && !left;
    return h('button', { class: 'tile' + (finished ? ' done' : ''), type: 'button', onclick: function () { navTo('#/b/' + enc(p.name)); } },
      h('strong', null, p.name),
      fails ? h('span', { class: 'failtag' }, fails + (fails === 1 ? ' fail' : ' fails')) : null,
      !its.length ? h('span', { class: 'left' }, 'No units yet')
        : finished ? h('span', { class: 'left' }, '\u2713 Done')
        : h('span', { class: 'left' }, h('em', null, left), ' left'));
  }
  function viewHome() {
    setHead(monthName(), null, homeMenu);
    var dm = doneMap(), root = h('div', { class: 'screen' });
    if (!connected()) root.appendChild(h('div', { class: 'note' }, 'Sync is not set up yet. You can still check and add units; they wait on this phone. Set it up in Settings.'));
    var list = walkPlaces().filter(function (p) { return p.group !== 'Storage'; });
    var walked = S.items.filter(function (i) { return !isStorage(i.building); });
    var done = walked.filter(function (i) { return dm[i.id]; }).length;
    if (walked.length) {
      root.appendChild(h('div', { class: 'total' }, done + ' of ' + walked.length + ' done'));
      root.appendChild(progressBar(done, walked.length));
      if (done === walked.length) root.appendChild(h('div', { class: 'alldone', role: 'status' }, '\u2713 All ' + monthName() + ' checks are done.'));
    }
    if (!list.length) root.appendChild(h('div', { class: 'empty' }, h('strong', null, 'No places yet'), h('span', null, 'Open Settings, then tap Sync now to load your places from the Sheet.')));
    groupNames(list).forEach(function (g) {
      if (g !== 'Buildings') root.appendChild(h('h2', { class: 'grp' }, g));
      var grid = h('div', { class: 'tiles' });
      list.filter(function (p) { return p.group === g; }).forEach(function (p) { grid.appendChild(placeTile(p, dm)); });
      root.appendChild(grid);
    });
    var tools = h('div', { class: 'tools' });
    // A half-said note in a place would otherwise only show once he opens that place.
    Object.keys(S.drafts).filter(function (k) { return k !== GENERAL; }).sort(byLabel).forEach(function (k) {
      tools.appendChild(h('button', { class: 'btn nt-draft', type: 'button', onclick: function () { navTo('#/notes/' + enc(k)); } }, '\u26A0\uFE0E Note not saved yet: ' + k));
    });
    tools.appendChild(noteButton(GENERAL, '#/notes'));
    root.appendChild(tools);
    main.replaceChildren(root);
  }

  function viewFind() {
    setHead('Find a unit', HOME);
    var dm = doneMap(), results = h('div', { 'aria-live': 'polite' });
    function fill() {
      results.replaceChildren();
      var q = searchQ;
      if (!q) return;
      var hits = S.items.filter(function (i) { return matchUnit(i, q); }).sort(function (a, c) { return byLabel(a.building, c.building) || byNum(a.id, c.id); });
      if (!hits.length) { results.appendChild(noMatch()); return; }
      results.appendChild(h('div', { class: 'total' }, hits.length + (hits.length === 1 ? ' unit' : ' units') + ' found'));
      hits.forEach(function (i) { results.appendChild(unitRow(i, dm, [i.building, i.floor ? 'Floor ' + i.floor : '', i.location].filter(Boolean).join(' - '))); });
    }
    main.replaceChildren(h('div', null, searchBox('Number or place', fill), results));
    fill();
  }

  // Place screen: only what is left shows. Done, Fails and Find sit at the bottom so a wrong result can be fixed.
  var viewFilter = {}; // place name -> 'all' | 'notdone' | 'fails' | 'done'; kept while the app stays open
  var findOpen = {}; // place name -> true while its Find panel is open
  var FILTERS = [['all', 'All'], ['notdone', 'Not done'], ['fails', 'Fails']];
  function filterFor(b, left, done, fails) {
    var f = viewFilter[b];
    if (f === 'done' && (!done || !left)) f = '';
    if (f === 'fails' && !fails && !findOpen[b]) f = '';
    if (!f || (f === 'notdone' && !left)) f = left ? 'notdone' : 'all';
    return f;
  }
  function buildingMenu(b) { openSheet(b, [sheetBtn('Add a unit here', '#/add/' + enc(b))]); }
  function viewBuilding(b) {
    setHead(b, HOME, function () { buildingMenu(b); });
    var dm = doneMap(), its = itemsIn(b).sort(byWalk);
    var done = its.filter(function (i) { return dm[i.id]; }).length, left = its.length - done;
    var fails = its.filter(function (i) { return dm[i.id] === 'FAIL'; }).length;
    var root = h('div', { class: 'screen' });
    var stor = isStorage(b);
    var filter = stor ? 'all' : filterFor(b, left, done, fails);
    if (stor && its.length) root.appendChild(h('div', { class: 'total' }, its.length + (its.length === 1 ? ' unit' : ' units') + ' stored. Checking these is optional.'));
    else if (its.length) {
      root.appendChild(h('div', { class: 'total', 'aria-live': 'polite' }, left ? left + ' left' : '\u2713 Done'));
      root.appendChild(progressBar(done, its.length));
    }
    if (!its.length) {
      root.appendChild(h('div', { class: 'empty' }, h('strong', null, 'No units yet'), h('span', null, stor ? 'Move a unit here from its own screen, or add one.' : 'Add the first extinguisher or AED.')));
      root.appendChild(h('button', { class: 'btn primary', type: 'button', onclick: function () { navTo('#/add/' + enc(b)); } }, 'Add a unit'));
    }
    var list = h('div', { 'aria-live': 'polite' }), fbar = null;
    var floors = its.map(function (i) { return i.floor || ''; }).filter(function (f, n, all) { return all.indexOf(f) === n; });
    function fill() {
      list.replaceChildren();
      var q = searchQ;
      if (fbar) fbar.hidden = !!q; // a search looks through the whole place, so the filter steps aside
      var shown = its.filter(function (i) {
        if (q) return matchUnit(i, q);
        return filter === 'all' ? true : filter === 'notdone' ? !dm[i.id] : filter === 'done' ? !!dm[i.id] : dm[i.id] === 'FAIL';
      });
      if (its.length && !shown.length) {
        list.appendChild(q ? noMatch() : h('div', { class: 'empty', role: 'status' }, h('strong', null, filter === 'fails' ? 'No fails this month' : 'Nothing left to check here')));
      }
      var flat = floors.length < 2 || (filter === 'fails' && !q);
      function row(i) { return unitRow(i, dm, [flat && floors.length > 1 && i.floor ? 'Floor ' + i.floor : '', i.location].filter(Boolean).join(' - ')); }
      if (flat) { shown.forEach(function (i) { list.appendChild(row(i)); }); return; }
      floors.forEach(function (k) {
        var on = shown.filter(function (i) { return (i.floor || '') === k; });
        if (!on.length) return;
        var body = h('div'); on.forEach(function (i) { body.appendChild(row(i)); });
        list.appendChild(floorSection(k ? 'Floor ' + k : 'No floor set', q ? true : isOpen(b, 'f:' + k, true), body, function (v) { if (!q) setOpen(b, 'f:' + k, v); }));
      });
    }
    function toolBtn(label, attr, on, onclick) {
      var bt = h('button', { class: 'tool', type: 'button', onclick: onclick }, label);
      bt.setAttribute(attr, on ? 'true' : 'false');
      return bt;
    }
    if (its.length && findOpen[b]) {
      var box = h('div', { class: 'findbox' }, searchBox('Number or place', fill));
      if (!stor) {
        fbar = h('div', { class: 'seg', role: 'group', 'aria-label': 'Show which units' });
        FILTERS.forEach(function (f) { fbar.appendChild(toolBtn(f[1], 'aria-pressed', filter === f[0], function () { viewFilter[b] = f[0]; rerender(); })); });
        box.appendChild(fbar);
      }
      root.appendChild(box);
    }
    root.appendChild(list);
    fill();
    var tools = h('div', { class: 'tools' });
    tools.appendChild(noteButton(b, '#/notes/' + enc(b)));
    if (its.length) {
      function toggle(f) { viewFilter[b] = filter === f ? 'notdone' : f; searchQ = ''; rerender(); }
      if (!stor && done && left) tools.appendChild(toolBtn('Done (' + done + ')', 'aria-pressed', filter === 'done', function () { toggle('done'); }));
      if (!stor && fails) tools.appendChild(toolBtn('Fails (' + fails + ')', 'aria-pressed', filter === 'fails', function () { toggle('fails'); }));
      tools.appendChild(toolBtn('Find', 'aria-expanded', !!findOpen[b], function () {
        findOpen[b] = !findOpen[b];
        if (!findOpen[b]) { searchQ = ''; viewFilter[b] = 'notdone'; }
        rerender();
      }));
    }
    root.appendChild(tools);
    main.replaceChildren(root);
  }

  // A floor you can fold shut. Open or shut is remembered per place.
  function floorSection(name, open, body, onToggle) {
    var chev = h('span', { 'aria-hidden': 'true' });
    var btn = h('button', { class: 'floor', type: 'button' }, chev, name);
    function paint() { chev.textContent = open ? '\u25BE' : '\u25B8'; btn.setAttribute('aria-expanded', open ? 'true' : 'false'); body.hidden = !open; }
    btn.addEventListener('click', function () { open = !open; paint(); onToggle(open); });
    paint();
    return h('div', null, btn, body);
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
    if (isStorage(it.building)) navTo('#/b/' + enc(it.building));
    else {
      var nx = nextToCheck(it);
      navTo(nx ? '#/u/' + enc(nx.id) : '#/done/' + enc(it.building));
    }
    savedPill(it, result);
  }

  function viewDone(b) {
    var its = itemsIn(b), dm = doneMap();
    var left = its.filter(function (i) { return !dm[i.id]; }).length;
    if (left && !isStorage(b)) { navTo('#/b/' + enc(b)); return; } // still units to check: back to the list
    setHead(b, HOME);
    var failed = its.filter(function (i) { return dm[i.id] === 'FAIL'; });
    var warned = its.filter(function (i) { return unitWarnings(i).length; }).length;
    var root = h('div', { class: 'screen' });
    root.appendChild(h('div', { class: 'donebox', role: 'status' },
      h('div', { class: 'done-mark', 'aria-hidden': 'true' }, '\u2713'),
      h('h2', null, b + ' is done'),
      h('p', null, failed.length ? 'Failed: ' + failed.map(function (i) { return i.id; }).join(', ') : 'No fails'),
      warned ? h('p', { class: 'muted' }, warned + (warned === 1 ? ' date warning' : ' date warnings') + ' to watch.') : null));
    root.appendChild(h('button', { class: 'btn primary', type: 'button', onclick: function () { if (!tooSoon()) navHome(); } }, groupOf(b) === 'Buildings' ? 'Buildings' : 'Home'));
    root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { if (!tooSoon()) navTo('#/b/' + enc(b)); } }, 'Stay here'));
    main.replaceChildren(root);
  }

  // ---------- building notes ----------
  // The phone keeps every note; the queue carries each one to the "Building notes" tab. A queue entry always holds the
  // whole note, so the script writes one row per note id: sending twice, editing, deleting and undoing are all the same
  // write. A delete only stamps the row, it never removes one.
  var noteUndo = {}; // ids deleted while this notes screen is open: each keeps an "Undo delete" in its place
  var noteListFill = null; // redraws the saved notes without touching the box he is talking into
  var notesBlocked = false; // the Sheet refused a note; notes are left out of sends until the next syncAll
  function stamp(d) { return todayStr(d) + ' ' + timeStr(d) + '.' + ('00' + d.getMilliseconds()).slice(-3); }
  function liveNotes(b) { return S.notes.filter(function (n) { return n.building === b && !n.deleted; }); }
  function noteButton(b, hash) {
    var saved = liveNotes(b).length;
    return h('button', { class: 'btn nt-open', type: 'button', onclick: function () { navTo(hash); } },
      S.drafts[b] ? 'Add note (one not saved yet)' : saved ? 'Add note (' + saved + ' saved)' : 'Add note');
  }
  function noteWaiting(id) { return S.queue.some(function (q) { return q.kind === 'note' && q.row.noteid === id; }); }
  function queueNote(n) {
    n.updated = stamp(new Date());
    S.queue = S.queue.filter(function (q) { return !(q.kind === 'note' && q.row.noteid === n.noteid); });
    S.queue.push({ qid: uid(), kind: 'note', row: Object.assign({}, n) });
    save(); renderBadge(); flush();
  }
  // Notes from the Sheet are added or updated, never removed: a row missing there must not wipe the phone's copy.
  function mergeNotes(list) {
    var mine = {};
    S.notes.forEach(function (n) { mine[n.noteid] = n; });
    list.forEach(function (n) {
      var have = mine[n.noteid];
      if (!have) S.notes.push(n);
      else if (!noteWaiting(n.noteid) && !(have.updated > n.updated)) Object.assign(have, n);
    });
  }
  function noteWhen(n) {
    var d = new Date(n.date + 'T' + n.time);
    if (isNaN(d.getTime())) return (n.date + ' ' + n.time).trim();
    var o = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
    if (d.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
    return d.toLocaleString('en-US', o);
  }
  function waitingText() {
    if (!S.noteBlock) return 'Waiting to send';
    if (S.noteBlock === 'old') return 'Waiting: the Sheet script needs the notes update. Kept on this phone.';
    return 'Waiting, kept on this phone. The Sheet said: ' + S.noteBlock;
  }

  function noteCard(n, fill) {
    var id = n.noteid;
    function act(label, cls, onclick) { return h('button', { class: cls, type: 'button', onclick: onclick }, label); }
    if (n.deleted) {
      return h('div', { class: 'card nt-card', 'data-note': id }, h('div', { class: 'muted', role: 'status' }, 'Note deleted'),
        act('Undo delete', 'btn nt-undo', function () { n.deleted = ''; delete noteUndo[id]; queueNote(n); fill(); }));
    }
    var card = h('div', { class: 'card nt-card', 'data-note': id }, h('div', { class: 'nt-when' }, noteWhen(n)));
    if (Object.prototype.hasOwnProperty.call(S.edits, id)) {
      var ed = h('textarea', { class: 'nt-box nt-edit', rows: '6', maxlength: '5000', 'aria-label': 'Change this note' });
      ed.value = S.edits[id];
      ed.addEventListener('input', function () { S.edits[id] = ed.value; save(); });
      card.appendChild(ed);
      card.appendChild(act('Save changes', 'btn primary', function () {
        var text = ed.value.trim();
        if (!text) { toast('Empty. Use Delete to remove it.'); return; }
        delete S.edits[id];
        if (text !== n.note) { n.note = text; queueNote(n); } else save();
        fill();
      }));
      card.appendChild(act('Discard changes', 'btn quiet', function () { delete S.edits[id]; save(); fill(); }));
      return card;
    }
    card.appendChild(h('div', { class: 'nt-text' }, n.note));
    if (noteWaiting(id)) card.appendChild(h('div', { class: 'nt-wait' }, waitingText()));
    card.appendChild(h('div', { class: 'nt-acts' },
      act('Edit', 'tool', function () { S.edits[id] = n.note; save(); fill(); }),
      act('Delete', 'tool', function () { n.deleted = stamp(new Date()); noteUndo[id] = true; queueNote(n); fill(); })));
    return card;
  }

  // With no place (the Home button) it is the General notes screen, with an optional place to file the note under.
  function viewNotes(place) {
    var b = place || GENERAL, tag = null;
    setHead(place || 'Notes', parentOf(curHash));
    if (!place) {
      // A place picked earlier only sticks while that note is still half said, so a new one never lands there by surprise.
      if (!S.drafts[GENERAL]) S.noteTag = '';
      tag = placePicker('nt-place', '');
      tag.insertBefore(h('option', { value: '' }, 'No building (general)'), tag.firstChild);
      tag.value = buildingNames().indexOf(S.noteTag) >= 0 ? S.noteTag : '';
      tag.addEventListener('change', function () { S.noteTag = tag.value; save(); });
    }
    var box = h('textarea', { id: 'nt-new', class: 'nt-box', rows: '6', maxlength: '5000', placeholder: 'Tap here, then the mic on your keyboard' });
    box.value = S.drafts[b] || '';
    // Saved on every keystroke, so a call, a dead battery or Back never costs him a half-said note.
    box.addEventListener('input', function () { if (box.value.trim()) S.drafts[b] = box.value; else delete S.drafts[b]; save(); });
    var list = h('div', { 'aria-live': 'polite' });
    function fill() {
      list.replaceChildren();
      S.notes.filter(function (n) { return n.building === b && (!n.deleted || noteUndo[n.noteid]); })
        .sort(function (a, c) { return (c.date + c.time).localeCompare(a.date + a.time); })
        .forEach(function (n) { list.appendChild(noteCard(n, fill)); });
    }
    noteListFill = fill;
    var saveBtn = h('button', { class: 'btn primary', type: 'button', onclick: function () {
      var text = box.value.trim();
      if (!text) { toast('Nothing to save yet'); return; }
      var now = new Date(), to = tag && tag.value || b;
      var n = { noteid: uid(), date: todayStr(now), time: timeStr(now), building: to, note: text, addedby: S.settings.name || '', updated: '', deleted: '' };
      S.notes.push(n); delete S.drafts[b]; box.value = ''; box.blur();
      if (tag) { tag.value = ''; S.noteTag = ''; }
      queueNote(n); fill(); toast(to === b ? 'Note saved' : 'Saved under ' + to);
    } }, 'Save note');
    main.replaceChildren(h('div', null,
      h('label', { for: 'nt-new' }, 'New note'),
      h('div', { class: 'nt-warn' }, '\u26A0\uFE0E No names or health info.'),
      box, tag ? h('label', { for: 'nt-place' }, 'Building (optional)') : null, tag, saveBtn, list));
    fill();
  }

  function enqueue(kind, row) {
    S.queue.push({ qid: uid(), kind: kind, row: row });
    save(); renderBadge(); flush();
  }

  function recordCheck(it, result, reason, photoName, note) {
    var now = new Date(), d = todayStr(now), t = timeStr(now);
    var row = { date: d, time: t, itemId: it.id, building: it.building, location: it.location, result: result,
      failReason: reason || '', photoName: photoName || '', checkedBy: S.settings.name || '', note: note || '', kind: kindOf(it) };
    release(); // only the newest check can be undone
    var qid = uid();
    held = { qid: qid, id: it.id };
    lockUntil = Date.now() + GUARD_MS;
    S.checks.push({ id: it.id, result: result, date: d, qid: qid });
    S.queue.push({ qid: qid, kind: 'check', row: row });
    save(); renderBadge(); flush(); // sends anything ahead of it; this one waits out the Undo window
  }

  var detailsOpen = false; // the unit screen's Details panel, shut on every new screen
  function viewUnit(id) {
    var it = findItem(id);
    if (!it) { navTo(HOME); return; }
    var kind = kindOf(it);
    setHead(it.building, parentOf('#/u/' + enc(it.id)));
    if (!failDraft || failDraft.id !== id) failDraft = null;
    var root = h('div', { class: 'screen' }), dm = doneMap();
    // The wrong-unit check: number, location, floor and warnings stay big. PASS saves on one tap.
    var head = h('div', { class: 'unit' }, h('h2', null, it.id), h('div', { class: 'loc' }, it.location || '(no location)'));
    if (it.floor) head.appendChild(h('div', { class: 'fl' }, 'Floor ' + it.floor));
    var warns = expiryWarnings(it).map(function (w) { return { over: /expired/.test(w), text: w }; });
    var an = annualInfo(it);
    if (an) warns.push(an);
    warns.forEach(function (w) { head.appendChild(h('div', { class: 'warn' + (w.over ? ' over' : ''), role: 'alert' }, '\u26A0\uFE0E Warning: ' + w.text)); });
    if (dm[it.id]) head.appendChild(h('div', { class: 'month' }, 'This month: ', tag(dm[it.id])));
    root.appendChild(head);

    if (!failDraft) {
      var stor = isStorage(it.building), nextU = stor ? null : nextToCheck(it), prevU = stor ? null : prevUnit(it);
      var bottom = h('div', { class: 'bottom' });
      var detail = kind === AED
        ? [it.model && ('Model: ' + it.model)].concat(isPack(it) ? ['Pack expires ' + it.padExpires] : [it.padExpires && ('Pads expire: ' + it.padExpires), it.batteryExpires && ('Battery expires: ' + it.batteryExpires)], [it.pedPadsExpires && ('Pediatric pads expire: ' + it.pedPadsExpires)])
        : [[it.type, it.size].filter(Boolean).join(' '), it.lastAnnual && ('Last annual: ' + it.lastAnnual)];
      var panel = h('div', { id: 'details', class: 'details' });
      detail.filter(Boolean).forEach(function (d) { panel.appendChild(h('div', null, d)); });
      if (!stor) {
        var leftN = itemsIn(it.building).filter(function (u) { return !dm[u.id]; }).length;
        panel.appendChild(h('div', null, leftN + (leftN === 1 ? ' unit' : ' units') + ' left to check in ' + it.building));
      }
      panel.appendChild(h('p', { id: 'passtext' }, PASS_TEXT[kind]));
      panel.appendChild(h('button', { class: 'link', type: 'button', onclick: function () { navTo('#/move/' + enc(id)); } }, 'Move this unit'));
      panel.hidden = !detailsOpen;
      var more = h('button', { class: 'link', type: 'button', 'aria-expanded': detailsOpen ? 'true' : 'false', 'aria-controls': 'details', onclick: function () {
        detailsOpen = !detailsOpen; panel.hidden = !detailsOpen; more.setAttribute('aria-expanded', detailsOpen ? 'true' : 'false');
      } }, 'Details');
      var walk = function (label, unit, aria) {
        return unit ? h('button', { class: 'link', type: 'button', 'aria-label': aria + unit.id, onclick: function () { navTo('#/u/' + enc(unit.id)); } }, label) : h('span', { class: 'gap' });
      };
      bottom.appendChild(panel);
      // Prev goes back one unit; Skip jumps to the next unit that still needs a check, without saving this one.
      bottom.appendChild(h('div', { class: 'link-row' }, walk('\u2039 Prev', prevU, 'Previous unit, '), more, walk('Skip \u203A', nextU, 'Skip to ')));
      bottom.appendChild(h('div', { class: 'big-row' },
        h('button', { class: 'big pass', type: 'button', onclick: function () {
          if (tooSoon()) return;
          recordCheck(it, 'PASS');
          afterCheck(it, 'PASS');
        } }, h('span', { 'aria-hidden': 'true' }, '\u2713'), ' PASS'),
        h('button', { class: 'big fail', type: 'button', onclick: function () {
          if (tooSoon()) return;
          failDraft = { id: id, chips: [], photoName: '', photoBlob: null, note: '' }; viewUnit(id);
        } }, h('span', { 'aria-hidden': 'true' }, '\u2715'), ' FAIL')));
      root.appendChild(bottom);
    } else {
      root.appendChild(h('h2', null, 'What\'s wrong?'));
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
      noteIn2.addEventListener('input', function () { failDraft.note = noteIn2.value; });
      root.appendChild(h('label', { for: 'note2' }, 'Short note (optional)'));
      root.appendChild(noteIn2);
      root.appendChild(h('button', { class: 'btn primary save-fail', type: 'button', onclick: function () {
        if (tooSoon() || failDraft.saving) return;
        if (!failDraft.chips.length) { toast('Tap at least one reason'); return; }
        var d = failDraft, go = function () {
          recordCheck(it, 'FAIL', d.chips.join('; '), d.photoName, noteIn2.value.trim());
          failDraft = null;
          afterCheck(it, 'FAIL');
        };
        d.saving = true; // saving the photo takes a moment: a second tap must not save the check twice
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
      if (name.toLowerCase() === GENERAL.toLowerCase()) { msg.textContent = GENERAL + ' is used for notes with no building. Pick another name.'; nameIn.focus(); return; }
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

  // Up/Down buttons per place, within its group. Saves on every tap and redraws only itself, so half-typed settings stay.
  function walkEditor() {
    var box = h('div');
    function move(name, step) {
      var order = walkPlaces().filter(function (p) { return p.group !== 'Storage'; }).map(function (p) { return p.name; });
      var i = order.indexOf(name), k = i + step, t = order[k];
      order[k] = name; order[i] = t; S.walk = order; save(); paint();
      var same = box.querySelector('[data-move="' + step + '"][data-place="' + CSS.escape(name) + '"]');
      (same.disabled ? box.querySelector('[data-place="' + CSS.escape(name) + '"]:not([disabled])') : same).focus();
    }
    function paint() {
      var list = walkPlaces().filter(function (p) { return p.group !== 'Storage'; });
      box.replaceChildren();
      if (list.length < 2) return;
      box.appendChild(h('h2', null, 'Walk order'));
      box.appendChild(h('p', { class: 'muted' }, 'The order of the places on Home. Saved on this phone.'));
      groupNames(list).forEach(function (g) {
        var inG = list.filter(function (p) { return p.group === g; });
        box.appendChild(h('div', { class: 'lbl' }, g));
        inG.forEach(function (p, n) {
          function arrow(step, sign, word, off) {
            return h('button', { class: 'move-btn', type: 'button', 'data-move': String(step), 'data-place': p.name, 'aria-label': 'Move ' + p.name + ' ' + word, disabled: off, onclick: function () { move(p.name, step); } }, sign);
          }
          box.appendChild(h('div', { class: 'walk-row' }, h('span', { class: 'walk-name' }, p.name), arrow(-1, '↑', 'up', n === 0), arrow(1, '↓', 'down', n === inG.length - 1)));
        });
      });
    }
    paint();
    return box;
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
      endWindow(); // syncAll below does the sending, then pulls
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
    root.appendChild(walkEditor());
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
      case 'find': viewFind(); break;
      case 'place': viewAddPlace(); break;
      case 'move': viewMove(arg); break;
      case 'notes': viewNotes(arg); break;
      case 'settings': viewSettings(); break;
      default: viewHome();
    }
  }

  // After a background sync, redraw only list screens (same scroll spot) so a half-typed note or form is never wiped.
  function softRender() {
    var at = document.activeElement;
    if (curHash && hashParts(curHash).name === 'notes') {
      renderBadge();
      if (noteListFill && !(at && at.classList.contains('nt-edit'))) noteListFill();
      return;
    }
    var typing = at && at.id === 'search';
    if (!typing && curHash && isList(curHash)) rerender(); else renderBadge();
  }

  // Phone back button / browser back, and a hand-typed address, both come through here.
  window.addEventListener('popstate', onPop);
  window.addEventListener('hashchange', function () { route(); });
  window.addEventListener('online', syncAll);
  // Leaving the app ends the Undo window: get the check out now rather than hoping the phone keeps us running.
  window.addEventListener('pagehide', release);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') syncAll(); else release(); });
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
