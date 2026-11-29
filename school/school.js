// ═══════════════════════════════════════════════════════════════════════
//  OSKAR AT SCHOOL — simple TA companion for Oskar's River
//
//  • Offline-first: every log is saved on the phone immediately and sent to
//    Supabase when there is signal (outbox, replayed in order on reconnect).
//  • Same maths as the River app: IOB/COB curves, time-of-day I:C / ISF /
//    target from the latest therapy_history row, 0.5u pen rounding,
//    the same eat-wait rule.
//  • Writes the same `events` rows the River app reads, so everything the
//    TA logs shows up on the family phones.
// ═══════════════════════════════════════════════════════════════════════
(function () {
'use strict';

// ── CONFIG ─────────────────────────────────────────────────────────────
var SB_URL = 'https://oafnrfxypmllyvdewztm.supabase.co';
var SB_KEY = 'sb_publishable_MFxi8_3Nsj4O-8_oSG8a7Q_OwpnjKWy';
var PROXY  = 'https://orange-surf-6f98.john-king-uk.workers.dev';
var P = 'school_';                  // localStorage prefix (shares origin with River)
var SYNC_MS = 60000;

// ── STORAGE ────────────────────────────────────────────────────────────
function load(k, d) { try { var v = localStorage.getItem(P + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
function save(k, v) { try { localStorage.setItem(P + k, JSON.stringify(v)); } catch (e) {} }

var deviceId = load('device', null);
if (!deviceId) { deviceId = 'school_' + Math.random().toString(36).slice(2, 9); save('device', deviceId); }

var DEFAULT_SETTINGS = {
  taName: '', lunchTime: '12:00', breakTime: '10:30', parentPhone: '',
  topupItem: '', topupBelow: 4.5, freeSnackG: 0,
  nsUrl: '', nsToken: ''
};
var settings = Object.assign({}, DEFAULT_SETTINGS, load('settings', {}));

var THERAPY_DEFAULT = {
  hypoThreshold: 3.9, hypoCarbs: 15, recheckMins: 15, dia: 150,
  insulins: [{ name: 'Novorapid', peakMins: 75, diaMins: 240, active: true, isDefault: true }],
  ratios: [
    { start: '00:00', end: '06:30', ic: 20.0, isf: 6.0, target: 5.5 },
    { start: '06:30', end: '09:30', ic:  6.0, isf: 6.0, target: 5.5 },
    { start: '09:30', end: '11:30', ic: 15.0, isf: 6.0, target: 5.5 },
    { start: '11:30', end: '15:00', ic: 11.5, isf: 6.0, target: 5.5 },
    { start: '15:00', end: '16:30', ic: 15.0, isf: 6.0, target: 5.5 },
    { start: '16:30', end: '19:30', ic: 11.0, isf: 6.0, target: 5.5 },
    { start: '19:30', end: '24:00', ic: 16.0, isf: 6.0, target: 5.5 }
  ]
};
var therapy  = load('therapy', null) || THERAPY_DEFAULT;
var foods    = load('foods', []);          // food library (mirror of library.food_library)
var foodAdds = load('food_adds', []);      // foods added here, not yet merged into remote library
var readings = load('readings', []);       // [{t,bg,trend}]
var remote   = load('remote_events', []);  // events from Supabase (last 24h)
var mine     = load('events', []);         // events logged on this phone [{...row, sent}]
var lunches  = load('lunches', {});        // { 'YYYY-MM-DD': {items,eatTime,note} }
var outbox   = load('outbox', []);         // [{key, method, path, prefer, body}]
var timer    = load('timer', null);        // {kind, until, label, startedAt}
var lastSync = load('last_sync', 0);
var lastErr  = '';

// River app on the same device? Reuse its CGM + therapy if this phone has none.
(function adoptRiver() {
  try {
    if (!settings.nsUrl) {
      var cfg = JSON.parse(localStorage.getItem('river_cgm_cfg') || 'null');
      if (cfg && cfg.sourceId === 'nightscout' && cfg.fields && cfg.fields.url) {
        settings.nsUrl = cfg.fields.url; settings.nsToken = cfg.fields.token || '';
      }
    }
    if (!load('therapy', null)) {
      var tr = JSON.parse(localStorage.getItem('river_treatment') || 'null');
      if (tr && tr.ratios) therapy = normTherapy(tr);
    }
    if (!foods.length) {
      var fl = JSON.parse(localStorage.getItem('river_food_lib') || '[]');
      if (fl.length) foods = fl;
    }
  } catch (e) {}
})();

// One-tap setup link: …/school/#setup=<base64 json>
(function readSetupLink() {
  var m = location.hash.match(/setup=([^&]+)/);
  if (!m) return;
  try {
    var cfg = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(m[1])))));
    Object.keys(DEFAULT_SETTINGS).forEach(function (k) { if (cfg[k] != null && cfg[k] !== '') settings[k] = cfg[k]; });
    save('settings', settings);
    setTimeout(function () { toast('Phone set up ✓'); }, 400);
  } catch (e) { setTimeout(function () { toast('Setup link not recognised'); }, 400); }
  history.replaceState(null, '', location.pathname + location.search);
})();

function normTherapy(r) {
  // Accepts a therapy_history row or a River _TREATMENT object
  var ins = (Array.isArray(r.insulins) && r.insulins.length) ? r.insulins : null;
  if (!ins) ins = [{ name: r.bolus_type || r.bolusType || 'Novorapid', diaMins: r.dia || 240, active: true, isDefault: true }];
  return {
    hypoThreshold: r.hypo_threshold || r.hypoThreshold || 3.9,
    hypoCarbs:     r.hypo_carbs || r.hypoCarbs || 15,
    recheckMins:   r.hypo_recheck_mins || 15,
    dia:           r.dia || 150,
    insulins:      ins,
    ratios:        r.ratios || THERAPY_DEFAULT.ratios
  };
}

// ── MATHS (mirrors River app.js) ───────────────────────────────────────
var INSULIN_PROFILES = {
  Novorapid: { peakMins: 75, diaMins: 240 }, Fiasp: { peakMins: 55, diaMins: 210 },
  Humalog: { peakMins: 75, diaMins: 240 }, Apidra: { peakMins: 70, diaMins: 240 },
  Lyumjev: { peakMins: 50, diaMins: 210 }
};
var _normCache = {};
function iobShape(m, dia, peak) {
  dia = dia || 240; peak = peak || dia * 0.3125;
  if (m <= 0) return 1; if (m >= dia) return 0;
  var tail = dia - peak, key = dia + '_' + peak, x, d = 0;
  if (!_normCache[key]) { var n = 0; for (x = 0; x < dia; x += 2) n += (x <= peak ? x / peak : Math.max(0, 1 - (x - peak) / tail)) * 2; _normCache[key] = n; }
  for (x = 0; x < m; x += 2) d += (x <= peak ? x / peak : Math.max(0, 1 - (x - peak) / tail)) * 2;
  return Math.max(0, 1 - Math.min(1, d / _normCache[key]));
}
function cobF(m, gi) {
  gi = gi || 60;
  if (m <= 0) return 1; if (m >= 240) return 0;
  var pk = Math.max(20, 95 - gi), s = pk / 2.2, z = (m - pk) / s;
  return Math.max(0, 1 - Math.min(1, 0.5 * (1 + Math.tanh(0.7978845608 * (z + 0.044715 * z * z * z)))));
}
function defaultInsulin() {
  var l = therapy.insulins || [];
  return l.find(function (i) { return i.isDefault; }) || l[0] || { name: 'Novorapid' };
}
function insulinProfile(name) {
  name = name || defaultInsulin().name;
  var base = INSULIN_PROFILES[name] || INSULIN_PROFILES.Novorapid;
  var c = (therapy.insulins || []).find(function (i) { return i.name === name; }) || {};
  return { diaMins: c.diaMins || base.diaMins, peakMins: c.peakMins || base.peakMins };
}
function iobF(m, name) { var p = insulinProfile(name); return iobShape(m, p.diaMins, p.peakMins); }
function hhmm(t) { var d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function pad(n) { return (n < 10 ? '0' : '') + n; }
function seg(t) {
  var r = therapy.ratios || THERAPY_DEFAULT.ratios, h = hhmm(t || Date.now());
  for (var i = 0; i < r.length; i++) { var e = r[i].end === '24:00' ? '99:99' : r[i].end; if (h >= r[i].start && h < e) return r[i]; }
  return r[r.length - 1];
}
function IC(t) { return seg(t).ic || 12; }
function ISF(t) { return seg(t).isf || 6.5; }
function TGT(t) { return seg(t).target || 6.0; }
function round05(u) { return Math.round(u / 0.5) * 0.5; }

// Same rule as River suggestEatWait(): team max 20 min, GI-adjusted
function eatWait(bg, gi) {
  gi = gi || 60;
  var adj = gi >= 70 ? -5 : gi <= 40 ? 5 : 0, base;
  if (bg > 10) base = 20; else if (bg > 7) base = 15; else if (bg > 5) base = 10; else base = 0;
  return Math.max(0, Math.min(20, base + adj));
}

// ── EVENTS ─────────────────────────────────────────────────────────────
function allEvents() {
  var by = {};
  remote.forEach(function (e) { by[e.t] = e; });
  mine.forEach(function (e) { if (!e.deleted) by[e.t] = e; else delete by[e.t]; });
  return Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return a.t - b.t; });
}
function isBolus(e) { return (e.u || 0) > 0 && e.note !== 'basal'; }
function isCarb(e) { return (e.c || 0) > 0 && e.note !== 'prick' && e.note !== 'food_library'; }

// Same as River dataAt(): 6h floor, IOB per-insulin curve, COB default GI curve
function mana(t) {
  var iob = 0, cob = 0, floor = Date.now() - 6 * 3600000;
  allEvents().forEach(function (e) {
    if (e.t < floor) return;
    var m = (t - e.t) / 60000;
    if (m < 0 || m > 240) return;
    if (isBolus(e)) iob += e.u * iobF(m, e.insulin_type);
    if (isCarb(e)) cob += e.c * cobF(m);
  });
  return { iob: iob, cob: cob };
}

// Latest blood glucose: newest of CGM vs finger prick
function pricks() {
  return allEvents().filter(function (e) { return e.note === 'prick' && (e.value || e.gi); })
    .map(function (e) { return { t: e.t, bg: +(e.value || e.gi) }; });
}
function latestCGM() { return readings.length ? readings[readings.length - 1] : null; }
function currentBG() {
  var c = latestCGM(), p = pricks().slice(-1)[0], now = Date.now();
  var cOk = c && now - c.t < 20 * 60000, pOk = p && now - p.t < 20 * 60000;
  if (pOk && (!cOk || p.t > c.t)) return { bg: p.bg, t: p.t, src: 'finger prick' };
  if (cOk) return { bg: c.bg, t: c.t, src: 'CGM' };
  return null;
}
// mmol/L per minute from the last ~15 min of CGM
function slope() {
  var now = Date.now(), pts = readings.filter(function (r) { return now - r.t < 20 * 60000; });
  if (pts.length < 2) return 0;
  var n = pts.length, mx = 0, my = 0, sxy = 0, sxx = 0;
  pts.forEach(function (p) { mx += p.t / 60000; my += p.bg; }); mx /= n; my /= n;
  pts.forEach(function (p) { var x = p.t / 60000 - mx; sxy += x * (p.bg - my); sxx += x * x; });
  return sxx ? Math.max(-0.3, Math.min(0.3, sxy / sxx)) : 0;
}
// Rough forecast M minutes ahead: damped trend + insulin & carb still to act
function forecast(bg, M, extra) {
  var now = Date.now(), isf = ISF(now), ic = IC(now), drop = 0, rise = 0;
  var evs = allEvents().concat(extra || []);
  evs.forEach(function (e) {
    var a = (now - e.t) / 60000;
    if (a > 240) return;
    if (isBolus(e)) drop += e.u * (iobF(a, e.insulin_type) - iobF(a + M, e.insulin_type)) * isf;
    if (isCarb(e)) rise += e.c * (cobF(a) - cobF(a + M)) * isf / ic;
  });
  var trend = slope() * Math.min(M, 15) * 0.5;
  return Math.max(1.5, bg + trend - drop + rise);
}

var ARROWS = { DoubleUp: '⇈', SingleUp: '↑', FortyFiveUp: '↗', Flat: '→', FortyFiveDown: '↘', SingleDown: '↓', DoubleDown: '⇊' };
function arrowFromSlope(s) { return s > 0.11 ? '↑' : s > 0.05 ? '↗' : s < -0.11 ? '↓' : s < -0.05 ? '↘' : '→'; }
function bgClass(bg) { return bg == null ? 'bg-none' : bg < therapy.hypoThreshold ? 'bg-low' : bg > 10 ? 'bg-high' : 'bg-ok'; }
function ago(t) { var m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m === 1 ? '1 min ago' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; }
function todayKey(off) { var d = new Date(Date.now() + (off || 0) * 86400000); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function timeToday(hm) { var p = (hm || '12:00').split(':'), d = new Date(); d.setHours(+p[0], +p[1], 0, 0); return d.getTime(); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

// ── FOODS ──────────────────────────────────────────────────────────────
function allFoods() {
  var names = {}, out = [];
  foods.concat(foodAdds).forEach(function (f) { if (f && f.name && !names[f.name.toLowerCase()]) { names[f.name.toLowerCase()] = 1; out.push(f); } });
  return out;
}
function unitG(f) { return f.g_each || f.g_serv || 100; }
function carbsFor(f, qty) { return Math.round(f.c100 * unitG(f) * qty / 100 * 10) / 10; }
function hypoFoods() { return allFoods().filter(function (f) { return f.cat === 'hypo'; }); }
function topupFood() {
  var h = hypoFoods(), pick = settings.topupItem && h.find(function (f) { return f.name === settings.topupItem; });
  return pick || h.find(function (f) { return /jelly.?bean/i.test(f.name); }) ||
         h.find(function (f) { return /jelly/i.test(f.name); }) || h[0] ||
         { name: 'Jelly beans (each)', c100: 90, gi: 90, cat: 'hypo', g_each: 1.1, g_serv: 1.1 };
}
function usage() { return load('usage', {}); }
function bump(name) { var u = usage(); u[name] = (u[name] || 0) + 1; save('usage', u); }

// ── OUTBOX / SYNC ──────────────────────────────────────────────────────
function sb(path, opts) {
  opts = opts || {};
  return fetch(SB_URL + '/rest/v1/' + path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY, Prefer: opts.prefer || 'return=minimal' },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  }).then(function (r) {
    if (!r.ok) return r.text().then(function (t) { var e = new Error('HTTP ' + r.status + ' ' + t.slice(0, 100)); e.http = r.status; throw e; });
    return r.status === 204 ? null : r.text().then(function (t) { try { return t ? JSON.parse(t) : null; } catch (e) { return null; } });
  });
}
function queue(job) {
  // Collapse repeated writes to the same key (e.g. lunch edited twice offline)
  outbox = outbox.filter(function (j) { return j.key !== job.key; });
  job.queuedAt = Date.now();
  outbox.push(job); save('outbox', outbox);
  renderSync();
  flush();
}
var flushing = false;
function flush() {
  if (flushing || !outbox.length) return Promise.resolve();
  flushing = true;
  var run = function () {
    if (!outbox.length) return Promise.resolve();
    var job = outbox[0];
    return sb(job.path, { method: job.method, prefer: job.prefer, body: job.body }).then(function () {
      done(job, true); return run();
    }, function (e) {
      if (e.http) { console.warn('[school outbox] server rejected', job.key, e.message); lastErr = e.message; done(job, false); return run(); }
      throw e; // network — stop, retry later
    });
  };
  function done(job, ok) {
    outbox.shift(); save('outbox', outbox);
    if (job.eventT) {
      var ev = mine.find(function (e) { return e.t === job.eventT; });
      if (ev) { ev.sent = ok; if (!ok) ev.failed = true; save('events', mine); }
    }
  }
  return run().catch(function () {}).then(function () { flushing = false; renderSync(); renderLog(); });
}
function eventRow(e) {
  var row = { t: e.t, c: e.c || 0, u: e.u || 0, gi: e.gi == null ? null : e.gi, note: e.note || null,
              items: e.items || null, device_id: deviceId, logged_by: e.logged_by,
              updated_at: new Date().toISOString() };
  ['value', 'insulin_type', 'suggested_units', 'pre_bg', 'ic_ratio', 'isf'].forEach(function (k) { if (e[k] != null) row[k] = e[k]; });
  return row;
}
function uniqueT(t) {
  var taken = {}; allEvents().forEach(function (e) { taken[e.t] = 1; });
  t = Math.round(t); while (taken[t]) t++; return t;
}
function logEvent(e) {
  e.t = uniqueT(e.t || Date.now());
  e.logged_by = 'school' + (settings.taName ? ':' + settings.taName : '');
  e.sent = false;
  mine.push(e);
  mine = mine.filter(function (x) { return x.t > Date.now() - 3 * 86400000 || !x.sent; });
  save('events', mine);
  queue({ key: 'ev:' + e.t, eventT: e.t, method: 'POST', path: 'events?on_conflict=t',
          prefer: 'resolution=merge-duplicates,return=minimal', body: [eventRow(e)] });
  render();
  return e;
}
function undoEvent(t) {
  var e = mine.find(function (x) { return x.t === t; });
  if (!e) return;
  var wasQueued = outbox.some(function (j) { return j.key === 'ev:' + t; });
  if (wasQueued) { outbox = outbox.filter(function (j) { return j.key !== 'ev:' + t; }); save('outbox', outbox); mine = mine.filter(function (x) { return x.t !== t; }); }
  else { e.deleted = true; queue({ key: 'del:' + t, method: 'DELETE', path: 'events?t=eq.' + t }); }
  remote = remote.filter(function (x) { return x.t !== t; }); save('remote_events', remote);
  save('events', mine);
  if (timer && timer.eventT === t) { timer = null; save('timer', null); }
  toast('Removed'); render();
}
function libUpsert(key, value) {
  queue({ key: 'lib:' + key, method: 'POST', path: 'library?on_conflict=key', prefer: 'resolution=merge-duplicates,return=minimal',
          body: [{ key: key, value: value, updated_at: new Date().toISOString(), updated_by: deviceId }] });
}

// CGM — Nightscout via the River proxy first, Supabase readings as fallback
function fetchCGM() {
  var nsP;
  if (settings.nsUrl) {
    var base = settings.nsUrl.replace(/\/+$/, ''), target = base + '/api/v1/entries.json?count=60&token=' + encodeURIComponent(settings.nsToken || '');
    nsP = fetch(PROXY + '/?url=' + encodeURIComponent(target)).then(function (r) {
      if (!r.ok) throw new Error('CGM ' + r.status); return r.json();
    }).then(function (d) {
      return (Array.isArray(d) ? d : []).filter(function (e) { return e.sgv; }).map(function (e) {
        return { t: e.date, bg: +(e.sgv / 18).toFixed(1), trend: e.direction || '' };
      });
    });
  } else nsP = Promise.reject(new Error('no CGM set up'));
  return nsP.catch(function (err) {
    return sb('readings?t=gte.' + (Date.now() - 4 * 3600000) + '&order=t.asc&limit=100').then(function (rows) {
      if (!rows || !rows.length) throw err;
      return rows.map(function (r) { return { t: r.t, bg: r.bg, trend: r.trend || '' }; });
    });
  }).then(function (list) {
    var by = {}; readings.concat(list).forEach(function (r) { if (r.bg > 0) by[Math.round(r.t / 60000)] = r; });
    var cut = Date.now() - 6 * 3600000;
    readings = Object.keys(by).map(function (k) { return by[k]; }).filter(function (r) { return r.t > cut; }).sort(function (a, b) { return a.t - b.t; });
    save('readings', readings);
  });
}
function pullAll() {
  var jobs = [];
  jobs.push(fetchCGM().catch(function (e) { lastErr = e.message; }));
  jobs.push(sb('therapy_history?order=t.desc&limit=1&select=ratios,bolus_type,insulins,hypo_threshold,hypo_carbs,hypo_recheck_mins,dia').then(function (rows) {
    if (rows && rows[0]) { therapy = normTherapy(rows[0]); save('therapy', therapy); }
  }).catch(function () {}));
  jobs.push(sb('events?t=gte.' + (Date.now() - 24 * 3600000) + '&order=t.asc&limit=600&select=t,c,u,gi,note,items,value,insulin_type,logged_by').then(function (rows) {
    if (!Array.isArray(rows)) return;
    pullOk = true;
    remote = rows.filter(function (r) { return r.note !== 'food_library'; });
    save('remote_events', remote);
    var have = {}; remote.forEach(function (r) { have[r.t] = 1; });
    mine.forEach(function (e) { if (have[e.t]) e.sent = true; });
    // Deleted here + gone from server → forget it
    mine = mine.filter(function (e) { return !(e.deleted && !have[e.t] && !outbox.some(function (j) { return j.key === 'del:' + e.t; })); });
    save('events', mine);
  }).catch(function () {}));
  var keys = ['food_library', 'school_settings', 'school_lunch_' + todayKey(0), 'school_lunch_' + todayKey(1)];
  jobs.push(sb('library?key=in.(' + keys.join(',') + ')&select=key,value').then(function (rows) {
    (rows || []).forEach(function (r) {
      var v = r.value; if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return; } }
      if (r.key === 'food_library' && Array.isArray(v)) { foods = v; save('foods', foods); return mergeFoodAdds(v); }
      if (r.key === 'school_settings' && v && !outbox.some(function (j) { return j.key === 'lib:school_settings'; })) {
        ['lunchTime', 'breakTime', 'parentPhone', 'topupItem', 'topupBelow', 'freeSnackG'].forEach(function (k) { if (v[k] != null) settings[k] = v[k]; });
        save('settings', settings);
      }
      var m = r.key.match(/^school_lunch_(\d{4}-\d\d-\d\d)$/);
      if (m && v && !outbox.some(function (j) { return j.key === 'lib:' + r.key; })) { lunches[m[1]] = v; }
    });
    Object.keys(lunches).forEach(function (d) { if (d < todayKey(-2)) delete lunches[d]; });
    save('lunches', lunches);
  }).catch(function () {}));
  return Promise.all(jobs);
}
// Foods added on this phone are merged into the shared library against a
// fresh copy (never overwrite someone else's newer additions).
function mergeFoodAdds(remoteLib) {
  if (!foodAdds.length) return;
  var have = {}; remoteLib.forEach(function (f) { have[(f.name || '').toLowerCase()] = 1; });
  var add = foodAdds.filter(function (f) { return !have[f.name.toLowerCase()]; });
  if (!add.length) { foodAdds = []; save('food_adds', foodAdds); return; }
  var merged = remoteLib.concat(add.map(function (f) { var c = Object.assign({}, f); delete c.pending; return c; }));
  return sb('library?on_conflict=key', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal',
    body: [{ key: 'food_library', value: merged, updated_at: new Date().toISOString(), updated_by: deviceId }] })
    .then(function () { foods = merged; save('foods', foods); foodAdds = []; save('food_adds', foodAdds); });
}
var syncing = false, pullOk = false;
function syncNow(manual) {
  if (syncing) return;
  syncing = true; renderSync();
  pullOk = false;
  flush().then(pullAll).then(function () {
    if (pullOk) { lastSync = Date.now(); save('last_sync', lastSync); }
  }).catch(function () {}).then(function () {
    syncing = false; render();
    if (manual) toast(outbox.length ? outbox.length + ' still waiting for signal' : 'Up to date ✓');
  });
}

// ── UI HELPERS ─────────────────────────────────────────────────────────
var $ = function (id) { return document.getElementById(id); };
function toast(msg) { var el = $('toast'); el.textContent = msg; el.classList.add('show'); clearTimeout(toast._t); toast._t = setTimeout(function () { el.classList.remove('show'); }, 2600); }
function buzz(p) { try { navigator.vibrate && navigator.vibrate(p || 40); } catch (e) {} }

var sheetEl, overlayEl;
function openSheet(html, onMount) {
  closeSheet(true);
  overlayEl = document.createElement('div'); overlayEl.className = 'overlay'; overlayEl.onclick = function () { closeSheet(); };
  sheetEl = document.createElement('div'); sheetEl.className = 'sheet';
  sheetEl.innerHTML = '<div class="inner"><div class="grab"></div>' + html + '</div>';
  document.body.appendChild(overlayEl); document.body.appendChild(sheetEl);
  requestAnimationFrame(function () { overlayEl.classList.add('show'); sheetEl.classList.add('show'); });
  if (onMount) onMount(sheetEl);
}
function setSheet(html, onMount) { if (!sheetEl) return openSheet(html, onMount); sheetEl.querySelector('.inner').innerHTML = '<div class="grab"></div>' + html; sheetEl.scrollTop = 0; if (onMount) onMount(sheetEl); }
function closeSheet(now) {
  var s = sheetEl, o = overlayEl; sheetEl = overlayEl = null;
  if (!s) return;
  if (now) { s.remove(); o.remove(); return; }
  s.classList.remove('show'); o.classList.remove('show');
  setTimeout(function () { s.remove(); o.remove(); }, 260);
}

// ── RENDER ─────────────────────────────────────────────────────────────
function render() { renderHero(); renderBanners(); renderTiles(); renderLog(); renderSync(); drawRiver(); }

function renderHero() {
  var c = latestCGM(), cur = currentBG(), m = mana(Date.now());
  var shown = cur || (c ? { bg: c.bg, t: c.t, src: 'CGM' } : null);
  var num = $('bgnum'), meta = $('bgmeta');
  if (shown) {
    var arrow = (shown.src === 'CGM' && c && ARROWS[c.trend]) || (shown.src === 'CGM' ? arrowFromSlope(slope()) : '◆');
    num.className = 'bgnum ' + bgClass(shown.bg);
    num.innerHTML = shown.bg.toFixed(1) + '<span class="arrow">' + arrow + '</span>';
    var stale = Date.now() - shown.t > 20 * 60000;
    meta.className = 'bgmeta' + (stale ? ' stale' : '');
    meta.textContent = stale ? 'old reading (' + ago(shown.t) + ') — do a finger prick' : (shown.src === 'CGM' ? 'CGM · ' : 'finger prick · ') + ago(shown.t);
  } else {
    num.className = 'bgnum bg-none'; num.innerHTML = '—<span class="arrow"></span>';
    meta.className = 'bgmeta stale';
    meta.textContent = settings.nsUrl ? 'no CGM reading — do a finger prick' : 'CGM not set up · ✦ → Settings';
  }
  $('iob').textContent = m.iob.toFixed(1) + 'u';
  $('cob').textContent = Math.round(m.cob) + 'g';
}

function renderBanners() {
  var h = '', now = Date.now(), cur = currentBG();
  if (timer) {
    var left = timer.until - now;
    if (left > 0) {
      var mm = Math.floor(left / 60000), ss = Math.floor(left / 1000) % 60;
      h += '<div class="banner timer"><div><b>' + esc(timer.label) + '</b><div class="small">at ' + hhmm(timer.until) + '</div></div><div class="big">' + mm + ':' + pad(ss) + '</div></div>';
    } else if (now - timer.until < 30 * 60000) {
      h += '<div class="banner timer done"><div><b>' + esc(timer.doneLabel || 'Time’s up') + '</b><div class="small">' + esc(timer.doneSub || '') + '</div></div>' +
           '<button class="btn go" style="width:auto;margin:0;padding:10px 16px" onclick="S.timerDone()">' + (timer.kind === 'recheck' ? 'Prick now' : 'OK') + '</button></div>';
      if (!timer.buzzed) { timer.buzzed = true; save('timer', timer); buzz([300, 150, 300, 150, 300]); beep(); }
    } else { timer = null; save('timer', null); }
  }
  if (cur && cur.bg < therapy.hypoThreshold) {
    h += '<div class="banner alert" onclick="S.openHypo()"><div><b>Low: ' + cur.bg.toFixed(1) + '</b><div class="small">Treat now — tap for what to give</div></div><span style="margin-left:auto;font-size:26px">›</span></div>';
  }
  var L = lunches[todayKey(0)];
  if (L && L.note) h += '<div class="banner note"><div><b>Note from home</b><div class="small" style="color:var(--text)">' + esc(L.note) + '</div></div></div>';
  if (!settings.nsUrl && !latestCGM()) h += '<div class="banner note" onclick="S.openSettings()"><div><b>Set up CGM</b><div class="small">Ask a parent for the setup link</div></div></div>';
  if (renderBanners._last !== h) { $('banners').innerHTML = h; renderBanners._last = h; }
}

function renderTiles() {
  var L = lunches[todayKey(0)];
  var lt = $('lunch-tile');
  if (L && L.items && L.items.length) {
    var c = L.items.reduce(function (s, i) { return s + (i.carbs || 0); }, 0);
    lt.classList.add('packed');
    $('lunch-sub').textContent = L.items.length + ' item' + (L.items.length > 1 ? 's' : '') + ' · ' + Math.round(c) + 'g carbs';
  } else { lt.classList.remove('packed'); $('lunch-sub').textContent = 'not packed yet — choose foods'; }
  var lunchT = timeToday((L && L.eatTime) || settings.lunchTime), mins = Math.round((lunchT - Date.now()) / 60000);
  $('check-sub').textContent = mins > 0 && mins < 180 ? 'lunch in ' + mins + ' min — check' : 'check before lunch';
}

function eventLabel(e) {
  if (e.note === 'prick') return '🩸 Finger prick ' + (+(e.value || e.gi)).toFixed(1);
  if (/^hypo/.test(e.note || '')) return '⚠️ Hypo treatment ' + Math.round(e.c) + 'g';
  if (isBolus(e)) return '💉 Insulin ' + e.u + 'u';
  if (isCarb(e)) {
    var names = (e.items || []).map(function (i) { return i.name; }).join(', ');
    return '🍽 ' + Math.round(e.c) + 'g' + (names ? ' · ' + names : '');
  }
  return e.note || 'entry';
}
function renderLog() {
  var start = new Date(); start.setHours(0, 0, 0, 0);
  var evs = allEvents().filter(function (e) { return e.t >= start.getTime() && (e.note === 'prick' || isBolus(e) || isCarb(e)); }).reverse();
  if (!evs.length) { $('log').innerHTML = '<div class="empty">Nothing logged yet today.</div>'; return; }
  var mineT = {}; mine.forEach(function (e) { mineT[e.t] = e; });
  $('log').innerHTML = evs.slice(0, 30).map(function (e) {
    var m = mineT[e.t], st = '';
    if (m) st = m.failed ? '<span class="st" style="color:var(--low)">not accepted</span>' : m.sent ? '<span class="st sent">✓ sent</span>' : '<span class="st wait">⇡ waiting</span>';
    else st = '<span class="st" style="color:var(--faint)">' + (/^school/.test(e.logged_by || '') ? 'school' : 'home') + '</span>';
    var undo = m && Date.now() - (m.loggedAt || e.t) < 30 * 60000 ? ' <button class="undo" onclick="S.undo(' + e.t + ')">undo</button>' : '';
    var future = e.t > Date.now() ? ' <span class="small">(eat time)</span>' : '';
    return '<div class="logrow"><span class="tm">' + hhmm(e.t) + '</span><span>' + esc(eventLabel(e)) + future + '</span>' + st + undo + '</div>';
  }).join('');
}

function renderSync() {
  var el = $('sync'); if (!el) return;
  var n = outbox.length, off = navigator.onLine === false;
  if (syncing) { el.className = 'sync'; el.textContent = '↻ syncing'; }
  else if (n) { el.className = 'sync wait'; el.textContent = '⇡ ' + n + ' waiting for signal'; }
  else if (off) { el.className = 'sync off'; el.textContent = 'no signal · saved on phone'; }
  else { el.className = 'sync ok'; el.textContent = lastSync ? '✓ synced ' + hhmm(lastSync) : '✓ ready'; }
  $('foot').innerHTML = 'Everything is saved on this phone first and sent home when there is signal. ' +
    'Advice uses Oskar’s settings from home (I:C 1:' + IC(Date.now()) + ', ISF ' + ISF(Date.now()) + ', target ' + TGT(Date.now()) + '). ' +
    'If something doesn’t look right, ' + (settings.parentPhone ? '<a href="tel:' + esc(settings.parentPhone) + '">call a parent</a>.' : 'call a parent.');
}

// ── RIVER CHART ────────────────────────────────────────────────────────
function drawRiver() {
  var cv = $('river'); if (!cv) return;
  var dpr = window.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (!W) return;
  cv.width = W * dpr; cv.height = H * dpr;
  var x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, H);
  var now = Date.now(), t0 = now - 3 * 3600000, t1 = now + 60 * 60000;
  var tX = function (t) { return (t - t0) / (t1 - t0) * W; };
  var lo = 2, hi = 16, yB = function (bg) { return H - 14 - (Math.min(hi, Math.max(lo, bg)) - lo) / (hi - lo) * (H - 28); };

  // IOB (blue, hangs from top) and COB (amber, rises from bottom) as soft tides
  var step = 5 * 60000, pts = [];
  for (var t = t0; t <= t1; t += step) { var m = mana(t); pts.push({ t: t, iob: m.iob, cob: m.cob }); }
  var maxI = Math.max(2, Math.max.apply(null, pts.map(function (p) { return p.iob; })));
  var maxC = Math.max(30, Math.max.apply(null, pts.map(function (p) { return p.cob; })));
  function tide(key, max, top, col) {
    x.beginPath(); x.moveTo(tX(t0), top ? 0 : H);
    pts.forEach(function (p) { var h = p[key] / max * H * 0.38; x.lineTo(tX(p.t), top ? h : H - h); });
    x.lineTo(tX(t1), top ? 0 : H); x.closePath();
    var g = x.createLinearGradient(0, top ? 0 : H, 0, top ? H * 0.4 : H * 0.6);
    g.addColorStop(0, col.replace('A', '0.38')); g.addColorStop(1, col.replace('A', '0.02'));
    x.fillStyle = g; x.fill();
  }
  tide('iob', maxI, true, 'rgba(79,142,240,A)');
  tide('cob', maxC, false, 'rgba(242,160,61,A)');

  // target corridor
  x.fillStyle = 'rgba(62,207,160,0.07)';
  x.fillRect(0, yB(10), W, yB(therapy.hypoThreshold) - yB(10));
  x.strokeStyle = 'rgba(255,90,110,0.35)'; x.setLineDash([3, 5]); x.beginPath(); x.moveTo(0, yB(therapy.hypoThreshold)); x.lineTo(W, yB(therapy.hypoThreshold)); x.stroke(); x.setLineDash([]);

  // hour ticks
  x.fillStyle = 'rgba(160,180,210,0.35)'; x.font = '10px DM Mono, monospace';
  for (var hT = Math.ceil(t0 / 3600000) * 3600000; hT < t1; hT += 3600000) { x.fillRect(tX(hT), H - 10, 1, 4); x.fillText(hhmm(hT), tX(hT) + 3, H - 3); }
  // now line
  x.strokeStyle = 'rgba(255,255,255,0.18)'; x.beginPath(); x.moveTo(tX(now), 0); x.lineTo(tX(now), H); x.stroke();

  // BG river line
  var rs = readings.filter(function (r) { return r.t >= t0; });
  if (rs.length > 1) {
    x.lineCap = 'round'; x.lineJoin = 'round';
    [[10, 'rgba(62,207,160,0.10)'], [5, 'rgba(62,207,160,0.22)'], [2.2, 'rgba(160,250,215,0.95)']].forEach(function (s) {
      x.lineWidth = s[0]; x.strokeStyle = s[1]; x.beginPath();
      rs.forEach(function (r, i) {
        var px = tX(r.t), py = yB(r.bg);
        if (i && r.t - rs[i - 1].t > 20 * 60000) x.moveTo(px, py); else if (i) x.lineTo(px, py); else x.moveTo(px, py);
      });
      x.stroke();
    });
  }
  // forecast (dotted) from current BG
  var cur = currentBG();
  if (cur) {
    x.setLineDash([2, 5]); x.lineWidth = 2; x.strokeStyle = 'rgba(160,250,215,0.45)'; x.beginPath();
    x.moveTo(tX(now), yB(cur.bg));
    for (var M = 10; M <= 60; M += 10) x.lineTo(tX(now + M * 60000), yB(forecast(cur.bg, M)));
    x.stroke(); x.setLineDash([]);
    // orb at now
    var g = x.createRadialGradient(tX(now), yB(cur.bg), 0, tX(now), yB(cur.bg), 16);
    g.addColorStop(0, 'rgba(200,255,235,0.9)'); g.addColorStop(1, 'rgba(62,207,160,0)');
    x.fillStyle = g; x.beginPath(); x.arc(tX(now), yB(cur.bg), 16, 0, 7); x.fill();
  }
  // events: insulin drops (top), carbs (bottom), pricks (diamonds)
  allEvents().forEach(function (e) {
    if (e.t < t0 || e.t > t1) return;
    var px = tX(e.t);
    if (e.note === 'prick') {
      var bg = +(e.value || e.gi); x.save(); x.translate(px, yB(bg)); x.rotate(Math.PI / 4);
      x.fillStyle = 'rgba(226,71,95,0.95)'; x.fillRect(-4.5, -4.5, 9, 9); x.restore(); return;
    }
    if (isBolus(e)) { x.fillStyle = 'rgba(120,170,255,0.95)'; x.beginPath(); x.arc(px, 10, 4.5, 0, 7); x.fill(); x.fillText(e.u + 'u', px + 7, 14); }
    if (isCarb(e)) { x.fillStyle = /^hypo/.test(e.note || '') ? 'rgba(255,210,63,0.95)' : 'rgba(242,160,61,0.95)'; x.beginPath(); x.arc(px, H - 22, 4.5, 0, 7); x.fill(); x.fillText(Math.round(e.c) + 'g', px + 7, H - 18); }
  });
}

// ── FINGER PRICK ───────────────────────────────────────────────────────
function keypadHTML(id) {
  var k = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'];
  return '<div class="keypad">' + k.map(function (c) { return '<button onclick="S.key(\'' + id + '\',\'' + c + '\')">' + c + '</button>'; }).join('') + '</div>';
}
var kp = {};
function key(id, c) {
  var v = kp[id] || '';
  if (c === '⌫') v = v.slice(0, -1);
  else if (c === '.') { if (v.indexOf('.') < 0) v = (v || '0') + '.'; }
  else if (v.replace('.', '').length < 3 && !(v.indexOf('.') >= 0 && v.split('.')[1].length >= 1)) v += c;
  kp[id] = v; buzz(10);
  var el = $('kp-' + id); if (el) el.innerHTML = (v || '–') + ' <small>mmol/L</small>';
  var ok = validBG(v), b = $('kp-ok-' + id); if (b) b.disabled = !ok;
  var hint = $('kp-hint-' + id);
  if (hint) hint.textContent = v && !ok ? 'should be between 1.0 and 30.0' : (ok && +v < therapy.hypoThreshold ? 'That’s LOW — you’ll be shown what to do next' : '');
}
function validBG(v) { var n = parseFloat(v); return !isNaN(n) && n >= 1 && n <= 30; }
function openPrick(after) {
  kp.p = '';
  openSheet('<h2>Finger prick</h2><div class="sub">Type the number on the meter</div>' +
    '<div class="kpval" id="kp-p">– <small>mmol/L</small></div><div class="kphint" id="kp-hint-p"></div>' + keypadHTML('p') +
    '<button class="btn go" id="kp-ok-p" disabled onclick="S.savePrick()">Save</button>' +
    '<button class="btn ghost" onclick="S.close()">Cancel</button>');
  openPrick._after = after || null;
}
function savePrick() {
  var bg = Math.round(parseFloat(kp.p) * 10) / 10;
  if (!validBG(bg)) return;
  logEvent({ t: Date.now(), c: 0, u: 0, gi: bg, value: bg, note: 'prick', loggedAt: Date.now() });
  buzz();
  var after = openPrick._after; openPrick._after = null;
  if (timer && timer.kind === 'recheck') { timer = null; save('timer', null); }
  if (bg < therapy.hypoThreshold) { openHypo(bg); return; }
  if (after) { after(bg); return; }
  closeSheet(); toast('🩸 ' + bg.toFixed(1) + ' saved');
}

// ── FOOD PICKER (snack + lunch) ────────────────────────────────────────
var plate = [];   // [{food, qty, on}]
var picker = { mode: 'snack', q: '', cat: 'all' };
var SNACK_CATS = ['snack', 'fruit', 'dairy', 'drink', 'bread', 'cereal', 'custom'];
function foodListHTML() {
  var q = picker.q.toLowerCase(), u = usage();
  var list = allFoods().filter(function (f) {
    if (f.cat === 'hypo' && picker.mode !== 'pack') return false;
    if (q) return f.name.toLowerCase().indexOf(q) >= 0;
    if (picker.cat === 'all') return picker.mode !== 'snack' || SNACK_CATS.indexOf(f.cat) >= 0 || u[f.name];
    return f.cat === picker.cat;
  }).sort(function (a, b) { return (u[b.name] || 0) - (u[a.name] || 0) || a.name.localeCompare(b.name); });
  if (!list.length) return '<div class="empty" style="grid-column:1/-1">No match. Add it with ✦ → New food.</div>';
  return list.slice(0, 80).map(function (f) {
    var on = plate.some(function (p) { return p.food.name === f.name; });
    return '<button class="food' + (on ? ' on' : '') + '" onclick="S.addFood(' + esc(JSON.stringify(f.name)).replace(/"/g, '&quot;') + ')">' + esc(f.name) +
      '<small>' + carbsFor(f, 1) + 'g · ' + esc(f.note || (unitG(f) + 'g')) + '</small></button>';
  }).join('');
}
function plateHTML() {
  if (!plate.length) return '<div class="empty">Tap foods above to add them.</div>';
  return plate.map(function (p, i) {
    return '<div class="pitem' + (p.on ? '' : ' off') + '">' +
      (picker.mode === 'lunch' ? '<button class="chip' + (p.on ? ' on' : '') + '" onclick="S.toggleItem(' + i + ')">' + (p.on ? 'eating' : 'not eating') + '</button>' : '') +
      '<div class="nm">' + esc(p.food.name) + '<small>' + carbsFor(p.food, p.qty) + 'g carbs</small></div>' +
      '<div class="step"><button onclick="S.qty(' + i + ',-1)">−</button><b>' + fmtQty(p.qty) + '</b><button onclick="S.qty(' + i + ',1)">+</button></div></div>';
  }).join('');
}
function fmtQty(q) { return (Math.round(q * 100) / 100) + '×'; }
function plateCarbs() { return Math.round(plate.reduce(function (s, p) { return s + (p.on ? carbsFor(p.food, p.qty) : 0); }, 0) * 10) / 10; }
function plateGI() {
  var c = 0, w = 0; plate.forEach(function (p) { if (!p.on) return; var cc = carbsFor(p.food, p.qty); c += cc; w += cc * (p.food.gi || 55); });
  return c ? Math.round(w / c) : 55;
}
function refreshPicker() {
  var fl = $('foodlist'); if (fl) fl.innerHTML = foodListHTML();
  var pl = $('plate'); if (pl) pl.innerHTML = plateHTML();
  var tt = $('plate-tot'); if (tt) tt.textContent = plateCarbs() + 'g';
  var go = $('plate-go'); if (go) go.disabled = plateCarbs() <= 0 && picker.mode !== 'pack';
}
function pickerHTML(title, sub, goLabel, goFn) {
  var cats = picker.mode === 'snack' ? ['all', 'snack', 'fruit', 'dairy', 'drink'] : ['all', 'main', 'bread', 'snack', 'fruit', 'dairy', 'drink', 'protein'];
  return '<h2>' + title + '</h2><div class="sub">' + sub + '</div>' +
    '<input class="search" placeholder="Search foods…" oninput="S.search(this.value)" value="' + esc(picker.q) + '">' +
    '<div class="chips">' + cats.map(function (c) { return '<button class="chip' + (picker.cat === c ? ' on' : '') + '" onclick="S.cat(\'' + c + '\')">' + c + '</button>'; }).join('') + '</div>' +
    '<div class="foods" id="foodlist">' + foodListHTML() + '</div>' +
    '<div class="plate" id="plate">' + plateHTML() + '</div>' +
    '<div class="tot"><span>Total carbs</span><b id="plate-tot">' + plateCarbs() + 'g</b></div>' +
    '<button class="btn go" id="plate-go" onclick="' + goFn + '">' + goLabel + '</button>' +
    '<button class="btn ghost" onclick="S.close()">Cancel</button>';
}
function openSnack() {
  plate = []; picker = { mode: 'snack', q: '', cat: 'all' };
  openSheet(pickerHTML('Break snack', 'What is he eating?', 'Work out insulin →', 'S.toDose(\'snack\')'), refreshPicker);
}
function openLunch() {
  var L = lunches[todayKey(0)];
  picker = { mode: 'lunch', q: '', cat: 'all' };
  plate = (L && L.items || []).map(function (i) {
    var f = allFoods().find(function (x) { return x.name === i.name; }) || { name: i.name, c100: i.g ? i.carbs / i.g * 100 : i.carbs, gi: i.gi || 55, g_serv: i.g || 100 };
    return { food: f, qty: i.qty || (i.g && unitG(f) ? i.g / unitG(f) : 1), on: true };
  });
  var sub = L ? 'Packed from home' + (L.eatTime ? ' · lunch at ' + L.eatTime : '') + '. Untick anything he won’t eat.' : 'Nothing packed from home — pick what he’s eating.';
  openSheet(pickerHTML('Lunch', sub, 'Work out insulin →', 'S.toDose(\'lunch\')'), refreshPicker);
}
function addFood(name) {
  var f = allFoods().find(function (x) { return x.name === name; }); if (!f) return;
  var ex = plate.find(function (p) { return p.food.name === name; });
  if (ex) { ex.qty += (picker.mode === 'pack' && !f.g_each) ? 0.25 : 1; ex.on = true; }
  else plate.push({ food: f, qty: 1, on: true });
  buzz(10); refreshPicker();
}
function qtyStep(i, d) {
  var p = plate[i]; if (!p) return;
  var stepv = p.food.g_each ? 1 : 0.25;
  p.qty = Math.round((p.qty + d * stepv) * 100) / 100;
  if (p.qty <= 0) plate.splice(i, 1);
  refreshPicker();
}

// ── DOSE ADVICE ────────────────────────────────────────────────────────
var dose = null;
function toDose(kind) {
  var carbs = plateCarbs(); if (carbs <= 0) return;
  var items = plate.filter(function (p) { return p.on; }).map(function (p) {
    return { name: p.food.name, carbs: carbsFor(p.food, p.qty), gi: p.food.gi || 55, g: Math.round(unitG(p.food) * p.qty), qty: p.qty };
  });
  dose = { kind: kind, carbs: carbs, gi: plateGI(), items: items };
  var cur = currentBG();
  if (!cur) {
    // No fresh BG — ask for a finger prick first, then come back
    kp.p = '';
    setSheet('<h2>Need a blood sugar first</h2><div class="sub">No CGM reading in the last 20 min. Do a finger prick and type it in.</div>' +
      '<div class="kpval" id="kp-p">– <small>mmol/L</small></div><div class="kphint" id="kp-hint-p"></div>' + keypadHTML('p') +
      '<button class="btn go" id="kp-ok-p" disabled onclick="S.savePrick()">Save & continue</button><button class="btn ghost" onclick="S.close()">Cancel</button>');
    openPrick._after = function () { showDose(); };
    return;
  }
  showDose();
}
function calcDose(carbs, bg, t) {
  var ic = IC(t), isf = ISF(t), tgt = TGT(t), iob = mana(t).iob;
  var carbDose = carbs / ic;
  var rawCorr = bg > tgt ? (bg - tgt) / isf : 0;
  var corr = Math.max(0, rawCorr - iob);
  var total = Math.max(0, round05(carbDose + corr));
  return { total: total, carbDose: carbDose, corr: corr, rawCorr: rawCorr, iob: iob, ic: ic, isf: isf, tgt: tgt };
}
function showDose() {
  var cur = currentBG(), now = Date.now();
  if (!cur) return toDose(dose.kind);
  if (cur.bg < therapy.hypoThreshold) { openHypo(cur.bg); return; }
  var d = calcDose(dose.carbs, cur.bg, now);
  dose.calc = d; dose.bg = cur; dose.units = d.total;
  var free = dose.kind === 'snack' && settings.freeSnackG > 0 && dose.carbs <= settings.freeSnackG;
  if (free) dose.units = 0;
  var wait = eatWait(cur.bg, dose.gi);
  var falling = slope() < -0.05;
  var pred30 = forecast(cur.bg, 30);
  var warn = '';
  if (cur.bg < 5 || (falling && pred30 < 5)) { wait = 0; warn += '<div class="warnbox">Blood sugar is ' + (cur.bg < 5 ? 'on the low side' : 'dropping') + ' — <b>let him start eating straight away</b>, give the insulin as he eats.</div>'; }
  if (d.total >= 8) warn += '<div class="warnbox">That’s a big dose — please check with a parent before giving it.</div>';
  dose.wait = wait;
  var why = '<b>' + dose.carbs + 'g carbs</b> ÷ ' + d.ic + ' = ' + d.carbDose.toFixed(1) + 'u for food';
  if (d.rawCorr > 0) why += '<br>BG ' + cur.bg.toFixed(1) + ' is above ' + d.tgt + ' → +' + d.rawCorr.toFixed(1) + 'u' + (d.iob > 0.05 ? ' minus ' + d.iob.toFixed(1) + 'u still working = +' + d.corr.toFixed(1) + 'u' : '');
  else if (d.iob > 0.05) why += '<br>' + d.iob.toFixed(1) + 'u insulin already working (no correction needed)';
  why += '<br>Rounded to the nearest half unit. Using BG ' + cur.bg.toFixed(1) + ' from ' + cur.src + ' (' + ago(cur.t) + ').';
  if (free) why = '<b>' + dose.carbs + 'g</b> is under the ' + settings.freeSnackG + 'g free-snack limit set by home — no insulin needed.';
  setSheet('<h2>' + (dose.kind === 'lunch' ? 'Lunch' : 'Snack') + ' insulin</h2>' +
    '<div class="dose"><div class="lbl">Give</div><div class="units" id="d-units">' + fmtU(dose.units) + '<small> units</small></div>' +
    '<div class="adj"><button onclick="S.adj(-0.5)">−0.5</button><button onclick="S.adj(0.5)">+0.5</button></div></div>' +
    (wait > 0 && dose.units > 0 ? '<div class="wait"><div><b>Then wait before eating</b><div class="small">eat at about ' + hhmm(now + wait * 60000) + '</div></div><div class="big">' + wait + ' min</div></div>'
      : '<div class="wait"><div><b>He can eat straight away</b></div><div class="big">0 min</div></div>') +
    warn + '<div class="why">' + why + '</div>' +
    '<button class="btn blue" onclick="S.confirmDose()">' + (dose.units > 0 ? '✓ I’ve given ' + fmtU(dose.units) + 'u' : '✓ Log food (no insulin)') + '</button>' +
    '<button class="btn ghost" onclick="S.back()">← Change food</button>');
}
function fmtU(u) { return (Math.round(u * 10) / 10).toFixed(u % 1 ? 1 : 0); }
function adj(d) {
  dose.units = Math.max(0, Math.min(20, dose.units + d));
  $('d-units').innerHTML = fmtU(dose.units) + '<small> units</small>';
  var b = sheetEl.querySelector('.btn.blue'); if (b) b.textContent = dose.units > 0 ? '✓ I’ve given ' + fmtU(dose.units) + 'u' : '✓ Log food (no insulin)';
}
function confirmDose() {
  var now = Date.now(), u = dose.units, wait = u > 0 ? dose.wait : 0, d = dose.calc;
  var ins = defaultInsulin().name;
  if (u > 0) logEvent({ t: now, c: 0, u: u, note: 'bolus', insulin_type: ins, suggested_units: d.total, pre_bg: dose.bg.bg, ic_ratio: d.ic, isf: d.isf, loggedAt: now });
  var carbEv = logEvent({ t: now + wait * 60000, c: dose.carbs, u: 0, gi: dose.gi, items: dose.items, note: 'carbs', pre_bg: dose.bg.bg, ic_ratio: d.ic, isf: d.isf, loggedAt: now });
  dose.items.forEach(function (i) { bump(i.name); });
  if (wait > 0) {
    timer = { kind: 'eat', until: now + wait * 60000, label: 'Wait before eating', doneLabel: 'Time to eat! 🍽', doneSub: dose.kind === 'lunch' ? 'Lunch can start now' : 'Snack can start now', eventT: carbEv.t };
    save('timer', timer);
  }
  closeSheet(); buzz();
  toast(u > 0 ? '💉 ' + fmtU(u) + 'u + ' + dose.carbs + 'g saved' : '🍽 ' + dose.carbs + 'g saved');
  render();
}
function back() { if (dose && dose.kind === 'lunch') { var keep = plate; openLunch(); plate = keep; refreshPicker(); } else { var k = plate; openSnack(); plate = k; refreshPicker(); } }

// ── JELLY BEANS BEFORE LUNCH? ──────────────────────────────────────────
function openCheck() {
  var cur = currentBG();
  if (!cur) { openPrick(function () { openCheck(); }); setTimeout(function () { var s = sheetEl && sheetEl.querySelector('.sub'); if (s) s.textContent = 'No recent CGM — prick first, then we’ll check'; }, 0); return; }
  if (cur.bg < therapy.hypoThreshold) { openHypo(cur.bg); return; }
  var L = lunches[todayKey(0)], lunchT = timeToday((L && L.eatTime) || settings.lunchTime), now = Date.now();
  var mins = Math.round((lunchT - now) / 60000), M = Math.max(10, Math.min(60, mins > 0 ? mins : 30));
  var pred = forecast(cur.bg, M), m = mana(now), s = slope();
  var f = topupFood(), each = carbsFor(f, 1) || 1;
  var ic = IC(lunchT), isf = ISF(lunchT);
  var html = '<h2>Jelly beans before lunch?</h2>';
  var trendTxt = s < -0.05 ? 'dropping' : s > 0.05 ? 'rising' : 'steady';
  var reason = 'Now <b>' + cur.bg.toFixed(1) + '</b> and ' + trendTxt + ', ' + m.iob.toFixed(1) + 'u insulin still working, ' + Math.round(m.cob) + 'g carbs still going in. ' +
    (mins > 0 ? 'Lunch in about ' + mins + ' min' : 'Looking ' + M + ' min ahead') + ' → expect about <b>' + pred.toFixed(1) + '</b>.';
  var verdict;
  if (pred < settings.topupBelow) {
    var g = Math.max(5, Math.min(therapy.hypoCarbs, Math.round((5.5 - pred) * ic / isf)));
    var n = Math.max(1, Math.ceil(g / each));
    verdict = { cls: 'yes', v: 'Yes — give ' + n + ' ' + shortName(f, n), d: 'That’s about ' + Math.round(n * each) + 'g of fast sugar to stop him going low before lunch.' +
      (pred < therapy.hypoThreshold ? '<br>He could go low — <b>recheck in ' + therapy.recheckMins + ' min</b> (a timer will start).' : ''), n: n, g: Math.round(n * each * 10) / 10 };
  } else if (pred < 5.5 || (cur.bg < 6 && s < -0.05)) {
    verdict = { cls: 'maybe', v: 'No jelly beans', d: 'But he’s on the lower side — at lunch, let him <b>eat straight after the insulin</b> (no wait).' };
  } else {
    verdict = { cls: 'no', v: 'No jelly beans needed', d: 'He should be fine until lunch.' };
  }
  if (mins > 90) verdict.d += '<br>Lunch is a while away — check again nearer the time.';
  html += '<div class="verdict ' + verdict.cls + '"><div class="v">' + verdict.v + '</div><div class="d">' + verdict.d + '</div></div>' +
    '<div class="why">' + reason + '<br><span class="small">A rough guide using Oskar’s settings. If he feels low, trust that and treat.</span></div>';
  if (verdict.n && pred < therapy.hypoThreshold) verdict.recheck = 1;
  if (verdict.n) html += '<button class="btn go" onclick="S.giveTopup(' + verdict.n + ',' + (verdict.recheck ? 1 : 0) + ')">✓ Gave ' + verdict.n + ' ' + esc(shortName(f, verdict.n)) + '</button>';
  html += '<button class="btn ghost" onclick="S.close()">Close</button>';
  openSheet(html);
}
function shortName(f, n) { var nm = f.name.replace(/\s*\((each|pack|small bag)\)\s*/i, '').trim(); return n === 1 ? nm.replace(/s$/i, '') : nm; }
function giveTopup(n, recheck) {
  var f = topupFood(), c = carbsFor(f, n);
  if (recheck) { timer = { kind: 'recheck', until: Date.now() + therapy.recheckMins * 60000, label: 'Recheck blood sugar', doneLabel: 'Recheck now 🩸', doneSub: 'Do a finger prick' }; save('timer', timer); }
  logEvent({ t: Date.now(), c: c, u: 0, gi: f.gi || 90, items: [{ name: f.name, carbs: c, gi: f.gi || 90, g: Math.round(unitG(f) * n), qty: n }], note: 'carbs', loggedAt: Date.now() });
  bump(f.name); closeSheet(); buzz(); toast('🍬 ' + n + ' · ' + c + 'g saved');
}

// ── HYPO ───────────────────────────────────────────────────────────────
function openHypo(bg) {
  var cur = bg != null ? { bg: bg } : currentBG();
  var need = therapy.hypoCarbs;
  var opts = hypoFoods(); if (!opts.length) opts = [topupFood()];
  var html = '<h2 style="color:var(--low)">Low blood sugar</h2>' +
    (cur && cur.bg >= therapy.hypoThreshold ? '<div class="warnbox" style="margin:0 0 10px">Last reading ' + cur.bg.toFixed(1) + ' isn’t low. If he feels low, <a href="#" onclick="S.openPrick();return false">do a finger prick</a> first — or treat if you’re worried.</div>' : '') +
    '<div class="sub">' + (cur && cur.bg < therapy.hypoThreshold ? 'BG <b style="color:var(--low)">' + cur.bg.toFixed(1) + '</b> · ' : '') + 'Give <b>' + need + 'g fast sugar now</b>, then recheck in ' + therapy.recheckMins + ' min. Stay with him.</div>' +
    '<div class="plate">' + opts.map(function (f) {
      var each = carbsFor(f, 1) || 1, n = Math.max(1, Math.round(need / each * 2) / 2);
      if (f.g_each) n = Math.ceil(need / each);
      return '<button class="pitem" style="text-align:left" onclick="S.giveHypo(' + esc(JSON.stringify(f.name)).replace(/"/g, '&quot;') + ',' + n + ')">' +
        '<div class="nm"><b style="font-size:18px">' + (f.g_each ? n + ' × ' : n === 1 ? '' : n + ' × ') + esc(f.name.replace(/\s*\(each\)/i, '')) + '</b><small>' + Math.round(carbsFor(f, n)) + 'g · tap when given</small></div><span style="font-size:22px">›</span></button>';
    }).join('') + '</div>' +
    '<div class="why">No insulin until he’s back above ' + therapy.hypoThreshold + '. If he’s drowsy or can’t swallow, follow his care plan and call 999 and a parent.</div>' +
    (settings.parentPhone ? '<a class="btn red" href="tel:' + esc(settings.parentPhone) + '" style="text-decoration:none">📞 Call parent</a>' : '') +
    '<button class="btn ghost" onclick="S.close()">Close</button>';
  openSheet(html);
}
function giveHypo(name, n) {
  var f = allFoods().find(function (x) { return x.name === name; }) || topupFood(), c = carbsFor(f, n);
  var id = f.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  logEvent({ t: Date.now(), c: c, u: 0, gi: f.gi || 95, items: [{ name: f.name, carbs: c, gi: f.gi || 95, g: Math.round(unitG(f) * n), qty: n }], note: 'hypo:' + id, loggedAt: Date.now() });
  timer = { kind: 'recheck', until: Date.now() + therapy.recheckMins * 60000, label: 'Recheck blood sugar', doneLabel: 'Recheck now 🩸', doneSub: 'Do a finger prick' };
  save('timer', timer);
  closeSheet(); buzz(); toast('⚠️ ' + c + 'g given · recheck at ' + hhmm(timer.until));
  render();
}
function timerDone() {
  var k = timer && timer.kind; timer = null; save('timer', null); render();
  if (k === 'recheck') openPrick();
}

// ── ORB MENU ───────────────────────────────────────────────────────────
function openOrb() {
  var items = [
    { i: '🍎', l: 'New snack', f: function () { openNewFood('snack'); } },
    { i: '🥪', l: 'New food', f: function () { openNewFood('main'); } },
    { i: '🍬', l: 'New hypo item', f: function () { openNewFood('hypo'); } },
    { i: '🧺', l: 'Pack lunch', f: function () { openPack(); } },
    { i: '⚙️', l: 'Settings', f: function () { openSettings(); } },
    { i: '📞', l: 'Call parent', f: function () { if (settings.parentPhone) location.href = 'tel:' + settings.parentPhone; else toast('No parent number — add it in Settings'); } }
  ];
  var el = document.createElement('div'); el.className = 'radial';
  // Full ring around the middle of the screen, like the River orb menu
  var r = Math.max(110, Math.min(140, window.innerWidth * 0.32));
  var cx = window.innerWidth / 2, cy = window.innerHeight * 0.55;
  var lbl = document.createElement('div'); lbl.className = 'rlbl'; lbl.style.left = cx + 'px'; lbl.style.top = (cy - 8) + 'px';
  lbl.textContent = 'add or change'; el.appendChild(lbl);
  items.forEach(function (it, k) {
    var a = -Math.PI / 2 + (k / items.length) * Math.PI * 2;
    var b = document.createElement('button'); b.className = 'rb';
    b.style.left = (cx + Math.cos(a) * r) + 'px'; b.style.top = (cy + Math.sin(a) * r) + 'px';
    b.style.transitionDelay = (k * 0.03) + 's';
    b.innerHTML = '<i>' + it.i + '</i><span>' + it.l + '</span>';
    b.onclick = function (e) { e.stopPropagation(); close(); setTimeout(it.f, 120); };
    el.appendChild(b);
  });
  function close() { el.classList.remove('show'); setTimeout(function () { el.remove(); }, 220); }
  el.onclick = close;
  document.body.appendChild(el);
  requestAnimationFrame(function () { el.classList.add('show'); });
}

// ── NEW FOOD / SNACK / HYPO ITEM ───────────────────────────────────────
var GI_BY_CAT = { snack: 65, main: 55, bread: 65, fruit: 45, dairy: 35, drink: 60, hypo: 95, protein: 30, custom: 55 };
function openNewFood(cat) {
  var title = cat === 'hypo' ? 'New hypo item' : cat === 'snack' ? 'New snack' : 'New food';
  openSheet('<h2>' + title + '</h2><div class="sub">Read the packet. It’s added to the food list at home too.</div>' +
    '<label>Name</label><input id="nf-name" placeholder="' + (cat === 'hypo' ? 'e.g. Jelly beans (each)' : 'e.g. Babybel') + '">' +
    '<label>How is it counted?</label><div class="chips"><button class="chip on" id="nf-m-item" onclick="S.nfMode(\'item\')">carbs per item</button><button class="chip" id="nf-m-100" onclick="S.nfMode(\'100\')">carbs per 100g</button></div>' +
    '<div id="nf-item"><label>Carbs in ONE item / pack (g)</label><input id="nf-each" type="number" inputmode="decimal" placeholder="e.g. 12"></div>' +
    '<div id="nf-100" style="display:none"><label>Carbs per 100g</label><input id="nf-c100" type="number" inputmode="decimal" placeholder="e.g. 60"><label>Grams in one portion</label><input id="nf-g" type="number" inputmode="decimal" placeholder="e.g. 25"></div>' +
    '<label>Type</label><select id="nf-cat">' + ['snack', 'main', 'bread', 'fruit', 'dairy', 'drink', 'protein', 'hypo'].map(function (c) { return '<option' + (c === cat ? ' selected' : '') + '>' + c + '</option>'; }).join('') + '</select>' +
    '<button class="btn go" onclick="S.saveNewFood()">Save</button><button class="btn ghost" onclick="S.close()">Cancel</button>');
  openNewFood.mode = 'item';
}
function nfMode(m) {
  openNewFood.mode = m;
  $('nf-item').style.display = m === 'item' ? '' : 'none'; $('nf-100').style.display = m === '100' ? '' : 'none';
  $('nf-m-item').classList.toggle('on', m === 'item'); $('nf-m-100').classList.toggle('on', m === '100');
}
function saveNewFood() {
  var name = $('nf-name').value.trim(), cat = $('nf-cat').value, f;
  if (!name) return toast('Give it a name');
  if (allFoods().some(function (x) { return x.name.toLowerCase() === name.toLowerCase(); })) return toast('Already in the list');
  if (openNewFood.mode === 'item') {
    var each = parseFloat($('nf-each').value); if (!(each > 0 && each < 200)) return toast('Enter carbs per item');
    f = { name: name, c100: each, g_serv: 100, g_each: 100, note: '1 item · ' + each + 'g carbs' };
  } else {
    var c100 = parseFloat($('nf-c100').value), g = parseFloat($('nf-g').value);
    if (!(c100 >= 0 && c100 <= 100)) return toast('Carbs per 100g should be 0–100');
    if (!(g > 0)) return toast('Enter grams in a portion');
    f = { name: name, c100: c100, g_serv: g, note: g + 'g portion' };
  }
  f.cat = cat; f.gi = GI_BY_CAT[cat] || 55; f.added_by = 'school'; f.added_at = Date.now();
  foodAdds.push(f); save('food_adds', foodAdds);
  closeSheet(); toast('Added ' + name); bump(name);
  syncNow();
}

// ── PACK LUNCH (for home, in the morning or the night before) ──────────
var packDay = 0;
function openPack(day) {
  packDay = day != null ? day : (new Date().getHours() >= 15 ? 1 : 0);
  var L = lunches[todayKey(packDay)] || {};
  picker = { mode: 'pack', q: '', cat: 'all' };
  plate = (L.items || []).map(function (i) {
    var f = allFoods().find(function (x) { return x.name === i.name; }) || { name: i.name, c100: i.g ? i.carbs / i.g * 100 : i.carbs, gi: i.gi || 55, g_serv: i.g || 100 };
    return { food: f, qty: i.qty || 1, on: true };
  });
  var html = pickerHTML('Pack lunch', 'For home: choose what’s in his lunchbox. It appears on the school phone.', 'Save lunch', 'S.savePack()');
  html = html.replace('<input class="search"',
    '<div class="chips"><button class="chip' + (packDay === 0 ? ' on' : '') + '" onclick="S.openPack(0)">Today</button><button class="chip' + (packDay === 1 ? ' on' : '') + '" onclick="S.openPack(1)">Tomorrow</button></div>' +
    '<div class="row"><div style="flex:1"><label>Lunch time</label><input id="pk-time" type="time" value="' + esc(L.eatTime || settings.lunchTime) + '"></div></div>' +
    '<label>Note for the TA (optional)</label><input id="pk-note" placeholder="e.g. PE after lunch" value="' + esc(L.note || '') + '"><div style="height:12px"></div><input class="search"');
  openSheet(html, refreshPicker);
}
function savePack() {
  var day = todayKey(packDay);
  var v = { date: day, eatTime: $('pk-time').value || settings.lunchTime, note: $('pk-note').value.trim(),
    items: plate.filter(function (p) { return p.on; }).map(function (p) { return { name: p.food.name, carbs: carbsFor(p.food, p.qty), gi: p.food.gi || 55, g: Math.round(unitG(p.food) * p.qty), qty: p.qty }; }),
    updated_at: Date.now() };
  lunches[day] = v; save('lunches', lunches);
  libUpsert('school_lunch_' + day, v);
  closeSheet(); toast('Lunch saved for ' + (packDay ? 'tomorrow' : 'today')); render();
}

// ── SETTINGS ───────────────────────────────────────────────────────────
function openSettings() {
  var hy = hypoFoods();
  openSheet('<h2>Settings</h2><div class="sub">Usually set up once by a parent.</div>' +
    '<label>TA name (shown on the log at home)</label><input id="st-ta" value="' + esc(settings.taName) + '" placeholder="e.g. Mrs Smith">' +
    '<label>Parent phone</label><input id="st-phone" type="tel" value="' + esc(settings.parentPhone) + '" placeholder="07…">' +
    '<div class="row"><div style="flex:1"><label>Break time</label><input id="st-break" type="time" value="' + esc(settings.breakTime) + '"></div>' +
    '<div style="flex:1"><label>Lunch time</label><input id="st-lunch" type="time" value="' + esc(settings.lunchTime) + '"></div></div>' +
    '<label>Pre-lunch sweets</label><select id="st-topup">' + hy.map(function (f) { return '<option' + (topupFood().name === f.name ? ' selected' : '') + '>' + esc(f.name) + '</option>'; }).join('') + '</select>' +
    '<label>Give sweets if expected lunch BG is under (mmol/L)</label><input id="st-below" type="number" step="0.1" inputmode="decimal" value="' + settings.topupBelow + '">' +
    '<label>Free snack: no insulin up to (g carbs, 0 = always dose)</label><input id="st-free" type="number" inputmode="decimal" value="' + settings.freeSnackG + '">' +
    '<label>CGM — Nightscout / Gluroo URL</label><input id="st-ns" value="' + esc(settings.nsUrl) + '" placeholder="https://xxxx.ns.gluroo.com">' +
    '<label>CGM token</label><input id="st-tok" type="password" value="' + esc(settings.nsToken) + '">' +
    '<button class="btn go" onclick="S.saveSettings()">Save</button>' +
    '<button class="btn" onclick="S.copySetup()">Copy setup link for another phone</button>' +
    '<p class="small">The setup link contains the CGM token — only send it to the TA’s phone. Device: ' + esc(deviceId) + '</p>' +
    '<button class="btn ghost" onclick="S.close()">Close</button>');
}
function saveSettings() {
  settings.taName = $('st-ta').value.trim(); settings.parentPhone = $('st-phone').value.trim();
  settings.breakTime = $('st-break').value || '10:30'; settings.lunchTime = $('st-lunch').value || '12:00';
  settings.topupItem = $('st-topup').value || ''; settings.topupBelow = parseFloat($('st-below').value) || 4.5;
  settings.freeSnackG = Math.max(0, parseFloat($('st-free').value) || 0);
  settings.nsUrl = $('st-ns').value.trim(); settings.nsToken = $('st-tok').value.trim();
  save('settings', settings);
  libUpsert('school_settings', { lunchTime: settings.lunchTime, breakTime: settings.breakTime, parentPhone: settings.parentPhone,
    topupItem: settings.topupItem, topupBelow: settings.topupBelow, freeSnackG: settings.freeSnackG });
  closeSheet(); toast('Saved'); syncNow();
}
function setupLink() {
  var c = {}; Object.keys(DEFAULT_SETTINGS).forEach(function (k) { if (k !== 'taName') c[k] = settings[k]; });
  return location.origin + location.pathname + '#setup=' + encodeURIComponent(btoa(unescape(encodeURIComponent(JSON.stringify(c)))));
}
function copySetup() {
  var link = setupLink();
  if (navigator.share) { navigator.share({ title: 'Oskar at school', url: link }).catch(function () {}); return; }
  (navigator.clipboard ? navigator.clipboard.writeText(link) : Promise.reject()).then(function () { toast('Link copied'); }, function () { prompt('Copy this link', link); });
}

// ── SOUND ──────────────────────────────────────────────────────────────
function beep() {
  try {
    var A = window.AudioContext || window.webkitAudioContext; if (!A) return;
    var a = new A(), t = a.currentTime;
    [0, 0.35, 0.7].forEach(function (d) { var o = a.createOscillator(), g = a.createGain(); o.frequency.value = 880; g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.3, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.25); o.connect(g); g.connect(a.destination); o.start(t + d); o.stop(t + d + 0.3); });
  } catch (e) {}
}

// ── PUBLIC API (onclick handlers) ──────────────────────────────────────
window.S = {
  syncNow: syncNow, openPrick: function () { openPrick(); }, savePrick: savePrick, key: key,
  openSnack: openSnack, openLunch: openLunch, openCheck: openCheck, openHypo: function () { openHypo(); },
  addFood: addFood, qty: qtyStep, toggleItem: function (i) { plate[i].on = !plate[i].on; refreshPicker(); },
  search: function (v) { picker.q = v; refreshPicker(); }, cat: function (c) { picker.cat = c; picker.q = '';
    if (sheetEl) { var chips = sheetEl.querySelectorAll('.chips')[picker.mode === 'pack' ? 1 : 0]; if (chips) Array.prototype.forEach.call(chips.children, function (b) { b.classList.toggle('on', b.textContent === c); }); var s = sheetEl.querySelector('.search'); if (s) s.value = ''; }
    refreshPicker(); },
  toDose: toDose, adj: adj, confirmDose: confirmDose, back: back,
  giveTopup: giveTopup, giveHypo: giveHypo, timerDone: timerDone, undo: undoEvent,
  nfMode: nfMode, saveNewFood: saveNewFood, openPack: openPack, savePack: savePack,
  openSettings: openSettings, saveSettings: saveSettings, copySetup: copySetup,
  close: function () { closeSheet(); },
  // exposed for tests
  _calcDose: calcDose, _forecast: forecast, _mana: mana, _state: function () { return { outbox: outbox, mine: mine, readings: readings, therapy: therapy, settings: settings, lunches: lunches }; }
};

// ── BOOT ───────────────────────────────────────────────────────────────
$('orb').addEventListener('click', openOrb);
window.addEventListener('online', function () { syncNow(); });
window.addEventListener('offline', renderSync);
document.addEventListener('visibilitychange', function () { if (!document.hidden) syncNow(); });
window.addEventListener('resize', drawRiver);
if (/#pack/.test(location.hash)) { history.replaceState(null, '', location.pathname); setTimeout(function () { openPack(); }, 300); }
render();
syncNow();
setInterval(syncNow, SYNC_MS);
setInterval(function () { renderHero(); renderBanners(); }, 1000);
setInterval(drawRiver, 30000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('../sw.js', { scope: '../' }).catch(function () {});
})();
