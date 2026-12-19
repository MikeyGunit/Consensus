/* Living sky: a gradient and a canvas behind the page that follow the weather and the sun at the chosen place.
   Sky.set(phase, condition, rainMm) picks the colours and what moves: clouds, rain, snow, fog, stars, lightning.
   Respects reduced motion (one still frame) and pauses while the tab is hidden. */
(function (root) {
  'use strict';
  const RAD = Math.PI / 180;

  // Sun height above the horizon in degrees (low-precision solar position, good to a few tenths of a degree).
  function sunAlt(lat, lon, ms) {
    const d = ms / 864e5 - 10957.5; // days since 2000-01-01 12:00 UTC
    const g = (357.529 + 0.98560028 * d) * RAD;
    const q = 280.459 + 0.98564736 * d;
    const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * RAD;
    const e = (23.439 - 3.6e-7 * d) * RAD;
    const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
    const dec = Math.asin(Math.sin(e) * Math.sin(L));
    const ha = ((18.697374558 + 24.06570982441908 * d) * 15 + lon) * RAD - ra;
    const la = lat * RAD;
    return Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha)) / RAD;
  }
  function phaseAt(lat, lon, ms) {
    const a = sunAlt(lat, lon, ms);
    if (a > 6) return 'day';
    if (a < -6) return 'night';
    return sunAlt(lat, lon, ms + 6e5) > a ? 'dawn' : 'dusk';
  }

  const GROUP = {
    clear: 'clear', 'clear-night': 'clear', partly: 'partly', 'partly-night': 'partly',
    'partly-showers': 'partly', 'partly-showers-night': 'partly', cloudy: 'cloudy', fog: 'fog',
    drizzle: 'wet', rain: 'wet', showers: 'wet', 'showers-night': 'wet', snow: 'snow', thunder: 'storm',
  };
  // [top, middle, bottom] of the sky for each time of day and kind of weather.
  const PAL = {
    day: {
      clear: ['#1650ad', '#2f78cc', '#68a6e2'], partly: ['#24589f', '#4682c2', '#7eaedc'],
      cloudy: ['#45556b', '#66778d', '#8a99ac'], wet: ['#2c384b', '#46546a', '#67758a'],
      storm: ['#1b2031', '#333b53', '#4b546d'], snow: ['#576b8a', '#8193ae', '#aab8cc'], fog: ['#5f6a7a', '#828c9a', '#a4adb8'],
    },
    dawn: {
      clear: ['#26346e', '#8c5f99', '#eb9b78'], partly: ['#2b3870', '#86628f', '#d99a80'],
      cloudy: ['#363e55', '#635f76', '#977f86'], wet: ['#2b3246', '#4d4c62', '#6f6676'],
      storm: ['#1c2031', '#36364b', '#544c5f'], snow: ['#3e4866', '#757896', '#ab9fad'], fog: ['#434a5e', '#706e80', '#9b8e96'],
    },
    dusk: {
      clear: ['#1b2560', '#7e437d', '#e57f57'], partly: ['#1f2862', '#77477c', '#cf7f62'],
      cloudy: ['#2d334d', '#5a5169', '#8a6c77'], wet: ['#242a3f', '#433f57', '#64566a'],
      storm: ['#171a2a', '#302e44', '#4b4157'], snow: ['#363f5d', '#6a6788', '#9c8a9b'], fog: ['#3b4157', '#655f75', '#8e7b87'],
    },
    night: {
      clear: ['#03060f', '#0a1230', '#1a2858'], partly: ['#060a18', '#0f1834', '#22305a'],
      cloudy: ['#0b101d', '#171e30', '#283247'], wet: ['#070a14', '#121827', '#1f283b'],
      storm: ['#05070f', '#0f1220', '#1b2032'], snow: ['#0f1628', '#212c46', '#36445f'], fog: ['#0d121e', '#1b2232', '#2c3446'],
    },
  };
  // Cloud colour (r,g,b) and opacity.
  function cloudLook(phase, group) {
    const dark = group === 'storm' || group === 'wet';
    if (phase === 'night') return [dark ? '58,66,88' : '96,108,140', group === 'partly' ? 0.45 : 0.6];
    if (phase === 'dawn' || phase === 'dusk') return [dark ? '120,110,130' : group === 'partly' ? '255,206,190' : '196,176,186', 0.6];
    if (group === 'storm') return ['96,104,124', 0.75];
    if (group === 'wet') return ['160,170,186', 0.65];
    if (group === 'cloudy' || group === 'fog') return ['222,228,238', 0.55];
    return ['255,255,255', group === 'partly' ? 0.7 : 0.6];
  }

  let cv = null, cx = null, W = 0, H = 0, dpr = 1, S = null, key = '', raf = 0, lastT = 0, running = false;
  const still = root.matchMedia ? root.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const rnd = (a, b) => a + Math.random() * (b - a);

  // A soft cumulus: a flat, wide base with billows piled higher in the middle, blurred together.
  function cloudSprite(rgb, seed) {
    const c = document.createElement('canvas');
    c.width = 520; c.height = 220;
    const g = c.getContext('2d');
    if ('filter' in g) g.filter = 'blur(7px)';
    const puff = (x, y, r, a) => {
      const rg = g.createRadialGradient(x, y - r * 0.25, r * 0.15, x, y, r);
      rg.addColorStop(0, `rgba(${rgb},${a})`); rg.addColorStop(0.65, `rgba(${rgb},${a * 0.6})`); rg.addColorStop(1, `rgba(${rgb},0)`);
      g.fillStyle = rg; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    };
    // base
    g.save(); g.translate(260, 168); g.scale(1, 0.3);
    const base = g.createRadialGradient(0, 0, 0, 0, 0, 200);
    base.addColorStop(0, `rgba(${rgb},0.75)`); base.addColorStop(0.7, `rgba(${rgb},0.4)`); base.addColorStop(1, `rgba(${rgb},0)`);
    g.fillStyle = base; g.beginPath(); g.arc(0, 0, 200, 0, Math.PI * 2); g.fill(); g.restore();
    // billows, biggest and highest near the middle
    const n = 16 + seed * 4;
    for (let i = 0; i < n; i++) {
      const k = 0.08 + 0.84 * Math.random(), hump = Math.sin(k * Math.PI);
      const r = 22 + hump * rnd(26, 50);
      puff(60 + k * 400, 165 - hump * rnd(18, 52) - r * 0.25, r, 0.55 + 0.3 * hump);
    }
    return c;
  }

  function build() {
    const { phase, group, rain } = S;
    const area = Math.max(0.45, Math.min(1.6, W * H / (1400 * 900)));
    const [rgb, alpha] = cloudLook(phase, group);
    const sprites = [0, 1, 2].map(i => cloudSprite(rgb, i));
    const nClouds = { clear: 0, partly: 4, cloudy: 9, wet: 9, storm: 10, snow: 8, fog: 4 }[group];
    S.clouds = Array.from({ length: Math.round(nClouds * Math.sqrt(area)) }, () => {
      const s = rnd(0.55, 1.5);
      return { img: sprites[Math.floor(Math.random() * 3)], x: rnd(-0.3, 1.1) * W, y: rnd(-0.08, group === 'partly' ? 0.4 : 0.55) * H, s, v: rnd(4, 9) * (0.6 + s * 0.5), a: alpha * rnd(0.7, 1) };
    }).sort((a, b) => a.s - b.s);
    S.fog = group === 'fog' ? Array.from({ length: 5 }, (_, i) => ({ y: (0.25 + i * 0.16) * H, x: rnd(0, W), w: rnd(0.7, 1.2) * W, v: rnd(3, 8), rgb: phase === 'night' ? '110,120,140' : '226,230,238' })) : [];
    const starN = phase === 'night' ? { clear: 170, partly: 90, cloudy: 0, fog: 0 }[group] || 0 : (phase === 'dawn' || phase === 'dusk') && group === 'clear' ? 30 : 0;
    S.stars = Array.from({ length: Math.round(starN * area) }, () => ({ x: Math.random() * W, y: Math.pow(Math.random(), 1.4) * H * 0.75, r: rnd(0.4, 1.4), p: rnd(0, 6.3), sp: rnd(0.4, 1.6) }));
    const rainK = group === 'storm' ? 1 : group === 'wet' ? Math.max(0.25, Math.min(1, (rain || 0.3) / 1.6)) : 0;
    S.drops = Array.from({ length: Math.round(260 * rainK * area) }, () => ({ x: rnd(-0.1, 1.1) * W, y: rnd(0, H), l: rnd(12, 26), v: rnd(750, 1150), z: Math.floor(Math.random() * 3) }));
    S.flakes = group === 'snow' ? Array.from({ length: Math.round(150 * area) }, () => ({ x: Math.random() * W, y: Math.random() * H, r: rnd(1, 3.2), v: rnd(28, 80), p: rnd(0, 6.3), sw: rnd(0.4, 1.2) })) : [];
    S.flash = 0; S.nextFlash = performance.now() + rnd(3000, 7000);
  }

  function draw(t, dt) {
    const { phase, group } = S;
    cx.clearRect(0, 0, W, H);
    // sun or moon glow
    if (phase === 'day' && (group === 'clear' || group === 'partly')) glow(W * 0.82, H * 0.1, Math.max(W, H) * 0.55, '255,244,214', 0.38);
    else if (phase === 'day') glow(W * 0.78, H * 0.05, Math.max(W, H) * 0.5, '255,255,255', 0.1);
    else if (phase === 'dawn' || phase === 'dusk') glow(phase === 'dawn' ? W * 0.2 : W * 0.8, H * 1.02, Math.max(W, H) * 0.7, '255,170,120', group === 'clear' || group === 'partly' ? 0.4 : 0.18);
    else if (group === 'clear' || group === 'partly') { glow(W * 0.84, H * 0.13, 150, '210,220,255', 0.16); disc(W * 0.84, H * 0.13, 15); }
    // stars
    for (const s of S.stars) {
      cx.globalAlpha = 0.35 + 0.55 * Math.pow(Math.sin(t * 0.001 * s.sp + s.p), 2);
      cx.fillStyle = '#fff'; cx.beginPath(); cx.arc(s.x, s.y, s.r, 0, 6.283); cx.fill();
    }
    cx.globalAlpha = 1;
    // fog banks
    for (const f of S.fog) {
      f.x += f.v * dt; if (f.x - f.w > W) f.x = -f.w * 0.5;
      cx.save(); cx.translate(f.x, f.y); cx.scale(1, 0.18);
      const g = cx.createRadialGradient(0, 0, 0, 0, 0, f.w);
      g.addColorStop(0, `rgba(${f.rgb},0.28)`); g.addColorStop(1, `rgba(${f.rgb},0)`);
      cx.fillStyle = g; cx.beginPath(); cx.arc(0, 0, f.w, 0, 6.283); cx.fill(); cx.restore();
    }
    // clouds drift left to right; nearer (bigger) ones move faster
    for (const c of S.clouds) {
      c.x += c.v * dt;
      const w = 520 * c.s, h = 220 * c.s;
      if (c.x > W + 20) { c.x = -w - rnd(0, 200); c.y = rnd(-0.08, 0.5) * H; }
      cx.globalAlpha = c.a; cx.drawImage(c.img, c.x, c.y, w, h);
    }
    cx.globalAlpha = 1;
    // rain, in three depths so each depth is one stroke
    if (S.drops.length) {
      for (let z = 0; z < 3; z++) {
        cx.strokeStyle = `rgba(200,222,255,${0.16 + z * 0.1})`; cx.lineWidth = 0.8 + z * 0.35; cx.beginPath();
        for (const d of S.drops) {
          if (d.z !== z) continue;
          d.y += d.v * dt * (0.75 + z * 0.15); d.x -= d.v * dt * 0.12;
          if (d.y > H) { d.y = -d.l; d.x = rnd(-0.05, 1.15) * W; }
          cx.moveTo(d.x, d.y); cx.lineTo(d.x + d.l * 0.12, d.y - d.l);
        }
        cx.stroke();
      }
    }
    // snow
    if (S.flakes.length) {
      cx.fillStyle = 'rgba(255,255,255,0.85)'; cx.beginPath();
      for (const f of S.flakes) {
        f.y += f.v * dt; f.x += Math.sin(t * 0.001 * f.sw + f.p) * 18 * dt;
        if (f.y > H + 4) { f.y = -4; f.x = Math.random() * W; }
        cx.moveTo(f.x + f.r, f.y); cx.arc(f.x, f.y, f.r, 0, 6.283);
      }
      cx.fill();
    }
    // lightning: a soft, brief brightening every 5 to 12 seconds
    if (S.group === 'storm' && !still.matches) {
      if (t > S.nextFlash) { S.flash = 1; S.nextFlash = t + rnd(5000, 12000); }
      if (S.flash > 0) {
        cx.fillStyle = `rgba(220,230,255,${(0.2 * S.flash * (0.55 + 0.45 * Math.abs(Math.sin(S.flash * 9)))).toFixed(3)})`;
        cx.fillRect(0, 0, W, H);
        S.flash = Math.max(0, S.flash - dt * 2.4);
      }
    }
  }
  function glow(x, y, r, rgb, a) {
    const g = cx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(${rgb},${a})`); g.addColorStop(1, `rgba(${rgb},0)`);
    cx.fillStyle = g; cx.fillRect(0, 0, W, H);
  }
  function disc(x, y, r) {
    const g = cx.createRadialGradient(x - r * 0.3, y - r * 0.3, 0, x, y, r);
    g.addColorStop(0, '#fffdf2'); g.addColorStop(1, '#e8e2c6');
    cx.fillStyle = g; cx.beginPath(); cx.arc(x, y, r, 0, 6.283); cx.fill();
  }

  const moving = () => S && (S.clouds.length || S.stars.length || S.drops.length || S.flakes.length || S.fog.length);
  function frame(t) {
    raf = 0;
    if (!running) return;
    raf = requestAnimationFrame(frame);
    if (t - lastT < 32) return; // about 30 frames a second is plenty for weather
    const dt = Math.min(0.1, (t - (lastT || t)) / 1000);
    lastT = t;
    draw(t, dt);
  }
  function start() {
    if (!S || !cx) return;
    if (still.matches || !moving()) { running = false; draw(performance.now(), 0); return; }
    running = true; lastT = 0;
    if (!raf) raf = requestAnimationFrame(frame);
  }
  function stop() { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; }

  function resize(force) {
    const r = cv.getBoundingClientRect();
    if (!force && Math.abs(r.width - W) < 2 && Math.abs(r.height - H) < 120) return; // ignore phone address-bar jiggle
    W = r.width; H = r.height; dpr = Math.min(root.devicePixelRatio || 1, 1.5);
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (S) { build(); start(); }
  }
  function init() {
    cv = document.getElementById('sky');
    if (!cv || !cv.getContext) return false;
    cx = cv.getContext('2d');
    resize(true);
    root.addEventListener('resize', () => resize(false));
    document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
    if (still.addEventListener) still.addEventListener('change', () => { stop(); start(); });
    return true;
  }

  // Preview any sky with #sky=phase:condition, for example #sky=night:thunder.
  function override() {
    const m = /sky=(day|dawn|dusk|night):([a-z-]+)/.exec(root.location ? root.location.hash : '');
    return m ? { phase: m[1], cond: m[2] } : null;
  }

  function set(phase, cond, rain) {
    const o = override();
    if (o) { phase = o.phase; cond = o.cond; }
    const group = GROUP[cond] || 'cloudy';
    const pal = PAL[phase][group];
    const st = document.documentElement.style;
    st.setProperty('--sky1', pal[0]); st.setProperty('--sky2', pal[1]); st.setProperty('--sky3', pal[2]);
    const meta = document.querySelector('meta[name=theme-color]');
    if (meta) meta.setAttribute('content', pal[0]);
    document.documentElement.dataset.sky = phase + ' ' + group;
    const k = phase + group + (group === 'wet' ? Math.round((rain || 0) * 2) : '');
    if (k === key) return;
    key = k;
    if (!cx && !init()) return;
    stop();
    S = { phase, group, rain };
    build(); start();
  }

  root.Sky = { set, sunAlt, phaseAt, GROUP };
})(typeof window !== 'undefined' ? window : globalThis);
