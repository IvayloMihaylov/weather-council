/* Weather display UI. Plain ES2019 for Safari 15 on an iPad mini 4. No storage APIs: state lives in memory and the URL hash. */
(function () {
  'use strict';

  var HOME = { lat: 51.5577, lon: 0.0728, name: 'Ilford', sub: 'Home', home: true };
  var REFRESH_MS = 15 * 60 * 1000;
  var VIEW_RESET_MS = 3 * 60 * 1000;
  var MODELS_MS = 55 * 60 * 1000;          /* the models themselves only update every few hours */
  var MODELS_STALE_MS = 6 * 3600 * 1000;
  var AI_MAX_AGE = 3 * 3600;               /* seconds: an older Gemini briefing is not shown */
  var EVENING = 21 * 60;                   /* from 21:00 the display turns to tomorrow */
  var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  var S = {
    loc: HOME, fc: null, okAt: 0, tryAt: 0, fails: 0, loading: false,
    md: null, mdAt: 0, mdKey: '', mdFail: false, focus: null, obs: null, rain: null,
    ai: { state: 'unknown', model: '', models: [], brief: null, at: 0, briefKey: '', briefModel: '', err: '', busy: false },
    req: 0, viewDate: null, viewAt: 0, theme: 'auto', lastMinute: -1, geom: null, tipTimer: null
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function r0(v) { var n = Math.round(v); return n === 0 ? 0 : n; }
  var hhmm = Wx.hhmm;

  /* Wall-clock time at the forecast location, read through the UTC getters */
  function wall() { return new Date(Date.now() + (S.fc ? S.fc.offset * 1000 : -new Date().getTimezoneOffset() * 60000)); }
  function dateStr(d) { return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()); }
  function parseDate(s) { return new Date(s + 'T12:00:00Z'); }
  function niceDate(s) { var d = parseDate(s); return DAYS[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()]; }

  function fetchJson(url, ms) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 15000);
    return fetch(url, ctl ? { signal: ctl.signal, cache: 'no-store' } : { cache: 'no-store' }).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }, function (e) { clearTimeout(timer); throw e; });
  }

  /* ---------------- Location in the URL hash ---------------- */
  function readHash() {
    try {
      var m = /loc=([^&]+)/.exec(location.hash || '');
      if (!m) return null;
      var p = m[1].split(',');
      var lat = parseFloat(p[0]), lon = parseFloat(p[1]);
      if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
      return { lat: lat, lon: lon, name: decodeURIComponent(p[2] || 'Saved place'), sub: decodeURIComponent(p[3] || ''), home: false };
    } catch (e) { return null; }
  }
  function writeHash(loc) {
    try {
      var h = loc.home ? '' : '#loc=' + loc.lat.toFixed(4) + ',' + loc.lon.toFixed(4) + ',' + encodeURIComponent(loc.name) + ',' + encodeURIComponent(loc.sub || '');
      if (history && history.replaceState) history.replaceState(null, '', h || location.pathname + location.search);
      else location.hash = h;
    } catch (e) { /* sandboxed preview: location just is not remembered across reloads */ }
  }

  /* ---------------- Theme follows the sun ---------------- */
  function activeTheme() {
    if (S.theme !== 'auto') return S.theme;
    if (S.fc) return S.fc.current.isDay ? 'light' : 'dark';
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function applyTheme() {
    var t = activeTheme();
    if (document.documentElement.getAttribute('data-theme') !== t) {
      document.documentElement.setAttribute('data-theme', t);
      var mc = document.querySelector('meta[name="theme-color"]');
      if (mc) mc.setAttribute('content', t === 'dark' ? '#0c1211' : '#e8ecea');
      Radar.setTheme(t);
    }
    var label = S.theme === 'auto' ? 'Theme: follows the sun' : (S.theme === 'light' ? 'Theme: always light' : 'Theme: always dark');
    var b = $('theme-btn');
    b.innerHTML = icon(S.theme === 'auto' ? 'sun-moon' : (S.theme === 'light' ? 'sun' : 'moon'), 20);
    b.setAttribute('aria-label', label + '. Tap to change'); b.title = label;
  }

  /* ---------------- Loading ---------------- */
  function load() {
    if (S.loading) return;
    S.loading = true; S.tryAt = Date.now();
    var id = ++S.req, loc = S.loc;
    $('refresh-btn').classList.add('spin');
    var main = fetchJson(Forecast.url(loc.lat, loc.lon), 20000).then(function (j) {
      if (id !== S.req) return;
      S.fc = Forecast.normalise(j);
      S.okAt = Date.now(); S.fails = 0;
    }).catch(function () {
      if (id === S.req) S.fails++;
    }).then(function () {
      if (id !== S.req) return;
      S.loading = false;
      $('refresh-btn').classList.remove('spin');
      render();
    });
    var models = loadModels();
    /* Gemini is asked once both are in, so its briefing can talk about the models too */
    main.then(function () { return models; }).then(function () { if (id === S.req) loadAi(false); });
    Radar.refresh();
  }

  /* ---------------- Model comparison: the same place from five weather models, refreshed about hourly ---------------- */
  function loadModels() {
    var loc = S.loc, key = loc.lat.toFixed(3) + ',' + loc.lon.toFixed(3);
    if (S.mdKey !== key) { S.md = null; S.mdAt = 0; S.mdKey = key; S.mdFail = false; }
    if (S.md && Date.now() - S.mdAt < MODELS_MS) return Promise.resolve();
    return fetchJson(Wx.modelsUrl(loc.lat, loc.lon), 25000).then(function (j) {
      if (S.loc !== loc) return;
      S.md = Wx.normaliseModels(j); S.mdAt = Date.now(); S.mdFail = false;
    }).catch(function () {
      if (S.loc !== loc) return;
      S.mdFail = true;
      if (S.md && Date.now() - S.mdAt > MODELS_STALE_MS) S.md = null;   /* too old to show as a comparison */
    }).then(function () { if (S.fc && S.loc === loc) render(); });
  }

  /* ---------------- Gemini briefing (optional) ----------------
     A Gemini key must not sit in a web page, so the app talks to its own small relay, which holds the key.
     States: off (no relay in this build), unknown, unreachable, none (no key), rejected (key refused), on. */
  var API = (function () {
    var raw = window.__API_BASE__ || '';
    if (!raw) return null;
    if (raw.indexOf('__PORT_') === 0) {
      var local = { 'localhost': 1, '127.0.0.1': 1, '[::1]': 1 }[location.hostname];
      return local ? 'http://localhost:8000' : null;
    }
    return raw.replace(/\/$/, '');
  })();
  /* On a home NAS the relay is one PHP page next to the app (see server/ai.php). */
  var API_PHP = !!API && /\.php$/.test(API);
  function api(path, body) {
    if (!API) return Promise.reject(new Error('off'));
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 100000);
    var opt = { cache: 'no-store', credentials: 'same-origin' };
    if (ctl) opt.signal = ctl.signal;
    if (body !== undefined) { opt.method = 'POST'; opt.headers = { 'Content-Type': 'text/plain' }; opt.body = JSON.stringify(body); }
    if (API_PHP) {
      path = path.replace(/^\/api\/ai\/(\w+)\??/, '?a=$1&').replace(/&$/, '');
      if (opt.headers) opt.headers['X-Weather-Coach'] = '1';
    }
    return fetch(API + path, opt).then(function (r) {
      clearTimeout(timer);
      return r.json().then(function (j) { j.httpStatus = r.status; return j; });
    }, function (e) { clearTimeout(timer); throw e; });
  }
  function clockOf(epochSeconds) {
    var d = new Date(epochSeconds * 1000 + (S.fc ? S.fc.offset * 1000 : -new Date().getTimezoneOffset() * 60000));
    return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
  }
  /* One briefing per place and day; the relay keeps it for 45 minutes, so the 15-minute refresh rarely costs a Gemini call. */
  function aiKey(fi) { return String(S.loc.name || 'Place').slice(0, 60) + '|' + S.loc.lat.toFixed(2) + ',' + S.loc.lon.toFixed(2) + '|' + S.fc.days[fi].date; }
  function setAi(j) {
    var a = S.ai;
    if (j.connected) { a.state = 'on'; a.model = j.model || a.model; if (j.models) a.models = j.models; }
    else { a.state = j.rejected ? 'rejected' : 'none'; a.brief = null; a.model = ''; a.models = []; a.err = ''; }
  }
  function aiShown(isFocus) {
    var a = S.ai;
    return !!(isFocus && a.state === 'on' && a.brief && S.fc && S.focus && a.briefKey === aiKey(S.focus.fi) && Date.now() / 1000 - a.at < AI_MAX_AGE);
  }
  function loadAi(fresh) {
    var a = S.ai;
    if (!API) { a.state = 'off'; showAi(); return Promise.resolve(); }
    if (a.busy) return Promise.resolve();
    a.busy = true;
    var first = a.state === 'on' ? Promise.resolve() : api('/api/ai/status').then(function (j) {
      if (!j || !j.ok) throw new Error('bad');
      setAi(j);
    });
    return first.then(function () {
      if (a.state !== 'on' || !S.fc || !S.focus) return;
      var f = S.focus, key = aiKey(f.fi);
      showAi();
      return api('/api/ai/brief', { place: key, data: Wx.aiPayload(S.fc, S.md, f.ti, f.fi, f.nowMin, S.loc.name, Forecast.describe), fresh: !!fresh }).then(function (r) {
        if (!r || !r.ok) throw new Error('bad');
        if (!r.connected) { setAi(r); return; }
        a.err = r.error || '';
        if (r.brief && r.brief.summary) { a.brief = r.brief; a.at = r.at; a.briefKey = key; a.briefModel = r.model || ''; }
        if (r.model && !r.cached) a.model = r.model;
      });
    }).catch(function () {
      if (a.state === 'on') a.err = 'unreachable'; else a.state = 'unreachable';
    }).then(function () { a.busy = false; showAi(); });
  }
  /* Redraw whatever shows the Gemini state. With no forecast yet, the source line still has to update. */
  function showAi() { if (S.fc) render(); else renderAiLine(false, true); Gem.draw(); }

  /* ---------------- Render ---------------- */
  function render() {
    applyTheme();
    renderStatus();
    $('loc-ico').innerHTML = icon('map-pin', 22);
    $('loc-name').textContent = S.loc.name;
    $('loc-sub').textContent = S.loc.sub || 'Tap to change';
    if (!S.fc) {
      if (S.fails) {
        $('now').innerHTML = '';
        $('brief-body').innerHTML = '<div class="empty"><h3>No forecast yet</h3><p>The weather service did not answer. Check the Wi-Fi; I will keep trying every minute.</p><button class="btn primary" type="button" id="retry-btn" data-testid="button-retry">Try again now</button></div>';
        $('models').innerHTML = '';
        $('rain-btn').className = 'rain'; $('rain-ico').innerHTML = icon('umbrella', 22); $('rain-head').textContent = 'Rain'; $('rain-sub').textContent = 'No forecast yet'; $('rain-bars').innerHTML = '';
        var rb = $('retry-btn'); if (rb) rb.onclick = function () { load(); };
      }
      return;
    }
    var now = wall(), today = dateStr(now), nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
    var days = S.fc.days, ti = 0, i;
    for (i = 0; i < days.length; i++) if (days[i].date === today) { ti = i; break; }

    /* Late in the evening the day that matters is tomorrow */
    var autoIdx = nowMin >= EVENING && days[ti + 1] ? ti + 1 : ti;
    if (S.viewDate && Date.now() - S.viewAt > VIEW_RESET_MS) S.viewDate = null;
    var vi = autoIdx;
    if (S.viewDate) { vi = -1; for (i = 0; i < days.length; i++) if (days[i].date === S.viewDate) vi = i; if (vi < ti) { vi = autoIdx; S.viewDate = null; } }
    var isToday = vi === ti;
    var label = isToday ? 'Today' : (vi === ti + 1 ? 'Tomorrow' : DAYS_LONG[parseDate(days[vi].date).getUTCDay()]);
    var day = days[vi], md = S.md && S.md[day.date] ? S.md[day.date] : null;
    S.focus = { ti: ti, fi: autoIdx, nowMin: nowMin };

    renderNow();
    renderRain(ti, nowMin);
    renderBrief(day, label, isToday, nowMin, md, vi === autoIdx);
    renderModels(day, md);
    renderChartHead(day, label, vi !== autoIdx);
    S.chartArgs = [day, isToday ? nowMin : null, md];
    renderChart();
    renderWeek(days, ti, vi);
  }

  function renderStatus() {
    var el = $('status');
    if (!S.okAt) { el.textContent = S.fails ? 'Offline \u00b7 retrying' : 'Loading forecast'; el.className = 'status' + (S.fails ? ' warn' : ''); return; }
    var d = new Date(S.okAt + (S.fc ? S.fc.offset * 1000 : 0));
    var t = pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
    var stale = Date.now() - S.okAt > REFRESH_MS + 120000;
    el.textContent = stale ? 'Offline \u00b7 showing ' + t : 'Updated ' + t;
    el.className = 'status' + (stale ? ' warn' : '');
  }

  function renderNow() {
    var c = S.fc.current, d = Forecast.describe(c.code, c.isDay);
    $('now').innerHTML =
      '<span class="now-ico">' + icon(d.icon, 34) + '</span>' +
      '<span class="now-temp" data-testid="text-temp">' + r0(c.temp) + '\u00b0</span>' +
      '<div class="now-lines"><span class="now-cond">' + esc(d.label) + ' \u00b7 feels ' + r0(c.feels) + '\u00b0</span>' +
      '<span class="now-detail"><span>' + icon('wind', 15) + Wx.compass(c.dir) + ' ' + r0(c.wind) + ' km/h, gusts ' + r0(c.gust) + '</span>' +
      '</span></div>';
  }

  /* ---------------- Rain widget ---------------- */
  function obsNow() {
    var o = S.obs;
    return o && o.key === S.loc.lat.toFixed(3) + ',' + S.loc.lon.toFixed(3) && Date.now() / 1000 - o.time < 25 * 60 ? o : null;   /* an old radar frame says nothing about now */
  }
  function rainBars(list, w, h, labels) {
    var n = list.length, max = 1, i, o = '', bw = w / n, base = labels ? h - 17 : h;
    for (i = 0; i < n; i++) max = Math.max(max, list[i].mm);
    for (i = 0; i < n; i++) {
      var b = list[i], bh = b.mm < 0.05 ? 0 : Math.max(3, b.mm / max * (base - 2)), p = b.prob == null ? 100 : b.prob;
      o += '<rect class="rb-0" x="' + (i * bw + 1).toFixed(1) + '" y="' + (base - 2) + '" width="' + (bw - 2).toFixed(1) + '" height="2" rx="1"/>';
      if (bh) o += '<rect class="rb" x="' + (i * bw + 1).toFixed(1) + '" y="' + (base - bh).toFixed(1) + '" width="' + (bw - 2).toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="1.5" opacity="' + (0.4 + 0.6 * p / 100).toFixed(2) + '"/>';
      if (labels && i % 3 === 0) o += '<text x="' + (i * bw + 1).toFixed(1) + '" y="' + (h - 3) + '">' + pad2(b.h) + '</text>';
    }
    if (labels) o += '<text class="rb-max" x="' + w + '" y="12" text-anchor="end">tallest bar ' + max.toFixed(1) + ' mm/h</text>';
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '"' + (labels ? ' preserveAspectRatio="none" style="width:100%"' : '') + '>' + o + '</svg>';
  }
  function renderRain(ti, nowMin) {
    var r = S.rain = Wx.rain(S.fc, ti, nowMin, obsNow()), b = $('rain-btn');
    b.className = 'rain is-' + r.state;
    $('rain-ico').innerHTML = icon('umbrella', 22);
    $('rain-head').textContent = r.head;
    $('rain-sub').textContent = r.sub;
    $('rain-bars').innerHTML = rainBars(r.bars, 66, 32, false);
    b.setAttribute('aria-label', 'Rain: ' + r.head + '. ' + r.sub + '. Open the rain details');
    RainSheet.draw();
  }
  var RainSheet = (function () {
    function row(k, v) { return '<div class="kv"><dt>' + k + '</dt><dd>' + v + '</dd></div>'; }
    function mm(v) { return v < 0.05 ? 'None' : v.toFixed(1) + ' mm'; }
    function draw() {
      var el = $('rain-body'); if (!el || $('rain-sheet').hidden) return;
      var r = S.rain;
      if (!r) { el.innerHTML = '<p class="sheet-p">Waiting for the forecast\u2026</p>'; return; }
      var st = r.stats, o = obsNow(), md = S.md && S.fc && S.focus ? S.md[S.fc.days[S.focus.ti].date] : null;
      var h = '<p class="rain-big is-' + r.state + '" data-testid="text-rain-detail">' + icon('umbrella', 26) + '<span>' + esc(r.head) + '</span></p>' +
        '<p class="sheet-p">' + esc(r.sub.charAt(0).toUpperCase() + r.sub.slice(1)) + '.</p>' +
        '<div class="rain-chart" role="img" aria-label="Rain for each of the next 24 hours">' + rainBars(r.hours, 440, 104, true) + '</div>' +
        '<dl class="kvs" data-testid="list-rain">' + row('Next hour', mm(st.next1)) + row('Next 3 hours', mm(st.next3)) + row('Next 12 hours', mm(st.next12)) + row('Rest of today', mm(st.today)) +
        (st.tomorrow == null ? '' : row('Tomorrow', mm(st.tomorrow))) +
        (st.probMax == null ? '' : row('Highest chance, next 12 h', r0(st.probMax) + '%')) +
        row('Radar', r.radar ? esc(r.radar) + ' \u00b7 ' + clockOf(o.time) : 'Not available right now') +
        (md && md.agree.n >= 2 ? row('Models, today', md.agree.wetN === 0 ? 'All ' + md.agree.n + ' dry' : md.agree.wetN + ' of ' + md.agree.n + ' wet, up to ' + md.agree.rainMax.toFixed(1) + ' mm') : '') + '</dl>' +
        '<p class="sheet-small">Start and stop times come from the hourly forecast, so read them as right to about an hour. The radar line is what is actually falling now.</p>';
      el.innerHTML = h;
    }
    function open() { openSheet('rain-sheet'); draw(); }
    return { draw: draw, open: open };
  })();

  function renderBrief(day, label, isToday, nowMin, md, isFocus) {
    $('brief-title').textContent = label + ' in brief';
    var own = Wx.brief(day, { isToday: isToday, nowMin: nowMin, models: md });
    var useAi = aiShown(isFocus), b = useAi ? S.ai.brief : own;
    var head = b.headline || own.headline, desc = Forecast.describe(day.code, true);
    var h = '<p class="headline' + (head.length > 22 ? ' long' : '') + '" data-testid="text-headline">' + icon(desc.icon, 28) + '<span>' + esc(head) + '</span></p>';
    h += '<p class="detail" data-testid="text-summary">' + esc(b.summary) + '</p>';
    if (b.watch) h += '<p class="watch" data-testid="text-watch">' + icon('triangle-alert', 16) + '<span>' + esc(b.watch) + '</span></p>';
    $('brief-body').innerHTML = h;
    renderAiLine(useAi, isFocus);
  }

  /* The line under the briefing: who wrote it. Tapping it opens the Gemini sheet. */
  function renderAiLine(useAi, isFocus) {
    var b = $('ai-btn'), a = S.ai, t;
    if (a.state === 'off') { b.hidden = true; return; }
    b.hidden = false;
    var why = 'The built-in summary is showing. ';
    if (useAi) { t = 'Gemini \u00b7 ' + clockOf(a.at); why = 'Written by Gemini at ' + clockOf(a.at) + '. '; }
    else if (a.state === 'unknown') t = 'Built-in summary';
    else if (a.state === 'none') t = 'Add Gemini key';
    else if (a.state === 'rejected') t = 'Gemini key refused';
    else if (a.state === 'unreachable') t = 'Gemini link down';
    else if (!isFocus) t = 'Built-in summary';
    else if (a.busy) t = 'Asking Gemini\u2026';
    else if (a.err === 'quota' || a.err === 'daily_cap') t = 'Gemini limit reached';
    else if (a.err) t = 'Gemini not answering';
    else t = 'Built-in summary';
    b.className = 'text-btn brief-src' + (useAi ? ' on' : '');
    b.innerHTML = icon('sparkles', 14) + '<span>' + esc(t) + '</span>';
    b.setAttribute('aria-label', why + t + '. Open the Gemini settings');
  }

  function renderModels(day, md) {
    var el = $('models'), h = '';
    if (!md) {
      el.innerHTML = '<p class="models-msg" data-testid="text-models-msg">' + (S.mdFail ? 'The model comparison is not answering. It will retry with the next refresh.' : (S.md ? 'No model comparison for this day.' : 'Loading the model comparison\u2026')) + '</p>';
      return;
    }
    h += '<table class="mt" data-testid="table-models"><thead><tr><th scope="col">Model</th><th scope="col">High</th><th scope="col">Low</th><th scope="col">Rain mm</th><th scope="col">Gust</th></tr></thead><tbody>';
    md.rows.forEach(function (r) {
      h += '<tr' + (r.ok ? '' : ' class="na"') + ' data-testid="row-model-' + r.id + '"><th scope="row">' + esc(r.name) + '</th>';
      if (r.ok) h += '<td>' + r0(r.tmax) + '\u00b0</td><td>' + r0(r.tmin) + '\u00b0</td><td' + (r.rain >= 0.5 ? ' class="wet"' : '') + '>' + r.rain.toFixed(1) + '</td><td>' + (r.gust == null ? '\u2013' : r0(r.gust)) + '</td>';
      else h += '<td colspan="4">does not reach this far</td>';
      h += '</tr>';
    });
    h += '</tbody></table>';
    var ag = md.agree;
    h += '<p class="agree' + (ag.level ? ' lvl-' + ag.level : '') + '" data-testid="text-agreement"><i></i><span>' + esc(ag.label) + '</span></p>';
    el.innerHTML = h;
  }

  function renderChartHead(day, label, showBack) {
    $('chart-title').textContent = label + ' \u00b7 ' + niceDate(day.date);
    $('day-sum').textContent = 'High ' + r0(day.tmax) + '\u00b0 \u00b7 low ' + r0(day.tmin) + '\u00b0 \u00b7 ' + (day.rainSum >= 0.1 ? day.rainSum.toFixed(1) + ' mm rain' : 'dry') + ' \u00b7 gusts ' + r0(day.gustMax);
    $('today-btn').hidden = !showBack;
  }

  /* monotone cubic path through points [[x,y],...] */
  function smooth(p) {
    var n = p.length; if (n < 2) return '';
    var dx = [], m = [], t = [], i;
    for (i = 0; i < n - 1; i++) { dx.push(p[i + 1][0] - p[i][0]); m.push((p[i + 1][1] - p[i][1]) / dx[i]); }
    t.push(m[0]);
    for (i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2);
    t.push(m[n - 2]);
    for (i = 0; i < n - 1; i++) {
      if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
      var a = t[i] / m[i], b = t[i + 1] / m[i], s = a * a + b * b;
      if (s > 9) { var k = 3 / Math.sqrt(s); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
    }
    var d = 'M' + p[0][0].toFixed(1) + ' ' + p[0][1].toFixed(1);
    for (i = 0; i < n - 1; i++) {
      var h = dx[i] / 3;
      d += 'C' + (p[i][0] + h).toFixed(1) + ' ' + (p[i][1] + t[i] * h).toFixed(1) + ' ' + (p[i + 1][0] - h).toFixed(1) + ' ' + (p[i + 1][1] - t[i + 1] * h).toFixed(1) + ' ' + p[i + 1][0].toFixed(1) + ' ' + p[i + 1][1].toFixed(1);
    }
    return d;
  }
  function svgIcon(name, x, y, size, cls, rot) {
    var inner = '<svg x="' + (rot == null ? x.toFixed(1) : -size / 2) + '" y="' + (rot == null ? y.toFixed(1) : -size / 2) + '" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="' + cls + '">' + ICONS[name] + '</svg>';
    if (rot == null) return inner;
    return '<g transform="translate(' + x.toFixed(1) + ' ' + y.toFixed(1) + ') rotate(' + Math.round(rot) + ')">' + inner + '</g>';
  }

  function renderChart() {
    if (!S.chartArgs) return;
    var day = S.chartArgs[0], nowMin = S.chartArgs[1], md = S.chartArgs[2];
    var el = $('chart'), W = el.clientWidth, H = el.clientHeight;
    if (W < 120 || H < 160) return;
    var compact = W < 470;
    var mL = 42, mR = compact ? 10 : 56, mT = 27, mB = 24, gap = 12;
    var windH = clamp(Math.round(H * 0.2), 56, 100);
    var pw = W - mL - mR;
    var aTop = mT, wBot = H - mB, lBot = wBot, wTop = wBot - windH, aBot = wTop - gap;
    var aH = aBot - aTop;
    function x(t) { return mL + t / 1440 * pw; }
    var o = '', i, h;

    /* scales */
    var lo = 99, hi = -99, rmax = 0, gmax = 0;
    for (i = 0; i <= 24; i++) { h = day.hours[i]; lo = Math.min(lo, h.temp, h.feels); hi = Math.max(hi, h.temp, h.feels); gmax = Math.max(gmax, h.gust, h.wind); }
    for (i = 0; i < 24; i++) rmax = Math.max(rmax, day.rain[i]);
    var band = md && md.agree.n >= 2;
    if (band) for (i = 0; i <= 24; i++) if (md.tLo[i] != null) { lo = Math.min(lo, md.tLo[i]); hi = Math.max(hi, md.tHi[i]); }
    $('lg-band').style.display = band ? '' : 'none';
    lo = Math.floor(lo) - 1; hi = Math.ceil(hi) + 1;
    if (hi - lo < 6) { var extra = 6 - (hi - lo); lo -= Math.floor(extra / 2); hi += Math.ceil(extra / 2); }
    var step = hi - lo <= 8 ? 2 : (hi - lo <= 18 ? 4 : 5);
    function yT(v) { return aBot - (v - lo) / (hi - lo) * aH; }
    var rScale = Math.max(2, Math.ceil(rmax)), rH = aH * 0.42;
    var wScale = Math.max(30, Math.ceil(gmax / 10) * 10);
    function yW(v) { return wBot - v / wScale * (windH - 14); }

    /* night shading */
    o += '<rect class="night" x="' + x(0) + '" y="' + aTop + '" width="' + (x(day.sunrise) - x(0)).toFixed(1) + '" height="' + (lBot - aTop) + '"/>';
    o += '<rect class="night" x="' + x(day.sunset).toFixed(1) + '" y="' + aTop + '" width="' + (x(1440) - x(day.sunset)).toFixed(1) + '" height="' + (lBot - aTop) + '"/>';

    /* temperature grid */
    for (var v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      o += '<line class="grid-l" x1="' + mL + '" x2="' + (mL + pw) + '" y1="' + yT(v).toFixed(1) + '" y2="' + yT(v).toFixed(1) + '"/>';
      o += '<text x="' + (mL - 6) + '" y="' + (yT(v) + 5).toFixed(1) + '" text-anchor="end">' + v + '\u00b0</text>';
    }

    /* rain bars: height = mm in that hour, strength = probability */
    for (i = 0; i < 24; i++) {
      var mm = day.rain[i]; if (mm < 0.05) continue;
      var bh = Math.max(3, Math.min(1, mm / rScale) * rH), p = day.prob[i] == null ? 100 : day.prob[i];
      o += '<rect class="rain-b" x="' + (x(i * 60) + 1.5).toFixed(1) + '" y="' + (aBot - bh).toFixed(1) + '" width="' + Math.max(2, pw / 24 - 3).toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="2" opacity="' + (0.35 + 0.65 * p / 100).toFixed(2) + '"/>';
    }
    if (!compact) {
      if (rmax >= 0.05) {
        o += '<text class="t-rain" x="' + (mL + pw + 6) + '" y="' + (aBot - rH + 4).toFixed(1) + '">' + rScale + ' mm</text>';
        o += '<text class="t-rain" x="' + (mL + pw + 6) + '" y="' + (aBot - rH / 2 + 4).toFixed(1) + '">' + (rScale / 2) + ' mm</text>';
      }
    }
    if (rmax < 0.05) o += '<text class="t-faint" x="' + (mL + pw - 6) + '" y="' + (aBot - 7) + '" text-anchor="end">No rain forecast</text>';

    /* sunrise and sunset */
    [['sunrise', day.sunrise], ['sunset', day.sunset]].forEach(function (s) {
      var sx = x(s[1]);
      o += '<line class="sun-l" x1="' + sx.toFixed(1) + '" x2="' + sx.toFixed(1) + '" y1="' + aTop + '" y2="' + lBot + '"/>';
      var lx = clamp(sx - 34, mL, mL + pw - 70);
      o += svgIcon(s[0], lx, 2, 16, 'ico-sun') + '<text class="t-sun" x="' + (lx + 21).toFixed(1) + '" y="16">' + hhmm(s[1]) + '</text>';
    });

    /* where the models put the temperature: one shaded band from the coolest to the warmest */
    if (band) {
      var up = [], dn = [];
      for (i = 0; i <= 24; i++) if (md.tLo[i] != null) { up.push([x(i * 60), yT(md.tHi[i])]); dn.push([x(i * 60), yT(md.tLo[i])]); }
      if (up.length > 2) {
        dn.reverse();
        o += '<path class="band-models" d="' + smooth(up) + 'L' + dn[0][0].toFixed(1) + ' ' + dn[0][1].toFixed(1) + smooth(dn).replace(/^M[^C]*/, '') + 'Z"/>';
      }
    }

    /* temperature and feels-like lines */
    var tp = [], fp = [], maxI = 0, minI = 0;
    for (i = 0; i <= 24; i++) {
      h = day.hours[i];
      tp.push([x(i * 60), yT(h.temp)]); fp.push([x(i * 60), yT(h.feels)]);
      if (h.temp > day.hours[maxI].temp) maxI = i;
      if (h.temp < day.hours[minI].temp) minI = i;
    }
    o += '<path class="feels-l" d="' + smooth(fp) + '"/><path class="temp-l" d="' + smooth(tp) + '"/>';
    [maxI, minI].forEach(function (k, n) {
      if (n === 1 && Math.abs(maxI - minI) < 2) return;
      var tx = clamp(tp[k][0], mL + 12, mL + pw - 12), ty = n === 0 ? tp[k][1] - 10 : tp[k][1] + 21;
      if (n === 1 && fp[k][1] - tp[k][1] > 4 && fp[k][1] - tp[k][1] < 26) ty = tp[k][1] - 9;
      o += '<text class="t-temp" x="' + tx.toFixed(1) + '" y="' + clamp(ty, aTop + 13, aBot - 4).toFixed(1) + '" text-anchor="middle">' + r0(day.hours[k].temp) + '\u00b0</text>';
    });

    /* wind strip */
    o += '<line class="grid-l" x1="' + mL + '" x2="' + (mL + pw) + '" y1="' + wBot + '" y2="' + wBot + '"/>';
    o += '<text x="' + (mL - 6) + '" y="' + (wBot + 4) + '" text-anchor="end">0</text><text x="' + (mL - 6) + '" y="' + (yW(wScale) + 4).toFixed(1) + '" text-anchor="end">' + wScale + '</text>';
    o += '<line class="grid-l" x1="' + mL + '" x2="' + (mL + pw) + '" y1="' + yW(wScale).toFixed(1) + '" y2="' + yW(wScale).toFixed(1) + '"/>';
    var wp = [], gp = [];
    for (i = 0; i <= 24; i++) { h = day.hours[i]; wp.push([x(i * 60), yW(h.wind)]); gp.push([x(i * 60), yW(h.gust)]); }
    var wPath = smooth(wp);
    o += '<path class="wind-a" d="' + wPath + 'L' + x(1440).toFixed(1) + ' ' + wBot + 'L' + x(0).toFixed(1) + ' ' + wBot + 'Z"/><path class="gust-l" d="' + smooth(gp) + '"/><path class="wind-l" d="' + wPath + '"/>';
    var every = compact ? 6 : 3;
    var nowC = null;
    if (nowMin != null) {
      var cur = S.fc.current, haveCur = !!cur.time && cur.time.substr(0, 10) === day.date;
      var hh = Math.min(23, Math.floor(nowMin / 60)), f = (nowMin - hh * 60) / 60;
      var at = function (k) { return day.hours[hh][k] + (day.hours[hh + 1][k] - day.hours[hh][k]) * f; };
      nowC = { x: x(nowMin), t: haveCur ? cur.temp : at('temp'), f: haveCur ? cur.feels : at('feels'), w: haveCur ? cur.wind : at('wind'), g: haveCur ? cur.gust : at('gust'),
        yT: yT(at('temp')), yF: yT(at('feels')), yW: yW(at('wind')) };
      nowC.chips = [
        { y: nowC.yT, text: r0(nowC.t) + '\u00b0', cls: 'temp' },
        { y: nowC.yF, text: 'feels ' + r0(nowC.f) + '\u00b0', cls: 'feels' },
        { y: nowC.yW, text: compact ? r0(nowC.w) + ' km/h' : r0(nowC.w) + ' km/h \u00b7 gusts ' + r0(nowC.g), cls: 'wind' }
      ];
      nowC.widest = 0;
      nowC.chips.forEach(function (c) { c.w = Math.round(c.text.length * (c.cls === 'temp' ? 10.4 : 8.4) + 16); nowC.widest = Math.max(nowC.widest, c.w); });
      /* to the right of the line; only when that would run off the chart do they sit to its left */
      nowC.right = nowC.x + 9 + nowC.widest <= W - 2;
      var wc = nowC.chips[2];
      wc.x0 = nowC.right ? nowC.x + 9 : nowC.x - 9 - wc.w;
    }
    for (i = every; i < 24; i += every) {
      h = day.hours[i];
      /* the hourly wind numbers step aside for the current reading */
      if (nowC && x(i * 60) - 18 < nowC.chips[2].x0 + nowC.chips[2].w + 4 && x(i * 60) + 22 > Math.min(nowC.x, nowC.chips[2].x0) - 4) continue;
      var wy = clamp(yW(h.gust) - 7, wTop + 2, wBot - 16);
      o += svgIcon('navigation-2', x(i * 60) - 14, wy - 5, 13, 'ico-wind', h.dir + 180);
      o += '<text class="t-strong" x="' + (x(i * 60) - 3).toFixed(1) + '" y="' + wy.toFixed(1) + '">' + r0(h.wind) + '</text>';
    }

    /* hour axis */
    var tick = compact ? 6 : 3;
    for (i = 0; i < 24; i += tick) o += '<text x="' + x(i * 60).toFixed(1) + '" y="' + (H - 5) + '" text-anchor="middle">' + pad2(i) + ':00</text>';

    /* now marker, with the current readings beside it */
    var nowWords = '';
    if (nowC) {
      var nx = nowC.x, ny = nowC.yT, fy = nowC.yF, wy2 = nowC.yW, vT = nowC.t, vF = nowC.f, vW = nowC.w, vG = nowC.g, chips = nowC.chips, right = nowC.right, chH = 23;
      o += '<line class="now-l" x1="' + nx.toFixed(1) + '" x2="' + nx.toFixed(1) + '" y1="' + (aTop - 3) + '" y2="' + lBot + '"/>';
      o += '<path class="now-l" style="fill:currentColor" d="M' + (nx - 4.5).toFixed(1) + ' ' + (aTop - 8) + 'h9l-4.5 6z"/>';
      o += '<circle class="now-dot feels" cx="' + nx.toFixed(1) + '" cy="' + fy.toFixed(1) + '" r="3.5"/><circle class="now-dot wind" cx="' + nx.toFixed(1) + '" cy="' + wy2.toFixed(1) + '" r="3.5"/>';
      o += '<circle class="now-dot" cx="' + nx.toFixed(1) + '" cy="' + ny.toFixed(1) + '" r="5"/>';
      /* temperature and feels-like share one area: keep the two chips from sitting on top of each other */
      var tC = chips[0], fC = chips[1], upper = tC.y <= fC.y ? tC : fC, lower = upper === tC ? fC : tC;
      if (lower.y - upper.y < chH + 2) { var mid = (upper.y + lower.y) / 2; upper.y = mid - (chH + 2) / 2; lower.y = mid + (chH + 2) / 2; }
      if (upper.y < aTop + chH / 2) { upper.y = aTop + chH / 2; lower.y = Math.max(lower.y, upper.y + chH + 2); }
      if (lower.y > aBot - chH / 2) { lower.y = aBot - chH / 2; upper.y = Math.min(upper.y, lower.y - chH - 2); }
      chips[2].y = clamp(chips[2].y - 13, wTop + chH / 2 - 4, wBot - chH / 2 - 1);
      chips.forEach(function (c) {
        var cx = right ? nx + 9 : nx - 9 - c.w;
        o += '<g class="now-chip ' + c.cls + '"><rect x="' + cx.toFixed(1) + '" y="' + (c.y - chH / 2).toFixed(1) + '" width="' + c.w + '" height="' + chH + '" rx="6"/>' +
          '<text x="' + (cx + c.w / 2).toFixed(1) + '" y="' + (c.y + 4.5).toFixed(1) + '" text-anchor="middle">' + c.text + '</text></g>';
      });
      nowWords = ' Now ' + r0(vT) + ' degrees, feels like ' + r0(vF) + ', wind ' + r0(vW) + ' kilometres an hour, gusts ' + r0(vG) + '.';
    }
    o += '<line class="hair" id="hair" x1="0" x2="0" y1="' + aTop + '" y2="' + lBot + '" visibility="hidden"/>';

    el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" style="color:var(--color-text)">' + o + '</svg>';
    el.setAttribute('aria-label', 'Hourly forecast for ' + niceDate(day.date) + ': high ' + r0(day.tmax) + ' degrees, low ' + r0(day.tmin) + ', ' + day.rainSum.toFixed(1) + ' millimetres of rain, sunrise ' + hhmm(day.sunrise) + ', sunset ' + hhmm(day.sunset) + '.' + (band ? ' ' + md.agree.label + '.' : '') + nowWords);
    S.geom = { mL: mL, pw: pw, top: aTop, W: W, day: day, md: band ? md : null };
    $('tip').hidden = true;
  }

  function chartTip(ev) {
    var g = S.geom; if (!g) return;
    var rect = $('chart').getBoundingClientRect();
    var px = ev.clientX - rect.left;
    var hr = clamp(Math.floor((px - g.mL) / g.pw * 24), 0, 23);
    var d = g.day, a = d.hours[hr], b = d.hours[hr + 1];
    var hx = g.mL + (hr + 0.5) / 24 * g.pw;
    var hair = $('hair');
    if (hair) { hair.setAttribute('x1', hx); hair.setAttribute('x2', hx); hair.setAttribute('visibility', 'visible'); }
    var tip = $('tip');
    tip.innerHTML = '<b>' + pad2(hr) + ':00\u2013' + pad2((hr + 1) % 24) + ':00</b><br>' + r0((a.temp + b.temp) / 2) + '\u00b0C \u00b7 feels ' + r0((a.feels + b.feels) / 2) + '\u00b0<br>' +
      'Rain ' + d.rain[hr].toFixed(1) + ' mm' + (d.prob[hr] != null ? ' \u00b7 ' + r0(d.prob[hr]) + '% chance' : '') + '<br>' +
      'Wind ' + Wx.compass(a.dir) + ' ' + r0((a.wind + b.wind) / 2) + ' km/h \u00b7 gusts ' + r0(Math.max(a.gust, b.gust)) + modelTip(g.md, hr);
    tip.hidden = false;
    var tw = tip.offsetWidth;
    tip.style.left = clamp(hx - tw / 2, 0, g.W - tw) + 'px';
    tip.style.top = (g.top + 4) + 'px';
    clearTimeout(S.tipTimer);
    S.tipTimer = setTimeout(hideTip, 6000);
  }
  /* what the models say for that hour: temperature range and rain range */
  function modelTip(md, hr) {
    if (!md || md.tLo[hr] == null || md.tLo[hr + 1] == null) return '';
    var t = '<br>Models ' + Wx.rangeText((md.tLo[hr] + md.tLo[hr + 1]) / 2, (md.tHi[hr] + md.tHi[hr + 1]) / 2, 0) + '\u00b0';
    if (md.rHi[hr] != null) t += ' \u00b7 rain ' + (md.rHi[hr] < 0.05 ? 'none' : Wx.rangeText(md.rLo[hr], md.rHi[hr], 1) + ' mm');
    return t;
  }
  function hideTip() {
    $('tip').hidden = true;
    var hair = $('hair'); if (hair) hair.setAttribute('visibility', 'hidden');
  }

  function renderWeek(days, ti, vi) {
    var h = '';
    for (var i = ti + 1; i < days.length && i <= ti + 7; i++) {
      var d = days[i], desc = Forecast.describe(d.code, true), md = S.md && S.md[d.date], ag = md && md.agree.n >= 2 ? md.agree : null;
      var name = DAYS[parseDate(d.date).getUTCDay()];
      h += '<button class="day" type="button" data-date="' + d.date + '" aria-pressed="' + (i === vi ? 'true' : 'false') + '" data-testid="button-day-' + d.date + '" aria-label="' + niceDate(d.date) + ': ' + desc.label + ', high ' + r0(d.tmax) + ', low ' + r0(d.tmin) + ', ' + d.rainSum.toFixed(1) + ' millimetres rain.' + (ag ? ' ' + esc(ag.label) + '.' : '') + '">' +
        '<span class="day-name">' + name + ' ' + parseDate(d.date).getUTCDate() + '</span>' + icon(desc.icon, 28) +
        '<span class="day-temps">' + r0(d.tmax) + '\u00b0 <span>' + r0(d.tmin) + '\u00b0</span></span>' +
        '<span class="day-rain' + (d.rainSum < 0.1 ? ' dry' : '') + '">' + (d.rainSum < 0.1 ? 'Dry' : d.rainSum.toFixed(1) + ' mm') + '</span>' +
        (ag ? '<span class="day-agree lvl-' + ag.level + '"><i></i>' + ag.chip + '</span>' : '') +
        '</button>';
    }
    $('week').innerHTML = h;
  }

  /* ---------------- Radar ---------------- */
  var Radar = (function () {
    var map = null, base = null, labels = null, marker = null, layers = {}, frames = [], idx = 0, timer = null, playing = true, host = '', failed = false;
    var ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/';
    function tiles(kind) { return ESRI + 'World_Light_Gray_' + kind + '/MapServer/tile/{z}/{y}/{x}'; } // dark theme recolours these in CSS
    function msg(text) { var m = $('radar-msg'); m.textContent = text || ''; m.hidden = !text; }
    function init() {
      if (map || failed) return;
      if (typeof L === 'undefined') { failed = true; $('radar-map').style.display = 'none'; msg('The radar map could not load. The forecast above is unaffected.'); return; }
      var wallMode = window.matchMedia && window.matchMedia('(min-width: 1000px) and (min-height: 650px)').matches;
      map = L.map('radar-map', { zoomControl: false, minZoom: 5, maxZoom: 9, scrollWheelZoom: false, dragging: wallMode, tap: false, zoomSnap: 1, fadeAnimation: false });
      map.attributionControl.setPrefix('');
      map.setView([S.loc.lat, S.loc.lon], 7);
      base = L.tileLayer(tiles('Base'), { maxZoom: 9, className: 'map-base', attribution: 'Map: <a href="https://www.esri.com/" target="_blank" rel="noopener noreferrer">Esri</a>, HERE, Garmin, &copy; OpenStreetMap &middot; Radar: <a href="https://www.rainviewer.com/" target="_blank" rel="noopener noreferrer">RainViewer</a>' }).addTo(map);
      labels = L.tileLayer(tiles('Reference'), { maxZoom: 9, zIndex: 20, className: 'map-base' }).addTo(map);
      marker = L.circleMarker([S.loc.lat, S.loc.lon], { radius: 6, color: '#ffffff', weight: 2, fillColor: '#1a6a48', fillOpacity: 1, interactive: false }).addTo(map);
    }
    function setTheme() { /* base map is recoloured by CSS */ }
    function setLocation() { if (map) { map.setView([S.loc.lat, S.loc.lon], 7); marker.setLatLng([S.loc.lat, S.loc.lon]); } }
    function resize() { if (map) { map.invalidateSize({ pan: false }); map.setView([S.loc.lat, S.loc.lon], map.getZoom(), { animate: false }); } }
    function show() {
      if (!frames.length) return;
      var cur = frames[idx];
      for (var k in layers) if (Object.prototype.hasOwnProperty.call(layers, k)) layers[k].setOpacity(k === cur.path ? 0.75 : 0);
      var d = new Date(cur.time * 1000 + (S.fc ? S.fc.offset * 1000 : -new Date().getTimezoneOffset() * 60000));
      $('radar-time').textContent = pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + (idx === frames.length - 1 ? ' \u00b7 latest' : '');
    }
    function schedule() {
      clearTimeout(timer);
      if (!playing || frames.length < 2 || document.hidden) return;
      timer = setTimeout(function () { idx = (idx + 1) % frames.length; show(); schedule(); }, idx === frames.length - 1 ? 3000 : 700);
    }
    function button() {
      var b = $('radar-play');
      b.innerHTML = icon(playing ? 'pause' : 'play', 18);
      var l = playing ? 'Pause radar loop' : 'Play radar loop';
      b.setAttribute('aria-label', l); b.title = l;
    }
    /* What the radar shows over the chosen place right now: the newest frame around it (one to four small tiles), read pixel by pixel.
       If the browser will not let the page read it, the rain widget simply goes without. */
    function sample(f) {
      var loc = S.loc, z = 6, n = Math.pow(2, z), rad = loc.lat * Math.PI / 180;
      var gx = (loc.lon + 180) / 360 * n * 256, gy = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n * 256;
      var kmPx = 156543.03 * Math.cos(rad) / n / 1000, reach = Math.round(30 / kmPx);
      var tx0 = Math.floor((gx - reach - 2) / 256), tx1 = Math.floor((gx + reach + 2) / 256), ty0 = Math.floor((gy - reach - 2) / 256), ty1 = Math.floor((gy + reach + 2) / 256);
      var W = (tx1 - tx0 + 1) * 256, Hh = (ty1 - ty0 + 1) * 256, px = Math.floor(gx - tx0 * 256), py = Math.floor(gy - ty0 * 256);
      var c = document.createElement('canvas'); c.width = W; c.height = Hh;
      var g = c.getContext('2d'), left = (tx1 - tx0 + 1) * (ty1 - ty0 + 1), failed = false;
      function done() {
        if (S.loc !== loc) return;
        var o = null;
        if (!failed) {
          try {
            var d = g.getImageData(0, 0, W, Hh).data;
            var on = function (x, y) { return x >= 0 && y >= 0 && x < W && y < Hh && d[(y * W + x) * 4 + 3] >= 80; };
            var solid = function (x, y) { var t = 0; for (var a = -1; a <= 1; a++) for (var b = -1; b <= 1; b++) if (on(x + a, y + b)) t++; return t >= 4; };   /* ignores single-pixel speckle */
            var best = null;
            for (var dy = -reach; dy <= reach; dy++) for (var dx = -reach; dx <= reach; dx++) {
              var dist = Math.sqrt(dx * dx + dy * dy);
              if (dist > reach || (best && dist >= best.dist) || !solid(px + dx, py + dy)) continue;
              best = { dist: dist, dx: dx, dy: dy };
            }
            o = { key: loc.lat.toFixed(3) + ',' + loc.lon.toFixed(3), time: f.time, here: !!best && best.dist <= 1.5, nearKm: null, dir: '' };
            if (best && !o.here) { o.nearKm = Math.max(1, Math.round(best.dist * kmPx)); o.dir = Wx.compass(Math.atan2(best.dx, -best.dy) * 180 / Math.PI); }
          } catch (e) { o = null; }
        }
        S.obs = o;
        if (S.fc) render();
      }
      function tile(tx, ty) {
        var img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = function () { try { g.drawImage(img, (tx - tx0) * 256, (ty - ty0) * 256); } catch (e) { failed = true; } if (--left === 0) done(); };
        img.onerror = function () { failed = true; if (--left === 0) done(); };
        img.src = host + f.path + '/256/' + z + '/' + ((tx % n) + n) % n + '/' + ty + '/2/1_1.png';
      }
      for (var ty = ty0; ty <= ty1; ty++) for (var tx = tx0; tx <= tx1; tx++) tile(tx, ty);
    }
    function toggle() { playing = !playing; if (!playing) { idx = frames.length - 1; show(); } button(); schedule(); }
    function refresh() {
      init(); button();
      if (!map) return;
      fetchJson('https://api.rainviewer.com/public/weather-maps.json', 15000).then(function (j) {
        host = j.host; frames = ((j.radar && j.radar.past) || []).slice(-7);
        if (!frames.length) { msg('No radar frames available right now.'); return; }
        msg('');
        var keep = {};
        frames.forEach(function (f) {
          keep[f.path] = 1;
          if (!layers[f.path]) layers[f.path] = L.tileLayer(host + f.path + '/256/{z}/{x}/{y}/2/1_1.png', { opacity: 0, maxNativeZoom: 7, maxZoom: 9, className: 'radar-layer', zIndex: 5 }).addTo(map);
        });
        for (var k in layers) if (Object.prototype.hasOwnProperty.call(layers, k) && !keep[k]) { map.removeLayer(layers[k]); delete layers[k]; }
        idx = frames.length - 1; show(); schedule();
        sample(frames[frames.length - 1]);
      }).catch(function () { if (!frames.length) msg('Radar is not answering right now. It will retry with the next refresh.'); });
    }
    return { refresh: refresh, setTheme: setTheme, setLocation: setLocation, resize: resize, toggle: toggle, schedule: schedule };
  })();

  /* ---------------- Gemini sheet ---------------- */
  var Gem = (function () {
    var msg = '', msgErr = false, busy = false;
    function row(k, v) { return '<div class="kv"><dt>' + k + '</dt><dd>' + v + '</dd></div>'; }
    function form(intro) {
      return '<p class="sheet-p">' + intro + '</p>' +
        '<form id="ai-form" class="loc-form" autocomplete="off"><label for="ai-key">Gemini API key</label><div class="loc-field">' +
        '<input id="ai-key" type="password" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="Paste the key here" data-testid="input-ai-key">' +
        '<button class="btn primary" type="submit" data-testid="button-ai-connect"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Checking\u2026' : 'Connect') + '</button></div></form>' +
        '<p class="loc-msg' + (msgErr ? ' err' : '') + '" id="ai-msg" role="status" data-testid="status-ai">' + esc(msg) + '</p>' +
        '<ul class="sheet-notes"><li>Create a key in <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Google AI Studio</a>. A brand-new key can take a minute to start working.</li>' +
        '<li>Paste just the key. The app adds the rest.</li>' +
        (API_PHP
          ? '<li>The key is sent to your NAS, which keeps it in a protected file. It is never shown again. One key covers every device at home that opens this page.</li>'
          : '<li>The key is sent to this app\u2019s own relay, which keeps it in memory only. It is never shown again.</li>') +
        '<li>What goes to Google: the forecast numbers and the place name, about once an hour. Nothing else.</li></ul>';
    }
    function draw() {
      var el = $('ai-body'); if (!el || $('ai-sheet').hidden) return;
      var a = S.ai, st = a.state, h = '';
      if (st === 'off') {
        h = '<p class="sheet-p">This copy of the app has no relay to hold a key, so the briefing stays built-in. The forecast, models and radar are unaffected.</p>';
      } else if (st === 'unknown') {
        h = '<p class="sheet-p">Checking the Gemini link\u2026</p>';
      } else if (st === 'unreachable') {
        h = '<p class="sheet-p">The relay that holds the Gemini key is not answering right now. The briefing stays built-in until it is back; the forecast, models and radar are unaffected.</p>' +
          '<div class="sheet-actions"><button class="btn" type="button" id="ai-retry" data-testid="button-ai-retry">Try again</button></div>';
      } else if (st === 'on') {
        var opts = '', known = false;
        a.models.forEach(function (m) { if (m.id === a.model) known = true; });
        (known ? a.models : [{ id: a.model, name: a.model }].concat(a.models)).forEach(function (m) {
          opts += '<option value="' + esc(m.id) + '"' + (m.id === a.model ? ' selected' : '') + '>' + esc(m.name === m.id ? m.id : m.name + ' (' + m.id + ')') + '</option>';
        });
        var state = a.busy ? 'Asking Gemini\u2026'
          : a.err === 'quota' ? 'Google says this key\u2019s quota is used up for now'
          : a.err === 'daily_cap' ? 'Paused: 80 briefings written today'
          : a.err === 'model_refused' ? 'Google refused this model for your key. Pick another'
          : a.err ? 'Gemini is not answering. Showing the built-in summary'
          : a.brief ? 'Working' : 'Linked. The first briefing comes with the next refresh';
        h += '<dl class="kvs" data-testid="list-ai">' + row('Status', esc(state)) +
          (a.brief ? row('Last briefing', clockOf(a.at) + (a.briefModel ? ' \u00b7 ' + esc(a.briefModel) : '')) : '') + '</dl>' +
          '<div class="loc-form ai-model"><label for="ai-model">Model</label><select id="ai-model" data-testid="select-ai-model"' + (busy ? ' disabled' : '') + '>' + opts + '</select></div>';
        if (a.brief) h += '<div class="ai-full" data-testid="text-ai-full">' + (a.brief.headline ? '<b>' + esc(a.brief.headline) + '</b>' : '') + '<p>' + esc(a.brief.summary) + '</p>' + (a.brief.watch ? '<p class="w">' + esc(a.brief.watch) + '</p>' : '') + '</div>';
        h += '<p class="loc-msg' + (msgErr ? ' err' : '') + '" role="status" data-testid="status-ai">' + esc(msg) + '</p>';
        h += '<div class="sheet-actions"><button class="btn" type="button" id="ai-again" data-testid="button-ai-again"' + (busy || a.busy ? ' disabled' : '') + '>Write it again</button>' +
          '<button class="btn" type="button" id="ai-forget" data-testid="button-ai-forget">Remove key</button></div>' +
          '<p class="sheet-small">Gemini writes today\u2019s headline and summary from the forecast numbers, about once an hour. Other days, and any time Gemini does not answer, use the built-in summary.</p>';
      } else if (st === 'rejected') {
        h = form('Google no longer accepts the saved key. It may have been deleted or restricted. Paste a new one to carry on.');
      } else {
        h = form('Add a Google Gemini API key and Gemini writes the headline and summary from the forecast and the model comparison. Without a key the app writes them itself.');
      }
      var typed = $('ai-key') ? $('ai-key').value : '';
      el.innerHTML = h;
      if ($('ai-key') && typed) $('ai-key').value = typed;
      var f = $('ai-form'); if (f) f.addEventListener('submit', submit);
      var b;
      if ((b = $('ai-retry'))) b.onclick = function () { S.ai.state = 'unknown'; draw(); loadAi(false); };
      if ((b = $('ai-again'))) b.onclick = function () {
        var before = S.ai.at;
        busy = true; msg = ''; msgErr = false; draw();
        loadAi(true).then(function () {
          busy = false;
          if (S.ai.state === 'on' && !S.ai.err && S.ai.at === before) msg = 'Nothing newer yet. Gemini is asked at most once a minute.';
          draw();
        });
      };
      if ((b = $('ai-forget'))) b.onclick = forget;
      if ((b = $('ai-model'))) b.onchange = function () {
        var want = b.value;
        busy = true; msg = ''; msgErr = false;
        api('/api/ai/model', { model: want }).then(function (r) {
          if (r && r.ok) { setAi(r); if (r.connected) S.ai.brief = null; }
          else { msg = 'That model could not be selected.'; msgErr = true; }
        }).catch(function () { msg = 'The relay is not answering right now. Try again in a minute.'; msgErr = true; }).then(function () {
          busy = false; draw();
          if (!msgErr) loadAi(false);
        });
      };
    }
    function submit(e) {
      e.preventDefault();
      if (busy) return;
      var input = $('ai-key'), key = input.value;
      if (key.replace(/\s/g, '').length < 20) { msg = 'That looks too short for a Gemini key. Paste the whole key.'; msgErr = true; draw(); return; }
      busy = true; msg = 'Asking Google\u2026'; msgErr = false; draw();
      api('/api/ai/key', { key: key }).then(function (r) {
        busy = false;
        if (r && r.ok && r.connected) {
          input = $('ai-key'); if (input) input.value = '';
          msg = ''; setAi(r); S.ai.brief = null; S.ai.err = '';
          showAi();
          return loadAi(false);
        }
        msgErr = true;
        var err = r && r.error;
        msg = err === 'key_rejected' ? 'Google did not accept that key. Check it is complete. If you made it in the last minute, wait a moment and try again.'
          : err === 'bad_format' ? 'That does not look like a Gemini key. Paste the key exactly as Google showed it.'
          : err === 'too_many_tries' ? 'Too many tries in a row. Wait ten minutes, then try again.'
          : err === 'ai_unreachable' ? 'Google is not answering right now. Try again in a minute.'
          : err === 'no_models' ? 'Google accepted the key, but it has no Gemini text models to use.'
          : err === 'cannot_save' ? 'Google accepted the key, but the NAS could not save it. Check the app\u2019s folder can be written to.'
          : err === 'not_home' ? 'A key can only be added from a device on the home network.'
          : 'That did not work. Try again in a minute.';
        draw();
      }).catch(function () {
        busy = false; msgErr = true; msg = 'The relay is not answering right now. Try again in a minute.'; draw();
      });
    }
    function forget() {
      api('/api/ai/forget', {}).catch(function () {}).then(function () {
        setAi({ connected: false }); msg = 'Key removed. The briefing is built-in again.'; msgErr = false;
        showAi();
      });
    }
    function open() { msg = ''; msgErr = false; openSheet('ai-sheet'); draw(); if (S.ai.state === 'unknown' || S.ai.state === 'unreachable') loadAi(false); }
    return { draw: draw, open: open };
  })();

  /* ---------------- Location sheet ---------------- */
  var lastFocus = null;
  function openSheet(id) {
    lastFocus = document.activeElement;
    var s = $(id); s.hidden = false;
    var f = s.querySelector('input') || s.querySelector('[data-close]');
    if (f) setTimeout(function () { f.focus(); }, 30);
  }
  function closeSheets() {
    var open = document.querySelectorAll('.sheet-back');
    for (var i = 0; i < open.length; i++) open[i].hidden = true;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  function locMsg(text, err) { var m = $('loc-msg'); m.textContent = text || ''; m.className = 'loc-msg' + (err ? ' err' : ''); }
  function setLocation(loc) {
    S.loc = loc; S.fc = null; S.okAt = 0; S.fails = 0; S.viewDate = null; S.chartArgs = null; S.focus = null; S.obs = null; S.rain = null; S.ai.brief = null; S.ai.err = '';
    writeHash(loc);
    closeSheets();
    $('loc-name').textContent = loc.name;
    $('status').textContent = 'Loading forecast';
    $('rain-btn').className = 'rain'; $('rain-head').textContent = 'Rain'; $('rain-sub').textContent = 'Loading'; $('rain-bars').innerHTML = '';
    Radar.setLocation();
    S.loading = false;
    load();
  }
  function showResults(list) {
    var ul = $('loc-results'); ul.innerHTML = '';
    list.forEach(function (r, i) {
      var li = document.createElement('li'), b = document.createElement('button');
      b.type = 'button'; b.setAttribute('data-testid', 'button-result-' + i);
      b.innerHTML = '<b>' + esc(r.name) + '</b><span>' + esc(r.sub) + '</span>';
      b.onclick = function () { setLocation({ lat: r.lat, lon: r.lon, name: r.name, sub: r.sub, home: false }); };
      li.appendChild(b); ul.appendChild(li);
    });
  }
  function far(p) { var dx = (p.lon - HOME.lon) * Math.cos(HOME.lat * Math.PI / 180), dy = p.lat - HOME.lat; return dx * dx + dy * dy; }
  function search(q) {
    q = q.trim();
    if (q.length < 2) { locMsg('Type a postcode or a town name.', true); return; }
    locMsg('Searching\u2026'); $('loc-results').innerHTML = '';
    var up = q.toUpperCase().replace(/\s+/g, '');
    var full = /^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(up), out = /^[A-Z]{1,2}\d[A-Z\d]?$/.test(up);
    var jobs = [];
    if (full || out) {
      var outward = full ? up.slice(0, up.length - 3) : up;
      var byOut = function () {
        return fetchJson('https://api.postcodes.io/outcodes/' + encodeURIComponent(outward), 12000).then(function (j) {
          var r = j.result; if (!r) return [];
          return [{ lat: r.latitude, lon: r.longitude, name: r.outcode, sub: (r.admin_district || [])[0] || 'UK postcode area' }];
        });
      };
      jobs.push((full ? fetchJson('https://api.postcodes.io/postcodes/' + encodeURIComponent(up), 12000).then(function (j) {
        var r = j.result; if (!r) return byOut();
        return [{ lat: r.latitude, lon: r.longitude, name: r.postcode, sub: [r.admin_ward, r.admin_district].filter(Boolean).join(', ') || 'UK postcode' }];
      }, byOut) : byOut()).catch(function () { return []; }));
    }
    if (!full) {
      jobs.push(fetchJson('https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(q) + '&count=6&language=en&format=json', 12000).then(function (j) {
        return (j.results || []).map(function (r) {
          return { lat: r.latitude, lon: r.longitude, name: r.name, sub: [r.admin2 || r.admin1, r.country].filter(Boolean).join(', ') };
        }).sort(function (a, b) { return far(a) - far(b); });
      }).catch(function () { return null; }));
    }
    Promise.all(jobs).then(function (parts) {
      var list = [], offline = false;
      parts.forEach(function (p) { if (p === null) offline = true; else list = list.concat(p); });
      if (!list.length) { locMsg(offline ? 'The place search is not answering. Check the connection and try again.' : 'Nothing found for \u201c' + q + '\u201d. Try a full postcode or the nearest town.', true); return; }
      if (list.length === 1 && (full || out)) { setLocation({ lat: list[0].lat, lon: list[0].lon, name: list[0].name, sub: list[0].sub, home: false }); return; }
      locMsg(list.length + ' places found. Pick one:');
      showResults(list.slice(0, 6));
    });
  }
  function useGps() {
    if (!navigator.geolocation) { locMsg('This device does not offer GPS to web pages. Search for a place instead.', true); return; }
    if (window.isSecureContext === false) { locMsg('Browsers only share GPS with pages opened over https. Search for a postcode or town instead.', true); return; }
    var b = $('gps-btn'); b.disabled = true; locMsg('Finding you\u2026');
    navigator.geolocation.getCurrentPosition(function (pos) {
      b.disabled = false;
      var lat = pos.coords.latitude, lon = pos.coords.longitude;
      locMsg('Found you. Naming the place\u2026');
      fetchJson('https://api.postcodes.io/postcodes?lon=' + lon.toFixed(5) + '&lat=' + lat.toFixed(5) + '&limit=1&radius=2000', 8000).then(function (j) {
        var r = j.result && j.result[0]; if (!r) throw new Error('none');
        return { name: r.admin_ward || r.admin_district || r.postcode, sub: 'GPS \u00b7 ' + r.outcode };
      }).catch(function () {
        return fetchJson('https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=12&lat=' + lat.toFixed(5) + '&lon=' + lon.toFixed(5), 8000).then(function (j) {
          var a = j.address || {};
          return { name: a.suburb || a.town || a.village || a.city || a.county || 'My location', sub: 'GPS' };
        });
      }).catch(function () { return { name: 'My location', sub: 'GPS' }; }).then(function (n) {
        setLocation({ lat: lat, lon: lon, name: n.name, sub: n.sub, home: false });
      });
    }, function (err) {
      b.disabled = false;
      locMsg(err && err.code === 1 ? 'Location access is blocked for this page. Allow it in Settings \u203a Safari \u203a Location, or search for a place instead.' : 'Could not get a GPS fix. Try again near a window, or search for a place instead.', true);
    }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 10 * 60 * 1000 });
  }

  /* ---------------- Clock and the refresh loop ---------------- */
  function tick() {
    var w = wall(), minute = w.getUTCHours() * 60 + w.getUTCMinutes();
    if (minute !== S.lastMinute) {
      S.lastMinute = minute;
      $('clock').textContent = pad2(w.getUTCHours()) + ':' + pad2(w.getUTCMinutes());
      $('clock-date').textContent = DAYS[w.getUTCDay()] + ' ' + w.getUTCDate() + ' ' + MONTHS[w.getUTCMonth()];
      if (S.fc && !S.loading) render();
    }
    var now = Date.now();
    var wait = S.fails ? Math.min(60000 * S.fails, 5 * 60000) : REFRESH_MS;
    if (!S.loading && now - S.tryAt >= wait) load();
  }

  /* ---------------- Wiring ---------------- */
  function start() {
    $('refresh-btn').innerHTML = icon('refresh-cw', 20);
    $('rules-btn').innerHTML = icon('info', 20);
    $('rain-ico').innerHTML = icon('umbrella', 22);
    $('gps-btn').innerHTML = icon('locate-fixed', 18) + 'Use my GPS';
    $('home-btn').innerHTML = icon('map-pin', 18) + 'Home: ' + HOME.name;
    var closers = document.querySelectorAll('[data-close]');
    for (var i = 0; i < closers.length; i++) { closers[i].innerHTML = icon('x', 20); closers[i].onclick = closeSheets; }
    var backs = document.querySelectorAll('.sheet-back');
    for (i = 0; i < backs.length; i++) backs[i].addEventListener('click', function (e) { if (e.target === e.currentTarget) closeSheets(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeSheets(); });
    document.querySelector('.skip').addEventListener('click', function (e) { e.preventDefault(); var m = $('main'); m.setAttribute('tabindex', '-1'); m.focus(); });

    $('loc-btn').onclick = function () { locMsg(''); $('loc-results').innerHTML = ''; $('loc-input').value = ''; openSheet('loc-sheet'); };
    $('rules-btn').onclick = function () { openSheet('rules-sheet'); };
    $('ai-btn').onclick = Gem.open;
    $('rain-btn').onclick = RainSheet.open;
    $('loc-form').addEventListener('submit', function (e) { e.preventDefault(); search($('loc-input').value); });
    $('gps-btn').onclick = useGps;
    $('home-btn').onclick = function () { setLocation(HOME); };
    $('refresh-btn').onclick = function () { load(); };
    $('theme-btn').onclick = function () { S.theme = S.theme === 'auto' ? 'light' : (S.theme === 'light' ? 'dark' : 'auto'); applyTheme(); };
    $('radar-play').onclick = Radar.toggle;
    $('today-btn').onclick = function () { S.viewDate = null; render(); };
    $('week').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.day') : null; if (!b) return;
      var d = b.getAttribute('data-date');
      S.viewDate = S.viewDate === d ? null : d; S.viewAt = Date.now();
      render();
    });
    var ch = $('chart');
    ch.addEventListener('pointerdown', chartTip);
    ch.addEventListener('pointermove', function (e) { if (e.pointerType === 'mouse' || e.buttons || e.pressure > 0) chartTip(e); });
    ch.addEventListener('pointerleave', function (e) { if (e.pointerType === 'mouse') hideTip(); });

    if (typeof ResizeObserver !== 'undefined') {
      var ro = null, sizes = {};
      var obs = new ResizeObserver(function (entries) {
        var changed = false;
        entries.forEach(function (en) {
          var k = en.target.id, v = Math.round(en.contentRect.width) + 'x' + Math.round(en.contentRect.height);
          if (sizes[k] !== v) { sizes[k] = v; changed = true; }
        });
        if (!changed) return;
        clearTimeout(ro); ro = setTimeout(function () { renderChart(); Radar.resize(); }, 80);
      });
      obs.observe($('chart')); obs.observe($('radar-map'));
    }
    var rt = null;
    window.addEventListener('resize', function () { clearTimeout(rt); rt = setTimeout(function () { renderChart(); Radar.resize(); }, 150); });
    window.addEventListener('orientationchange', function () { setTimeout(function () { renderChart(); Radar.resize(); }, 400); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { tick(); Radar.schedule(); } });
    window.addEventListener('online', function () { S.tryAt = 0; tick(); });

    var saved = readHash(); if (saved) S.loc = saved;
    applyTheme();
    $('loc-ico').innerHTML = icon('map-pin', 22);
    $('loc-name').textContent = S.loc.name;
    tick();
    setInterval(tick, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
