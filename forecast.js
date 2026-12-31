/* Forecast data: Open-Meteo (free, no key). Normalises the API response into day objects. */
var Forecast = (function () {
  'use strict';
  var HOURLY = 'temperature_2m,apparent_temperature,precipitation,precipitation_probability,weather_code,wind_speed_10m,wind_gusts_10m,wind_direction_10m';
  var DAILY = 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max,sunrise,sunset';
  var CURRENT = 'temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,is_day';

  function url(lat, lon) {
    return 'https://api.open-meteo.com/v1/forecast?latitude=' + lat.toFixed(4) + '&longitude=' + lon.toFixed(4) +
      '&current=' + CURRENT + '&hourly=' + HOURLY + '&daily=' + DAILY +
      '&timezone=auto&forecast_days=8&wind_speed_unit=kmh&temperature_unit=celsius&precipitation_unit=mm';
  }
  function minutesOf(iso) { return parseInt(iso.substr(11, 2), 10) * 60 + parseInt(iso.substr(14, 2), 10); }
  function num(v, d) { return typeof v === 'number' && isFinite(v) ? v : d; }

  function normalise(j) {
    var H = j.hourly, D = j.daily, days = [];
    function hourAt(i) {
      if (i >= H.time.length) i = H.time.length - 1;
      return {
        temp: num(H.temperature_2m[i], 0), feels: num(H.apparent_temperature[i], num(H.temperature_2m[i], 0)),
        wind: num(H.wind_speed_10m[i], 0), gust: num(H.wind_gusts_10m[i], num(H.wind_speed_10m[i], 0)),
        dir: num(H.wind_direction_10m[i], 0), code: num(H.weather_code[i], 0)
      };
    }
    for (var d = 0; d < D.time.length; d++) {
      var base = d * 24, hours = [], rain = [], prob = [];
      for (var h = 0; h <= 24; h++) hours.push(hourAt(base + h));
      /* Open-Meteo precipitation at index i is the total for the hour ending at i */
      for (var k = 0; k < 24; k++) {
        var idx = Math.min(base + k + 1, H.time.length - 1);
        rain.push(num(H.precipitation[idx], 0));
        prob.push(typeof H.precipitation_probability[idx] === 'number' ? H.precipitation_probability[idx] : null);
      }
      days.push({
        date: D.time[d], hours: hours, rain: rain, prob: prob,
        sunrise: D.sunrise[d] ? minutesOf(D.sunrise[d]) : 360,
        sunset: D.sunset[d] ? minutesOf(D.sunset[d]) : 1080,
        code: num(D.weather_code[d], 0),
        tmax: num(D.temperature_2m_max[d], 0), tmin: num(D.temperature_2m_min[d], 0),
        rainSum: num(D.precipitation_sum[d], 0), probMax: num(D.precipitation_probability_max[d], 0),
        windMax: num(D.wind_speed_10m_max[d], 0), gustMax: num(D.wind_gusts_10m_max[d], 0)
      });
    }
    var c = j.current || {};
    return {
      days: days,
      offset: num(j.utc_offset_seconds, 0),
      tz: j.timezone_abbreviation || '',
      current: {
        time: c.time || '', temp: num(c.temperature_2m, 0), feels: num(c.apparent_temperature, 0),
        rain: num(c.precipitation, 0), code: num(c.weather_code, 0), wind: num(c.wind_speed_10m, 0),
        dir: num(c.wind_direction_10m, 0), gust: num(c.wind_gusts_10m, 0), isDay: c.is_day !== 0
      }
    };
  }

  var CODES = {
    0: ['Clear', 'sun', 'moon'], 1: ['Mostly clear', 'sun', 'moon'], 2: ['Partly cloudy', 'cloud-sun', 'cloud-moon'],
    3: ['Overcast', 'cloudy', 'cloudy'], 45: ['Fog', 'cloud-fog', 'cloud-fog'], 48: ['Freezing fog', 'cloud-fog', 'cloud-fog'],
    51: ['Light drizzle', 'cloud-drizzle', 'cloud-drizzle'], 53: ['Drizzle', 'cloud-drizzle', 'cloud-drizzle'], 55: ['Heavy drizzle', 'cloud-drizzle', 'cloud-drizzle'],
    56: ['Freezing drizzle', 'cloud-drizzle', 'cloud-drizzle'], 57: ['Freezing drizzle', 'cloud-drizzle', 'cloud-drizzle'],
    61: ['Light rain', 'cloud-rain', 'cloud-rain'], 63: ['Rain', 'cloud-rain', 'cloud-rain'], 65: ['Heavy rain', 'cloud-rain', 'cloud-rain'],
    66: ['Freezing rain', 'cloud-rain', 'cloud-rain'], 67: ['Freezing rain', 'cloud-rain', 'cloud-rain'],
    71: ['Light snow', 'cloud-snow', 'cloud-snow'], 73: ['Snow', 'cloud-snow', 'cloud-snow'], 75: ['Heavy snow', 'cloud-snow', 'cloud-snow'], 77: ['Snow grains', 'cloud-snow', 'cloud-snow'],
    80: ['Light showers', 'cloud-rain', 'cloud-rain'], 81: ['Showers', 'cloud-rain', 'cloud-rain'], 82: ['Heavy showers', 'cloud-rain', 'cloud-rain'],
    85: ['Snow showers', 'cloud-snow', 'cloud-snow'], 86: ['Heavy snow showers', 'cloud-snow', 'cloud-snow'],
    95: ['Thunderstorm', 'cloud-lightning', 'cloud-lightning'], 96: ['Thunder and hail', 'cloud-lightning', 'cloud-lightning'], 99: ['Thunder and hail', 'cloud-lightning', 'cloud-lightning']
  };
  function describe(code, isDay) {
    var c = CODES[code] || ['Cloudy', 'cloud', 'cloud'];
    return { label: c[0], icon: isDay === false ? c[2] : c[1] };
  }
  return { url: url, normalise: normalise, describe: describe };
})();
if (typeof module !== 'undefined') module.exports = Forecast;
