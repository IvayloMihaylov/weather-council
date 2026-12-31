# Weather Council

A personal forecast page, formerly called Weather Coach. It compares five weather models and shows a day chart, a seven-day strip and a rain card.

## Setup

1. Copy this folder to a web server with PHP 7.4 or newer, for example the Web share on a home NAS.
2. Open the folder's address in a browser.
3. Optional: add a Google Gemini key in the app to have Gemini write the briefing. The app works without one.

The key is saved on your server in a file named `ai-store-*.php`. Never upload that file; `.gitignore` excludes it.

## Data sources

Forecasts: [Open-Meteo](https://open-meteo.com/). Radar: [RainViewer](https://www.rainviewer.com/). Postcodes: [postcodes.io](https://postcodes.io/). Maps use Leaflet and Esri.

## Support

[ko-fi.com/ivomihaylov](https://ko-fi.com/ivomihaylov)
