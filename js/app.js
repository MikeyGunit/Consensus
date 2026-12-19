{
  const C = window.Consensus, Sky = window.Sky;
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem('consensus.' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('consensus.' + k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } },
    del(k) { try { localStorage.removeItem('consensus.' + k); } catch (e) { /* ignore */ } },
  };
  const VER_TTL = 12 * 3600e3;
  const VER_V = 4; // bump when saved track records go stale (4: adds the history needed to rescore chosen models)
  const MODEL = Object.fromEntries(C.MODELS.map(m => [m.id, m]));

  // ---------- state ----------
  const defaultUnits = () => {
    const l = (navigator.language || '').toLowerCase();
    return { t: l === 'en-us' ? 'F' : 'C', w: /^en-(us|gb)/.test(l) ? 'mph' : 'kmh' };
  };
  let units = store.get('units', defaultUnits());
  let place = store.get('place', { name: 'London', region: 'England, United Kingdom', lat: 51.5085, lon: -0.1257, sample: true });
  let places = store.get('places', []);
  let off = store.get('off', []); // models the user has turned off
  let fc = null, ver = null, view = null, cs = null, openDay = null, loadId = 0, verifying = null;

  // ---------- formatting ----------
  const conv = c => units.t === 'F' ? c * 9 / 5 + 32 : c;
  const T = c => c == null || !Number.isFinite(c) ? '–' : String(Math.round(conv(c))).replace('-', '−') + '°';
  const dT = d => (units.t === 'F' ? d * 9 / 5 : d).toFixed(1) + '°';
  const W = k => k == null ? '–' : Math.round(units.w === 'mph' ? k / 1.609 : k) + (units.w === 'mph' ? ' mph' : ' km/h');
  const R = mm => mm == null ? '–' : units.t === 'F' ? (mm / 25.4).toFixed(2) + ' in' : (mm < 9.95 ? mm.toFixed(1) : Math.round(mm)) + ' mm';
  const P = p => Math.round(p * 100) + '%';
  const utc = d => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)));
  const fmt = (d, o) => utc(d).toLocaleDateString(undefined, Object.assign({ timeZone: 'UTC' }, o));
  const dayName = (d, i) => i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : fmt(d, { weekday: 'long' });
  const hourLabel = ts => new Date(Date.UTC(2000, 0, 1, +ts.slice(11, 13), +ts.slice(14, 16))).toLocaleTimeString([], { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
  const COND = {
    clear: 'Clear', partly: 'Partly cloudy', cloudy: 'Cloudy', fog: 'Fog', drizzle: 'Drizzle', rain: 'Rain',
    showers: 'Showers', 'partly-showers': 'Chance of showers', snow: 'Snow', thunder: 'Thunderstorms',
    'clear-night': 'Clear', 'partly-night': 'Partly cloudy', 'showers-night': 'Showers', 'partly-showers-night': 'Chance of showers',
  };
  const NIGHT = { clear: 'clear-night', partly: 'partly-night', showers: 'showers-night', 'partly-showers': 'partly-showers-night' };
  const CONF = { High: 'Models agree', Medium: 'Some disagreement', Low: 'Models split' };

  // Local clock and sun at the place.
  const utcMs = ts => Date.parse(ts + ':00Z') - fc.offset * 1000;
  const hhmm = ms => { const d = new Date(ms + fc.offset * 1000); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
  const isNight = ms => Sky.sunAlt(fc.lat, fc.lon, ms) < -0.833;
  const nightly = (cond, ms) => (isNight(ms) && NIGHT[cond]) || cond;

  // Temperature colour: cold blue → teal → yellow → hot red.
  const STOPS = [[-10, [96, 120, 255]], [6, [79, 193, 198]], [18, [255, 216, 77]], [32, [255, 106, 77]]];
  function tempColor(c) {
    if (c <= STOPS[0][0]) return 'rgb(' + STOPS[0][1] + ')';
    for (let i = 1; i < STOPS.length; i++) {
      const [t1, a] = STOPS[i - 1], [t2, b] = STOPS[i];
      if (c <= t2) { const k = (c - t1) / (t2 - t1); return 'rgb(' + a.map((v, j) => Math.round(v + (b[j] - v) * k)) + ')'; }
    }
    return 'rgb(' + STOPS[STOPS.length - 1][1] + ')';
  }

  // ---------- weather pictures (paint is shared from the <defs> in index.html) ----------
  const CLOUD_D = 'M14 46h36a10 10 0 0 0 1-20 14 14 0 0 0-27-3 11 11 0 0 0-10 23z';
  const cloud = (tf, dark) => `<g transform="${tf}"><g class="floaty"><path d="${CLOUD_D}" fill="#06102e" opacity=".22" transform="translate(1.5 3.5)"/><path d="${CLOUD_D}" fill="url(#${dark ? 'gCloudDark' : 'gCloud'})"/></g></g>`;
  const sun = (cx, cy, r) => {
    const rays = Array.from({ length: 8 }, (_, i) => {
      const a = i * Math.PI / 4, r1 = r + 4.5, r2 = r + 9.5;
      return `<line x1="${(cx + Math.cos(a) * r1).toFixed(1)}" y1="${(cy + Math.sin(a) * r1).toFixed(1)}" x2="${(cx + Math.cos(a) * r2).toFixed(1)}" y2="${(cy + Math.sin(a) * r2).toFixed(1)}"/>`;
    }).join('');
    return `<circle cx="${cx}" cy="${cy}" r="${r + 7}" fill="#ffd84d" opacity=".16"/><g class="rays" stroke="#ffd84d" stroke-width="3.2" stroke-linecap="round">${rays}</g><circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#gSun)"/>`;
  };
  const moon = (cx, cy, r) => `<circle cx="${cx}" cy="${cy}" r="${r + 6}" fill="#efe8c8" opacity=".1"/><circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#gMoon)" mask="url(#mCrescent)"/>`;
  const spark = (x, y, s) => `<path class="twinkle" fill="#fffbe6" d="M${x} ${y - s}L${x + s * .28} ${y - s * .28}L${x + s} ${y}L${x + s * .28} ${y + s * .28}L${x} ${y + s}L${x - s * .28} ${y + s * .28}L${x - s} ${y}L${x - s * .28} ${y - s * .28}z"/>`;
  const drops = (xs, len) => `<g class="drops" stroke="#7fd6ff" stroke-width="3.2" stroke-linecap="round">${xs.map(x => `<line x1="${x}" y1="51" x2="${x - len * .35}" y2="${51 + len}"/>`).join('')}</g>`;
  const flakes = xs => `<g class="flakes" fill="#fff">${xs.map((x, i) => `<circle cx="${x}" cy="${i % 2 ? 58 : 53}" r="2.8"/>`).join('')}</g>`;
  const ICONS = {
    clear: () => sun(32, 33, 13),
    'clear-night': () => moon(30, 34, 17) + spark(50, 14, 4.5) + spark(55, 34, 2.8),
    partly: () => sun(24, 22, 10) + cloud('translate(6 12) scale(.86)'),
    'partly-night': () => moon(24, 22, 12) + spark(50, 9, 3.4) + cloud('translate(6 12) scale(.86)'),
    cloudy: () => cloud('translate(12 -4) scale(.78)', true) + cloud('translate(-2 8) scale(.92)'),
    fog: () => cloud('translate(4 -6) scale(.86)') + '<g stroke="#e3e9f7" stroke-width="3.6" stroke-linecap="round" opacity=".9"><line x1="10" y1="47" x2="50" y2="47"/><line x1="16" y1="56" x2="56" y2="56"/></g>',
    drizzle: () => cloud('translate(0 -4)') + drops([24, 36, 48], 4),
    rain: () => cloud('translate(0 -5)', true) + drops([20, 31, 42, 53], 9),
    showers: () => sun(20, 16, 9) + cloud('translate(4 -2) scale(.92)') + drops([26, 38, 50], 8),
    'showers-night': () => moon(20, 17, 11) + cloud('translate(4 -2) scale(.92)') + drops([26, 38, 50], 8),
    'partly-showers': () => sun(22, 18, 10) + cloud('translate(4 2) scale(.88)') + drops([30, 44], 5),
    'partly-showers-night': () => moon(22, 18, 11) + cloud('translate(4 2) scale(.88)') + drops([30, 44], 5),
    snow: () => cloud('translate(0 -5)') + flakes([20, 31, 42, 53]),
    thunder: () => cloud('translate(0 -6)', true) + '<path class="bolt" d="M34 38l-9 14h7l-4 11 13-16h-7l4-9z" fill="url(#gBolt)"/>',
  };
  const paint = cat => (ICONS[cat] || ICONS.cloudy)();
  const icon = (cat, cls = '') => `<svg class="${cls}" viewBox="0 0 64 66" role="img" aria-label="${esc(COND[cat] || cat)}">${paint(cat)}</svg>`;
  const GLYPH = {
    drop: '<path d="M12 3.5s-6 6.8-6 10.8a6 6 0 0 0 12 0c0-4-6-10.8-6-10.8z"/>',
    gauge: '<path d="M6 4h12M7 4v14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2V4M7 12h10"/>',
    wind: '<path d="M3 8h10a3 3 0 1 0-3-3M3 12h15a3 3 0 1 1-3 3M3 16h7"/>',
    agree: '<circle cx="9" cy="12" r="5.5"/><circle cx="15" cy="12" r="5.5"/>',
    sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  };
  const glyph = k => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${GLYPH[k]}</svg>`;
  const DROP = '<svg viewBox="0 0 10 13" aria-hidden="true"><path d="M5 .5S.8 5.4.8 8.3a4.2 4.2 0 0 0 8.4 0C9.2 5.4 5 .5 5 .5z" fill="currentColor"/></svg>';

  const wbar = (w, maxW) => `<span class="wbar"><span class="trk"><i style="width:${Math.round(w / (maxW || 1) * 100)}%"></i></span><span>${P(w)}</span></span>`;

  // ---------- loading ----------
  const verKey = p => 'ver:' + p.lat.toFixed(2) + ',' + p.lon.toFixed(2);

  async function load(p) {
    const id = ++loadId;
    place = p; store.set('place', p);
    openDay = null; ver = null; view = null; cs = null; fc = null;
    renderPlace(); renderPlaces(); unhoverBox($('#chart')); $('#chart').scrollLeft = 0;
    $('#banner').innerHTML = '';
    $('#today').innerHTML = ''; $('#facts').innerHTML = ''; $('#now').textContent = ''; $('#days').innerHTML = ''; $('#chart svg').innerHTML = '';
    setStatus('Fetching the latest forecast from 12 models…', 0.1);
    try {
      fc = await C.fetchForecast(p.lat, p.lon);
    } catch (e) {
      if (id !== loadId) return;
      setStatus('');
      showError('Couldn’t load the forecast: ' + e.message, () => load(place));
      return;
    }
    if (id !== loadId) return;
    const cached = store.get(verKey(p));
    if (cached && Date.now() - cached.at < VER_TTL && cached.v === VER_V) ver = cached;
    update();
    $('#updated').textContent = 'Forecast loaded ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' (your time).';
    if (ver) { refreshNow(id); return; }
    runVerify(id);
  }

  async function runVerify(id) {
    verifying = { step: 'Checking each model’s track record here…', frac: 0 };
    renderTrack(); setStatus(verifying.step, 0.02);
    try {
      const v = await C.verify(place.lat, place.lon, fc, (step, frac) => {
        if (id !== loadId) return;
        verifying = { step, frac: frac == null ? verifying.frac : frac };
        setStatus(step, verifying.frac);
        renderTrack();
      });
      if (id !== loadId) return;
      verifying = null;
      v.v = VER_V;
      ver = v;
      if (v.station) saveVer(v);
      update();
    } catch (e) {
      if (id !== loadId) return;
      verifying = null;
      ver = { station: null, reason: 'Couldn’t check the track record: ' + e.message, failed: true };
      update();
    }
  }
  function saveVer(v) {
    store.set(verKey(place), v);
    // keep at most 8 places' track records
    try {
      const keys = Object.keys(localStorage).filter(k => k.startsWith('consensus.ver:'));
      if (keys.length > 8) keys.map(k => [k, (JSON.parse(localStorage.getItem(k)) || {}).at || 0]).sort((a, b) => a[1] - b[1])
        .slice(0, keys.length - 8).forEach(([k]) => localStorage.removeItem(k));
    } catch (e) { /* ignore */ }
  }
  async function refreshNow(id) {
    if (!ver || !ver.station || Date.now() - ver.at < 20 * 60e3) return;
    try {
      const l = await C.latestObs(ver.station.id, fc.tz);
      if (id === loadId && l) { ver.latest = l; renderNow(); }
    } catch (e) { /* keep the older reading */ }
  }

  // ---------- which models ----------
  // Models with their own numbers here (regional models outside their area copy ECMWF and are left out).
  const distinct = () => fc ? C.MODELS.map(m => m.id).filter(id => fc.models[id] && Object.keys(fc.models[id].daily).length) : [];
  const activeIds = () => fc ? Object.keys(fc.models).filter(id => !off.includes(id)) : [];
  let restrictMemo = { k: '', v: null };
  function viewOf(v) {
    if (!v || !v.station || !distinct().some(id => off.includes(id))) return v;
    const k = v.at + '|' + activeIds().join(',');
    if (restrictMemo.k !== k) restrictMemo = { k, v: C.restrict(v, activeIds()) };
    return restrictMemo.v;
  }

  function update() {
    view = viewOf(ver);
    cs = C.consensus(C.selectModels(fc, activeIds()), view && view.station ? view : null);
    renderPlace(); renderHero(); drawChart(); renderDays(); renderTrack(); renderPills(); applySky();
    if (ver && ver.station) setStatus('Weighted by ' + ver.days + ' days of track record at ' + ver.station.name + '.');
    else if (ver) setStatus('Models blended equally: no track record here yet.');
  }
  function applySky() {
    if (!Sky || !fc || !cs) return;
    const h = cs.hourly[0], d = cs.days[0];
    Sky.set(Sky.phaseAt(fc.lat, fc.lon, Date.now()), h ? h.cond : d ? d.condition : 'cloudy', h ? h.rain : 0);
  }

  // ---------- rendering ----------
  function setStatus(text, frac) {
    $('#status').innerHTML = text ? esc(text) + (frac != null ? `<span class="meter" aria-hidden="true"><i style="width:${Math.round(frac * 100)}%"></i></span>` : '') : '';
  }
  function showError(msg, retry) {
    $('#banner').innerHTML = `<span>${esc(msg)}</span><button type="button" id="retry">Try again</button>`;
    $('#retry').onclick = retry;
  }
  function renderPlace() {
    $('#pname').textContent = place.name;
    $('#pin').classList.toggle('on', !!place.here);
    const bits = [place.region];
    if (fc) {
      const n = new Date(Date.now() + fc.offset * 1000);
      bits.push(n.toLocaleDateString(undefined, { timeZone: 'UTC', weekday: 'long' }) + ' ' + n.toLocaleTimeString([], { timeZone: 'UTC', hour: '2-digit', minute: '2-digit' }));
    }
    $('#psub').innerHTML = esc(bits.filter(Boolean).join(' · ')) + (place.sample ? '<br><span class="sample">Sample place: search above or use your location</span>' : '');
    const saved = places.some(q => same(q, place));
    $('#save').setAttribute('aria-pressed', saved);
    $('#save').setAttribute('aria-label', saved ? 'Remove from saved places' : 'Save this place');
  }
  const same = (a, b) => Math.abs(a.lat - b.lat) < 0.01 && Math.abs(a.lon - b.lon) < 0.01;
  function renderPlaces() {
    $('#places').innerHTML = places.map((q, i) =>
      `<span class="chip${same(q, place) ? ' on' : ''}"><button type="button" data-go="${i}">${esc(q.name)}</button><button type="button" class="x" data-rm="${i}" aria-label="Remove ${esc(q.name)}">×</button></span>`).join('');
  }
  function renderPills() {
    const ds = distinct(), on = ds.filter(id => !off.includes(id)).length;
    document.querySelectorAll('[data-models]').forEach(b => {
      const long = !b.closest('.cardhead');
      b.innerHTML = glyph('sliders') + esc(long ? (on === ds.length ? `Blending all ${ds.length} models` : `Blending ${on} of ${ds.length} models`) : on === ds.length ? 'Choose models' : `${on} of ${ds.length} models`);
    });
  }

  function renderHero() {
    const d = cs.days[0], h = cs.hourly[0];
    if (!d) { $('#today').innerHTML = '<p class="mute">No forecast available for today.</p>'; $('#facts').innerHTML = ''; return; }
    const cond = h ? nightly(h.cond, Date.now()) : d.condition;
    $('#today').innerHTML = `<div class="main"><div class="icon">${icon(cond, 'anim')}</div><div class="big">${h ? T(h.t) : T(d.tmax.mean)}</div></div>
      <div class="cond">${esc(COND[cond] || '')}</div>
      <div class="hl">High <b>${T(d.tmax.mean)}</b> · Low <b>${T(d.tmin.mean)}</b></div>`;
    const rainN = d.inputs.filter(m => m.f.rain >= C.WET_MM).length;
    const lower = s => s.charAt(0).toLowerCase() + s.slice(1);
    $('#facts').innerHTML = [
      ['drop', P(d.chance ? d.chance.mean : 0), `Chance of rain today · ${rainN} of ${d.inputs.length} models`],
      ['gauge', R(d.amount ? d.amount.mean : 0), 'Expected rain today'],
      h && h.wind != null ? ['wind', `<span class="wnow" style="color:${windTone(h.wind)}">${arrowSvg(h.dir)}${W(h.wind)}</span>`,
        `Wind now${h.dir != null ? ' from the ' + compass(h.dir) : ''}${d.gust != null ? ' · gusts to ' + W(d.gust) + ' today' : ''}`]
        : ['wind', W(d.windMax), 'Strongest wind today'],
      ['agree', esc(d.confidence), 'Confidence: ' + lower(CONF[d.confidence])],
    ].map(([g, b, s]) => `<div class="fact">${glyph(g)}<div><b>${b}</b><span>${esc(s)}</span></div></div>`).join('');
    renderNow();
  }
  function renderNow() {
    const l = ver && ver.latest;
    if (!l || !ver.station || !fc) { $('#now').textContent = ''; return; }
    const ageMin = (Date.now() + fc.offset * 1000 - Date.parse(l.time.replace(' ', 'T') + ':00Z')) / 60e3;
    const when = l.time.slice(11, 16) + (ageMin > 18 * 60 ? ' on ' + fmt(l.time.slice(0, 10), { day: 'numeric', month: 'short' }) : '');
    $('#now').innerHTML = `Measured at ${esc(ver.station.name)}: <b>${T(l.t)}</b>${l.wind != null ? ', wind ' + W(l.wind) : ''} <span>(${esc(when)} local time)</span>`;
  }

  // ----- hourly charts: the next 48 hours, and any day's 24 hours -----
  // Times, weather pictures, temperatures written on the line, the models' range, rain chance, wind,
  // night shading and sunrise/sunset. Wind arrows point the way the wind blows; their colour warms as it strengthens.
  const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const compass = deg => deg == null ? '' : COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
  const wUnit = () => units.w === 'mph' ? 'mph' : 'km/h';
  const Wn = k => String(Math.round(units.w === 'mph' ? k / 1.609 : k));
  // km/h thresholds: white below about 15 mph, then yellow, orange from 25 mph, red at gale force (39 mph)
  const windTone = k => k == null || k < 24 ? '#ffffff' : k < 40 ? '#ffe27a' : k < 62 ? '#ffae5c' : '#ff6a4d';
  const ARROW_D = 'M0 -7L5 5 0 2.4-5 5Z';
  const arrowSvg = (deg, cls = 'warr') => deg == null ? '' : `<svg class="${cls}" viewBox="-7 -7 14 14" aria-hidden="true" style="transform:rotate(${Math.round(deg + 180)}deg)"><path d="${ARROW_D}" fill="currentColor"/></svg>`;
  function renderLegends() {
    document.querySelectorAll('[data-legend]').forEach(el => {
      el.innerHTML = '<span><i class="sw-line"></i>Blended temperature</span><span><i class="sw-band"></i>Range across models</span>' +
        `<span><i class="sw-rain"></i>Chance of rain</span><span>${arrowSvg(225, 'sw-wind')}Wind, ${wUnit()}</span><span><i class="sw-night"></i>Night</span>`;
    });
  }
  function smooth(pts) {
    const f = v => v.toFixed(1);
    let d = `M${f(pts[0][0])},${f(pts[0][1])}`;
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 2] || pts[i - 1], p1 = pts[i - 1], p2 = pts[i], p3 = pts[i + 1] || p2;
      d += `C${f(p1[0] + (p2[0] - p0[0]) / 6)},${f(p1[1] + (p2[1] - p0[1]) / 6)} ${f(p2[0] - (p3[0] - p1[0]) / 6)},${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])},${f(p2[1])}`;
    }
    return d;
  }
  // box: a .chart element holding .chart-in > svg + .tip. opts.day: a whole day (labels on the clock hours, "now" marked).
  function renderChart(box, Hs, opts = {}) {
    const svg = box.querySelector('svg');
    if (!Hs || Hs.length < 2 || !fc) { svg.innerHTML = ''; box._geo = null; return; }
    wireChart(box);
    const n = Hs.length, cw = box.clientWidth || 600, padL = cw < 520 ? 14 : 22;
    const pxh = Math.max(cw >= 700 ? 18 : 22, (cw - padL * 2) / n), Wd = Math.round(padL * 2 + pxh * n);
    const every = pxh >= 34 ? 2 : 3; // hours between labels
    const marked = opts.day ? i => +Hs[i].time.slice(11, 13) % every === 0 : i => i % every === 0;
    const firstMarked = Hs.findIndex((_, i) => marked(i));
    const X = i => padL + (i + 0.5) * pxh;
    const yTime = 16, yIcon = 26, iS = 28, pTop = 88, pBot = 194, ySun = 216, rTop = 228, rBot = 260, yPct = 277, yWind = 302, Ht = 314;
    const vals = Hs.flatMap(x => [x.lo, x.hi, x.t]);
    let lo = Math.min(...vals), hi = Math.max(...vals);
    const pad = Math.max(0.5, (hi - lo) * 0.05); lo -= pad; hi += pad;
    const Y = c => pTop + (hi - c) / (hi - lo) * (pBot - pTop);
    const f1 = v => v.toFixed(1), k = opts.day ? 'd' : 'm';
    const o = [];
    const stops = Array.from({ length: 7 }, (_, j) => `<stop offset="${(j / 6).toFixed(3)}" stop-color="${tempColor(hi - j / 6 * (hi - lo))}"/>`).join('');
    o.push(`<defs><linearGradient id="tg${k}" gradientUnits="userSpaceOnUse" x1="0" y1="${pTop}" x2="0" y2="${pBot}">${stops}</linearGradient>` +
      `<filter id="tglow${k}" filterUnits="userSpaceOnUse" x="0" y="0" width="${Wd}" height="${Ht}"><feGaussianBlur stdDeviation="5"/></filter></defs>`);

    // night shading, with sunrise and sunset marked
    const ms = Hs.map(x => utcMs(x.time));
    const alt = ms.map(m => Sky.sunAlt(fc.lat, fc.lon, m) + 0.833);
    const ev = [];
    for (let i = 0; i < n - 1; i++) {
      if (alt[i] * alt[i + 1] < 0) { const f = alt[i] / (alt[i] - alt[i + 1]); ev.push({ x: X(i) + f * pxh, up: alt[i + 1] > alt[i], ms: ms[i] + f * 3600e3 }); }
    }
    const shade = (x1, x2) => o.push(`<rect x="${f1(x1)}" y="0" width="${f1(Math.max(0, x2 - x1))}" height="${rBot}" fill="rgba(2,6,24,.24)"/>`);
    let from = alt[0] < 0 ? 0 : null;
    for (const e of ev) { if (e.up) { if (from != null) shade(from, e.x); from = null; } else from = e.x; }
    if (from != null) shade(from, Wd);
    for (const e of ev) {
      o.push(`<line x1="${f1(e.x)}" x2="${f1(e.x)}" y1="${pTop - 10}" y2="${pBot + 4}" stroke="rgba(255,255,255,.3)" stroke-dasharray="2 4"/>`);
      o.push(`<text class="sl" x="${f1(Math.max(46, Math.min(Wd - 46, e.x)))}" y="${ySun}" text-anchor="middle">${e.up ? 'Sunrise' : 'Sunset'} ${hhmm(e.ms)}</text>`);
    }

    // midnight dividers and time labels
    const labels = [];
    Hs.forEach((x, i) => {
      if (i > 0 && x.time.slice(11, 13) === '00') {
        o.push(`<line x1="${f1(X(i))}" x2="${f1(X(i))}" y1="4" y2="${rBot}" stroke="rgba(255,255,255,.22)"/>`);
        labels.push({ x: X(i), t: fmt(x.time.slice(0, 10), { weekday: 'short' }), c: 'dl' });
      }
    });
    Hs.forEach((x, i) => {
      if (!marked(i) || (i > 0 && labels.some(l => Math.abs(l.x - X(i)) < 44))) return;
      const isNow = !opts.day && i === 0;
      labels.push({ x: X(i), t: isNow ? 'Now' : hourLabel(x.time), c: isNow ? 'tl now' : 'tl' });
    });
    for (const l of labels) o.push(`<text class="${l.c}" x="${f1(l.x)}" y="${yTime}" text-anchor="middle">${esc(l.t)}</text>`);
    if (opts.day) { // the current hour, when it's in this day
      const j = Hs.findIndex(h => h.time === C.localNow(fc.offset).hour);
      if (j >= 0) o.push(`<line x1="${f1(X(j))}" x2="${f1(X(j))}" y1="${pTop - 18}" y2="${rBot}" stroke="#fff" stroke-opacity=".6" stroke-dasharray="3 3"/><text class="tl now" x="${f1(X(j))}" y="${pTop - 24}" text-anchor="middle">Now</text>`);
    }

    // weather pictures
    Hs.forEach((x, i) => {
      if (!marked(i)) return;
      o.push(`<svg x="${f1(X(i) - iS / 2)}" y="${yIcon}" width="${iS}" height="${f1(iS * 66 / 64)}" viewBox="0 0 64 66">${paint(nightly(x.cond, ms[i] + 30 * 60e3))}</svg>`);
    });

    // models' range, then the blended line coloured by temperature, with values written on it
    const band = smooth(Hs.map((x, i) => [X(i), Y(x.hi)])) + 'L' + smooth(Hs.map((x, i) => [X(i), Y(x.lo)]).reverse()).slice(1) + 'Z';
    o.push(`<path d="${band}" fill="rgba(255,255,255,.13)"/>`);
    const line = smooth(Hs.map((x, i) => [X(i), Y(x.t)]));
    o.push(`<path d="${line}" fill="none" stroke="url(#tg${k})" stroke-width="8" opacity=".5" filter="url(#tglow${k})"/>`);
    o.push(`<path d="${line}" fill="none" stroke="url(#tg${k})" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`);
    Hs.forEach((x, i) => {
      if (!marked(i)) return;
      const y = Y(x.t);
      o.push(`<circle cx="${f1(X(i))}" cy="${f1(y)}" r="3.2" fill="#fff"/><text class="vl" x="${f1(X(i))}" y="${f1(y - 11)}" text-anchor="middle">${T(x.t)}</text>`);
    });

    // chance of rain: bar height is the chance, brighter bars mean more rain
    const bw = Math.max(3, pxh - 5);
    o.push(`<line x1="${padL}" x2="${Wd - padL}" y1="${rBot}" y2="${rBot}" stroke="rgba(255,255,255,.2)"/>`);
    Hs.forEach((x, i) => {
      const h = Math.max(0, x.chance) * (rBot - rTop);
      if (h >= 0.5) o.push(`<rect x="${f1(X(i) - bw / 2)}" y="${f1(rBot - h)}" width="${f1(bw)}" height="${f1(h)}" rx="${Math.min(3, bw / 2)}" fill="#7fd6ff" fill-opacity="${(0.4 + 0.6 * Math.min(1, x.rain / 1.5)).toFixed(2)}"/>`);
      if (marked(i) && x.chance >= 0.05) o.push(`<text class="pl" x="${f1(X(i))}" y="${yPct}" text-anchor="middle">${P(x.chance)}</text>`);
    });

    // wind: arrow (the way it blows) and speed, unit on the first one
    Hs.forEach((x, i) => {
      if (!marked(i) || x.wind == null) return;
      const col = windTone(x.wind);
      o.push((x.dir == null ? '' : `<path transform="translate(${f1(X(i) - 8)} ${yWind - 4.5}) rotate(${Math.round(x.dir + 180)})" d="${ARROW_D}" fill="${col}"/>`) +
        `<text class="wl" x="${f1(X(i))}" y="${yWind}" style="fill:${col}">${Wn(x.wind)}${i === firstMarked ? ' ' + wUnit() : ''}</text>`);
    });

    o.push(`<line class="hx" y1="4" y2="${yWind + 6}" stroke="rgba(255,255,255,.75)" stroke-width="1" visibility="hidden"/><circle class="hd" r="5.5" fill="#fff" stroke="rgba(6,10,30,.6)" stroke-width="2" visibility="hidden"/>`);
    svg.setAttribute('width', Wd); svg.setAttribute('height', Ht); svg.setAttribute('viewBox', `0 0 ${Wd} ${Ht}`);
    svg.innerHTML = o.join('');
    box.querySelector('.chart-in').style.width = Wd + 'px';
    box._geo = { X, Y, pxh, padL, Wd, H: Hs, ms };
    if (box._hi != null) hoverAt(box, box._hi);
  }
  function hoverAt(box, i, reveal) {
    const g = box._geo;
    if (!g) return;
    i = Math.max(0, Math.min(g.H.length - 1, i));
    box._hi = i;
    const x = g.H[i], px = g.X(i);
    const hx = box.querySelector('.hx'), hd = box.querySelector('.hd'), tip = box.querySelector('.tip');
    hx.setAttribute('x1', px); hx.setAttribute('x2', px); hx.setAttribute('visibility', 'visible');
    hd.setAttribute('cx', px); hd.setAttribute('cy', g.Y(x.t)); hd.setAttribute('visibility', 'visible');
    const cond = nightly(x.cond, g.ms[i] + 30 * 60e3);
    const wind = x.wind == null ? '' : `<br>Wind ${W(x.wind)}${x.dir != null ? ' from the ' + compass(x.dir) : ''}${x.gust != null ? `<br><span class="t">Gusts ${W(x.gust)}</span>` : ''}`;
    tip.innerHTML = `<span class="t">${esc(fmt(x.time.slice(0, 10), { weekday: 'short' }))} ${esc(hourLabel(x.time))}</span><b>${T(x.t)}</b>${esc(COND[cond] || '')}<br>` +
      `<span class="t">Models ${T(x.lo)} to ${T(x.hi)}</span><br>Rain ${P(x.chance)}${x.rain >= 0.05 ? ' · ' + R(x.rain) : ''}${wind}`;
    tip.style.display = 'block';
    const w = tip.offsetWidth, rightHalf = px - box.scrollLeft > box.clientWidth / 2;
    tip.style.left = Math.max(4, Math.min(g.Wd - w - 4, px + (rightHalf ? -w - 16 : 16))) + 'px';
    if (reveal && (px < box.scrollLeft + 40 || px > box.scrollLeft + box.clientWidth - 40)) box.scrollLeft = px - box.clientWidth / 2;
  }
  function unhoverBox(box) {
    if (!box) return;
    box._hi = null;
    const tip = box.querySelector('.tip');
    if (tip) tip.style.display = 'none';
    box.querySelectorAll('.hx, .hd').forEach(el => el.setAttribute('visibility', 'hidden'));
  }
  function wireChart(box) {
    if (box._wired) return;
    box._wired = true;
    const idxAt = e => Math.floor((e.clientX - box.querySelector('svg').getBoundingClientRect().left - box._geo.padL) / box._geo.pxh);
    box.addEventListener('pointermove', e => { if (box._geo && e.pointerType !== 'touch') hoverAt(box, idxAt(e)); });
    box.addEventListener('click', e => { if (box._geo) hoverAt(box, idxAt(e)); });
    box.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') unhoverBox(box); });
    box.addEventListener('blur', () => unhoverBox(box));
    box.addEventListener('keydown', e => {
      if (!box._geo) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); hoverAt(box, box._hi == null ? 0 : box._hi + 1, true); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); hoverAt(box, box._hi == null ? 0 : box._hi - 1, true); }
      if (e.key === 'Escape') unhoverBox(box);
    });
  }
  function drawChart() { renderChart($('#chart'), cs && cs.hourly); }
  function drawDayChart() {
    const el = document.querySelector('.daychart');
    if (!el || !cs) return;
    const d = cs.days.find(x => x.date === el.dataset.daychart);
    renderChart(el, d && d.hours, { day: true });
  }

  // ----- 10 days -----
  function renderDays() {
    const ds = cs.days;
    if (!ds.length) { $('#days').innerHTML = ''; return; }
    const all = ds.flatMap(d => [d.tmin.lo, d.tmax.hi]);
    const mn = Math.min(...all), mx = Math.max(...all);
    const pc = v => ((v - mn) / (mx - mn || 1) * 100).toFixed(1);
    const dots = c => { const k = c === 'High' ? 3 : c === 'Medium' ? 2 : 1; return [0, 1, 2].map(i => `<i class="${i < k ? 'f' : ''}"></i>`).join(''); };
    $('#days').innerHTML = ds.map((d, i) => {
      const ch = d.chance ? d.chance.mean : 0, open = openDay === d.date;
      return `<li class="day">
        <button class="dayrow" type="button" aria-expanded="${open}" data-day="${esc(d.date)}">
          <span class="dn"><b><span class="lg">${esc(dayName(d.date, i))}</span><span class="sh">${esc(i < 2 ? dayName(d.date, i) : fmt(d.date, { weekday: 'short' }))}</span></b><span>${esc(fmt(d.date, { day: 'numeric', month: 'short' }))}</span></span>
          ${icon(d.condition, 'ic')}
          <span class="wx"><span class="drop${ch < 0.2 ? ' dry' : ''}" title="Chance of rain">${ch >= 0.2 ? DROP : ''}${P(ch)}</span><span class="wnd" title="Strongest wind${d.dir != null ? ', from the ' + compass(d.dir) : ''}" style="color:${windTone(d.windMax)}">${arrowSvg(d.dir)}${d.windMax == null ? '–' : Wn(d.windMax)}<small>${wUnit()}</small></span></span>
          <span class="lo">${T(d.tmin.mean)}</span>
          <span class="range" aria-hidden="true">
            <span class="spread" style="left:${pc(d.tmin.lo)}%;width:${(pc(d.tmax.hi) - pc(d.tmin.lo)).toFixed(1)}%"></span>
            <span class="bar" style="left:${pc(d.tmin.mean)}%;width:${Math.max(2, pc(d.tmax.mean) - pc(d.tmin.mean)).toFixed(1)}%;background:linear-gradient(90deg,${tempColor(d.tmin.mean)},${tempColor(d.tmax.mean)})"></span>
          </span>
          <span class="hi">${T(d.tmax.mean)}</span>
          <span class="conf"><span class="dots" aria-hidden="true">${dots(d.confidence)}</span>${esc(d.confidence)}</span>
        </button>
        ${open ? detail(d) : ''}
      </li>`;
    }).join('');
    drawDayChart();
    renderLegends();
  }
  function detail(d) {
    const ins = d.inputs.slice().sort((a, b) => (d.weights[b.id] || 0) - (d.weights[a.id] || 0));
    const maxW = Math.max(...ins.map(m => d.weights[m.id] || 0)) || 1;
    const wet = ins.filter(m => m.f.rain >= C.WET_MM).length;
    const highs = ins.map(m => m.f.tmax);
    const windSay = d.windMax == null ? '' : ` Wind up to ${W(d.windMax)}${d.dir != null ? ', mostly from the ' + compass(d.dir) : ''}${d.gust != null ? `, with gusts to ${W(d.gust)}` : ''}.`;
    const note = [
      `${ins.length} models forecast this day. Their highs run from ${T(Math.min(...highs))} to ${T(Math.max(...highs))}, and ${wet} of ${ins.length} expect rain.${windSay}`,
      ver && ver.station ? (d.lead > 7 ? 'Beyond 7 days, the weights reuse the 7-day track record.' : 'The blend first corrects each model’s usual lean here, then weights it by its track record.') : 'No track record yet, so every model counts equally.',
    ].join(' ');
    const chart = d.hours && d.hours.length > 1 ? `<div class="dhead"><h3 class="h4">${esc(dayName(d.date, d.lead))}, hour by hour</h3><div class="legend" data-legend></div></div>
      <div class="chart daychart" data-daychart="${esc(d.date)}" tabindex="0" aria-label="Hour-by-hour chart for ${esc(fmt(d.date, { weekday: 'long', day: 'numeric', month: 'long' }))}. Use the left and right arrow keys to read each hour.">
        <div class="chart-in"><svg role="img" aria-label="Hourly temperature, weather, chance of rain and wind"></svg><div class="tip"></div></div>
      </div>` : '';
    return `<div class="detail">${chart}<p class="small mute">${esc(note)}</p><div class="scroll"><table>
      <thead><tr><th>Model</th><th class="n">High</th><th class="n">Low</th><th class="n">Rain</th><th class="n hide-s">Wind</th><th>Say</th></tr></thead>
      <tbody><tr class="blend"><td>Blend<small>${esc(CONF[d.confidence])}</small></td><td class="n">${T(d.tmax.mean)}</td><td class="n">${T(d.tmin.mean)}</td><td class="n">${P(d.chance ? d.chance.mean : 0)}<small>${R(d.amount ? d.amount.mean : 0)}</small></td><td class="n hide-s">${W(d.windMax)}${d.gust != null ? `<small>gusts ${W(d.gust)}</small>` : ''}</td><td></td></tr>
      ${ins.map(m => {
        const M = MODEL[m.id];
        return `<tr><td>${esc(M.name)}<small class="org">${esc(M.org)}</small></td><td class="n">${T(m.f.tmax)}</td><td class="n">${T(m.f.tmin)}</td><td class="n">${R(m.f.rain)}</td><td class="n hide-s">${W(m.f.wind)}</td>
          <td>${wbar(d.weights[m.id] || 0, maxW)}</td></tr>`;
      }).join('')}
      </tbody></table></div></div>`;
  }

  // ----- track record -----
  function renderTrack() {
    const title = $('#trackTitle'), lead = $('#trackLead'), body = $('#trackBody');
    if (verifying) {
      title.textContent = 'Checking the track record';
      lead.innerHTML = esc(verifying.step) + `<span class="meter" style="display:inline-block;width:160px;margin-left:12px;vertical-align:middle"><i style="width:${Math.round((verifying.frac || 0) * 100)}%"></i></span>`;
      body.innerHTML = '<p class="mute small">The first look at a new place takes up to a minute while 60 days of past forecasts download. After that the results are kept for 12 hours.</p>';
      return;
    }
    if (!ver) { title.textContent = 'Track record'; lead.textContent = ''; body.innerHTML = ''; return; }
    if (!ver.station) {
      title.textContent = 'No track record here yet';
      lead.textContent = ver.reason + '. The models are blended equally, with no corrections.';
      body.innerHTML = ver.failed || ver.busy ? '<button class="btn" type="button" id="reverify">Try again</button>' : '';
      const b = $('#reverify'); if (b) b.onclick = () => runVerify(loadId);
      return;
    }
    const V = view || ver, s = ver.station;
    const e1 = V.evaluation[1], e5 = V.evaluation[5];
    const others = e1 ? Object.entries(e1).filter(([k]) => k !== 'blend' && k !== 'avg') : [];
    const chosen = V.restricted ? ` That’s for the ${others.length} models you’ve chosen.` : '';
    if (!e1 || !e1.blend) {
      title.textContent = 'Track record is still building';
      lead.textContent = `${s.name} has ${ver.days} days of reports so far, not yet enough for a fair test of the blend. Weights already use what there is.`;
    } else {
      const beaten = others.filter(([, v]) => v.temp > e1.blend.temp).length;
      title.textContent = beaten === others.length ? `The blend beat all ${others.length} models here` : `The blend beat ${beaten} of ${others.length} models here`;
      lead.textContent = `Over the last ${e1.blend.n} days, its next-day highs and lows missed what ${s.name} measured by ${dT(e1.blend.temp)} on average, against ${dT(e1.avg.temp)} for a plain average of the same models. Each past day was blended using only what was known before it, so this is a fair test.` + chosen;
    }
    const gain = e1 && e1.blend && e1.avg ? 1 - e1.blend.temp / e1.avg.temp : null;
    const figs = e1 && e1.blend ? [
      ['key', '±' + dT(e1.blend.temp), 'Typical miss, next day'],
      ['', e5 && e5.blend ? '±' + dT(e5.blend.temp) : '–', 'Typical miss, 5 days out'],
      ['', P(e1.blend.rainHit), 'Rain called right, next day'],
      ['', gain == null ? '–' : (gain >= 0 ? P(gain) : P(-gain)), gain == null || gain >= 0 ? 'Closer than a plain average' : 'Further off than a plain average'],
    ] : [];
    // each model's own record comes from the full check; its say comes from the blend of the chosen models
    const L1 = ver.leads[1], L5 = ver.leads[5] || {}, VW = V.leads[1].weights;
    const isOn = id => !off.includes(id);
    const wOf = id => isOn(id) ? ((VW.tmax[id] || 0) + (VW.tmin[id] || 0) + (VW.rain[id] || 0)) / 3 : -1;
    const ids = Object.keys(L1.stats).sort((a, b) => wOf(b) - wOf(a));
    const maxW = Math.max(...ids.map(wOf)) || 1;
    const miss = st => st && st.tmax && st.tmin ? (st.tmax.raw + st.tmin.raw) / 2 : null;
    const fixed = st => st && st.tmax && st.tmin ? (st.tmax.mae + st.tmin.mae) / 2 : null;
    const habit = st => {
      if (!st || !st.tmax || !st.tmin) return '–';
      const b = (st.tmax.bias + st.tmin.bias) / 2;
      return Math.abs(b) < 0.3 ? 'No lean' : `Runs ${dT(Math.abs(b))} ${b < 0 ? 'cold' : 'warm'}`;
    };
    body.innerHTML = `<div class="figs">${figs.map(([c, b, s2]) => `<div class="fig ${c}"><b>${b}</b><span>${s2}</span></div>`).join('')}</div>
      <div class="trackhead"><h3 style="font-size:22px">How each model has done here</h3><button class="pill" type="button" data-models></button></div>
      <p class="small mute" style="margin:6px 0 10px">Next day is how far each model’s own forecast missed the measured high and low. Once corrected is the miss after the blend takes out its usual lean, which is what earns its say. Say is each model’s share of tomorrow’s blend, across highs, lows and rain.</p>
      <div class="scroll board"><table>
        <thead><tr><th>Model</th><th class="n">Next day</th><th class="n hide-s">Once corrected</th><th class="n">5 days</th><th class="hide-s">Habit</th><th class="n">Rain right</th><th>Say</th></tr></thead>
        <tbody>${ids.map(id => {
          const st = L1.stats[id], s5 = L5.stats && L5.stats[id], M = MODEL[id], w = wOf(id);
          const m1 = miss(st), m5 = miss(s5);
          const f1 = fixed(st);
          return `<tr${isOn(id) ? '' : ' class="off"'}><td>${esc(M.name)}<small class="org">${esc(M.org)}</small><small class="hab">${habit(st)}${f1 == null ? '' : ', ±' + dT(f1) + ' once corrected'}</small></td>
            <td class="n">${m1 == null ? '–' : '±' + dT(m1)}</td><td class="n hide-s">${f1 == null ? '–' : '±' + dT(f1)}</td><td class="n">${m5 == null ? '–' : '±' + dT(m5)}</td>
            <td class="hide-s">${habit(st)}</td><td class="n">${st.rain ? P(st.rain.hit) : '–'}</td>
            <td>${isOn(id) ? wbar(w, maxW) : '<span class="small mute">Turned off</span>'}</td></tr>`;
        }).join('')}</tbody></table></div>
      <p class="small mute" style="margin-top:14px">Checked against ${esc(s.name)} (${esc(s.id)}), ${s.km.toFixed(0)} km from ${esc(place.name)}, using ${ver.days} days of weather reports. Updated ${new Date(ver.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}. <button type="button" class="btn" id="recheck" style="height:36px;margin-left:6px">Check again</button></p>`;
    $('#recheck').onclick = () => { store.del(verKey(place)); ver = null; view = null; runVerify(loadId); };
    renderPills();
  }

  // ----- model picker -----
  const dlg = $('#modelsDlg');
  function renderModels() {
    const ds = distinct(), V = view && view.station ? view : null, L1 = ver && ver.station ? ver.leads[1] : null;
    const share = id => { const w = V.leads[1].weights; return ((w.tmax[id] || 0) + (w.tmin[id] || 0) + (w.rain[id] || 0)) / 3; };
    const ids = C.MODELS.map(m => m.id).filter(id => fc && fc.models[id]);
    const dups = ids.filter(id => !ds.includes(id)).length;
    $('#mdNote').textContent = 'Turned-off models are left out of the blend, and the weights and fair test are worked out again for the rest. Keep at least two on.' +
      (dups ? ` ${dups === 1 ? 'One model gives' : dups + ' models give'} the same numbers as another here, so ${dups === 1 ? 'it’s' : 'they’re'} counted once.` : '');
    $('#mdList').innerHTML = ids.map(id => {
      const M = MODEL[id], dup = !ds.includes(id), on = !off.includes(id);
      const st = L1 && L1.stats[id];
      const m1 = st && st.tmax && st.tmin ? (st.tmax.raw + st.tmin.raw) / 2 : null;
      const info = dup ? 'Same as another model here'
        : [m1 != null ? `<b>±${dT(m1)}</b> next day` : 'No track record', on && V && st ? `say ${P(share(id))}` : ''].filter(Boolean).join(' · ');
      return `<label class="mrow${dup ? ' dup' : ''}"><input type="checkbox" data-mid="${id}"${on && !dup ? ' checked' : ''}${dup ? ' disabled' : ''}><span class="sw" aria-hidden="true"></span>
        <span><b>${esc(M.name)}</b><small>${esc(M.org)}</small></span><span class="ms">${info}</span></label>`;
    }).join('');
  }
  function openModels() {
    if (!fc) return;
    renderModels();
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
  }
  document.addEventListener('click', e => { if (e.target.closest('[data-models]')) openModels(); });
  $('#mdList').addEventListener('change', e => {
    const cb = e.target.closest('[data-mid]');
    if (!cb) return;
    const id = cb.dataset.mid;
    if (!cb.checked) {
      if (distinct().filter(x => !off.includes(x) && x !== id).length < 2) { cb.checked = true; $('#mdNote').textContent = 'Keep at least two models on, so there’s something to blend.'; return; }
      off = [...new Set([...off, id])];
    } else off = off.filter(x => x !== id);
    store.set('off', off);
    update(); renderModels();
    const again = document.querySelector(`[data-mid="${id}"]`); if (again) again.focus();
  });
  $('#mdAll').onclick = () => { off = []; store.set('off', off); update(); renderModels(); };
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); }); // click outside the panel closes it

  // ---------- events ----------
  // Unit presets: Metric (°C, km/h, mm), UK (°C, mph, mm), US (°F, mph, inches).
  const PRESETS = { uMetric: { t: 'C', w: 'kmh' }, uUK: { t: 'C', w: 'mph' }, uUS: { t: 'F', w: 'mph' } };
  function setUnits() {
    if (units.t === 'F') units.w = 'mph';
    for (const [id, u] of Object.entries(PRESETS)) $('#' + id).setAttribute('aria-pressed', u.t === units.t && u.w === units.w);
    store.set('units', units);
    if (cs) { renderHero(); drawChart(); renderDays(); renderTrack(); }
  }
  for (const id of Object.keys(PRESETS)) $('#' + id).onclick = () => { units = Object.assign({}, PRESETS[id]); setUnits(); };

  // Search, limited to UK places unless "UK only" is switched off.
  let qTimer = null, qResults = [], ukOnly = store.get('ukOnly', true);
  function setScope() {
    $('#scope').setAttribute('aria-pressed', ukOnly);
    $('#scope').title = ukOnly ? 'Only suggesting places in the UK. Click to search worldwide.' : 'Searching worldwide. Click to suggest UK places only.';
    $('#q').placeholder = ukOnly ? 'Search for a UK town or city' : 'Search for a town or city';
  }
  async function runSearch() {
    const q = $('#q').value.trim();
    if (q.length < 2) { $('#results').innerHTML = ''; qResults = []; return; }
    try { qResults = await C.searchPlaces(q, ukOnly ? 'GB' : null); } catch (err) { qResults = []; }
    if ($('#q').value.trim() !== q) return;
    $('#results').innerHTML = qResults.length ? qResults.map((r, i) => `<li><button type="button" data-pick="${i}">${esc(r.name)}<small>${esc(r.region)}</small></button></li>`).join('')
      : ukOnly ? `<li class="mute small" style="padding:10px 12px 4px">No UK places found</li><li><button type="button" data-world>Search worldwide for “${esc(q)}”</button></li>`
        : '<li class="mute small" style="padding:10px 12px">No places found</li>';
  }
  $('#q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(runSearch, 280); });
  $('#scope').onclick = () => { ukOnly = !ukOnly; store.set('ukOnly', ukOnly); setScope(); runSearch(); $('#q').focus(); };
  $('#results').addEventListener('click', e => { if (e.target.closest('[data-world]')) { ukOnly = false; store.set('ukOnly', false); setScope(); runSearch(); $('#q').focus(); } });
  setScope();
  $('#q').addEventListener('keydown', e => {
    if (e.key === 'Enter' && qResults[0]) pick(qResults[0]);
    if (e.key === 'Escape') { $('#results').innerHTML = ''; }
    if (e.key === 'ArrowDown') { const b = $('#results button'); if (b) { e.preventDefault(); b.focus(); } }
  });
  $('#results').addEventListener('click', e => { const b = e.target.closest('[data-pick]'); if (b) pick(qResults[+b.dataset.pick]); });
  $('#results').addEventListener('keydown', e => {
    const bs = [...document.querySelectorAll('#results button')], i = bs.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' && i < bs.length - 1) { e.preventDefault(); bs[i + 1].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); (i > 0 ? bs[i - 1] : $('#q')).focus(); }
    if (e.key === 'Escape') { $('#results').innerHTML = ''; $('#q').focus(); }
  });
  document.addEventListener('click', e => { if (!e.target.closest('.search')) $('#results').innerHTML = ''; });
  function pick(r) {
    $('#q').value = ''; $('#results').innerHTML = ''; qResults = [];
    load({ name: r.name, region: r.region, lat: r.lat, lon: r.lon });
  }

  // "My location": the browser gives coordinates; BigDataCloud's free client-side lookup gives the town's name.
  async function placeName(lat, lon) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 5000);
    try {
      const r = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`, { signal: ctl.signal });
      if (!r.ok) return null;
      const j = await r.json();
      const name = j.city || j.locality;
      if (!name) return null;
      let country = j.countryName; // the lookup gives formal names ("United Kingdom of Great Britain and …"); prefer the everyday one
      try { if (j.countryCode) country = new Intl.DisplayNames(['en'], { type: 'region' }).of(j.countryCode) || country; } catch (e) { /* keep the formal name */ }
      return { name, region: [j.principalSubdivision, country].filter(x => x && x !== name).join(', ') };
    } catch (e) { return null; } finally { clearTimeout(timer); }
  }
  $('#locate').onclick = () => {
    const btn = $('#locate');
    if (!navigator.geolocation) { showError('This browser can’t share your location. Search for your town instead.', () => $('#q').focus()); return; }
    btn.classList.add('busy');
    setStatus('Finding your location…');
    navigator.geolocation.getCurrentPosition(
      async pos => {
        const lat = pos.coords.latitude, lon = pos.coords.longitude;
        setStatus('Looking up the name of where you are…');
        const n = await placeName(lat, lon);
        btn.classList.remove('busy');
        load({ name: n ? n.name : 'Your location', region: n ? n.region : '', lat, lon, here: true });
      },
      () => { btn.classList.remove('busy'); setStatus(''); showError('Location wasn’t shared. Search for your town instead.', () => { $('#banner').innerHTML = ''; $('#q').focus(); }); },
      { timeout: 10000, maximumAge: 600000 });
  };

  $('#save').onclick = () => {
    const i = places.findIndex(q => same(q, place));
    if (i >= 0) places.splice(i, 1);
    else { const p = Object.assign({}, place); delete p.sample; delete p.here; places.push(p); }
    store.set('places', places);
    renderPlace(); renderPlaces();
  };
  $('#places').addEventListener('click', e => {
    const go = e.target.closest('[data-go]'), rm = e.target.closest('[data-rm]');
    if (go) load(places[+go.dataset.go]);
    if (rm) { places.splice(+rm.dataset.rm, 1); store.set('places', places); renderPlaces(); renderPlace(); }
  });

  $('#days').addEventListener('click', e => {
    const b = e.target.closest('[data-day]');
    if (!b) return;
    openDay = openDay === b.dataset.day ? null : b.dataset.day;
    renderDays();
    const nb = document.querySelector(`[data-day="${openDay || b.dataset.day}"]`);
    if (nb) nb.focus();
  });

  const chart = $('#chart');
  let lastW = 0;
  new ResizeObserver(() => { if (cs && chart.clientWidth !== lastW) { lastW = chart.clientWidth; drawChart(); drawDayChart(); } }).observe(chart);

  // header turns to glass once the page scrolls under it
  const top = $('#top');
  const onScroll = () => top.classList.toggle('solid', window.scrollY > 8);
  window.addEventListener('scroll', onScroll, { passive: true }); onScroll();

  // keep the clock, the sky and the "now" picture current
  setInterval(() => { if (fc && cs) { renderPlace(); applySky(); } }, 60e3);

  if (Sky) Sky.set(Sky.phaseAt(place.lat, place.lon, Date.now()), 'partly', 0);
  window.addEventListener('hashchange', () => { if (cs) applySky(); });
  setUnits();
  load(place);
}
