/* Sky Globe test suite. Load in the app page (served by server.js) with:
 *   await import('/tests/perf-test.js')   then   await __T.<test>()
 * Each test returns plain numbers so "before" and "after" runs can be compared.
 */
(() => {
  const S = () => window.__sky;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  const $ = (id) => document.getElementById(id);
  const cv = () => $('planes');

  // ---- helpers ----
  function stats(arr) {
    const a = [...arr].sort((x, y) => x - y);
    const avg = a.reduce((s, v) => s + v, 0) / a.length;
    return { frames: a.length, avgMs: +avg.toFixed(1), fps: Math.round(1000 / avg), p95Ms: +a[Math.floor(a.length * 0.95)].toFixed(1), worstMs: +a[a.length - 1].toFixed(1) };
  }
  async function waitFor(fn, timeoutMs, stepMs = 100) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeoutMs) { if (fn()) return Math.round(performance.now() - t0); await sleep(stepMs); }
    return null;
  }
  function apiEntries(since) {
    return performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/') && e.startTime >= since);
  }

  // ---- 1. start-up ----
  async function startup() {
    const t = await waitFor(() => performance.getEntriesByName('first-aircraft').length, 30000);
    const g = performance.getEntriesByName('globe-ready')[0];
    const a = performance.getEntriesByName('first-aircraft')[0];
    return { globeReadyMs: g ? Math.round(g.startTime) : null, firstAircraftMs: a ? Math.round(a.startTime) : null, timedOut: t === null };
  }

  // ---- 2. smoothness while spinning ----
  async function dragFps(ms = 3000) {
    const deltas = []; let last = performance.now(), run = true;
    (function f(t) { if (!run) return; deltas.push(t - last); last = t; requestAnimationFrame(f); })(last);
    const c = S().cost; c.globe.length = 0; c.planes.length = 0;
    let x = 120, y = 420;
    cv().dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: x, clientY: y, bubbles: true }));
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      x += 3; if (x > 300) x = 60;
      cv().dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: x, clientY: y, bubbles: true }));
      await frame();
    }
    cv().dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: x, clientY: y, bubbles: true }));
    run = false; deltas.shift();
    const avg = (a) => (a.length ? +(a.reduce((s, v) => s + v, 0) / a.length).toFixed(2) : 0);
    const work = { globeDrawsPerSec: +(c.globe.length / (ms / 1000)).toFixed(1), globeDrawMs: avg(c.globe), planesDrawsPerSec: +(c.planes.length / (ms / 1000)).toFixed(1), planesDrawMs: avg(c.planes) };
    work.drawMsPerSecond = Math.round(work.globeDrawsPerSec * work.globeDrawMs + work.planesDrawsPerSec * work.planesDrawMs);
    await sleep(1500);
    return { ...stats(deltas), ...work };
  }
  async function fps() {
    const out = {};
    for (const [name, ppd] of [['globe', 0], ['region', 30], ['closeUp', 110]]) {
      S().flyTo(48, 8, ppd, 1);
      await sleep(2500);
      out[name] = await dragFps(3000);
    }
    return out;
  }

  // ---- 3. idle work (battery): how many frames does the page draw when nothing moves? ----
  async function idle() {
    let n = 0, run = true;
    await sleep(1500);
    const c = S().cost; c.globe.length = 0; c.planes.length = 0;
    (function f() { if (!run) return; n++; requestAnimationFrame(f); })();
    // count only frames the app itself asks for: measure via long sample of rAF callbacks is the closest proxy
    const longTasks = [];
    const po = new PerformanceObserver((l) => l.getEntries().forEach((e) => longTasks.push(e.duration)));
    try { po.observe({ type: 'longtask', buffered: false }); } catch { /* not supported */ }
    const cpu0 = performance.now(); let busy = 0;
    // sample main-thread busyness: how late do 50ms timers fire?
    for (let i = 0; i < 60; i++) { const t = performance.now(); await sleep(50); busy += Math.max(0, performance.now() - t - 50); }
    run = false; po.disconnect();
    const secs = (performance.now() - cpu0) / 1000;
    const sum = (a) => a.reduce((s, v) => s + v, 0);
    return { drawsPerSec: +((c.globe.length + c.planes.length) / secs).toFixed(1), drawMsPerSecond: Math.round((sum(c.globe) + sum(c.planes)) / secs), seconds: +((performance.now() - cpu0) / 1000).toFixed(1), avgTimerLagMs: +(busy / 60).toFixed(2), longTasks: longTasks.length };
  }

  // ---- 4. how fast do aircraft appear after moving to a new place? ----
  async function relocate(lat, lon, ppd, settleMs = 20000) {
    const t0 = performance.now();
    S().flyTo(lat, lon, ppd, 1);
    // let the jump land before counting, so planes from the old place aren't counted
    await frame(); await frame(); await frame();
    const samples = [];
    while (performance.now() - t0 < settleMs) { samples.push([performance.now() - t0, S().visibleCount()]); await sleep(100); }
    const final = samples[samples.length - 1][1];
    const when = (f) => { const s = samples.find(f); return s ? Math.round(s[0]) : null; };
    return { firstMs: when((s) => s[1] >= 1), tenMs: when((s) => s[1] >= 10), reach90pctMs: final ? when((s) => s[1] >= final * 0.9) : null, finalCount: final };
  }
  async function relocation() {
    const out = {};
    const places = [
      ['NewYork_close', 40.7, -74.0, 110],
      ['Tokyo_close', 35.6, 139.7, 110],
      ['Dubai_close', 25.25, 55.36, 110],
      ['SaoPaulo_close', -23.5, -46.6, 110],
    ];
    for (const [name, lat, lon, ppd] of places) out[name] = await relocate(lat, lon, ppd, 15000);
    return out;
  }
  async function relocationGlobe() {
    const out = {};
    // zoomed all the way out: does the wider view fill in, and how fast?
    for (const [name, lat, lon] of [['USA_globe', 39, -98], ['India_globe', 22, 79]]) {
      const t0 = performance.now();
      S().flyTo(lat, lon, 0, 1);
      await frame(); await frame(); await frame();
      const samples = [];
      const first = await waitFor(() => S().visibleCount() >= 1, 20000);
      while (performance.now() - t0 < 40000) { samples.push([performance.now() - t0, S().visibleCount()]); await sleep(1000); }
      const final = samples[samples.length - 1][1];
      const t90 = samples.find((s) => s[1] >= final * 0.9);
      out[name] = { firstMs: first, reach90pctMs: t90 ? Math.round(t90[0]) : null, countAt10s: (samples.find((s) => s[0] >= 10000) || [0, 0])[1], countAt40s: final };
    }
    return out;
  }

  // ---- 5. data use ----
  async function data(ppd, seconds = 60, lat = 48, lon = 8) {
    S().flyTo(lat, lon, ppd, 1);
    await sleep(3000);
    const since = performance.now();
    await sleep(seconds * 1000);
    const e = apiEntries(since);
    const transfer = e.reduce((s, x) => s + x.transferSize, 0);
    const decoded = e.reduce((s, x) => s + x.decodedBodySize, 0);
    const perHour = (b) => Math.round(b / seconds * 3600 / 1048576);
    return { requests: e.length, transferKB: Math.round(transfer / 1024), uncompressedKB: Math.round(decoded / 1024), transferMBperHour: perHour(transfer), uncompressedMBperHour: perHour(decoded) };
  }

  // ---- 6. functional checks ----
  async function functional() {
    const r = {};
    const errs0 = window.__errCount || 0;
    S().flyTo(51.47, -0.45, 110, 1);
    await waitFor(() => S().visibleCount() >= 5, 15000);
    await sleep(1500);
    // tap a plane
    const p = S().planeOnScreen();
    if (p) {
      cv().dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: p.x, clientY: p.y, bubbles: true }));
      cv().dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: p.x, clientY: p.y, bubbles: true }));
      await sleep(600);
    }
    r.tapSelects = !!p && S().selected() === p.hex && !$('detail').classList.contains('hidden');
    r.detailHasRows = $('rows').children.length >= 3;
    $('btnFollow').click(); await sleep(1500);
    r.followOn = S().following() && $('btnFollow').classList.contains('on');
    $('btnFollow').click();
    $('btnClose').click(); await sleep(300);
    r.closeWorks = S().selected() === null && $('detail').classList.contains('hidden');
    // search
    const sample = await fetch('/api/fi/lat/50/lon/8/dist/150').then((x) => x.json()).catch(() => null);
    const target = sample && (sample.aircraft || sample.ac || []).find((a) => a.flight && a.flight.trim());
    if (target) {
      $('btnSearch').click(); $('q').value = target.flight.trim(); $('search').requestSubmit();
      await waitFor(() => S().selected() === target.hex.toLowerCase(), 15000);
    }
    r.searchFinds = !!target && S().selected() === target.hex.toLowerCase();
    $('btnClose').click();
    await sleep(1800);            // let the search fly-over finish
    // zoom buttons
    const z0 = S().zoom(); $('btnIn').click(); await sleep(700);
    r.zoomInWorks = S().zoom() > z0 * 1.5;
    $('btnOut').click(); await sleep(700);
    r.zoomOutWorks = Math.abs(S().zoom() - z0) / z0 < 0.1;
    // options menu + ground toggle
    $('btnMenu').click(); await sleep(200);
    r.menuOpens = !$('menu').classList.contains('hidden');
    const before = S().visibleCount();
    $('optGround').click(); await sleep(400);
    const withGround = S().visibleCount();
    $('optGround').click(); $('btnMenu').click();
    r.groundToggleChangesCount = withGround >= before;
    r.stats = { inView: $('sCount').textContent, worldwide: $('sWorld').textContent };
    r.newConsoleErrors = (window.__errCount || 0) - errs0;
    return r;
  }

  window.__errCount = window.__errCount || 0;
  if (!window.__errHooked) {
    window.__errHooked = true;
    window.addEventListener('error', () => window.__errCount++);
    window.addEventListener('unhandledrejection', () => window.__errCount++);
  }

  window.__T = { startup, fps, idle, relocation, relocationGlobe, data, functional, dragFps };
})();
