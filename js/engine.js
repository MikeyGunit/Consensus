/* Consensus engine: fetches every forecast model, checks each one's past forecasts
   against real airport weather reports, and blends them by track record.
   No UI code here, so it also runs under Node (see tools/test-engine.js). */
(function (root) {
  'use strict';

  // Earlier in the list wins when two models return identical numbers
  // (regional models quietly fall back to ECMWF outside their own area).
  const MODELS = [
    { id: 'ecmwf_ifs', name: 'ECMWF', org: 'European Centre for Medium-Range Weather Forecasts' },
    { id: 'ecmwf_aifs025_single', name: 'ECMWF AI', org: 'European Centre, AI model (AIFS)' },
    { id: 'gfs_seamless', name: 'GFS', org: 'US National Weather Service (NOAA)' },
    { id: 'icon_seamless', name: 'ICON', org: 'German Weather Service (DWD)' },
    { id: 'ukmo_seamless', name: 'Met Office', org: 'UK Met Office' },
    { id: 'meteofrance_seamless', name: 'Météo-France', org: 'Météo-France (ARPEGE / AROME)' },
    { id: 'gem_seamless', name: 'GEM', org: 'Environment and Climate Change Canada' },
    { id: 'jma_seamless', name: 'JMA', org: 'Japan Meteorological Agency' },
    { id: 'cma_grapes_global', name: 'CMA', org: 'China Meteorological Administration' },
    { id: 'metno_seamless', name: 'MET Norway', org: 'Norwegian Meteorological Institute (Yr)' },
    { id: 'knmi_seamless', name: 'KNMI', org: 'Royal Netherlands Meteorological Institute' },
    { id: 'dmi_seamless', name: 'DMI', org: 'Danish Meteorological Institute' },
  ];
  const IDS = MODELS.map(m => m.id);
  const LEADS = [1, 2, 3, 4, 5, 6, 7];
  const FETCH_LEADS = [1, 2, 3, 5, 7]; // days 4 and 6 borrow the scores of days 5 and 7
  const CONT = ['tmax', 'tmin', 'wind']; // wind isn't scored; it uses the temperature weights
  const PAST_DAYS = 60;
  const HALF_LIFE = 21;          // days: recent weeks count more
  const RAIN_BINS = [0.2, 2];    // mm/day: dry | light | wet
  const WET_MM = 0.5;            // a model "says rain" at or above this
  const RAW_CHANCE = [0.1, 0.55, 0.9]; // rain chance for dry / light / wet before any track record
  const MIN_SAMPLES = 5;
  const MAX_STATION_KM = 75;

  const OM = 'https://api.open-meteo.com/v1/forecast';
  const PR = 'https://previous-runs-api.open-meteo.com/v1/forecast';
  const GEO = 'https://geocoding-api.open-meteo.com/v1/search';
  const IEM = 'https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py';

  // ---------- helpers ----------
  const sleep = ms => new Promise(ok => setTimeout(ok, ms));
  async function getJSON(url, tries = 5) {
    for (let attempt = 1; ; attempt++) {
      const r = await fetch(url);
      let j = null;
      try { j = await r.json(); } catch (e) { /* not JSON */ }
      if (r.ok && j && !j.error) return j;
      const reason = (j && j.reason) || ('HTTP ' + r.status + ' from ' + new URL(url).host);
      // Open-Meteo answers 429 when too many requests run at once or the minute's quota is used: back off and retry.
      if ((r.status === 429 || /too many/i.test(reason)) && attempt < tries) { await sleep(1500 * attempt + Math.random() * 1000); continue; }
      throw new Error(reason);
    }
  }
  const qs = o => Object.entries(o).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  const sum = a => a.reduce((s, v) => s + v, 0);
  const round = (v, d = 1) => v == null ? null : Math.round(v * 10 ** d) / 10 ** d;
  const dayNum = d => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 864e5;
  const ymd = n => new Date(n * 864e5).toISOString().slice(0, 10); // n is a UTC day number, so this is exact
  function km(a, b, c, d) {
    const R = 6371, r = Math.PI / 180;
    const x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }

  // Local date and hour at a place, from its UTC offset.
  function localNow(offsetSec, at = Date.now()) {
    const s = new Date(at + offsetSec * 1000).toISOString();
    return { date: s.slice(0, 10), hour: s.slice(0, 13) + ':00' };
  }

  // ---------- places & stations ----------
  // country: an ISO code such as 'GB' to search one country only.
  async function searchPlaces(q, country) {
    const params = { name: q, count: 8, language: 'en', format: 'json' };
    if (country) params.countryCode = country;
    const j = await getJSON(GEO + '?' + qs(params));
    return (j.results || []).map(p => ({
      // UK places read better with their county ("Isle of Wight, England") than with the country
      name: p.name, region: (p.country_code === 'GB' ? [p.admin2 !== p.name && p.admin2, p.admin1] : [p.admin1, p.country]).filter(Boolean).join(', '),
      lat: p.latitude, lon: p.longitude, tz: p.timezone,
    }));
  }

  let stationCache = null;
  function stationList() {
    if (!stationCache) {
      const raw = (root.CONSENSUS_STATIONS || '');
      stationCache = raw ? raw.split('|').map(r => {
        const [id, lat, lon, elev, name, country] = r.split(';');
        return { id, lat: +lat, lon: +lon, elev: +elev, name, country };
      }) : [];
    }
    return stationCache;
  }
  function nearestStations(lat, lon, n = 4) {
    return stationList()
      .map(s => Object.assign({ km: km(lat, lon, s.lat, s.lon) }, s))
      .filter(s => s.km <= MAX_STATION_KM)
      .sort((a, b) => a.km - b.km)
      .slice(0, n);
  }

  // ---------- daily summaries from hourly series ----------
  // Returns { date: {tmax, tmin, rain, wind} } using whole local days only.
  function daily(times, t, p, w) {
    const g = {};
    times.forEach((ts, i) => {
      const d = ts.slice(0, 10);
      const o = g[d] || (g[d] = { t: [], p: [], w: [] });
      if (t && t[i] != null) o.t.push(t[i]);
      if (p && p[i] != null) o.p.push(p[i]);
      if (w && w[i] != null) o.w.push(w[i]);
    });
    const out = {};
    for (const [d, o] of Object.entries(g)) {
      if (o.t.length < 20) continue;
      out[d] = {
        tmax: Math.max(...o.t), tmin: Math.min(...o.t),
        rain: o.p.length >= 20 ? sum(o.p) : null,
        wind: o.w.length >= 20 ? Math.max(...o.w) : null,
      };
    }
    return out;
  }

  // Drop a model's day when it repeats a higher-priority model's numbers exactly.
  function sameDay(a, b) {
    return ['tmax', 'tmin', 'rain', 'wind'].every(k =>
      (a[k] == null && b[k] == null) || (a[k] != null && b[k] != null && Math.abs(a[k] - b[k]) < 0.05));
  }
  function dedupe(byModel, dates) {
    // byModel: { id: { date: dayObj } }  -> removes duplicates in place
    for (const d of dates) {
      const kept = [];
      for (const id of IDS) {
        const v = byModel[id] && byModel[id][d];
        if (!v) continue;
        if (kept.some(k => sameDay(k, v))) delete byModel[id][d];
        else kept.push(v);
      }
    }
  }

  // ---------- live forecast ----------
  async function fetchForecast(lat, lon) {
    const j = await getJSON(OM + '?' + qs({
      latitude: lat, longitude: lon, timezone: 'auto', forecast_days: 10,
      hourly: 'temperature_2m,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,cloud_cover',
      daily: 'weather_code', models: IDS.join(','),
    }));
    const H = j.hourly, D = j.daily;
    const models = {};
    for (const id of IDS) {
      const t = H['temperature_2m_' + id];
      if (!t || !t.some(v => v != null)) continue;
      const p = H['precipitation_' + id], w = H['wind_speed_10m_' + id];
      const codes = {};
      (D.time || []).forEach((d, i) => { const c = (D['weather_code_' + id] || [])[i]; if (c != null) codes[d] = c; });
      models[id] = {
        hourly: { t, p, w, dir: H['wind_direction_10m_' + id], gust: H['wind_gusts_10m_' + id], code: H['weather_code_' + id], cloud: H['cloud_cover_' + id] },
        daily: daily(H.time, t, p, w), codes,
      };
    }
    const dates = D.time.slice();
    const byDay = {};
    for (const id in models) byDay[id] = models[id].daily;
    dedupe(byDay, dates);
    return { lat: j.latitude, lon: j.longitude, elevation: j.elevation, tz: j.timezone, offset: j.utc_offset_seconds, times: H.time, dates, models };
  }

  // ---------- observations (airport METAR reports via Iowa Environmental Mesonet) ----------
  // Rain or snow at the station itself: not "in the vicinity", not "recent", and light drizzle alone doesn't count.
  const PRECIP = /(DZ|RA|SN|SG|PL|GR|GS|UP)/;
  function isPrecip(wx) {
    return String(wx || '').split(/\s+/).some(c => c && !c.startsWith('VC') && !c.startsWith('RE') && c !== '-DZ' && PRECIP.test(c));
  }
  async function fetchObs(stationId, tz, days = PAST_DAYS + 2) {
    const end = new Date(Date.now() + 2 * 864e5), start = new Date(Date.now() - days * 864e5);
    const p = d => ({ y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() });
    const a = p(start), b = p(end);
    const url = IEM + '?' + qs({
      station: stationId, year1: a.y, month1: a.m, day1: a.d, year2: b.y, month2: b.m, day2: b.d,
      tz, format: 'onlycomma', latlon: 'no', missing: 'empty', trace: 'empty',
    }) + '&data=tmpc&data=sknt&data=wxcodes&report_type=3&report_type=4';
    let r;
    for (let attempt = 0; ; attempt++) {
      try { r = await fetch(url); } catch (e) {
        if (attempt >= 1) throw e; // dropped connection: try once more before giving up on this station
        await sleep(2500); continue;
      }
      if (r.status !== 429 || attempt === 2) break;
      await new Promise(ok => setTimeout(ok, 4000 * (attempt + 1))); // archive is busy: wait and retry
    }
    if (!r.ok) {
      const e = new Error(r.status === 429 ? 'The weather-report archive is busy. Try again in a minute.' : 'HTTP ' + r.status + ' from weather-report archive');
      e.busy = r.status === 429;
      throw e;
    }
    const lines = (await r.text()).trim().split(/\r?\n/);
    const head = (lines.shift() || '').split(',');
    const ix = k => head.indexOf(k);
    const iv = ix('valid'), it = ix('tmpc'), iw = ix('sknt'), ic = ix('wxcodes');
    if (iv < 0) return [];
    return lines.map(l => {
      const c = l.split(',');
      return {
        time: c[iv], t: c[it] === '' ? null : +c[it],
        wind: c[iw] === '' ? null : +c[iw] * 1.852, wx: c[ic] || '',
      };
    }).filter(o => o.time);
  }
  // Whole days only: needs readings in at least 20 different hours.
  // A wet day has rain or snow reported in at least 2 different hours (one passing spot of drizzle doesn't count).
  function dailyObs(rows) {
    const g = {};
    for (const o of rows) {
      const d = o.time.slice(0, 10), h = o.time.slice(11, 13);
      const x = g[d] || (g[d] = { t: [], w: [], hours: new Set(), wetHours: new Set() });
      if (o.t != null) { x.t.push(o.t); x.hours.add(h); }
      if (o.wind != null) x.w.push(o.wind);
      if (isPrecip(o.wx)) x.wetHours.add(h);
    }
    for (const x of Object.values(g)) x.wet = x.wetHours.size >= 2;
    const out = {};
    for (const [d, x] of Object.entries(g)) {
      if (x.hours.size < 20) continue;
      out[d] = { tmax: Math.max(...x.t), tmin: Math.min(...x.t), wind: x.w.length ? Math.max(...x.w) : null, wet: x.wet };
    }
    return out;
  }

  // ---------- past forecasts ("what did each model say N days before?") ----------
  // Only models that gave their own numbers here in the live forecast, and only as far ahead as each one reaches.
  function hindcastPlan(fc) {
    const today = localNow(fc.offset).date;
    const plan = [];
    for (const id of IDS) {
      const m = fc.models[id];
      if (!m) continue;
      const ds = Object.keys(m.daily).filter(d => d >= today);
      if (!ds.length) continue;
      const reach = Math.max(...ds.map(d => dayNum(d) - dayNum(today)));
      const leads = FETCH_LEADS.filter(L => L <= reach);
      if (leads.length) plan.push({ id, leads });
    }
    return plan;
  }

  // The archive serves small requests much faster than one big one; Open-Meteo allows only a few at once.
  async function pool(tasks, n) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => {
      while (i < tasks.length) await tasks[i++]();
    }));
  }
  async function fetchHindcast(lat, lon, elev, tz, plan, onProgress = () => {}) {
    const base = { latitude: lat, longitude: lon, timezone: tz, past_days: PAST_DAYS, forecast_days: 1 };
    if (elev != null) base.elevation = elev;
    const vars = ['temperature_2m', 'precipitation'];
    const got = {}; // got[id][var] = hourly object
    let times = null, done = 0;
    const tasks = plan.flatMap(p => vars.map(v => async () => {
      const j = await getJSON(PR + '?' + qs(Object.assign({ models: p.id, hourly: p.leads.map(L => v + '_previous_day' + L).join(',') }, base)));
      times = times || j.hourly.time;
      (got[p.id] = got[p.id] || {})[v] = j.hourly;
      onProgress(++done, tasks.length);
    }));
    onProgress(0, tasks.length);
    await pool(tasks, 4);
    // out[L][id] = { date: dayObj }
    const out = {};
    for (const L of FETCH_LEADS) {
      out[L] = {};
      for (const p of plan) {
        if (!p.leads.includes(L)) continue;
        const get = v => { const h = got[p.id][v], k = v + '_previous_day' + L; return h[k + '_' + p.id] || h[k]; };
        const t = get('temperature_2m');
        if (!t || !t.some(v => v != null)) continue;
        out[L][p.id] = daily(times, t, get('precipitation'), null);
      }
      dedupe(out[L], [...new Set(times.map(s => s.slice(0, 10)))]);
    }
    return out;
  }

  // Pair each model's past forecast with what was observed.
  function buildSamples(byLead, obsDaily) {
    const S = {};
    for (const L of FETCH_LEADS) {
      S[L] = {};
      for (const id in byLead[L]) {
        const arr = [];
        for (const [d, f] of Object.entries(byLead[L][id])) {
          const o = obsDaily[d];
          if (o) arr.push({ d, n: dayNum(d), f, o });
        }
        if (arr.length) S[L][id] = arr.sort((a, b) => a.n - b.n);
      }
    }
    return S;
  }

  // ---------- scoring ----------
  const rainBin = mm => mm == null ? null : mm < RAIN_BINS[0] ? 0 : mm < RAIN_BINS[1] ? 1 : 2;

  // Stats for one lead time, using samples dated before `cutoff` (a day number), recency-weighted from `ref`.
  function leadStats(byModel, cutoff = Infinity, ref = null) {
    const stats = {};
    let wetW = 0, allW = 0;
    // climatology of wet days at the station, for calibrating rain
    const seen = new Set();
    for (const id in byModel) for (const s of byModel[id]) {
      if (s.n >= cutoff || seen.has(s.n)) continue;
      seen.add(s.n); allW++; if (s.o.wet) wetW++;
    }
    const clim = allW ? (wetW + 1) / (allW + 2) : 0.4;
    const r = ref != null ? ref : Math.max(...seen);
    const recency = n => 0.5 ** ((r - n) / HALF_LIFE);

    // Rain: first pool every model's history (how often it rained when a model said dry / light / wet),
    // then let each model move away from that only as far as its own record supports.
    const pooled = [0, 1, 2].map(b => {
      let wet = 0, all = 0;
      for (const id in byModel) for (const s of byModel[id]) {
        if (s.n >= cutoff || rainBin(s.f.rain) !== b) continue;
        const w = recency(s.n); all += w; wet += w * (s.o.wet ? 1 : 0);
      }
      return (wet + 2 * (RAW_CHANCE[b] + clim) / 2) / (all + 2);
    });

    for (const id in byModel) {
      const xs = byModel[id].filter(s => s.n < cutoff);
      if (xs.length < MIN_SAMPLES) continue;
      const W = xs.map(s => 0.5 ** ((r - s.n) / HALF_LIFE));
      const st = { n: xs.length };
      for (const k of CONT) {
        // Both sides must be real numbers: null - 20 is -20 in JavaScript, which once turned "no past wind
        // forecast" into a 24 km/h low lean and doubled every wind reading.
        const ps = xs.map((s, i) => typeof s.f[k] === 'number' && typeof s.o[k] === 'number' ? { e: s.f[k] - s.o[k], w: W[i] } : null)
          .filter(p => p && Number.isFinite(p.e));
        if (ps.length < MIN_SAMPLES) continue;
        const sw = sum(ps.map(p => p.w));
        const bias = sum(ps.map(p => p.w * p.e)) / sw * (ps.length / (ps.length + 5));
        st[k] = {
          bias, n: ps.length,
          raw: sum(ps.map(p => p.w * Math.abs(p.e))) / sw,
          mae: sum(ps.map(p => p.w * Math.abs(p.e - bias))) / sw,
        };
      }
      // rain: how often it actually rained when this model said dry / light / wet
      const rs = xs.map((s, i) => ({ b: rainBin(s.f.rain), wet: s.o.wet ? 1 : 0, w: W[i], mm: s.f.rain })).filter(p => p.b != null);
      if (rs.length >= MIN_SAMPLES) {
        const pcal = [0, 1, 2].map(b => {
          const g = rs.filter(p => p.b === b);
          return (sum(g.map(p => p.w * p.wet)) + 6 * pooled[b]) / (sum(g.map(p => p.w)) + 6);
        });
        const sw = sum(rs.map(p => p.w));
        const hit = sum(rs.map(p => p.w * (((p.mm >= WET_MM) ? 1 : 0) === p.wet ? 1 : 0))) / sw;
        st.rain = { pcal, n: rs.length, hit, miss: 1 - hit };
      }
      stats[id] = st;
    }
    return { stats, clim, weights: weightsFor(stats) };
  }

  // Inverse-square error weights, shrunk toward equal while history is short.
  function weightsFor(stats) {
    const W = {};
    for (const k of ['tmax', 'tmin', 'rain']) {
      const ids = Object.keys(stats).filter(id => stats[id][k]);
      if (!ids.length) { W[k] = {}; continue; }
      // Temperature: inverse-square of the corrected error. Rain is yes/no, so a few lucky days move the
      // hit rate a lot: it gets a gentler inverse weight and more pull toward equal shares.
      const rain = k === 'rain';
      const s = ids.map(id => rain ? 1 / Math.max(stats[id].rain.miss, 0.1) : 1 / Math.max(stats[id][k].mae, 0.3) ** 2);
      const ssum = sum(s);
      const n = ids.map(id => stats[id][k].n).sort((a, b) => a - b)[ids.length >> 1];
      const lam = n / (n + (rain ? 30 : 10));
      W[k] = {};
      ids.forEach((id, i) => { W[k][id] = lam * s[i] / ssum + (1 - lam) / ids.length; });
    }
    W.wind = {};
    for (const id in W.tmax) W.wind[id] = ((W.tmax[id] || 0) + (W.tmin[id] || W.tmax[id] || 0)) / 2;
    return W;
  }

  // ---------- blending ----------
  function rainProb(mm, st, clim) {
    if (mm == null) return null;
    const b = rainBin(mm);
    if (st && st.rain) return st.rain.pcal[b];
    return RAW_CHANCE[b]; // no track record yet: plain reading
  }

  // ins: [{id, f:{tmax,tmin,rain,wind}}]; L: lead; ls: leadStats result (or null)
  function blendDay(ins, ls) {
    const out = { members: [] };
    const st = id => ls && ls.stats[id];
    for (const k of CONT) {
      const xs = ins.filter(m => m.f[k] != null).map(m => {
        const s = st(m.id) && st(m.id)[k];
        return { id: m.id, v: m.f[k] - (s ? s.bias : 0), w: ls && ls.weights[k][m.id] };
      });
      out[k] = combine(xs);
    }
    // Rain chance = the weighted share of models saying rain; models that called rain right here count for more.
    const rs = ins.filter(m => m.f.rain != null).map(m => ({
      id: m.id, v: m.f.rain >= WET_MM ? 1 : 0, mm: m.f.rain, w: ls && ls.weights.rain[m.id],
    }));
    out.chance = combine(rs);
    out.amount = combine(rs.map(r => ({ id: r.id, v: r.mm, w: r.w })));
    out.weights = {};
    for (const m of ins) {
      const ws = ['tmax', 'tmin', 'rain'].map(k => (out[k === 'rain' ? 'chance' : k] || {}).w || {});
      out.weights[m.id] = ws.reduce((a, w) => a + (w[m.id] || 0), 0) / 3;
    }
    return out;
  }
  // Weighted mean, spread and range; models without a weight share the average weight.
  function combine(xs) {
    if (!xs.length) return null;
    const known = xs.filter(x => x.w != null);
    const avg = known.length ? sum(known.map(x => x.w)) / known.length : 1;
    const ws = xs.map(x => x.w != null ? x.w : avg);
    const tw = sum(ws);
    const mean = sum(xs.map((x, i) => ws[i] * x.v)) / tw;
    const sd = Math.sqrt(sum(xs.map((x, i) => ws[i] * (x.v - mean) ** 2)) / tw);
    const w = {};
    xs.forEach((x, i) => { w[x.id] = ws[i] / tw; });
    return { mean, sd, lo: Math.min(...xs.map(x => x.v)), hi: Math.max(...xs.map(x => x.v)), n: xs.length, w };
  }

  // ---------- honest check: would the blend have beaten the models? ----------
  // Walk forward through the past: each day is blended using only what was known when it was forecast.
  function evaluate(samples) {
    const res = {};
    for (const L of FETCH_LEADS) {
      const byModel = samples[L] || {};
      const ids = Object.keys(byModel);
      if (!ids.length) continue;
      const days = [...new Set(ids.flatMap(id => byModel[id].map(s => s.n)))].sort((a, b) => a - b);
      const first = days[0];
      const acc = { blend: mk(), avg: mk() };
      ids.forEach(id => { acc[id] = mk(); });
      for (const n of days) {
        if (n - first < 14 + L) continue;
        const ls = leadStats(byModel, n - L, n - L - 1);
        const ins = ids.map(id => { const s = byModel[id].find(x => x.n === n); return s && { id, f: s.f, o: s.o }; }).filter(Boolean);
        if (ins.length < 2) continue;
        const o = ins[0].o;
        add(acc.blend, blendDay(ins, ls), o); add(acc.avg, plain(ins), o);
        for (const m of ins) add(acc[m.id], { tmax: { mean: m.f.tmax }, tmin: { mean: m.f.tmin }, chance: { mean: rainProb(m.f.rain, null) }, wet: m.f.rain >= WET_MM }, o);
      }
      res[L] = {};
      for (const k in acc) if (acc[k].n) res[L][k] = fin(acc[k]);
    }
    return res;

    function mk() { return { n: 0, t: 0, hit: 0 }; }
    function plain(ins) {
      const m = k => { const v = ins.map(x => x.f[k]).filter(v => v != null); return v.length ? { mean: sum(v) / v.length } : null; };
      const r = ins.map(x => x.f.rain).filter(v => v != null);
      return { tmax: m('tmax'), tmin: m('tmin'), chance: { mean: r.filter(v => v >= WET_MM).length / Math.max(r.length, 1) } };
    }
    function add(a, b, o) {
      if (!b.tmax || !b.tmin) return;
      a.n++;
      a.t += (Math.abs(b.tmax.mean - o.tmax) + Math.abs(b.tmin.mean - o.tmin)) / 2;
      const saysWet = b.wet != null ? b.wet : (b.chance && b.chance.mean >= 0.5);
      if (saysWet === o.wet) a.hit++;
    }
    function fin(a) { return { n: a.n, temp: a.t / a.n, rainHit: a.hit / a.n }; }
  }

  // ---------- the whole track-record job for one place ----------
  // fc: the live forecast for the place (gives its time zone and which models to check).
  async function verify(lat, lon, fc, onStep = () => {}) {
    const near = nearestStations(lat, lon);
    if (!near.length) return { station: null, reason: 'No airport weather station within ' + MAX_STATION_KM + ' km' };
    const tz = fc.tz;
    for (const st of near) {
      // Measurements first: a station with no archive fails fast, before the costly forecast archive is fetched.
      onStep('Reading ' + PAST_DAYS + ' days of measured weather at ' + st.name);
      let rows;
      try { rows = await fetchObs(st.id, tz); } catch (e) {
        if (e.busy) return { station: null, reason: e.message, busy: true };
        continue;
      }
      const obs = dailyObs(rows);
      const nObs = Object.keys(obs).length;
      if (nObs < 14) continue; // station not reporting reliably; try the next one
      const plan = hindcastPlan(fc);
      const byLead = await fetchHindcast(st.lat, st.lon, st.elev, tz, plan, (d, n) =>
        onStep('Fetching what each model forecast here over the last ' + PAST_DAYS + ' days', d / n));
      onStep('Scoring each model day by day');
      const samples = buildSamples(byLead, obs);
      const leads = {};
      for (const L of FETCH_LEADS) leads[L] = leadStats(samples[L]);
      const latest = rows.filter(r => r.t != null).pop() || null;
      return {
        station: { id: st.id, name: st.name, country: st.country, km: st.km, lat: st.lat, lon: st.lon },
        days: nObs, tz, leads, evaluation: evaluate(samples), latest, at: Date.now(),
        samples: packSamples(samples), // kept so a chosen subset of models can be rescored without downloading again
      };
    }
    return { station: null, reason: 'Nearby airport stations have too few recent reports' };
  }

  // ---------- choosing models ----------
  // Compact form of the scored history: { obs: {dayNum: [tmax, tmin, wet]}, f: {lead: {id: [[dayNum, tmax, tmin, rain]]}} }.
  const r2 = v => v == null ? null : Math.round(v * 100) / 100;
  function packSamples(S) {
    const obs = {}, f = {};
    for (const L in S) {
      f[L] = {};
      for (const id in S[L]) f[L][id] = S[L][id].map(s => {
        if (!obs[s.n]) obs[s.n] = [r2(s.o.tmax), r2(s.o.tmin), s.o.wet ? 1 : 0];
        return [s.n, r2(s.f.tmax), r2(s.f.tmin), r2(s.f.rain)];
      });
    }
    return { obs, f };
  }
  function unpackSamples(P) {
    const S = {};
    for (const L in P.f) {
      S[L] = {};
      for (const id in P.f[L]) S[L][id] = P.f[L][id].map(([n, tmax, tmin, rain]) => {
        const o = P.obs[n];
        return { n, f: { tmax, tmin, rain, wind: null }, o: { tmax: o[0], tmin: o[1], wet: !!o[2], wind: null } };
      });
    }
    return S;
  }
  // The forecast with only the chosen models.
  function selectModels(fc, ids) {
    const keep = new Set(ids);
    return Object.assign({}, fc, { models: Object.fromEntries(Object.entries(fc.models).filter(([id]) => keep.has(id))) });
  }
  // The track record rescored as if only the chosen models existed: weights, corrections and the fair test.
  function restrict(ver, ids) {
    if (!ver || !ver.station || !ver.samples) return ver;
    const S = unpackSamples(ver.samples), keep = new Set(ids);
    for (const L in S) for (const id of Object.keys(S[L])) if (!keep.has(id)) delete S[L][id];
    const leads = {};
    for (const L of FETCH_LEADS) leads[L] = leadStats(S[L] || {});
    return Object.assign({}, ver, { leads, evaluation: evaluate(S), restricted: true });
  }

  // Scores for a lead time; days without their own scores borrow the next longer lead's.
  function statsFor(ver, L) {
    if (!ver || !ver.leads) return null;
    L = Math.min(Math.max(L, 1), 7);
    for (let k = L; k <= 7; k++) if (ver.leads[k]) return ver.leads[k];
    for (let k = L; k >= 1; k--) if (ver.leads[k]) return ver.leads[k];
    return null;
  }

  // Latest few hours of reports, for "right now".
  async function latestObs(stationId, tz) {
    const rows = await fetchObs(stationId, tz, 1);
    return rows.filter(r => r.t != null).pop() || null;
  }

  // ---------- build the blended forecast for display ----------
  // days: one blend per day, each with its 24 blended hours; hourly: the next 48 hours from now.
  function consensus(fc, ver) {
    const { date: today, hour: now } = localNow(fc.offset);
    const hours = hourlyBlend(fc, ver, today);
    const days = [];
    fc.dates.forEach(d => {
      if (d < today) return;
      const L = Math.max(dayNum(d) - dayNum(today), 0);
      const ins = IDS.filter(id => fc.models[id] && fc.models[id].daily[d]).map(id => ({ id, f: fc.models[id].daily[d], code: fc.models[id].codes[d] }));
      if (ins.length < 2) return;
      const ls = statsFor(ver, L);
      const b = blendDay(ins, ls);
      b.date = d; b.lead = L; b.inputs = ins;
      b.condition = conditionFor(ins, b);
      b.confidence = confidence(b);
      b.hours = hours.filter(h => h.time.slice(0, 10) === d);
      // the day's wind: where it mostly comes from (stronger hours count more) and its strongest gust
      b.dir = meanDir(b.hours.map(h => ({ dir: h.dir, w: h.wind || 0 })));
      const gs = b.hours.map(h => h.gust).filter(v => v != null), ws = b.hours.map(h => h.wind).filter(v => v != null);
      b.gust = gs.length ? Math.max(...gs) : null;
      b.windMax = ws.length ? Math.max(...ws) : b.wind ? b.wind.mean : null; // strongest blended hour, as the charts show it
      days.push(b);
    });
    const start = Math.max(hours.findIndex(h => h.time === now), 0);
    return { days, hourly: hours.slice(start, start + 48) };
  }
  // Average of compass directions (degrees the wind comes from), weighted; null if there are none.
  function meanDir(xs) {
    let s = 0, c = 0;
    for (const x of xs) if (x.dir != null && x.w) { s += x.w * Math.sin(x.dir * Math.PI / 180); c += x.w * Math.cos(x.dir * Math.PI / 180); }
    if (!s && !c) return null;
    return (Math.atan2(s, c) * 180 / Math.PI + 360) % 360;
  }

  // Weather picture: wettest likely type if rain is likely, otherwise the sky most models show.
  const CAT = c => c == null ? null : c >= 95 ? 'thunder' : (c >= 71 && c <= 77) || c === 85 || c === 86 ? 'snow' :
    c >= 80 ? 'showers' : c >= 61 ? 'rain' : c >= 51 ? 'drizzle' : c >= 45 ? 'fog' : c === 3 ? 'cloudy' : c >= 1 ? 'partly' : 'clear';
  const WETCATS = ['thunder', 'snow', 'showers', 'rain', 'drizzle'];
  function conditionFor(ins, b) {
    const chance = b.chance ? b.chance.mean : 0, amount = b.amount ? b.amount.mean : 0;
    const w = (b.chance && b.chance.w) || {};
    const vote = {};
    for (const m of ins) {
      const c = CAT(m.code);
      if (c) vote[c] = (vote[c] || 0) + (w[m.id] != null ? w[m.id] : 1 / ins.length);
    }
    const share = (...cs) => cs.reduce((a, c) => a + (vote[c] || 0), 0);
    if (chance >= 0.5) {
      if (share('snow') > share('rain', 'drizzle', 'showers') || (b.tmax && b.tmax.mean < 1)) return 'snow';
      if (share('thunder') >= 0.3) return 'thunder';
      if (amount < 1) return 'drizzle';
      return share('showers') > share('rain', 'drizzle') ? 'showers' : 'rain';
    }
    if (chance >= 0.3) return 'partly-showers';
    // dry: the sky most of the weight points to (a wet code still means cloud)
    const sky = { clear: share('clear'), partly: share('partly'), fog: share('fog'), cloudy: share('cloudy', ...WETCATS) };
    return Object.entries(sky).sort((x, y) => y[1] - x[1])[0][0];
  }
  function confidence(b) {
    const sd = Math.max(b.tmax ? b.tmax.sd : 0, b.tmin ? b.tmin.sd : 0);
    const rainSplit = b.chance ? 1 - Math.abs(b.chance.mean - 0.5) * 2 : 0; // 1 = models split 50/50
    const score = sd / 2.2 + rainSplit * 0.6;
    return score < 0.6 ? 'High' : score < 1.1 ? 'Medium' : 'Low';
  }

  // Every hour from the start of today to the end of the forecast, blended like the days.
  function hourlyBlend(fc, ver, today) {
    const out = [];
    for (let i = 0; i < fc.times.length; i++) {
      const ts = fc.times[i], d = ts.slice(0, 10);
      if (d < today) continue;
      const L = Math.max(dayNum(d) - dayNum(today), 0);
      const ls = statsFor(ver, L);
      const xs = [], ps = [], ws = [], gs = [], dirs = [], sky = [];
      for (const id of IDS) {
        const m = fc.models[id];
        if (!m || !m.daily[d]) continue; // skipped as a duplicate on this day, or incomplete
        const t = m.hourly.t[i], p = m.hourly.p ? m.hourly.p[i] : null;
        const s = ls && ls.stats[id];
        const bias = s && s.tmax && s.tmin ? (s.tmax.bias + s.tmin.bias) / 2 : 0;
        const w = ls ? ((ls.weights.tmax[id] || 0) + (ls.weights.tmin[id] || 0)) / 2 || null : null;
        if (t != null) xs.push({ id, v: t - bias, w });
        if (p != null) ps.push({ id, v: p, w: ls ? ls.weights.rain[id] : null });
        const wv = m.hourly.w ? m.hourly.w[i] : null, gv = m.hourly.gust ? m.hourly.gust[i] : null, dv = m.hourly.dir ? m.hourly.dir[i] : null;
        if (wv != null) ws.push({ id, v: wv, w });
        if (gv != null) gs.push({ id, v: gv, w });
        if (dv != null) dirs.push({ dir: dv, w });
        sky.push({ cat: CAT(m.hourly.code ? m.hourly.code[i] : null), cloud: m.hourly.cloud ? m.hourly.cloud[i] : null, w });
      }
      if (xs.length < 2) continue;
      const t = combine(xs), p = combine(ps.map(x => ({ id: x.id, v: x.v, w: x.w }))),
        pw = combine(ps.map(x => ({ id: x.id, v: x.v >= 0.1 ? 1 : 0, w: x.w }))), wind = combine(ws), gust = combine(gs);
      // sky votes and wind direction, weighted like the temperatures (models with no weight get the average)
      const known = sky.filter(x => x.w != null), avgW = known.length ? sum(known.map(x => x.w)) / known.length : 1;
      const dir = meanDir(dirs.map(x => ({ dir: x.dir, w: x.w != null ? x.w : avgW })));
      const votes = {}; let cl = 0, cw = 0;
      for (const x of sky) {
        const w = x.w != null ? x.w : avgW;
        if (x.cat) votes[x.cat] = (votes[x.cat] || 0) + w;
        if (x.cloud != null) { cl += w * x.cloud; cw += w; }
      }
      const chance = pw ? pw.mean : 0, rain = p ? p.mean : 0, cloud = cw ? cl / cw : null;
      out.push({
        time: ts, t: t.mean, lo: t.lo, hi: t.hi, rain, chance, cloud,
        wind: wind ? wind.mean : null, gust: gust ? Math.max(gust.mean, wind ? wind.mean : 0) : null, dir,
        cond: hourCondition(votes, chance, rain, cloud, t.mean),
      });
    }
    return out;
  }

  // One hour's weather picture: rain type if most of the weight expects rain, otherwise the cloud cover.
  function hourCondition(votes, chance, mm, cloud, t) {
    const tot = Object.values(votes).reduce((a, b) => a + b, 0) || 1;
    const share = (...cs) => cs.reduce((a, c) => a + (votes[c] || 0), 0) / tot;
    if (chance >= 0.5) {
      if (share('snow') > share('rain', 'drizzle', 'showers') || t < 0.5) return 'snow';
      if (share('thunder') >= 0.3) return 'thunder';
      if (mm < 0.25) return 'drizzle';
      return share('showers') > share('rain', 'drizzle') ? 'showers' : 'rain';
    }
    if (chance >= 0.3) return 'partly-showers';
    if (share('fog') >= 0.4) return 'fog';
    if (cloud == null) {
      const s = { clear: share('clear'), partly: share('partly'), cloudy: share('cloudy', ...WETCATS) };
      return Object.entries(s).sort((x, y) => y[1] - x[1])[0][0];
    }
    return cloud < 25 ? 'clear' : cloud < 70 ? 'partly' : 'cloudy';
  }

  const api = {
    MODELS, LEADS, FETCH_LEADS, PAST_DAYS, MAX_STATION_KM, WET_MM, statsFor,
    searchPlaces, nearestStations, fetchForecast, verify, latestObs, consensus, localNow, selectModels, restrict,
    // exposed for tests
    _: { daily, dailyObs, isPrecip, leadStats, weightsFor, blendDay, combine, evaluate, buildSamples, dedupe, CAT, round, dayNum, ymd, fetchObs, fetchHindcast, hindcastPlan, rainProb, hourCondition, packSamples, unpackSamples },
  };
  root.Consensus = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
