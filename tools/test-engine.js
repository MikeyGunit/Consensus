// Runs the real engine against live data for a place and prints what the app would show.
// Usage: node tools/test-engine.js [lat] [lon]
globalThis.window = globalThis;
require('../js/stations.js');
const C = require('../js/engine.js');

const lat = +(process.argv[2] || 51.507), lon = +(process.argv[3] || -0.128);
const f = v => v == null ? '  -  ' : v.toFixed(1).padStart(5);
const name = id => (C.MODELS.find(m => m.id === id) || { name: id }).name;

(async () => {
  console.time('total');
  const fc = await C.fetchForecast(lat, lon);
  let last = "";
  const ver = await C.verify(lat, lon, fc, (s, p) => { if (s !== last) console.log("  …", s); last = s; });
  console.log('\nForecast models with data:', Object.keys(fc.models).map(name).join(', '));
  if (!ver.station) { console.log('No verification:', ver.reason); }
  else {
    console.log(`Checked against ${ver.station.name} (${ver.station.id}, ${ver.station.km.toFixed(1)} km), ${ver.days} days of reports, tz ${ver.tz}`);
    console.log('Latest report:', ver.latest);
    for (const L of [1, 5]) {
      const ls = ver.leads[L];
      console.log(`\nLead ${L} day(s): wet-day climatology ${(ls.clim * 100).toFixed(0)}%`);
      console.log('model         n   tmax bias  mae   tmin bias  mae   rain hit miss    weight tmax/rain');
      for (const id of Object.keys(ls.stats)) {
        const s = ls.stats[id];
        console.log(name(id).padEnd(12), String(s.n).padStart(3), f(s.tmax && s.tmax.bias), f(s.tmax && s.tmax.mae), '  ', f(s.tmin && s.tmin.bias), f(s.tmin && s.tmin.mae), '  ',
          f(s.rain && s.rain.hit * 100), f(s.rain && s.rain.miss), '  ', f((ls.weights.tmax[id] || 0) * 100), f((ls.weights.rain[id] || 0) * 100));
      }
    }
    console.log('\nWalk-forward check (avg of high/low error °C, rain right %):');
    for (const L of Object.keys(ver.evaluation)) {
      const e = ver.evaluation[L];
      const rows = Object.entries(e).sort((a, b) => a[1].temp - b[1].temp);
      console.log(`L${L}: ` + rows.map(([k, v]) => `${k === 'blend' ? 'BLEND' : k === 'avg' ? 'avg' : name(k)} ${v.temp.toFixed(2)}/${(v.rainHit * 100).toFixed(0)}%`).join(' | ') + ` (n=${e.blend ? e.blend.n : 0})`);
    }
  }
  const cs = C.consensus(fc, ver.station ? ver : null);
  console.log('\nBlended forecast:');
  for (const d of cs.days) {
    console.log(d.date, `L${d.lead}`, d.condition.padEnd(15), 'hi', f(d.tmax && d.tmax.mean), `(${f(d.tmax.lo)}–${f(d.tmax.hi)})`, 'lo', f(d.tmin && d.tmin.mean),
      'rain', ((d.chance ? d.chance.mean : 0) * 100).toFixed(0).padStart(3) + '%', f(d.amount && d.amount.mean) + 'mm', 'wind', f(d.wind && d.wind.mean), d.confidence, `${d.inputs.length} models`);
  }
  console.log('\nNext hours:', cs.hourly.slice(0, 6).map(h => `${h.time.slice(11)} ${h.t.toFixed(1)}° ${(h.chance * 100).toFixed(0)}%`).join(', '));
  console.timeEnd('total');
})().catch(e => { console.error(e); process.exit(1); });
