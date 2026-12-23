// The Google Apps Script that turns a private Google Sheet into the shared store for
// every phone. The app fills in the key when the doctor copies it (see js/sync.js).
// Kept as text: it runs in Google Apps Script, not in the app.
export const GAS_SCRIPT = String.raw`// Doctracker sync script for Google Sheets.
// Paste into Extensions > Apps Script of a PRIVATE Google Sheet, then
// Deploy > New deployment > Web app: Execute as "Me", Who has access "Anyone".
// The key below protects the Sheet: only an app that knows it can read or write.
// Keep the Sheet private and do not share this script or the key.
// Each tab holds one kind of record. The "json" column is what the app reads back;
// the other columns are for reading only. Edits made in the Sheet are not read back.
var KEY = '__KEY__';
var BASE = ['id', 'at', 'seq', 'deleted', 'json'];
var MAX_JSON = 49000;

function doGet() { return out({ ok: true, app: 'doctracker' }); }

function doPost(e) {
  var req;
  try { req = JSON.parse(e.postData.contents); } catch (x) { return out({ ok: false, error: 'bad request' }); }
  if (KEY.indexOf('__') === 0) return out({ ok: false, error: 'This script has no key. Copy it again from the app.' });
  if (!req || req.key !== KEY) return out({ ok: false, error: 'wrong key' });
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return out({ ok: false, error: 'busy' });
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (req.op === 'info') return out(info(ss));
    if (req.op === 'push') return out(push(ss, req.changes || []));
    if (req.op === 'pull') return out(pull(ss, req.stores || [], Number(req.since) || 0, Math.min(Number(req.limit) || 500, 2000)));
    return out({ ok: false, error: 'unknown request' });
  } catch (err) {
    return out({ ok: false, error: String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}

function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function okName(n) { return typeof n === 'string' && /^[A-Za-z]{1,40}$/.test(n); }

function tab(ss, name, create) {
  var sh = ss.getSheetByName(name);
  if (!sh && create) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, BASE.length).setNumberFormat('@').setValues([BASE]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function rows(sh) {
  var v = sh.getDataRange().getValues();
  var head = v[0].map(String);
  return { head: head, body: v.slice(1) };
}

// A tab whose header row is missing (an earlier write failed, or it was cleared by
// hand) gets it back before anything is written to it.
function withHeader(sh) {
  var t = rows(sh);
  if (t.head.indexOf('id') < 0 && !t.body.some(function (r) { return r.join('') !== ''; })) {
    sh.getRange(1, 1, 1, BASE.length).setNumberFormat('@').setValues([BASE]);
    t = rows(sh);
  }
  return t;
}

// The sequence number orders every write, so each phone asks only for what is new.
function lastSeq(ss) {
  var p = PropertiesService.getScriptProperties();
  var n = Number(p.getProperty('seq')) || 0;
  if (!n) {
    ss.getSheets().forEach(function (sh) {
      var t = rows(sh);
      var c = t.head.indexOf('seq');
      if (c < 0) return;
      t.body.forEach(function (r) { n = Math.max(n, Number(r[c]) || 0); });
    });
  }
  return n;
}

function isDel(v) { return v === true || v === 1 || String(v) === '1' || String(v).toUpperCase() === 'TRUE'; }

// Readable copy of a value. Text that a spreadsheet would run as a formula is kept as text.
function cell(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  var s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s.length > 5000) s = s.slice(0, 5000) + '…';
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function readable(data) {
  var o = {};
  if (!data || typeof data !== 'object') return o;
  Object.keys(data).forEach(function (k) {
    if (k === 'id' || k.charAt(0) === '_' || k === 'enc') return;
    var v = data[k];
    var name = BASE.indexOf(k) >= 0 ? 'record ' + k : k; // never overwrite the script's own columns
    if (/Paise$/.test(k) && typeof v === 'number') o[name.replace(/Paise$/, ' (Rs)')] = v / 100;
    else o[name] = cell(v);
  });
  return o;
}

function about(ss) {
  if (ss.getSheetByName('About')) return;
  var sh = ss.insertSheet('About');
  sh.getRange(1, 1, 4, 1).setValues([
    ['Doctracker data. Written by the app on your phones.'],
    ['Each tab holds one kind of record. The json column is what the phones read back.'],
    ['Edits made in this Sheet are NOT read back by the app: make changes in the app.'],
    ['Keep this Sheet private. It contains patient details in readable form.']
  ]);
}

function push(ss, changes) {
  about(ss);
  var props = PropertiesService.getScriptProperties();
  var seq = lastSeq(ss);
  var byStore = {};
  var skipped = [];
  changes.forEach(function (c) {
    if (!c || !okName(c.store) || typeof c.id !== 'string' || !c.id) return;
    (byStore[c.store] = byStore[c.store] || []).push(c);
  });
  Object.keys(byStore).forEach(function (store) {
    var sh = tab(ss, store, true);
    var t = withHeader(sh);
    if (t.head.indexOf('id') < 0 || t.head.indexOf('json') < 0) throw new Error('The ' + store + ' tab has no id/json columns. Restore its first row.');
    var head = t.head.slice(), body = t.body;
    var col = {};
    head.forEach(function (h, i) { col[h] = i; });
    var where = {};
    body.forEach(function (r, i) { where[String(r[col.id])] = i; });
    var first = body.length;
    byStore[store].forEach(function (c) {
      var at = Number(c.at) || 0;
      var i = where[c.id];
      if (i !== undefined && Number(body[i][col.at]) >= at) return; // the Sheet already has this or a newer version
      var json = c.del ? '' : JSON.stringify(c.data || {});
      if (json.length > MAX_JSON) { skipped.push(c.store + '/' + c.id); return; }
      var view = c.del ? {} : readable(c.data);
      Object.keys(view).forEach(function (k) { if (col[k] === undefined) { col[k] = head.length; head.push(k); } });
      var r = [];
      for (var j = 0; j < head.length; j++) r.push('');
      r[col.id] = c.id; r[col.at] = at; r[col.seq] = ++seq; r[col.deleted] = c.del ? 1 : ''; r[col.json] = json;
      Object.keys(view).forEach(function (k) { r[col[k]] = view[k]; });
      if (i === undefined) { where[c.id] = body.length; i = body.length; body.push(r); } else body[i] = r;
      first = Math.min(first, i);
    });
    // Save the sequence number before writing, so a write that fails partway never
    // leads to numbers being given out twice (phones would skip the second rows).
    props.setProperty('seq', String(seq));
    if (first < body.length) {
      var block = body.slice(first).map(function (r) { while (r.length < head.length) r.push(''); return r; });
      sh.getRange(first + 2, 1, block.length, head.length).setNumberFormat('@').setValues(block);
    }
    if (head.length > t.head.length) sh.getRange(1, 1, 1, head.length).setNumberFormat('@').setValues([head]);
  });
  props.setProperty('seq', String(seq));
  return { ok: true, seq: seq, skipped: skipped };
}

function pull(ss, stores, since, limit) {
  var found = [];
  stores.forEach(function (store) {
    if (!okName(store)) return;
    var sh = tab(ss, store, false);
    if (!sh) return;
    var t = rows(sh);
    var c = {};
    t.head.forEach(function (h, i) { c[h] = i; });
    t.body.forEach(function (r) {
      var s = Number(r[c.seq]) || 0;
      if (s <= since || !r[c.id]) return;
      var data = null;
      if (!isDel(r[c.deleted])) {
        try { data = JSON.parse(String(r[c.json])); } catch (x) { return; }
      }
      found.push({ store: store, id: String(r[c.id]), at: Number(r[c.at]) || 0, seq: s, del: isDel(r[c.deleted]) ? 1 : 0, data: data });
    });
  });
  found.sort(function (a, b) { return a.seq - b.seq; });
  var page = found.slice(0, limit);
  return { ok: true, rows: page, more: found.length > limit, last: page.length ? page[page.length - 1].seq : since };
}

function info(ss) {
  var tabs = {};
  var keys = null;
  ss.getSheets().forEach(function (sh) {
    var t = rows(sh);
    if (t.head.indexOf('json') < 0) return;
    tabs[sh.getName()] = t.body.length;
    if (sh.getName() === 'meta') {
      var c = t.head.indexOf('json');
      var ci = t.head.indexOf('id');
      t.body.forEach(function (r) { if (String(r[ci]) === 'keys' && r[c]) { try { keys = JSON.parse(String(r[c])); } catch (x) {} } });
    }
  });
  return { ok: true, seq: lastSeq(ss), tabs: tabs, keys: keys };
}`;
