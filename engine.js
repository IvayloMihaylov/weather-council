/* Weather engine: rain widget, model comparison and the built-in briefing.
   Pure functions, no DOM. Written for Safari 15 (no newer syntax). */
var Wx = (function () {
  'use strict';

  var DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  /* The weather models compared side by side. All free through Open-Meteo. */
  var MODELS = [
    { id: 'ecmwf_ifs025', name: 'ECMWF', from: 'European centre' },
    { id: 'ukmo_seamless', name: 'UKMO', from: 'UK Met Office' },
    { id: 'icon_seamless', name: 'ICON', from: 'German weather service' },
    { id: 'meteofrance_seamless', name: 'M\u00e9t\u00e9o-France', from: 'French weather service' },
    { id: 'gfs_seamless', name: 'GFS', from: 'US weather service' }
  ];
  var WET_MM = 0.5;   /* a model counts as "wet" for a day from this much rain */

  function lerp(a, b, t) { return a + (b - a) * t; }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function hhmm(min) {
    var m = Math.round(min);
    if (m >= 1440) m -= 1440;
    return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60);
  }
  function compass(deg) {
    var names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    return names[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
  }
  function r0(v) { var n = Math.round(v); return n === 0 ? 0 : n; } // avoids "-0"
  function r1(v) { return Math.round(v * 10) / 10; }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  var isThunder = function (c) { return c >= 95; };
  var isSnow = function (c) { return (c >= 71 && c <= 77) || c === 85 || c === 86; };
  var isFog = function (c) { return c === 45 || c === 48; };
  var isShower = function (c) { return c >= 80 && c <= 82; };

  /* ---- Rain widget: is it raining, when does it start or stop ----
     Built from the hourly forecast (for the UK the source has no finer steps), so times are to the hour.
     obs is what the radar shows right now, when the app could read it: { here, nearKm, dir }. It can turn
     "dry" into "raining now", and it is quoted beside the forecast; it never changes the forecast times. */
  function rain(fc, ti, nowMin, obs) {
    var days = fc.days, cur = fc.current, h0 = Math.min(23, Math.floor(nowMin / 60)), f = (nowMin - h0 * 60) / 60, H = [], k, i;
    for (k = 0; k < 49; k++) {
      var di = ti + Math.floor((h0 + k) / 24), h = (h0 + k) % 24, d = days[di];
      if (!d) break;
      var mm = d.rain[h] || 0, p = d.prob[h];
      H.push({ h: h, date: d.date, mm: mm, prob: p == null ? null : p, wet: mm >= 0.2 && (p == null || p >= 30 || mm >= 0.5), snow: isSnow((d.hours[h + 1] || d.hours[h]).code) });
    }
    /* mm between two moments, in hours from now; hour slot i runs from i - f to i + 1 - f */
    function sum(from, to) {
      var t = 0;
      for (var j = 0; j < H.length; j++) { var a = Math.max(from, j - f), b = Math.min(to, j + 1 - f); if (b > a) t += H[j].mm * (b - a); }
      return t;
    }
    var here = !!(obs && obs.here), near = obs && !here && obs.nearKm != null;
    var fcWet = H[0].wet || cur.rain >= 0.1, probMax = null;
    for (i = 0; i < 12 && i < H.length; i++) if (H[i].prob != null) probMax = probMax == null ? H[i].prob : Math.max(probMax, H[i].prob);
    var res = {
      bars: H.slice(0, 12), hours: H.slice(0, 24), state: 'dry', head: '', sub: '',
      stats: { next1: sum(0, 1), next3: sum(0, 3), next12: sum(0, 12), today: sum(0, 24 - h0 - f), tomorrow: days[ti + 1] ? days[ti + 1].rainSum : null, probMax: probMax },
      radar: !obs ? '' : (here ? 'Rain over you now' : (near ? 'Dry here. Nearest rain ' + obs.nearKm + ' km to the ' + obs.dir : 'Clear within 30 km'))
    };
    if (fcWet) {
      for (i = 1; i < H.length && H[i].wet; i++) { /* find the first dry hour */ }
      var kind = H[0].snow || (H[1] && H[1].wet && H[1].snow) ? 'Snow' : 'Rain';
      res.state = 'wet';
      res.head = i > 12 || i >= H.length ? kind + ' next 12 hours' : kind + ' until ' + pad2(H[i].h) + ':00';
      res.sub = obs && !here ? 'Radar: dry here now' : sum(0, Math.min(i, 12) - f).toFixed(1) + ' mm still to come';
      return res;
    }
    var start = -1;
    for (i = 1; i < H.length; i++) if (H[i].wet) { start = i; break; }
    if (start > 0 && start <= 12) {
      var n = 0, tot = 0;
      for (i = start; i < H.length && H[i].wet; i++) { n++; tot += H[i].mm; }
      res.head = 'Dry until ' + pad2(H[start].h) + ':00';
      res.sub = 'then ' + (H[start].snow ? 'snow, ' : '') + tot.toFixed(1) + ' mm in ' + n + ' h';
      if (start <= 3) res.state = 'soon';
    } else {
      var bits = res.stats.next12 >= 0.3;          /* light or unlikely rain that no single hour counts as wet */
      res.head = H.length > 12 ? (bits ? 'Mostly dry, 12 h' : 'Dry next 12 hours') : 'Dry';
      res.sub = bits ? 'Up to ' + res.stats.next12.toFixed(1) + ' mm possible'
        : (start > 0 ? 'Next rain ' + dayLabel(H[start].date).substr(0, 3) + ' ' + pad2(H[start].h) + ':00' : (H.length > 47 ? 'None for 2 days' : 'None in the forecast'));
    }
    if (here) { res.state = 'wet'; res.head = 'Raining now'; res.sub = 'Radar shows rain here'; }
    else if (near) { res.sub = 'Radar: rain ' + obs.nearKm + ' km ' + obs.dir; if (obs.nearKm <= 15) res.state = 'soon'; }
    return res;
  }

  /* ---- Model comparison ---- */
  function modelsUrl(lat, lon) {
    return 'https://api.open-meteo.com/v1/forecast?latitude=' + lat.toFixed(4) + '&longitude=' + lon.toFixed(4) +
      '&hourly=temperature_2m,precipitation,wind_speed_10m,wind_gusts_10m&models=' + MODELS.map(function (m) { return m.id; }).join(',') +
      '&forecast_days=8&timezone=auto&wind_speed_unit=kmh&temperature_unit=celsius&precipitation_unit=mm';
  }

  function agreement(rows) {
    var ok = rows.filter(function (r) { return r.ok; }), n = ok.length;
    if (n < 2) return { level: '', n: n, wetN: 0, label: n ? 'Only one model reaches this far' : 'No model data for this day', chip: '', sentence: '' };
    var hiMax = -99, hiMin = 99, rMax = 0, rMin = 1e9, gMax = 0, gMin = 1e9, wetN = 0;
    ok.forEach(function (r) {
      hiMax = Math.max(hiMax, r.tmax); hiMin = Math.min(hiMin, r.tmax);
      rMax = Math.max(rMax, r.rain); rMin = Math.min(rMin, r.rain);
      if (r.gust != null) { gMax = Math.max(gMax, r.gust); gMin = Math.min(gMin, r.gust); }
      if (r.rain >= WET_MM) wetN++;
    });
    if (gMin > gMax) gMin = gMax;
    var spread = hiMax - hiMin, gSpread = gMax - gMin, split = wetN > 0 && wetN < n;
    var level = 'medium';
    if (spread > 4 || (split && Math.min(wetN, n - wetN) >= 2 && rMax >= 2) || (rMax >= 8 && rMin < 1) || gSpread > 30) level = 'low';
    else if (spread <= 2 && !split && rMax - rMin <= Math.max(2, 0.6 * rMax) && gSpread <= 15) level = 'high';
    var rainWords = wetN === 0 ? 'all dry' : (wetN === n ? 'all wet, ' + rangeText(rMin, rMax, 1) + ' mm' : wetN + ' of ' + n + ' wet');
    var tempWords = spread < 0.75 ? 'highs agree' : 'highs within ' + Math.max(1, r0(spread)) + '\u00b0';
    var sentence;
    if (wetN === 0) sentence = (n === 2 ? 'Both' : 'All ' + n) + ' models keep it dry';
    else if (wetN === n) sentence = (n === 2 ? 'Both' : 'All ' + n) + ' models bring rain (' + rangeText(rMin, rMax, 1) + ' mm)';
    else sentence = wetN + ' of ' + n + ' models bring rain (up to ' + rMax.toFixed(1) + ' mm), the rest stay dry';
    if (spread >= 3) sentence += ', and highs differ by ' + r0(spread) + '\u00b0';
    return {
      level: level, n: n, wetN: wetN, spread: spread, rainMin: rMin, rainMax: rMax, gustMin: gMin, gustMax: gMax, hiMin: hiMin, hiMax: hiMax,
      label: (level === 'high' ? 'Models agree' : (level === 'low' ? 'Models disagree' : 'Models mostly agree')) + ': ' + tempWords + ', ' + rainWords,
      chip: wetN === 0 ? 'All dry' : (wetN === n ? 'All wet' : wetN + '/' + n + ' wet'),
      sentence: sentence + '.'
    };
  }
  function rangeText(a, b, dp) {
    var x = dp ? a.toFixed(dp) : String(r0(a)), y = dp ? b.toFixed(dp) : String(r0(b));
    return x === y ? x : x + '\u2013' + y;
  }

  /* Turns the multi-model reply into, per date: one row per model, the hour-by-hour spread, and how well they agree.
     Models stop at different horizons (the reply holds nulls after that), so a model only counts for a day it covers. */
  function normaliseModels(j) {
    var H = j && j.hourly, out = {};
    if (!H || !H.time) return out;
    var first = {}, order = [];
    for (var i = 0; i < H.time.length; i++) {
      var d = H.time[i].substr(0, 10);
      if (first[d] == null && H.time[i].substr(11, 5) === '00:00') { first[d] = i; order.push(d); }
    }
    order.forEach(function (date) {
      var base = first[date], rows = [], lo = [], hi = [], rLo = [], rHi = [], h, k;
      for (h = 0; h <= 24; h++) { lo.push(null); hi.push(null); }
      for (h = 0; h < 24; h++) { rLo.push(null); rHi.push(null); }
      MODELS.forEach(function (m) {
        var T = H['temperature_2m_' + m.id] || [], P = H['precipitation_' + m.id] || [], G = H['wind_gusts_10m_' + m.id] || [], Wd = H['wind_speed_10m_' + m.id] || [];
        var row = { id: m.id, name: m.name, ok: false, tmax: null, tmin: null, rain: null, gust: null, wind: null, temp: [], rainH: [] };
        var tn = 0, pn = 0, tmax = -99, tmin = 99, rain = 0, gust = null, wind = null, v;
        for (h = 0; h <= 24; h++) {
          v = T[base + h];
          row.temp.push(isNum(v) ? v : null);
          if (isNum(v)) { if (h < 24) tn++; tmax = Math.max(tmax, v); tmin = Math.min(tmin, v); }
          v = G[base + h]; if (isNum(v)) gust = gust == null ? v : Math.max(gust, v);
          v = Wd[base + h]; if (isNum(v)) wind = wind == null ? v : Math.max(wind, v);
        }
        for (h = 0; h < 24; h++) {            /* precipitation at index i is the total for the hour ending at i */
          v = P[base + h + 1];
          row.rainH.push(isNum(v) ? v : null);
          if (isNum(v)) { pn++; rain += v; }
        }
        if (tn >= 22 && pn >= 22) { row.ok = true; row.tmax = tmax; row.tmin = tmin; row.rain = rain; row.gust = gust; row.wind = wind; }
        rows.push(row);
      });
      rows.forEach(function (r) {
        if (!r.ok) return;
        for (k = 0; k <= 24; k++) if (r.temp[k] != null) { lo[k] = lo[k] == null ? r.temp[k] : Math.min(lo[k], r.temp[k]); hi[k] = hi[k] == null ? r.temp[k] : Math.max(hi[k], r.temp[k]); }
        for (k = 0; k < 24; k++) if (r.rainH[k] != null) { rLo[k] = rLo[k] == null ? r.rainH[k] : Math.min(rLo[k], r.rainH[k]); rHi[k] = rHi[k] == null ? r.rainH[k] : Math.max(rHi[k], r.rainH[k]); }
      });
      out[date] = { date: date, rows: rows, tLo: lo, tHi: hi, rLo: rLo, rHi: rHi, agree: agreement(rows) };
    });
    return out;
  }

  /* ---- The built-in briefing: plain rules, no AI ---- */
  function skyWords(code) {
    if (code <= 1) return 'Clear and dry';
    if (code === 2) return 'Dry with sunny spells';
    if (code === 3) return 'Cloudy but dry';
    if (isFog(code)) return 'Foggy, otherwise dry';
    return 'Mostly dry';
  }
  function wetSpells(day, fromH) {
    var runs = [], cur = null;
    for (var h = fromH; h < 24; h++) {
      var wet = day.rain[h] >= 0.2 && (day.prob[h] == null || day.prob[h] >= 30 || day.rain[h] >= 0.5);
      if (wet) {
        if (cur && h - cur.end <= 1) { cur.end = h + 1; cur.mm += day.rain[h]; }
        else { cur = { start: h, end: h + 1, mm: day.rain[h] }; runs.push(cur); }
      }
    }
    return runs;
  }
  function clock(h) { return h >= 24 ? 'midnight' : pad2(h) + ':00'; }
  function brief(day, opt) {
    opt = opt || {};
    var isToday = !!opt.isToday, nowH = isToday ? Math.min(23, Math.floor((opt.nowMin || 0) / 60)) : 0;
    var md = opt.models || null, ag = md ? md.agree : null;
    var i, h, maxI = nowH, minI = nowH, gustI = nowH, peakI = -1, thunder = false, snow = false, fog = false, shower = false, feelsMin = 99;
    for (i = nowH; i <= 24; i++) {
      h = day.hours[i];
      if (h.temp > day.hours[maxI].temp) maxI = i;
      if (h.temp < day.hours[minI].temp) minI = i;
      if (h.gust > day.hours[gustI].gust) gustI = i;
      feelsMin = Math.min(feelsMin, h.feels);
      if (isThunder(h.code)) thunder = true;
      if (isSnow(h.code)) snow = true;
      if (isFog(h.code)) fog = true;
      if (isShower(h.code)) shower = true;
    }
    var runs = wetSpells(day, nowH), mm = 0, wetH = 0, big = null;
    runs.forEach(function (r) { mm += r.mm; wetH += r.end - r.start; if (!big || r.mm > big.mm) big = r; });
    for (i = nowH; i < 24; i++) if (day.rain[i] >= 0.2 && (peakI < 0 || day.rain[i] > day.rain[peakI])) peakI = i;
    var kind = snow ? 'Snow' : (shower ? 'Showers' : 'Rain'), stray = -mm;
    for (i = nowH; i < 24; i++) stray += day.rain[i];           /* rain that falls outside the spells named in the headline */
    var gustMax = day.hours[gustI].gust, tHi = day.hours[maxI].temp, tLo = day.hours[minI].temp;
    var rest = isToday && nowH >= 6;

    var head;
    if (!runs.length) head = skyWords(day.code);
    else if (wetH >= Math.max(6, (24 - nowH) * 0.6)) head = snow ? 'Snow for most of the day' : (rest ? 'Wet for the rest of the day' : 'Wet for most of the day');
    else if (runs.length === 1 && isToday && big.start <= nowH) head = kind + ' until ' + pad2(big.end % 24) + ':00, then dry';
    else if (runs.length === 1 && big.end >= 24) head = 'Dry until ' + kind.toLowerCase() + ' from ' + pad2(big.start) + ':00';
    else if (runs.length === 1) head = kind + ' ' + pad2(big.start) + ':00\u2013' + pad2(big.end % 24) + ':00' + (stray < 0.3 ? ', dry either side' : '');
    else head = kind + ' at times, heaviest about ' + pad2(peakI) + ':00';
    if (gustMax >= 55) head += ', very windy';
    else if (gustMax >= 40) head += ', breezy';
    else if (tHi <= 3) head += ', cold';

    var s = [], feelsBit = tLo - feelsMin >= 2.5 ? ' (feels ' + r0(feelsMin) + '\u00b0)' : '';
    if (tHi - tLo < 1.5) s.push('Staying near ' + r0(tHi) + '\u00b0' + (rest ? ' into the night' : ' all day') + feelsBit + '.');
    else if (isToday && nowH >= maxI) s.push('Temperatures fall to ' + r0(tLo) + '\u00b0 by ' + clock(minI) + feelsBit + '.');
    else if (maxI <= 2) s.push('Mildest just after midnight at ' + r0(tHi) + '\u00b0, then falling to ' + r0(tLo) + '\u00b0' + feelsBit + '.');
    else if (rest) s.push('High of ' + r0(tHi) + '\u00b0 about ' + clock(maxI) + ', ' + r0(day.hours[24].temp) + '\u00b0 by midnight.');
    else s.push('High of ' + r0(tHi) + '\u00b0 about ' + clock(maxI) + ', low of ' + r0(tLo) + '\u00b0' + feelsBit + '.');
    if (!runs.length) s.push(day.probMax >= 40 && !rest ? 'No rain in the forecast, though there is a ' + r0(day.probMax) + '% chance of a shower.' : 'No rain expected' + (rest ? ' for the rest of the day.' : '.'));
    else s.push(mm.toFixed(1) + ' mm of ' + (snow ? 'snow (as water)' : 'rain') + (rest ? ' still to come' : '') + ', ' + (runs.length === 1 ? 'between ' + pad2(big.start) + ':00 and ' + pad2(big.end % 24) + ':00' : 'heaviest about ' + pad2(peakI) + ':00') + '.');
    if (gustMax < 25) s.push('Light winds.');
    else s.push(compass(day.hours[gustI].dir) + ' wind, gusts to ' + r0(gustMax) + ' km/h about ' + clock(gustI) + '.');
    if (ag && ag.sentence) s.push(ag.sentence);

    var watch = '';
    if (thunder) watch = 'Thunderstorms possible.';
    else if (gustMax >= 60) watch = 'Gusts near ' + r0(gustMax) + ' km/h about ' + clock(gustI) + '.';
    else if (peakI >= 0 && day.rain[peakI] >= 4) watch = 'Heavy rain about ' + pad2(peakI) + ':00, ' + day.rain[peakI].toFixed(1) + ' mm in the hour.';
    else if (tLo <= 0.5) watch = 'Frost or ice: ' + r0(tLo) + '\u00b0 about ' + clock(minI) + '.';
    else if (fog) watch = 'Fog patches, poor visibility at times.';
    else if (ag && ag.level === 'low') watch = 'The models disagree, so expect the forecast to change.';
    return { headline: head, summary: s.join(' '), watch: watch, confidence: ag ? ag.level : '' };
  }

  /* ---- What is sent to Gemini: forecast numbers and the place name, nothing else ---- */
  function dayLabel(iso) { var d = new Date(iso + 'T12:00:00Z'); return DAY_NAMES[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()]; }
  function aiPayload(fc, models, ti, fi, nowMin, placeName, describe) {
    var days = fc.days, c = fc.current, hourly = [], i, d, h;
    var startH = fi === ti ? Math.min(23, Math.floor(nowMin / 60)) : 0, left = 30;
    for (i = fi; i < days.length && left > 0; i++) {
      d = days[i];
      for (h = i === fi ? startH : 0; h < 24 && left > 0; h++, left--) {
        var a = d.hours[h];
        hourly.push({ time: dayLabel(d.date).substr(0, 3) + ' ' + pad2(h) + ':00', temp: r1(a.temp), feels: r1(a.feels), rain_mm: r1(d.rain[h]), rain_chance: d.prob[h] == null ? null : r0(d.prob[h]),
          wind: r0(a.wind), gust: r0(a.gust), from: compass(a.dir), sky: describe(a.code, h * 60 >= d.sunrise && h * 60 < d.sunset).label });
      }
    }
    var outDays = [], outModels = [];
    for (i = ti; i < days.length; i++) {
      d = days[i];
      outDays.push({ date: dayLabel(d.date), sky: describe(d.code, true).label, high: r1(d.tmax), low: r1(d.tmin), rain_mm: r1(d.rainSum), rain_chance: r0(d.probMax),
        wind: r0(d.windMax), gust: r0(d.gustMax), sunrise: hhmm(d.sunrise), sunset: hhmm(d.sunset) });
      var md = models && models[d.date];
      if (md && md.agree.n >= 2) {
        outModels.push({ date: dayLabel(d.date), agreement: md.agree.level, models: md.rows.filter(function (r) { return r.ok; }).map(function (r) {
          return { model: r.name, high: r1(r.tmax), low: r1(r.tmin), rain_mm: r1(r.rain), gust: r.gust == null ? null : r0(r.gust) };
        }) });
      }
    }
    return {
      place: placeName, now: dayLabel(days[ti].date) + ' ' + hhmm(nowMin), brief_for: (fi === ti ? 'today' : 'tomorrow') + ', ' + dayLabel(days[fi].date),
      units: 'degrees C, mm, km/h',
      current: { temp: r1(c.temp), feels: r1(c.feels), rain_mm: r1(c.rain), wind: r0(c.wind), gust: r0(c.gust), from: compass(c.dir), sky: describe(c.code, c.isDay).label },
      hourly: hourly, days: outDays, model_comparison: outModels
    };
  }

  return { MODELS: MODELS, hhmm: hhmm, compass: compass, rain: rain, modelsUrl: modelsUrl, normaliseModels: normaliseModels,
    agreement: agreement, brief: brief, aiPayload: aiPayload, rangeText: rangeText };
})();
if (typeof module !== 'undefined') module.exports = Wx;
