# Consensus

A weather web app that blends twelve national forecast models into one forecast and gives more say to the models that have been more accurate where you are.

## Running it

Live at **https://mikeygunit.github.io/Consensus/**.

To run it locally, open `index.html` in a browser. There's no build step and no server: everything runs in the page and calls free public APIs directly. "Use my location" needs the page to be served over https, as GitHub Pages does, or opened from a local file.

Pushing to `main` republishes the site: GitHub Pages serves the repository root as it is.

## How it works

1. **Gather.** One call to Open-Meteo returns hourly forecasts from ECMWF, ECMWF's AI model, GFS, ICON, the Met Office, Météo-France, GEM, JMA, CMA, MET Norway, KNMI and DMI. Regional models fall back to ECMWF outside their own area; those exact copies are dropped day by day so nothing counts twice.
2. **Check.** For the nearest airport weather station (METAR) within 75 km, the app downloads:
   - 60 days of measured weather from the Iowa Environmental Mesonet archive
   - what each model forecast 1, 2, 3, 5 and 7 days ahead for each of those days, from Open-Meteo's previous-runs archive
3. **Correct.** Each model's average lean (for example, running 0.8° cold) is measured per lead time and taken out before blending.
4. **Weight.**
   - Highs and lows: inverse-square of each model's corrected error.
   - Rain: a gentler weight from how often the model called a wet or dry day right.
   - Recent weeks count most (21-day half-life), and weights are pulled toward equal shares while the history is short.
   - Wind isn't scored; it uses the temperature weights, with no correction.
5. **Prove it.** The track record section replays the last 60 days, and blends each day using only what was known before it was forecast. It then compares the blend with every model and with a plain average.

Rain chance is the weighted share of models forecasting at least 0.5 mm that day. A day counts as wet when the station reported rain or snow in at least two separate hours (light drizzle alone doesn't count).

The first look at a new place takes up to a minute while the archives download. Results are cached in the browser for 12 hours.

## Using it

- **Choose models.** The "Blending all N models" button opens a list where any model can be turned off (at least two stay on). The corrections, weights and fair test are worked out again for the models that are left, from history already downloaded. Regional models that only repeat ECMWF at a place are shown but can't be switched on there.
- **UK only.** On by default: the town search only suggests UK places, shown with their county. Click "UK only" in the search box to search worldwide, or pick "Search worldwide" when nothing in the UK matches. The choice is remembered.
- **My location.** The browser supplies coordinates; [BigDataCloud](https://www.bigdatacloud.com/)'s free client-side lookup turns them into a town name.
- **The sky.** The background follows the current weather and the sun at the place: day, dawn, dusk or night, with clouds, rain, snow, fog, stars or lightning. It holds still for people who ask their system for reduced motion. Add `#sky=night:thunder` (or `day:clear`, `dawn:partly`, `dusk:rain`, `day:snow`, `day:fog` and so on) to the address to preview a sky.
- **The 48-hour chart.** Times, weather pictures and temperatures every 3 hours, the models' range as a shaded band, rain chance as bars, wind, night shaded, and sunrise and sunset marked. Point at or tap any hour for its details, including wind direction and gusts; on a phone, swipe sideways for more hours.
- **Any day, hour by hour.** Tap a day in the 10-day list (Today, Tomorrow, Monday…) to open the same chart for that whole day, from midnight to midnight, above the table of what each model says. Today's chart marks the current hour.
- **Wind.** Shown everywhere: now in the hero with its direction and the day's strongest gust, on every day row, and in its own row of both charts. Arrows point the way the wind is blowing, and turn yellow, orange then red as it strengthens (from about 15, 25 and 39 mph).

## What testing showed (December 2026)

In that same fair test, the blend's next-day temperature error came out as follows:

| Place | Blend | Plain average | Best single model |
| --- | --- | --- | --- |
| London City Airport | 0.61° | 0.74° | 0.66° |
| Chicago O'Hare | 0.91° | 1.29° | 1.13° |

It stayed ahead of the plain average out to 7 days at both places. With 60 days of history, rain calls are level with a plain vote of the models; the rain weighting needs more history to pull ahead. At stations with patchy reports (Leeds Bradford had about 30 usable days), the results are noisier.

## Files

- `index.html`, `css/style.css`: the page.
- `js/engine.js`: fetching, scoring, weighting and blending. No UI code, so it also runs under Node.
- `js/app.js`: rendering and interaction.
- `js/sky.js`: the animated sky, and the sun-position maths behind day and night.
- `js/stations.js`: the worldwide METAR station list, generated by `node tools/build-stations.js`.
- `tools/test-engine.js`: runs the real engine for a place and prints scores. Usage: `node tools/test-engine.js 51.507 -0.128`.

## Data and limits

- Forecasts: [Open-Meteo](https://open-meteo.com/), CC BY 4.0. The free API is for **non-commercial use** and allows about 10,000 calls a day; a first look at a place costs about 55 of those, and each later visit about 7.
- Measurements: [Iowa Environmental Mesonet](https://mesonet.agron.iastate.edu/) METAR archive. It's a free academic service, so the app retries politely when it's busy.
- Station list: [NOAA Aviation Weather Center](https://aviationweather.gov/).
- Town names for "My location": [BigDataCloud](https://www.bigdatacloud.com/) (free for client-side use).
- Apps such as BBC Weather (DTN's commercial forecast) have no free feed, so they can't be included. Yr comes from MET Norway, whose model is already one of the twelve; outside the Nordic countries, it falls back to ECMWF.
- Places with no airport station within 75 km get an equal-weight blend with no corrections.
