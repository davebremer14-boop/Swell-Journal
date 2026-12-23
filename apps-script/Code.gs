/**
 * Swell Journal – Google Sheet backend.
 *  1. Web app (doPost): the Swell Journal phone app adds sessions and reads them back.
 *  2. Auto-fill (fillConditions): fills swell, tide and wind for those sessions.
 *
 * Surf Log – fills in swell, tide and wind for sessions the Surf Log app adds to this sheet.
 *
 * How it works
 *  - The app appends a row with columns A–C, J, L–O, Z (session ID) and AF (app meta, JSON).
 *  - Column X is the direction the wind blows from (16-point compass, e.g. NNE);
 *    column H gives speed, direction and offshore/onshore for that break in words.
 *  - This script runs on a timer (see installHourlyTrigger) and fills the empty condition
 *    columns for those rows. It never overwrites a cell that already has something in it,
 *    and it never touches rows without an app session ID (your own journal entries).
 *
 * Sources
 *  - Waves: DoT WA wave buoys, real-time parameters published on AODN THREDDS.
 *  - Tide: DoT WA tide predictions from the "Tides" tab, metres above Chart Datum / LAT.
 *  - Wind: BOM station observations (only kept ~72 h). If BOM can't be reached in time,
 *          Open-Meteo model wind is used and labelled as such.
 */

var SHEET_NAME = 'Sheet1';
var SPREADSHEET_ID = ''; // optional: your sheet's ID, only needed if this script isn't attached to the sheet (Extensions → Apps Script)
function book_() { var b = null; try { b = SpreadsheetApp.getActive(); } catch (e) {} if (b) return b; if (!SPREADSHEET_ID) throw new Error('Open this script from the sheet (Extensions → Apps Script) or set SPREADSHEET_ID.'); return SpreadsheetApp.openById(SPREADSHEET_ID); }
var COL = { // 1-based column numbers
  date: 1, brk: 2, time: 3, swellH: 4, swellDir: 5, period: 6, tideWords: 7, windWords: 8,
  bomPred: 9, comments: 10, stars10: 11, leftS: 12, leftW: 13, rightS: 14, rightW: 15,
  hmax: 16, energy: 17, power: 18, waveDir: 19, tideM: 20, tideStn: 21, windKt: 22, gust: 23,
  windDir: 24, notes: 25, id: 26, swHs: 27, swTp: 28, totHs: 29, totTp: 30, raw: 31, meta: 32
};
var LAST_COL = 32;
var RHO = 1025, G = 9.81;
var HOUR = 3600000, AWST = 8 * HOUR;
var P16 = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
var TIDE_NAMES = { 'two-rocks': 'Two Rocks', 'hillarys': 'Hillarys', 'fremantle': 'Fremantle',
  'mandurah': 'Mandurah', 'cowaramup': 'Cowaramup Bay', 'augusta': 'Augusta' };

/** Adds a "Surf Log" menu to the sheet. */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Swell Journal')
    .addItem('Fill conditions now', 'fillConditions')
    .addItem('Turn on hourly auto-fill', 'installHourlyTrigger')
    .addItem('Turn off auto-fill', 'removeTriggers')
    .addToUi();
}

function installHourlyTrigger() {
  removeTriggers();
  ScriptApp.newTrigger('fillConditions').timeBased().everyHours(1).create();
  try { SpreadsheetApp.getActive().toast('Auto-fill is on: conditions are checked every hour.', 'Swell Journal', 6); } catch (e) {}
}

function removeTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'fillConditions') ScriptApp.deleteTrigger(t);
  });
}

/** Main job: fill conditions for app rows that still need them. */
function fillConditions() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) { Logger.log('Another run is still going – skipped.'); return; }
  var log = [];
  try {
    var sh = book_().getSheetByName(SHEET_NAME);
    if (!sh) throw new Error('No tab called "' + SHEET_NAME + '" in this spreadsheet.');
    var last = sh.getLastRow();
    if (last < 2) { log.push('No rows.'); return; }
    var values = sh.getRange(2, 1, last - 1, LAST_COL).getValues();
    var now = Date.now();
    var cache = { buoy: {}, bom: {} };
    for (var r = 0; r < values.length; r++) {
      var row = values[r];
      if (!row[COL.id - 1] || !row[COL.meta - 1]) continue;
      var meta, label = 'Row ' + (r + 2) + ' (' + row[COL.brk - 1] + ')';
      try { meta = JSON.parse(row[COL.meta - 1]); } catch (e) { log.push(label + ': column AF is not valid app data – skipped.'); continue; }
      if (meta.st === 'done') { log.push(label + ': already done.'); continue; }
      var t0 = localMs_(meta.date, meta.start);           // AWST wall clock as UTC ms
      var t1 = t0 + Number(meta.hours || 1.5) * HOUR;
      var nowLocal = now + AWST;
      if (nowLocal < t1 + HOUR) { log.push(label + ': session not finished yet.'); continue; } // give the session time to finish
      var ageH = (nowLocal - t1) / HOUR;
      var out = {}, notes = [];

      // ---- Tide (DoT predictions) ----
      if (isBlank_(row[COL.tideM - 1])) {
        try {
          var tide = tideFor_(meta.tide, t0, t1);
          if (tide) {
            out[COL.tideM] = tide.h; out[COL.tideStn] = TIDE_NAMES[meta.tide] || meta.tide;
            out[COL.tideWords] = tide.stage + ' ' + tide.trend;
            notes.push('Tide: DoT predictions ' + (TIDE_NAMES[meta.tide] || meta.tide) + ' (CD), ' + tide.hs + '→' + tide.he +
              ' m, ' + tide.trend + ' ' + tide.stage + '; ' + tide.prevTxt + ' → ' + tide.nextTxt + '.');
          } else notes.push('Tide: no DoT prediction loaded for this date — add next year\'s table to Tides.gs.');
        } catch (e) { notes.push('Tide: ' + e.message); }
      }

      // ---- Waves (DoT buoy via AODN) ----
      if (isBlank_(row[COL.energy - 1])) {
        try {
          var w = waveFor_(meta.buoy, t0, t1, ageH, cache);
          if (w) {
            out[COL.hmax] = w.hmax; out[COL.energy] = w.energy; out[COL.power] = w.power; out[COL.waveDir] = w.dir;
            out[COL.totHs] = w.hs; out[COL.totTp] = w.tp; out[COL.raw] = w.raw;
            out[COL.swellH] = w.hs; out[COL.period] = w.tp; out[COL.swellDir] = compass_(w.dir);
            notes.push('Waves: DoT ' + titleCase_(meta.buoy) + ' buoy via AODN real-time feed, ' + w.n + ' reading(s)' +
              (w.gapH ? ', nearest ' + w.gapH + ' h from the session' : ' in session ±3 h') + ': Hs ' + w.hs + ' m, Tp ' + w.tp + ' s, ' + w.dir + '°T.');
          } else if (ageH > 72) {
            out[COL.energy] = 'no buoy data';
            notes.push('Waves: no ' + titleCase_(meta.buoy) + ' buoy reading within 12 h of the session.');
          }
        } catch (e) { notes.push('Waves: ' + e.message); }
      }

      // ---- Wind (BOM, else model) ----
      if (isBlank_(row[COL.windKt - 1])) {
        try {
          var wind = null;
          if (ageH < 70) wind = bomWind_(meta, t0, t1, cache);
          if (!wind && ageH >= 6) wind = modelWind_(meta, t0, t1);
          if (wind) {
            out[COL.windKt] = wind.kt; out[COL.gust] = wind.gust; out[COL.windDir] = wind.dir;
            out[COL.windWords] = wind.dir + ' ' + Math.round(wind.kt) + ' kt (' + wind.rel.toLowerCase() + '), gusts ' + Math.round(wind.gust) +
              (wind.src === 'BOM' ? '' : ' – model');
            notes.push('Wind: ' + (wind.src === 'BOM' ? 'BOM ' + wind.station + ' observations' : 'Open-Meteo model (not BOM)') +
              ', ' + wind.dir + ' ' + wind.kt + ' kt.');
          }
        } catch (e) { notes.push('Wind: ' + e.message); }
      }

      // ---- Write: only into empty cells ----
      var rowNum = r + 2, wrote = false;
      Object.keys(out).forEach(function (c) {
        c = Number(c);
        if (isBlank_(row[c - 1]) && out[c] !== null && out[c] !== undefined && out[c] !== '') {
          sh.getRange(rowNum, c).setValue(out[c]); row[c - 1] = out[c]; wrote = true;
        }
      });
      if (notes.length) {
        var prev = String(row[COL.notes - 1] || '');
        sh.getRange(rowNum, COL.notes).setValue((prev ? prev + ' ' : '') + notes.join(' '));
      }
      var complete = !isBlank_(row[COL.tideM - 1]) && !isBlank_(row[COL.energy - 1]) && !isBlank_(row[COL.windKt - 1]);
      meta.st = complete ? 'done' : 'partial';
      meta.tries = (meta.tries || 0) + 1;
      if (!complete && meta.tries > 200) meta.st = 'done'; // give up after ~8 days of hourly tries
      sh.getRange(rowNum, COL.meta).setValue(JSON.stringify(meta));
      if (wrote) SpreadsheetApp.flush();
      log.push(label + ': filled ' + Object.keys(out).length + ' cell(s), ' + meta.st + '. ' + notes.join(' '));
    }
    if (!log.length) log.push('No app rows found (needs a session ID in column Z and app data in AF).');
  } finally {
    lock.releaseLock();
    Logger.log(log.join('\n'));
    try { book_().toast(log.length + ' row(s) checked – see Extensions → Apps Script → Executions for details.', 'Swell Journal', 6); } catch (e) {}
  }
  return log.join('\n');
}

// ---------------------------------------------------------------- tide
function tideFor_(station, t0, t1) {
  var a = tideAt_(station, t0), m = tideAt_(station, (t0 + t1) / 2), b = tideAt_(station, t1);
  if (!a || !m || !b) return null;
  var rg = tideYearRange_(station, m.prev[0]);
  var fr = (m.h - rg[0]) / (rg[1] - rg[0]);
  var d = m.next[1] - m.prev[1];
  var prevHigh = m.prev[1] > m.next[1];
  var fmt = function (e, isHigh) { return (isHigh ? 'high ' : 'low ') + hhmm_(e[0]) + ' ' + e[1].toFixed(2); };
  return { h: round_(m.h, 2), hs: round_(a.h, 2), he: round_(b.h, 2),
    trend: Math.abs(d) < 0.05 ? 'slack' : d > 0 ? 'rising' : 'falling',
    stage: fr < 1 / 3 ? 'low' : fr < 2 / 3 ? 'mid' : 'high', prevTxt: fmt(m.prev, prevHigh), nextTxt: fmt(m.next, !prevHigh) };
}

// ---------------------------------------------------------------- waves
var THREDDS = 'https://thredds.aodn.org.au/thredds/';
var WAVE_PATH = 'Department_of_Transport-Western_Australia/WAVE-BUOYS/REALTIME/WAVE-PARAMETERS/';

function buoyRecords_(buoy, t0, cache) {
  var recs = [];
  [-1, 0, 1].forEach(function (off) {
    var d = new Date(t0); d.setUTCMonth(d.getUTCMonth() + off);
    var y = d.getUTCFullYear(), ym = '' + y + ('0' + (d.getUTCMonth() + 1)).slice(-2);
    var key = buoy + y;
    if (!cache.buoy[key]) {
      var res = UrlFetchApp.fetch(THREDDS + 'catalog/' + WAVE_PATH + buoy + '/' + y + '/catalog.html', { muteHttpExceptions: true });
      var names = {}, re = /DOT-WA_(\d{8})_[A-Z-]+_RT_WAVE-PARAMETERS_monthly\.nc/g, m;
      var txt = res.getResponseCode() === 200 ? res.getContentText() : '';
      while ((m = re.exec(txt))) names[m[0]] = 1;
      cache.buoy[key] = { files: Object.keys(names), data: {} };
    }
    var c = cache.buoy[key];
    c.files.filter(function (f) { return f.substr(7, 6) === ym; }).forEach(function (f) {
      if (!c.data[f]) {
        var a = UrlFetchApp.fetch(THREDDS + 'dodsC/' + WAVE_PATH + buoy + '/' + y + '/' + f + '.ascii?TIME,WHTH,WMXH,WPPE,WPDI',
          { muteHttpExceptions: true }).getContentText();
        var g = function (v) {
          var mm = a.match(new RegExp('\\n' + v + '\\[\\d+\\]\\n([^\\n]*)'));
          return mm ? mm[1].split(',').map(function (x) { x = Number(x); return x <= -999 ? null : x; }) : [];
        };
        var T = g('TIME'), H = g('WHTH'), X = g('WMXH'), P = g('WPPE'), D = g('WPDI');
        c.data[f] = T.map(function (t, i) { return { t: (t - 7305) * 86400000 + AWST, hs: H[i], hmax: X[i], tp: P[i], dir: D[i] }; });
      }
      recs = recs.concat(c.data[f]);
    });
  });
  return recs.filter(function (r) { return r.hs !== null && r.hs !== undefined; });
}

function waveFor_(buoy, t0, t1, ageH, cache) {
  var recs = buoyRecords_(buoy, t0, cache);
  var win = recs.filter(function (r) { return r.t >= t0 - 3 * HOUR && r.t <= t1 + 3 * HOUR; }), gap = 0;
  if (!win.length) {
    if (ageH < 36) return null; // the feed can lag; try again later before settling for a distant reading
    var best = null;
    recs.forEach(function (r) {
      var d = Math.min(Math.abs(r.t - t0), Math.abs(r.t - t1));
      if (d <= 12 * HOUR && (!best || d < best.d)) best = { r: r, d: d };
    });
    if (!best) return null;
    win = [best.r]; gap = round_(best.d / HOUR, 1);
  }
  var avg = function (a) { a = a.filter(function (v) { return typeof v === 'number'; }); return a.length ? a.reduce(function (x, y) { return x + y; }, 0) / a.length : null; };
  var sx = 0, cx = 0;
  win.forEach(function (r) { if (r.dir !== null) { sx += Math.sin(r.dir * Math.PI / 180); cx += Math.cos(r.dir * Math.PI / 180); } });
  var E = avg(win.map(function (r) { return RHO * G * r.hs * r.hs / 16 / 1000; }));
  var P = avg(win.map(function (r) { return r.tp === null ? null : RHO * G * G * r.hs * r.hs * (0.9 * r.tp) / (64 * Math.PI) / 1000; }));
  var hmax = Math.max.apply(null, win.map(function (r) { return r.hmax || 0; }));
  return {
    hs: round_(avg(win.map(function (r) { return r.hs; })), 2), tp: round_(avg(win.map(function (r) { return r.tp; })), 2),
    hmax: hmax ? round_(hmax, 2) : '', dir: (sx || cx) ? Math.round((Math.atan2(sx, cx) * 180 / Math.PI + 360) % 360) : '',
    energy: round_(E, 2), power: round_(P, 2), n: win.length, gapH: gap,
    raw: win.map(function (r) { return hhmm_(r.t) + ' Hs ' + r.hs + ' m / Hmax ' + r.hmax + ' m / Tp ' + r.tp + ' s / ' + r.dir + '°T'; }).join('; ') +
      ' (DoT ' + titleCase_(buoy) + ' buoy, AODN real-time; no swell/sea split)'
  };
}

// ---------------------------------------------------------------- wind
function bomWind_(meta, t0, t1, cache) {
  if (!meta.bomId) return null;
  var j = cache.bom[meta.bomId];
  if (j === undefined) {
    j = null;
    ['https://www.bom.gov.au', 'https://reg.bom.gov.au'].some(function (host) {
      var res = UrlFetchApp.fetch(host + '/fwo/IDW60801/IDW60801.' + meta.bomId + '.json',
        { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0 (SurfLog Apps Script)', 'Accept': 'application/json' } });
      if (res.getResponseCode() === 200) { try { j = JSON.parse(res.getContentText()); } catch (e) {} }
      return !!j;
    });
    cache.bom[meta.bomId] = j;
  }
  if (!j || !j.observations) return null;
  var a = stamp_(t0 - 15 * 60000), b = stamp_(t1 + 15 * 60000);
  var obs = j.observations.data.filter(function (o) {
    return o.local_date_time_full >= a && o.local_date_time_full <= b && o.wind_spd_kt !== null;
  });
  if (!obs.length) return null;
  var sx = 0, cx = 0;
  obs.forEach(function (o) { var i = P16.indexOf(o.wind_dir); if (i < 0) return; var rad = i * 22.5 * Math.PI / 180; sx += Math.sin(rad) * o.wind_spd_kt; cx += Math.cos(rad) * o.wind_spd_kt; });
  var kt = obs.reduce(function (x, o) { return x + o.wind_spd_kt; }, 0) / obs.length;
  var gust = Math.max.apply(null, obs.map(function (o) { return o.gust_kt !== null ? o.gust_kt : o.wind_spd_kt; }));
  return windOut_(kt, gust, (sx || cx) ? (Math.atan2(sx, cx) * 180 / Math.PI + 360) % 360 : null, meta.facing, 'BOM', j.observations.header[0].name);
}

function modelWind_(meta, t0, t1) {
  var d = new Date(t0).toISOString().slice(0, 10);
  var ageDays = (Date.now() + AWST - t0) / 86400000;
  var base = ageDays > 60 ? 'https://archive-api.open-meteo.com/v1/archive' : 'https://api.open-meteo.com/v1/forecast';
  var url = base + '?latitude=' + meta.lat + '&longitude=' + meta.lon + '&start_date=' + d + '&end_date=' + d +
    '&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn&timezone=Australia%2FPerth';
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return null;
  var h = JSON.parse(res.getContentText()).hourly;
  if (!h) return null;
  var ha = new Date(t0).getUTCHours(), hb = new Date(t1).getUTCHours() + (new Date(t1).getUTCMinutes() ? 1 : 0);
  var idx = [];
  h.time.forEach(function (t, i) { var hr = Number(t.substr(11, 2)); if (hr >= ha && hr <= hb && h.wind_speed_10m[i] !== null) idx.push(i); });
  if (!idx.length) return null;
  var sx = 0, cx = 0;
  idx.forEach(function (i) { var rad = h.wind_direction_10m[i] * Math.PI / 180; sx += Math.sin(rad) * h.wind_speed_10m[i]; cx += Math.cos(rad) * h.wind_speed_10m[i]; });
  var kt = idx.reduce(function (x, i) { return x + h.wind_speed_10m[i]; }, 0) / idx.length;
  var gust = Math.max.apply(null, idx.map(function (i) { return h.wind_gusts_10m[i] || 0; }));
  return windOut_(kt, gust, (Math.atan2(sx, cx) * 180 / Math.PI + 360) % 360, meta.facing, 'model', 'Open-Meteo');
}

function windOut_(kt, gust, deg, facing, src, station) {
  var rel = 'Calm';
  if (deg !== null && kt >= 3) {
    var off = (Number(facing) + 180) % 360, d = Math.abs(((deg - off + 540) % 360) - 180);
    rel = d <= 30 ? 'Offshore' : d <= 67.5 ? 'Cross-off' : d <= 112.5 ? 'Cross-shore' : d <= 150 ? 'Cross-on' : 'Onshore';
  }
  return { kt: round_(kt, 1), gust: Math.round(gust), dir: deg === null ? 'Calm' : P16[Math.round(deg / 22.5) % 16], rel: rel, src: src, station: station };
}

// ---------------------------------------------------------------- helpers
function localMs_(date, hm) {
  var p = String(date).split('-').map(Number), t = String(hm).split(':').map(Number);
  return Date.UTC(p[0], p[1] - 1, p[2], t[0], t[1] || 0);
}
function stamp_(ms) { return new Date(ms).toISOString().replace(/\D/g, '').slice(0, 12) + '00'; }
function hhmm_(ms) { return new Date(ms).toISOString().substr(11, 5); }
function round_(v, n) { return v === null || v === undefined || isNaN(v) ? '' : Number(Number(v).toFixed(n)); }
function isBlank_(v) { return v === '' || v === null || v === undefined; }
function compass_(d) { return d === '' || d === null ? '' : P16[Math.round(((d % 360) + 360) % 360 / 22.5) % 16]; }
function titleCase_(s) { return String(s || '').toLowerCase().replace(/(^|[-\s])\w/g, function (c) { return c.toUpperCase(); }); }

/** Run this once from the editor to check the tide tab and the data sources can be reached. */
function selfTest() {
  var lines = [];
  ['two-rocks','hillarys','fremantle','mandurah','cowaramup','augusta'].forEach(function (s) {
    try { var ev = tideEvents_(s); lines.push(s + ': ' + ev.length + ' tide rows, ' + new Date(ev[0][0]).toISOString().slice(0, 10) + ' to ' + new Date(ev[ev.length - 1][0]).toISOString().slice(0, 10)); } catch (e) { lines.push(s + ': ' + e.message); }
  });
  var t = tideAt_('fremantle', Date.UTC(2026, 10, 23, 15, 45));
  lines.push('Fremantle 23 Nov 2026 15:45 tide = ' + (t ? t.h.toFixed(2) : 'n/a') + ' m (expected 1.05)');
  var cache = { buoy: {}, bom: {} };
  try { lines.push('AODN Rottnest buoy records near 23 Nov: ' + buoyRecords_('ROTTNEST-ISLAND', Date.UTC(2026, 10, 23, 8), cache).length); }
  catch (e) { lines.push('AODN: ' + e.message); }
  try {
    var b = UrlFetchApp.fetch('https://www.bom.gov.au/fwo/IDW60801/IDW60801.94602.json', { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0' } });
    lines.push('BOM Rottnest observations: HTTP ' + b.getResponseCode() + (b.getResponseCode() === 200 ? ' (OK)' : ' (will use model wind instead)'));
  } catch (e) { lines.push('BOM: ' + e.message); }
  Logger.log(lines.join('\n'));
  return lines.join('\n');
}

// ---------------------------------------------------------------- tide table (sheet tab)
/**
 * DoT WA tide predictions are read from the "Tides" tab of this spreadsheet:
 *   A Station (two-rocks | hillarys | fremantle | mandurah | cowaramup | augusta)
 *   B Date (YYYY-MM-DD)   C Time (HH:MM, AWST)   D Height (m above Chart Datum / LAT)   E High/Low
 * One row per high or low water. To add a new year, paste its rows at the bottom.
 */
var TIDES_TAB = 'Tides';
var TIDE_CACHE_ = null;
function tideTable_() {
  if (TIDE_CACHE_) return TIDE_CACHE_;
  var sh = book_().getSheetByName(TIDES_TAB);
  if (!sh || sh.getLastRow() < 2) throw new Error('No "' + TIDES_TAB + '" tab with tide data – run copyTideTablesToSheet once.');
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 4).getDisplayValues(), t = {};
  rows.forEach(function (r) {
    var st = String(r[0]).trim().toLowerCase(), d = String(r[1]).trim().split('-').map(Number), tm = String(r[2]).trim().split(':').map(Number), h = Number(r[3]);
    if (!st || d.length !== 3 || isNaN(d[0]) || tm.length < 2 || isNaN(h)) return;
    (t[st] = t[st] || []).push([Date.UTC(d[0], d[1] - 1, d[2], tm[0], tm[1]), h]);
  });
  Object.keys(t).forEach(function (k) { t[k].sort(function (a, b) { return a[0] - b[0]; }); });
  return (TIDE_CACHE_ = t);
}
/** High/low waters for a station: array of [ms (AWST wall clock as UTC), height m]. */
function tideEvents_(station) {
  var ev = tideTable_()[station];
  if (!ev || !ev.length) throw new Error('No tide rows for station "' + station + '" in the ' + TIDES_TAB + ' tab.');
  return ev;
}
/** Tide at a moment (ms, AWST wall clock as UTC): cosine interpolation between DoT high/low waters. */
function tideAt_(station, ms) {
  var ev = tideEvents_(station);
  for (var i = 1; i < ev.length; i++) {
    if (ev[i][0] > ms) {
      var a = ev[i - 1], b = ev[i];
      if (ms < a[0]) return null;
      if (b[0] - a[0] > 30 * HOUR) return null; // gap in the table
      var f = (ms - a[0]) / (b[0] - a[0]);
      return { h: a[1] + (b[1] - a[1]) * (1 - Math.cos(Math.PI * f)) / 2, prev: a, next: b };
    }
  }
  return null;
}
/** Lowest and highest predicted water at a station over the calendar year containing ms. */
function tideYearRange_(station, ms) {
  var y = new Date(ms).getUTCFullYear(), lo = 99, hi = -99;
  tideEvents_(station).forEach(function (e) {
    if (new Date(e[0]).getUTCFullYear() === y) { lo = Math.min(lo, e[1]); hi = Math.max(hi, e[1]); }
  });
  return [lo, hi];
}

// =====================================================================
// Web app: the phone app talks to the sheet through these functions.
// Deploy → New deployment → Web app, Execute as: Me, Who has access: Anyone.
// Every request must carry the APP_KEY (run setupWebApp once to make one).
// =====================================================================
var EXTRA_HEADERS = { 33: 'beers', 34: 'narcotics', 35: 'narcotics comment' }; // AG, AH, AI
var HEADERS = ['Date','break','time','swell height','direction','period','tide','wind','bom prediction','comments','stars /10',
  'lefts stars /10','lefts wave','rights stars /10','rights wave','Hmax (m)','wave energy avg (kJ/m²)','wave power avg (kW/m)',
  'wave dir (°T)','tide (m LAT/CD)','tide station (DoT)','wind avg (kt)','gust max (kt)','wind dir (from)','data sources / notes',
  'app session ID','buoy swell Hs avg (m)','buoy swell Tp avg (s)','buoy total Hs avg (m)','buoy total Tp avg (s)',
  'buoy raw readings during session','app meta (used by the script – don\'t edit)','beers','narcotics','narcotics comment'];

/** Run once from the editor: creates the app key and the sheet headers. The key is printed in the Execution log. */
function setupWebApp() {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('APP_KEY');
  if (!key) { key = Utilities.getUuid().replace(/-/g, ''); props.setProperty('APP_KEY', key); }
  var sh = sheet_();
  ensureColumns_(sh);
  if (sh.getLastRow() === 0) sh.appendRow(HEADERS);
  Object.keys(EXTRA_HEADERS).forEach(function (c) {
    var cell = sh.getRange(1, Number(c));
    if (!cell.getValue()) cell.setValue(EXTRA_HEADERS[c]);
  });
  Logger.log('App key (paste into the app\'s Settings): ' + key);
  return key;
}

function sheet_() {
  var b = book_(), sh = b.getSheetByName(SHEET_NAME);
  if (!sh) sh = b.insertSheet(SHEET_NAME);
  return sh;
}
function ensureColumns_(sh) {
  if (sh.getMaxColumns() < 35) sh.insertColumnsAfter(sh.getMaxColumns(), 35 - sh.getMaxColumns());
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function doGet() { return json_({ ok: true, app: 'Swell Journal', hint: 'POST requests only' }); }

function doPost(e) {
  try {
    var req = JSON.parse(e.postData.contents || '{}');
    var key = PropertiesService.getScriptProperties().getProperty('APP_KEY');
    if (!key || req.key !== key) return json_({ ok: false, error: 'bad_key' });
    if (req.action === 'ping') return json_({ ok: true, sheet: book_().getName() });
    if (req.action === 'add') return json_(addRow_(req.row));
    if (req.action === 'list') return json_({ ok: true, rows: listRows_() });
    return json_({ ok: false, error: 'unknown action' });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

/** Appends one session row. Safe to retry: a row with the same session ID is never added twice. */
function addRow_(row) {
  if (!Array.isArray(row) || row.length > 35 || !row[25]) return { ok: false, error: 'bad row' };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_();
    ensureColumns_(sh);
    var last = sh.getLastRow();
    if (last >= 2) {
      var ids = sh.getRange(2, COL.id, last - 1, 1).getValues();
      for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(row[25])) return { ok: true, duplicate: true };
    }
    var out = row.map(function (v) { return v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : v); });
    while (out.length < 35) out.push('');
    sh.getRange(last + 1, 1, 1, 35).setValues([out]);
    return { ok: true };
  } finally { lock.releaseLock(); }
}

/** All rows the app added (those with a session ID), as displayed text, columns A–AI. */
function listRows_() {
  var sh = sheet_(), last = sh.getLastRow();
  if (last < 2) return [];
  var width = Math.min(35, sh.getMaxColumns());
  return sh.getRange(2, 1, last - 1, width).getDisplayValues().filter(function (r) { return r[COL.id - 1]; });
}
