{
  const C = window.Consensus;
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem('consensus.' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('consensus.' + k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } },
    del(k) { try { localStorage.removeItem('consensus.' + k); } catch (e) { /* ignore */ } },
  };
  const VER_TTL = 12 * 3600e3;
  const MODEL = Object.fromEntries(C.MODELS.map(m => [m.id, m]));

  // ---------- state ----------
  const defaultUnits = () => {
    const l = (navigator.language || '').toLowerCase();
    return { t: l === 'en-us' ? 'F' : 'C', w: /^en-(us|gb)/.test(l) ? 'mph' : 'kmh' };
  };
  let units = store.get('units', defaultUnits());
  let place = store.get('place', { name: 'London', region: 'England, United Kingdom', lat: 51.5085, lon: -0.1257, sample: true });
  let places = store.get('places', []);
  let fc = null, ver = null, cs = null, openDay = null, loadId = 0, verifying = null;

  // ---------- formatting ----------
  const conv = c => units.t === 'F' ? c * 9 / 5 + 32 : c;
  const T = c => c == null || !Number.isFinite(c) ? '–' : Math.round(conv(c)) + '°';
  const dT = d => (units.t === 'F' ? d * 9 / 5 : d).toFixed(1) + '°';
  const W = k => k == null ? '–' : Math.round(units.w === 'mph' ? k / 1.609 : k) + (units.w === 'mph' ? ' mph' : ' km/h');
  const R = mm => mm == null ? '–' : units.t === 'F' ? (mm / 25.4).toFixed(2) + ' in' : (mm < 9.95 ? mm.toFixed(1) : Math.round(mm)) + ' mm';
  const P = p => Math.round(p * 100) + '%';
  const utc = d => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)));
  const fmt = (d, o) => utc(d).toLocaleDateString(undefined, Object.assign({ timeZone: 'UTC' }, o));
  const dayName = (d, i) => i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : fmt(d, { weekday: 'long' });
  const COND = {
    clear: 'Clear', partly: 'Partly cloudy', cloudy: 'Cloudy', fog: 'Fog', drizzle: 'Drizzle', rain: 'Rain',
    showers: 'Showers', 'partly-showers': 'Chance of showers', snow: 'Snow', thunder: 'Thunderstorms',
  };
  const CONF = { High: 'Models agree', Medium: 'Some disagreement', Low: 'Models split' };

  // Temperature colour: cold blue → teal → yellow → hot red.
  const STOPS = [[-10, [59, 79, 216]], [6, [79, 193, 198]], [18, [247, 228, 99]], [32, [232, 69, 44]]];
  function tempColor(c) {
    if (c <= STOPS[0][0]) return 'rgb(' + STOPS[0][1] + ')';
    for (let i = 1; i < STOPS.length; i++) {
      const [t1, a] = STOPS[i - 1], [t2, b] = STOPS[i];
      if (c <= t2) { const k = (c - t1) / (t2 - t1); return 'rgb(' + a.map((v, j) => Math.round(v + (b[j] - v) * k)) + ')'; }
    }
    return 'rgb(' + STOPS[STOPS.length - 1][1] + ')';
  }

  // ---------- weather pictures ----------
  const CLOUD_D = 'M14 46h36a10 10 0 0 0 1-20 14 14 0 0 0-27-3 11 11 0 0 0-10 23z';
  const cloud = (tf, fill = '#eef1ff', shade = '#aab5e2') =>
    `<g transform="${tf}"><path d="${CLOUD_D}" fill="${shade}" transform="translate(1.5 3)"/><path d="${CLOUD_D}" fill="${fill}"/></g>`;
  const sun = (cx, cy, r) => {
    const rays = Array.from({ length: 8 }, (_, i) => {
      const a = i * Math.PI / 4, r1 = r + 4, r2 = r + 9;
      return `<line x1="${(cx + Math.cos(a) * r1).toFixed(1)}" y1="${(cy + Math.sin(a) * r1).toFixed(1)}" x2="${(cx + Math.cos(a) * r2).toFixed(1)}" y2="${(cy + Math.sin(a) * r2).toFixed(1)}"/>`;
    }).join('');
    return `<g stroke="#f7e463" stroke-width="3" stroke-linecap="round">${rays}</g><circle cx="${cx}" cy="${cy}" r="${r}" fill="#f7e463"/><circle cx="${cx - r * .3}" cy="${cy - r * .3}" r="${r * .45}" fill="#fff6b8" opacity=".55"/>`;
  };
  const drops = (xs, len, col = '#4fc1c6') => `<g stroke="${col}" stroke-width="3.2" stroke-linecap="round">${xs.map(x => `<line x1="${x}" y1="51" x2="${x - len * .35}" y2="${51 + len}"/>`).join('')}</g>`;
  const flakes = xs => `<g fill="#fff">${xs.map((x, i) => `<circle cx="${x}" cy="${i % 2 ? 58 : 54}" r="2.6"/>`).join('')}</g>`;
  const ICONS = {
    clear: () => sun(32, 32, 13),
    partly: () => sun(24, 22, 10) + cloud('translate(6 10) scale(.86)'),
    cloudy: () => cloud('translate(10 -4) scale(.8)', '#9aa6d6', '#7884b8') + cloud('translate(-2 8) scale(.92)'),
    fog: () => `<g stroke="#c9d1f2" stroke-width="4" stroke-linecap="round"><line x1="10" y1="24" x2="54" y2="24"/><line x1="6" y1="34" x2="44" y2="34"/><line x1="16" y1="44" x2="58" y2="44"/><line x1="10" y1="54" x2="40" y2="54"/></g>`,
    drizzle: () => cloud('translate(0 -2)') + drops([24, 36, 48], 4),
    rain: () => cloud('translate(0 -4)', '#d9def5', '#8f9ac8') + drops([20, 31, 42, 53], 9),
    showers: () => sun(20, 16, 9) + cloud('translate(4 -2) scale(.92)') + drops([26, 38, 50], 8),
    'partly-showers': () => sun(22, 18, 10) + cloud('translate(4 2) scale(.88)') + drops([30, 44], 5),
    snow: () => cloud('translate(0 -4)') + flakes([20, 30, 40, 50]),
    thunder: () => cloud('translate(0 -4)', '#c3c9e6', '#6f7aae') + '<path d="M34 40l-9 13h7l-4 10 12-15h-7l4-8z" fill="#f7e463"/>',
  };
  const icon = (cat, cls = '') => `<svg class="${cls}" viewBox="0 0 64 66" role="img" aria-label="${esc(COND[cat] || cat)}">${(ICONS[cat] || ICONS.cloudy)()}</svg>`;

  const wbar = (w, maxW) => `<span class="wbar"><span class="trk"><i style="width:${Math.round(w / (maxW || 1) * 100)}%"></i></span><span>${P(w)}</span></span>`;

  // ---------- loading ----------
  const verKey = p => 'ver:' + p.lat.toFixed(2) + ',' + p.lon.toFixed(2);

  async function load(p) {
    const id = ++loadId;
    place = p; store.set('place', p);
    openDay = null; ver = null; cs = null; fc = null;
    renderPlace(); renderPlaces();
    $('#banner').innerHTML = '';
    $('#today').innerHTML = ''; $('#facts').innerHTML = ''; $('#now').textContent = ''; $('#days').innerHTML = '';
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
    if (cached && Date.now() - cached.at < VER_TTL && cached.v === 2) ver = cached;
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
      v.v = 2;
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

  function update() {
    cs = C.consensus(fc, ver && ver.station ? ver : null);
    renderHero(); drawChart(); renderDays(); renderTrack();
    if (ver && ver.station) setStatus('Weighted by ' + ver.days + ' days of track record at ' + ver.station.name + '.');
    else if (ver) setStatus('Models blended equally: no track record here yet.');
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
    $('#psub').textContent = [place.region, place.sample ? 'Sample place: search above for your own' : ''].filter(Boolean).join(' · ');
    const saved = places.some(q => same(q, place));
    $('#save').setAttribute('aria-pressed', saved);
    $('#save').setAttribute('aria-label', saved ? 'Remove from saved places' : 'Save this place');
  }
  const same = (a, b) => Math.abs(a.lat - b.lat) < 0.01 && Math.abs(a.lon - b.lon) < 0.01;
  function renderPlaces() {
    $('#places').innerHTML = places.map((q, i) =>
      `<span class="chip${same(q, place) ? ' on' : ''}"><button type="button" data-go="${i}">${esc(q.name)}</button><button type="button" class="x" data-rm="${i}" aria-label="Remove ${esc(q.name)}">×</button></span>`).join('');
  }

  function renderHero() {
    const d = cs.days[0];
    if (!d) { $('#today').innerHTML = '<p class="mute">No forecast available for today.</p>'; return; }
    $('#today').innerHTML = `<div class="icon">${icon(d.condition)}</div>
      <div><div class="big">${T(d.tmax.mean)}<small> / ${T(d.tmin.mean)}</small></div><div class="cond">${esc(COND[d.condition])}</div></div>`;
    const rainN = d.inputs.filter(m => m.f.rain >= C.WET_MM).length;
    $('#facts').innerHTML = [
      [P(d.chance ? d.chance.mean : 0), `Rain chance · ${rainN} of ${d.inputs.length} models`],
      [R(d.amount ? d.amount.mean : 0), 'Expected rain'],
      [W(d.wind && d.wind.mean), 'Strongest wind'],
      [esc(d.confidence), esc(CONF[d.confidence])],
    ].map(([b, s]) => `<div class="fact"><b>${b}</b><span>${s}</span></div>`).join('');
    renderNow();
  }
  function renderNow() {
    const l = ver && ver.latest;
    if (!l || !ver.station || !fc) { $('#now').textContent = ''; return; }
    const ageMin = (Date.now() + fc.offset * 1000 - Date.parse(l.time.replace(' ', 'T') + ':00Z')) / 60e3;
    const when = l.time.slice(11, 16) + (ageMin > 18 * 60 ? ' on ' + fmt(l.time.slice(0, 10), { day: 'numeric', month: 'short' }) : '');
    $('#now').innerHTML = `Measured at ${esc(ver.station.name)}: <b>${T(l.t)}</b>${l.wind != null ? ', wind ' + W(l.wind) : ''} <span>(${esc(when)} local time)</span>`;
  }

  // ----- hourly chart -----
  let geo = null, hoverI = null;
  function drawChart() {
    const ts = $('#tsvg'), rs = $('#rsvg');
    const H = (cs && cs.hourly) || [];
    if (H.length < 2) { ts.innerHTML = ''; rs.innerHTML = ''; geo = null; return; }
    const Wd = ts.clientWidth || 600, h1 = 200, h2 = 64, pl = 40, pr = 10, pt = 10, pb = 26;
    const step = (Wd - pl - pr) / (H.length - 1), X = i => pl + i * step;
    const vals = H.flatMap(x => [x.lo, x.hi, x.t]).map(conv);
    let lo = Math.floor(Math.min(...vals)), hi = Math.ceil(Math.max(...vals));
    const st = hi - lo > 24 ? 10 : hi - lo > 12 ? 5 : hi - lo > 5 ? 2 : 1;
    lo = Math.floor(lo / st) * st; hi = Math.ceil(hi / st) * st;
    if (hi - lo < 2 * st) hi = lo + 2 * st;
    const Y = v => pt + (hi - v) / (hi - lo) * (h1 - pt - pb);
    const grid = [];
    for (let v = lo; v <= hi + 1e-9; v += st)
      grid.push(`<line x1="${pl}" x2="${Wd - pr}" y1="${Y(v)}" y2="${Y(v)}" stroke="rgba(220,228,255,.1)"/><text x="${pl - 8}" y="${Y(v) + 4}" text-anchor="end">${v}°</text>`);
    const xl = [`<text x="${X(0)}" y="${h1 - 6}" text-anchor="start" fill="#f2f4ff">Now</text>`];
    const every = step * 6 >= 48 ? 6 : 12; // hours between time labels, so they never touch
    H.forEach((x, i) => {
      const hr = +x.time.slice(11, 13), clear = X(i) - X(0) > 46 && X(H.length - 1) - X(i) > 22;
      if (hr === 0) xl.push(`<line x1="${X(i)}" x2="${X(i)}" y1="${pt}" y2="${h1 - pb}" stroke="rgba(220,228,255,.22)"/>` +
        (clear ? `<text x="${X(i)}" y="${h1 - 6}" text-anchor="middle" fill="#f2f4ff">${esc(fmt(x.time.slice(0, 10), { weekday: 'short' }))}</text>` : ''));
      else if (hr % every === 0 && clear) xl.push(`<text x="${X(i)}" y="${h1 - 6}" text-anchor="middle">${String(hr).padStart(2, '0')}:00</text>`);
    });
    const band = 'M' + H.map((x, i) => X(i).toFixed(1) + ',' + Y(conv(x.hi)).toFixed(1)).join('L') + 'L' +
      H.map((x, i) => X(i).toFixed(1) + ',' + Y(conv(x.lo)).toFixed(1)).reverse().join('L') + 'Z';
    const line = 'M' + H.map((x, i) => X(i).toFixed(1) + ',' + Y(conv(x.t)).toFixed(1)).join('L');
    ts.setAttribute('viewBox', `0 0 ${Wd} ${h1}`);
    ts.innerHTML = grid.join('') + `<path d="${band}" fill="rgba(79,193,198,.22)"/>` +
      `<path d="${line}" fill="none" stroke="#f7e463" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>` + xl.join('') +
      `<line id="hx" y1="${pt}" y2="${h1 - pb}" stroke="#f2f4ff" stroke-width="1" visibility="hidden"/><circle id="hd" r="5" fill="#f7e463" stroke="#0b1433" stroke-width="2" visibility="hidden"/>`;
    const base = h2 - 4, top = 14, bw = Math.max(1.5, step - 2);
    rs.setAttribute('viewBox', `0 0 ${Wd} ${h2}`);
    rs.innerHTML = `<line x1="${pl}" x2="${Wd - pr}" y1="${base}" y2="${base}" stroke="rgba(220,228,255,.18)"/>` +
      `<text x="${pl - 8}" y="${top + 4}" text-anchor="end">100%</text><text x="${pl - 8}" y="${base}" text-anchor="end">0</text>` +
      H.map((x, i) => {
        const hgt = Math.max(0, x.chance) * (base - top);
        return hgt < 0.5 ? '' : `<rect x="${(X(i) - bw / 2).toFixed(1)}" y="${(base - hgt).toFixed(1)}" width="${bw.toFixed(1)}" height="${hgt.toFixed(1)}" rx="${Math.min(2, bw / 2)}" fill="#4fc1c6" fill-opacity="${(0.45 + 0.55 * Math.min(1, x.rain / 1.5)).toFixed(2)}"/>`;
      }).join('') +
      `<line id="rx" y1="${top - 6}" y2="${base}" stroke="#f2f4ff" stroke-width="1" visibility="hidden"/>`;
    geo = { X, Y, step, pl, Wd, H };
    if (hoverI != null) hover(hoverI);
  }
  function hover(i) {
    if (!geo) return;
    i = Math.max(0, Math.min(geo.H.length - 1, i));
    hoverI = i;
    const x = geo.H[i], px = geo.X(i);
    for (const id of ['#hx', '#rx']) { const el = $(id); el.setAttribute('x1', px); el.setAttribute('x2', px); el.setAttribute('visibility', 'visible'); }
    const d = $('#hd'); d.setAttribute('cx', px); d.setAttribute('cy', geo.Y(conv(x.t))); d.setAttribute('visibility', 'visible');
    const tip = $('#tip');
    tip.innerHTML = `${esc(fmt(x.time.slice(0, 10), { weekday: 'short' }))} ${esc(x.time.slice(11, 16))}<br><b>${T(x.t)}</b> <span>(models ${T(x.lo)} to ${T(x.hi)})</span><br>Rain ${P(x.chance)}${x.rain >= 0.05 ? ' · ' + R(x.rain) : ''}`;
    tip.style.display = 'block';
    const w = tip.offsetWidth;
    tip.style.left = Math.max(0, Math.min(geo.Wd - w, px + (px > geo.Wd / 2 ? -w - 14 : 14))) + 'px';
  }
  function unhover() {
    hoverI = null;
    $('#tip').style.display = 'none';
    for (const id of ['#hx', '#rx', '#hd']) { const el = $(id); if (el) el.setAttribute('visibility', 'hidden'); }
  }

  // ----- 10 days -----
  function renderDays() {
    const ds = cs.days;
    if (!ds.length) { $('#days').innerHTML = ''; return; }
    const all = ds.flatMap(d => [d.tmin.lo, d.tmax.hi]);
    const mn = Math.min(...all), mx = Math.max(...all);
    const pc = v => ((v - mn) / (mx - mn || 1) * 100).toFixed(1);
    const dots = c => { const n = c === 'High' ? 3 : c === 'Medium' ? 2 : 1; return [0, 1, 2].map(i => `<i class="${i < n ? 'f' : ''}"></i>`).join(''); };
    $('#days').innerHTML = ds.map((d, i) => {
      const ch = d.chance ? d.chance.mean : 0, open = openDay === d.date;
      return `<li class="day">
        <button class="dayrow" type="button" aria-expanded="${open}" data-day="${esc(d.date)}">
          <span class="dn"><b><span class="lg">${esc(dayName(d.date, i))}</span><span class="sh">${esc(i < 2 ? dayName(d.date, i) : fmt(d.date, { weekday: 'short' }))}</span></b><span>${esc(fmt(d.date, { day: 'numeric', month: 'short' }))}</span></span>
          ${icon(d.condition, 'ic')}
          <span class="drop${ch < 0.2 ? ' dry' : ''}" title="Chance of rain">${P(ch)}</span>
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
  }
  function detail(d) {
    const ins = d.inputs.slice().sort((a, b) => (d.weights[b.id] || 0) - (d.weights[a.id] || 0));
    const maxW = Math.max(...ins.map(m => d.weights[m.id] || 0)) || 1;
    const wet = ins.filter(m => m.f.rain >= C.WET_MM).length;
    const highs = ins.map(m => m.f.tmax);
    const note = [
      `${ins.length} models forecast this day. Their highs run from ${T(Math.min(...highs))} to ${T(Math.max(...highs))}, and ${wet} of ${ins.length} expect rain.`,
      ver && ver.station ? (d.lead > 7 ? 'Beyond 7 days, the weights reuse the 7-day track record.' : 'The blend first corrects each model’s usual lean here, then weights it by its track record.') : 'No track record yet, so every model counts equally.',
    ].join(' ');
    return `<div class="detail"><p class="small mute">${esc(note)}</p><div class="scroll"><table>
      <thead><tr><th>Model</th><th class="n">High</th><th class="n">Low</th><th class="n">Rain</th><th class="n hide-s">Wind</th><th>Say</th></tr></thead>
      <tbody><tr class="blend"><td>Blend<small>${esc(CONF[d.confidence])}</small></td><td class="n">${T(d.tmax.mean)}</td><td class="n">${T(d.tmin.mean)}</td><td class="n">${P(d.chance ? d.chance.mean : 0)}<small>${R(d.amount ? d.amount.mean : 0)}</small></td><td class="n hide-s">${W(d.wind && d.wind.mean)}</td><td></td></tr>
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
    const e1 = ver.evaluation[1], e5 = ver.evaluation[5];
    const s = ver.station;
    const others = e1 ? Object.entries(e1).filter(([k]) => k !== 'blend' && k !== 'avg') : [];
    if (!e1 || !e1.blend) {
      title.textContent = 'Track record is still building';
      lead.textContent = `${s.name} has ${ver.days} days of reports so far, not yet enough for a fair test of the blend. Weights already use what there is.`;
    } else {
      const beaten = others.filter(([, v]) => v.temp > e1.blend.temp).length;
      title.textContent = beaten === others.length ? `The blend beat all ${others.length} models here` : `The blend beat ${beaten} of ${others.length} models here`;
      lead.textContent = `Over the last ${e1.blend.n} days, its next-day highs and lows missed what ${s.name} measured by ${dT(e1.blend.temp)} on average, against ${dT(e1.avg.temp)} for a plain average of the same models. Each past day was blended using only what was known before it, so this is a fair test.`;
    }
    const gain = e1 && e1.blend && e1.avg ? 1 - e1.blend.temp / e1.avg.temp : null;
    const figs = e1 && e1.blend ? [
      ['key', '±' + dT(e1.blend.temp), 'Typical miss, next day'],
      ['', e5 && e5.blend ? '±' + dT(e5.blend.temp) : '–', 'Typical miss, 5 days out'],
      ['', P(e1.blend.rainHit), 'Rain called right, next day'],
      ['', gain == null ? '–' : (gain >= 0 ? P(gain) : P(-gain)), gain == null || gain >= 0 ? 'Closer than a plain average' : 'Further off than a plain average'],
    ] : [];
    const L1 = ver.leads[1], L5 = ver.leads[5] || {};
    const ids = Object.keys(L1.stats);
    const wOf = id => ((L1.weights.tmax[id] || 0) + (L1.weights.tmin[id] || 0) + (L1.weights.rain[id] || 0)) / 3;
    ids.sort((a, b) => wOf(b) - wOf(a));
    const maxW = Math.max(...ids.map(wOf)) || 1;
    const miss = st => st && st.tmax && st.tmin ? (st.tmax.raw + st.tmin.raw) / 2 : null;
    const fixed = st => st && st.tmax && st.tmin ? (st.tmax.mae + st.tmin.mae) / 2 : null;
    const habit = st => {
      if (!st || !st.tmax || !st.tmin) return '–';
      const b = (st.tmax.bias + st.tmin.bias) / 2;
      return Math.abs(b) < 0.3 ? 'No lean' : `Runs ${dT(Math.abs(b))} ${b < 0 ? 'cold' : 'warm'}`;
    };
    body.innerHTML = `<div class="figs">${figs.map(([c, b, s2]) => `<div class="fig ${c}"><b>${b}</b><span>${s2}</span></div>`).join('')}</div>
      <h3 style="font-size:22px">How each model has done here</h3>
      <p class="small mute" style="margin:6px 0 10px">Next day is how far each model’s own forecast missed the measured high and low. Once corrected is the miss after the blend takes out its usual lean, which is what earns its say. Say is each model’s share of tomorrow’s blend, across highs, lows and rain.</p>
      <div class="scroll board"><table>
        <thead><tr><th>Model</th><th class="n">Next day</th><th class="n hide-s">Once corrected</th><th class="n">5 days</th><th class="hide-s">Habit</th><th class="n">Rain right</th><th>Say</th></tr></thead>
        <tbody>${ids.map(id => {
          const st = L1.stats[id], s5 = L5.stats && L5.stats[id], M = MODEL[id], w = wOf(id);
          const m1 = miss(st), m5 = miss(s5);
          const f1 = fixed(st);
          return `<tr><td>${esc(M.name)}<small class="org">${esc(M.org)}</small><small class="hab">${habit(st)}${f1 == null ? '' : ', ±' + dT(f1) + ' once corrected'}</small></td>
            <td class="n">${m1 == null ? '–' : '±' + dT(m1)}</td><td class="n hide-s">${f1 == null ? '–' : '±' + dT(f1)}</td><td class="n">${m5 == null ? '–' : '±' + dT(m5)}</td>
            <td class="hide-s">${habit(st)}</td><td class="n">${st.rain ? P(st.rain.hit) : '–'}</td>
            <td>${wbar(w, maxW)}</td></tr>`;
        }).join('')}</tbody></table></div>
      <p class="small mute" style="margin-top:14px">Checked against ${esc(s.name)} (${esc(s.id)}), ${s.km.toFixed(0)} km from ${esc(place.name)}, using ${ver.days} days of weather reports. Updated ${new Date(ver.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}. <button type="button" class="btn" id="recheck" style="height:36px;margin-left:6px">Check again</button></p>`;
    $('#recheck').onclick = () => { store.del(verKey(place)); ver = null; runVerify(loadId); };
  }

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

  let qTimer = null, qResults = [];
  $('#q').addEventListener('input', e => {
    clearTimeout(qTimer);
    const q = e.target.value.trim();
    if (q.length < 2) { $('#results').innerHTML = ''; return; }
    qTimer = setTimeout(async () => {
      try { qResults = await C.searchPlaces(q); } catch (err) { qResults = []; }
      if ($('#q').value.trim() !== q) return;
      $('#results').innerHTML = qResults.length ? qResults.map((r, i) => `<li><button type="button" data-pick="${i}">${esc(r.name)}<small>${esc(r.region)}</small></button></li>`).join('')
        : '<li class="mute small" style="padding:10px 12px">No places found</li>';
    }, 280);
  });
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

  $('#locate').onclick = () => {
    if (!navigator.geolocation) { showError('This browser can’t share your location. Search for your town instead.', () => $('#q').focus()); return; }
    setStatus('Finding your location…');
    navigator.geolocation.getCurrentPosition(
      pos => load({ name: 'My location', region: pos.coords.latitude.toFixed(2) + ', ' + pos.coords.longitude.toFixed(2), lat: pos.coords.latitude, lon: pos.coords.longitude }),
      () => { setStatus(''); showError('Location wasn’t shared. Search for your town instead.', () => { $('#banner').innerHTML = ''; $('#q').focus(); }); },
      { timeout: 10000, maximumAge: 600000 });
  };

  $('#save').onclick = () => {
    const i = places.findIndex(q => same(q, place));
    if (i >= 0) places.splice(i, 1);
    else { const p = Object.assign({}, place); delete p.sample; places.push(p); }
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
  chart.addEventListener('pointermove', e => {
    if (!geo) return;
    const r = $('#tsvg').getBoundingClientRect();
    hover(Math.round((e.clientX - r.left - geo.pl) / geo.step));
  });
  chart.addEventListener('pointerleave', unhover);
  chart.addEventListener('blur', unhover);
  chart.addEventListener('keydown', e => {
    if (!geo) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); hover(hoverI == null ? 0 : hoverI + 1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); hover(hoverI == null ? 0 : hoverI - 1); }
    if (e.key === 'Escape') unhover();
  });
  const chartRO = new ResizeObserver(() => { if (cs) drawChart(); });
  chartRO.observe(chart);

  setUnits();
  load(place);
}
