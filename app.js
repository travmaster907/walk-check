/* Monthly Check app. Static, no framework. State lives in localStorage; photos in IndexedDB. */
(function () {
  'use strict';

  var VERSION = '1.3.2';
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
    return { items: [], buildings: [], places: [], checks: [], queue: [], problems: [], settings: { url: '', token: '', name: '' }, lastSync: null, lastError: '' };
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
    b.onclick = function () { location.hash = '#/settings'; };
  }

  // ---------- views ----------
  var main = document.getElementById('main');
  var titleEl = document.getElementById('title');
  var backEl = document.getElementById('back');
  var failDraft = null; // {id, chips:[], photoName, photoBlob, note}

  function setHead(title, back) {
    titleEl.textContent = title; document.title = title + ' - Extinguisher Check';
    backEl.hidden = !back; backEl.onclick = function () { history.length > 1 ? history.back() : (location.hash = back); };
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
  function unitRow(it, dm, stor, showPlace) {
    var r = dm[it.id], warns = unitWarnings(it);
    var sub = [showPlace ? it.building : '', it.floor ? 'Floor ' + it.floor : '', it.location, kindOf(it) === AED ? (it.model || 'AED') : [it.type, it.size].filter(Boolean).join(' ')].filter(Boolean).join(' - ');
    var ucol = h('span', { class: 'ucol' }, h('strong', { class: 'uid' }, it.id), sub ? h('span', { class: 'usub' }, sub) : null);
    warns.forEach(function (w) { ucol.appendChild(h('small', { class: 'uwarn' + (w.over ? ' over' : '') }, '\u26A0\uFE0E ' + w.text)); });
    return h('button', { class: 'btn', type: 'button', onclick: function () { location.hash = '#/u/' + encodeURIComponent(it.id); } },
      ucol,
      (stor && !r) ? null : h('span', { class: 'status ' + (r === 'PASS' ? 'pass' : r === 'FAIL' ? 'fail' : '') }, r === 'PASS' ? 'PASS' : r === 'FAIL' ? 'FAIL' : 'not done'));
  }
  function noMatch() { return h('div', { class: 'empty', role: 'status' }, h('strong', null, 'No units match'), h('span', null, 'Try fewer letters, or clear the search.')); }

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
      var hits = S.items.filter(function (i) { return matchUnit(i, q); }).sort(function (a, c) { return byLabel(a.building, c.building) || byLabel(a.id, c.id); });
      if (!hits.length) results.appendChild(noMatch());
      else { results.appendChild(h('div', { class: 'count big-count' }, hits.length + (hits.length === 1 ? ' unit' : ' units') + ' found')); hits.forEach(function (i) { results.appendChild(unitRow(i, dm, isStorage(i.building), true)); }); }
    }
    root.appendChild(searchBox('Search units (number, location, type)', fill));
    root.appendChild(results);
    root.appendChild(body);
    var top = root; root = body; // the rest of the screen hides while a search is showing
    if (!list.length) root.appendChild(h('div', { class: 'empty' }, h('strong', null, 'No places yet'), h('span', null, 'Open Settings, then tap Sync now to load your places from the Sheet.')));
    groupNames(list).forEach(function (g) {
      root.appendChild(h('h2', { class: 'gh' }, g));
      list.filter(function (p) { return p.group === g; }).forEach(function (p) {
        var b = p.name, its = itemsIn(b);
        if (p.group === 'Storage') {
          root.appendChild(h('button', { class: 'bcard', type: 'button', onclick: function () { location.hash = '#/b/' + encodeURIComponent(b); } },
            h('span', { class: 'brow' }, h('span', { class: 'bname' }, b), h('span', { class: 'chev', 'aria-hidden': 'true' }, '\u203A')),
            h('span', { class: 'count' }, its.length + (its.length === 1 ? ' unit' : ' units') + ' stored')));
          return;
        }
        var done = its.filter(function (i) { return dm[i.id]; }).length;
        var pct = its.length ? Math.round(100 * done / its.length) : 0, all = its.length && done === its.length;
        root.appendChild(h('button', { class: 'bcard', type: 'button', onclick: function () { location.hash = '#/b/' + encodeURIComponent(b); } },
          h('span', { class: 'brow' }, h('span', { class: 'bname' }, b), all ? h('span', { class: 'tag ok' }, '\u2713 All done') : null, h('span', { class: 'chev', 'aria-hidden': 'true' }, '\u203A')),
          h('span', { class: 'count' }, done + ' of ' + its.length + ' done'),
          h('span', { class: 'bar', 'aria-hidden': 'true' }, h('span', { style: 'width:' + pct + '%' }))));
      });
    });
    root.appendChild(h('button', { class: 'btn primary', type: 'button', onclick: function () { location.hash = '#/add'; } }, 'Add extinguisher or AED'));
    root.appendChild(h('button', { class: 'btn', type: 'button', style: 'justify-content:center', onclick: function () { location.hash = '#/place'; } }, 'Add a place'));
    root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { location.hash = '#/settings'; } }, 'Settings'));
    fill();
    main.replaceChildren(top);
  }

  function viewBuilding(b) {
    setHead(b, '#/');
    var dm = doneMap(), its = itemsIn(b).sort(function (a, c) { return byLabel(a.id, c.id); });
    var done = its.filter(function (i) { return dm[i.id]; }).length;
    var root = h('div');
    var stor = isStorage(b);
    if (stor) root.appendChild(h('div', { class: 'count big-count' }, its.length + (its.length === 1 ? ' unit' : ' units') + ' stored. Checking these is optional.'));
    else {
      root.appendChild(h('div', { class: 'count big-count', 'aria-live': 'polite' }, done + ' of ' + its.length + ' done'));
      root.appendChild(h('div', { class: 'bar', 'aria-hidden': 'true' }, h('span', { style: 'width:' + (its.length ? Math.round(100 * done / its.length) : 0) + '%' })));
    }
    if (!its.length) root.appendChild(h('div', { class: 'empty' }, h('strong', null, 'Nothing here yet'), h('span', null, stor ? 'Move a unit here from its own screen, or tap Add at the bottom.' : 'Tap Add at the bottom to enter the first extinguisher or AED.')));
    var list = h('div', { 'aria-live': 'polite' });
    function fill() {
      list.replaceChildren();
      var shown = searchQ ? its.filter(function (i) { return matchUnit(i, searchQ); }) : its;
      if (its.length && !shown.length) list.appendChild(noMatch());
      // Floor first (no floor last), then unit number. Headings only when some unit has a floor.
      shown = shown.slice().sort(function (a, c) { return (a.floor ? a.floor : '\uffff').localeCompare(c.floor ? c.floor : '\uffff') || byLabel(a.id, c.id); });
      var anyFloor = shown.some(function (i) { return i.floor; }), last = null;
      shown.forEach(function (it) {
        var key = it.floor || '';
        if (anyFloor && key !== last) { list.appendChild(h('h2', { class: 'gh' }, key ? 'Floor ' + key : 'No floor set')); last = key; }
        list.appendChild(unitRow(it, dm, stor, false));
      });
    }
    if (its.length) root.appendChild(searchBox('Search this place', fill));
    root.appendChild(list);
    fill();
    root.appendChild(h('button', { class: 'btn primary', type: 'button', onclick: function () { location.hash = '#/add/' + encodeURIComponent(b); } }, 'Add to ' + b));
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
    if (!it) { location.hash = '#/'; return; }
    var kind = kindOf(it);
    setHead(it.id, '#/b/' + encodeURIComponent(it.building));
    if (!failDraft || failDraft.id !== id) failDraft = null;
    var root = h('div'), dm = doneMap();
    var detail = kind === AED
      ? [it.model && ('Model: ' + it.model)].concat(isPack(it) ? ['Pack expires ' + it.padExpires] : [it.padExpires && ('Pads expire: ' + it.padExpires), it.batteryExpires && ('Battery expires: ' + it.batteryExpires)], [it.pedPadsExpires && ('Pediatric pads expire: ' + it.pedPadsExpires)])
      : [[it.type, it.size].filter(Boolean).join(' '), it.lastAnnual && ('Last annual: ' + it.lastAnnual)];
    var card = h('div', { class: 'card' }, h('h2', null, it.location || '(no location)'), h('div', { class: 'muted' }, it.building));
    detail.filter(Boolean).forEach(function (d) { card.appendChild(h('div', null, d)); });
    if (it.floor) card.insertBefore(h('div', null, 'Floor ' + it.floor), card.children[2] || null);
    if (dm[it.id]) card.appendChild(h('div', { class: 'muted' }, 'This month: ' + dm[it.id]));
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
          toast(it.id + ' PASS saved');
          location.hash = '#/b/' + encodeURIComponent(it.building);
        } }, '✓ PASS'),
        h('button', { class: 'big fail', type: 'button', onclick: function () {
          failDraft = { id: id, chips: [], photoName: '', photoBlob: null, note: noteIn.value.trim() }; viewUnit(id);
        } }, '✕ FAIL')));
      root.appendChild(h('button', { class: 'btn', type: 'button', style: 'justify-content:center;margin-top:14px', onclick: function () { location.hash = '#/move/' + encodeURIComponent(id); } }, 'Move'));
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
          failDraft = null; toast(it.id + ' FAIL saved');
          location.hash = '#/b/' + encodeURIComponent(it.building);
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
  function floorPicker(selected) {
    var cur = selected || '', btns = [];
    var wrap = h('div', { class: 'floors', role: 'group', 'aria-label': 'Floor (optional)' });
    function paint() { btns.forEach(function (b) { var on = b.dataset.f === cur; b.setAttribute('aria-pressed', on ? 'true' : 'false'); b.textContent = (on ? '\u2713 ' : '') + 'Floor ' + b.dataset.f; }); }
    FLOORS.forEach(function (f) {
      var b = h('button', { class: 'floor-btn', type: 'button', 'data-f': f, onclick: function () { cur = (cur === f) ? '' : f; paint(); } });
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
    if (!it) { location.hash = '#/'; return; }
    setHead('Move ' + it.id, '#/u/' + encodeURIComponent(it.id));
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
      location.hash = '#/b/' + encodeURIComponent(to);
    } }, 'Save move'));
    root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { location.hash = '#/u/' + encodeURIComponent(it.id); } }, 'Cancel'));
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

  var addDraft = { kind: EXT, pack: true, ped: false };
  function viewAddPlace() {
    setHead('Add a place', '#/');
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
      location.hash = '#/';
    } }, 'Save place'));
    root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { location.hash = '#/'; } }, 'Cancel'));
    main.replaceChildren(root);
  }
  function viewAdd(preBuilding) {
    setHead('Add a unit', '#/');
    if (preBuilding) addDraft.building = preBuilding;
    var root = h('div'), msg = h('div', { id: 'addmsg', 'aria-live': 'polite' });
    var kind = addDraft.kind;
    var kSel = h('select', { id: 'kind' }, h('option', { value: EXT }, 'Extinguisher'), h('option', { value: AED }, 'AED'));
    kSel.value = kind;
    kSel.addEventListener('change', function () { addDraft.kind = kSel.value; viewAdd(); });
    var bSel = placePicker('bld', addDraft.building);
    var idIn = h('input', { id: 'unitid', type: 'text', value: nextId(kind === AED ? 'AED' : 'FE'), autocomplete: 'off', autocapitalize: 'characters' });
    var loc = h('input', { id: 'loc', type: 'text', autocomplete: 'off' });
    root.appendChild(h('label', { for: 'kind' }, 'What is it?')); root.appendChild(kSel);
    root.appendChild(h('label', { for: 'bld' }, 'Place')); root.appendChild(bSel);
    var fl = floorPicker(addDraft.floor); root.appendChild(fl.el);
    root.appendChild(h('label', { for: 'unitid' }, 'Unit number (change it to match the number painted on the unit)')); root.appendChild(idIn);
    root.appendChild(h('label', { for: 'loc' }, 'Location (like "Hall by room 12")')); root.appendChild(loc);
    var typeSel, sizeIn, modelIn, padIn, batIn, annIn, packIn, pedIn;
    if (kind === EXT) {
      typeSel = h('select', { id: 'typ' }); EXT_TYPES.forEach(function (t) { typeSel.appendChild(h('option', { value: t }, t)); });
      sizeIn = h('input', { id: 'siz', type: 'text', placeholder: '5 lb', autocomplete: 'off' });
      root.appendChild(h('label', { for: 'typ' }, 'Type')); root.appendChild(typeSel);
      root.appendChild(h('label', { for: 'siz' }, 'Size (like 5 lb)')); root.appendChild(sizeIn);
      annIn = h('input', { id: 'ann', type: 'date' });
      root.appendChild(h('label', { for: 'ann' }, 'Last annual (from the tag, optional)')); root.appendChild(annIn);
    } else {
      modelIn = h('input', { id: 'mdl', type: 'text', autocomplete: 'off' });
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
    root.appendChild(h('button', { class: 'btn primary', type: 'button', style: 'margin-top:14px', onclick: function () {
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
      addDraft.building = row.building; addDraft.floor = row.floor;
      toast('Saved ' + row.id + '. Add the next one.');
      viewAdd();
    } }, 'Save'));
    root.appendChild(h('button', { class: 'btn quiet', type: 'button', onclick: function () { location.hash = '#/b/' + encodeURIComponent(bSel.value || ''); } }, 'Done adding'));
    main.replaceChildren(root);
  }

  function viewSettings() {
    setHead('Settings', '#/');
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
    var hash = location.hash || '#/', parts = hash.replace(/^#\//, '').split('/');
    var arg = parts[1] ? decodeURIComponent(parts[1]) : '';
    switch (parts[0]) {
      case 'b': viewBuilding(arg); break;
      case 'u': viewUnit(arg); break;
      case 'add': viewAdd(arg); break;
      case 'place': viewAddPlace(); break;
      case 'move': viewMove(arg); break;
      case 'settings': viewSettings(); break;
      default: viewHome();
    }
  }

  // After a background sync, redraw only list screens so a half-typed note or form is never wiped.
  function softRender() {
    var hash = location.hash || '#/';
    var typing = document.activeElement && document.activeElement.id === 'search';
    if (!typing && (hash === '#/' || hash.indexOf('#/b/') === 0)) render(); else renderBadge();
  }

  // Re-render on navigation only; flush/pull call render() themselves when data changes.
  window.addEventListener('hashchange', function () { searchQ = ''; render(); main.focus(); window.scrollTo(0, 0); });
  window.addEventListener('online', syncAll);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') syncAll(); });
  setInterval(function () { if (S.queue.length) flush(); }, 30000);

  // Test hook: lets the browser tests read state without poking at storage.
  window.__smc = { state: function () { return S; }, flush: flush, pull: pull, version: VERSION };

  pruneChecks(); save(); render();
  syncAll();

  if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
    navigator.serviceWorker.register('sw.js').catch(function () { /* app still works, just no offline start */ });
  }
})();
