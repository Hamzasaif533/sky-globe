/* Sky Globe — personal live flight tracker on a dotted 3D globe.
 * Data: adsb.fi open data (primary), adsb.lol (fallback). Both are free community ADS-B networks.
 * In a browser the calls go through server.js (/api/...) because the APIs send no CORS headers.
 * Inside the APK (Capacitor) the calls go straight to the APIs.
 *
 * Performance design (see README):
 *  - Land dots are generated once per zoom level in small tiles and cached as 3D unit vectors.
 *    Each frame only rotates them (a few multiplications per dot) instead of testing a land map.
 *  - The globe is drawn with WebGL (one draw call for all dots); Canvas 2D is the fallback.
 *  - Frames are only drawn when something changes; nothing runs while the globe is still.
 *  - Data refresh adapts to zoom, refetches only what's needed, and starts loading the
 *    destination as soon as a fly-to begins.
 */
(() => {
  'use strict';

  // ---------- config ----------
  const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const SOURCES = {
    fi: {
      name: 'adsb.fi',
      base: NATIVE ? 'https://opendata.adsb.fi/api/v2/' : '/api/fi/',
      area: (lat, lon, nm) => `lat/${lat}/lon/${lon}/dist/${nm}`,
      hex: (h) => `hex/${h}`,
      callsign: (c) => `callsign/${c}`,
      reg: (r) => `registration/${r}`,
      mil: () => 'mil',
      sqk: (c) => `sqk/${c}`,
    },
    lol: {
      name: 'adsb.lol',
      base: NATIVE ? 'https://api.adsb.lol/v2/' : '/api/lol/',
      area: (lat, lon, nm) => `point/${lat}/${lon}/${nm}`,
      hex: (h) => `hex/${h}`,
      callsign: (c) => `callsign/${c}`,
      reg: (r) => `reg/${r}`,
      mil: () => 'mil',
      sqk: (c) => `sqk/${c}`,
    },
  };
  const ORDER = ['fi', 'lol'];          // adsb.lol only allows ~500 requests a day, so it's the backup
  const MIN_GAP_MS = 1100;              // adsb.fi asks for at most 1 request per second
  const MAX_NM = 250;
  const RING_NM = 420;                  // distance of the extra circles loaded when zoomed out
  const STALE_MS = 240000;              // safety net; planes are normally removed when their area is refreshed
  const TRAIL_MAX = 400;
  const LAND = { coarse: 'https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/land-110m.json', fine: 'https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/land-50m.json' };
  const ZOOM_MIN = 0.85, ZOOM_MAX = 160;
  const RED = '#e5372b', INK = '#121212';
  const KEEP = ['hex', 'flight', 'r', 't', 'desc', 'ownOp', 'alt_baro', 'alt_geom', 'gs', 'track', 'true_heading',
    'baro_rate', 'geom_rate', 'squawk', 'emergency', 'category', 'lat', 'lon', 'seen_pos', 'src', 'country',
    'ias', 'tas', 'mach', 'wd', 'ws', 'oat', 'tat', 'nav_altitude_mcp', 'nav_altitude_fms', 'nav_heading', 'nav_qnh',
    'mag_heading', 'type', 'rssi', 'year', 'dbFlags'];
  // Whole world in one call (OpenSky, free account). In a browser the test server adds the login;
  // in the APK the app logs in itself with the keys the build put in config.js.
  const OSKY = { base: '/api/osky/', world: 'states/all?extended=1' };
  // Keys typed in the app (saved on the phone) win over keys built into config.js
  const validKeys = (k) => (k && k.clientId && k.clientSecret ? { clientId: String(k.clientId).trim(), clientSecret: String(k.clientSecret).trim() } : null);
  const userKeys = () => { try { return validKeys(JSON.parse(localStorage.getItem('oskyKeys1'))); } catch { return null; } };
  const builtKeys = validKeys(window.SKY_CONFIG && window.SKY_CONFIG.opensky);
  let OSKY_KEYS = userKeys() || builtKeys;
  let osTok = null, osTokExp = 0, osTokWait = null;
  async function osLogin(k) {
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: k.clientId, client_secret: k.clientSecret }).toString();
    const r = await fetch('https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
      { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const j = await r.json().catch(() => ({}));
    if (!j.access_token) { const e = new Error('OpenSky login failed'); e.status = r.status; throw e; }
    return j;
  }
  function osToken() {
    if (osTok && Date.now() < osTokExp - 60000) return Promise.resolve(osTok);
    if (!osTokWait) {
      osTokWait = (async () => {
        const j = await osLogin(OSKY_KEYS);
        osTok = j.access_token; osTokExp = Date.now() + (j.expires_in || 1800) * 1000;
        return osTok;
      })().finally(() => { osTokWait = null; });
    }
    return osTokWait;
  }
  // returns { ok, status, left, json() } the same way in the browser (via the test server) and in the APK
  async function oskyFetch(path, opts = {}) {
    if (!NATIVE) {
      const r = await fetch(OSKY.base + path, opts);
      return { ok: r.ok, status: r.status, left: r.headers.get('X-Credits-Left'), json: () => r.json() };
    }
    if (!OSKY_KEYS) return { ok: false, status: 503, left: null, json: async () => ({}) };
    const tok = await osToken();
    const r = await fetch('https://opensky-network.org/api/' + path, { ...opts, headers: { Authorization: 'Bearer ' + tok } });
    if (r.status === 401) osTok = null;                // token expired early: log in again next time
    return { ok: r.ok, status: r.status, left: r.headers.get('x-rate-limit-remaining'), json: () => r.json() };
  }
  const WORLD_MS = { globe: 45000, region: 20000 };   // planes barely move on screen between these when zoomed out
  const OS_CAT = { 2: 'A1', 3: 'A2', 4: 'A3', 5: 'A4', 6: 'A5', 7: 'A6', 8: 'A7', 9: 'B1', 10: 'B2', 11: 'B3', 12: 'B4', 14: 'B6', 15: 'B7', 16: 'C1', 17: 'C2' };

  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
  };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const RAD = Math.PI / 180;

  // ---------- settings ----------
  let showGround = store.get('ground', false);
  let spinIdle = store.get('spin', false);
  let saver = store.get('saver', false);
  const reduceMotion = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const animOK = () => !saver && !reduceMotion;

  // ======================================================================
  //  View + fast orthographic projection (no library calls per point)
  // ======================================================================
  const gCanvas = $('globe');
  const pCanvas = $('planes'), pCtx = pCanvas.getContext('2d');

  const savedView = store.get('globeView', { lon: 10, lat: 35, zoom: 1 });
  let rot = [-savedView.lon, -savedView.lat];
  let zoom = clamp(savedView.zoom, ZOOM_MIN, ZOOM_MAX);
  let W = 0, H = 0, DPR = 1, baseR = 200;
  // V holds everything the projection needs for the current frame
  const V = { lam0: 0, phi0: 0, sL: 0, cL: 1, sP: 0, cP: 1, R: 200, tx: 0, ty: 0 };

  // keep longitude in -180..180 however far the globe has been spun (the API rejects anything else)
  const viewCenterLonLat = () => [((-rot[0] + 540) % 360 + 360) % 360 - 180, -rot[1]];
  const pxPerDeg = () => V.R * RAD;
  const zoomForPpd = (ppd) => ppd / (baseR * RAD);
  const CLOSE_PPD = 110;

  function viewCenterPx() {
    if (W >= 760) return [(W - 392) / 2, H / 2 + 20];
    const top = 70, bottom = $('side').offsetHeight + 24;
    return [W / 2, top + (H - top - bottom) / 2];
  }

  function updateView() {
    const [lam0, phi0] = viewCenterLonLat();
    const [tx, ty] = viewCenterPx();
    V.lam0 = lam0; V.phi0 = phi0;
    V.sL = Math.sin(lam0 * RAD); V.cL = Math.cos(lam0 * RAD);
    V.sP = Math.sin(phi0 * RAD); V.cP = Math.cos(phi0 * RAD);
    V.R = baseR * zoom; V.tx = tx; V.ty = ty;
    globeDirty = planesDirty = true;
    requestRender();
  }

  // Project a unit vector. Writes screen x,y into out and returns cos(angle from view centre): > 0 means front side.
  function projXYZ(x, y, z, out) {
    const a = x * V.cL + y * V.sL;
    const b = y * V.cL - x * V.sL;
    out[0] = V.tx + V.R * b;
    out[1] = V.ty - V.R * (V.cP * z - V.sP * a);
    return V.sP * z + V.cP * a;
  }
  function projLL(lat, lon, out) {
    const cl = Math.cos(lat * RAD);
    return projXYZ(cl * Math.cos(lon * RAD), cl * Math.sin(lon * RAD), Math.sin(lat * RAD), out);
  }
  // Screen-space angle of a compass heading at a point (for rotating plane icons).
  function screenHeading(lat, lon, hdg) {
    const sl = Math.sin(lat * RAD), cl = Math.cos(lat * RAD), so = Math.sin(lon * RAD), co = Math.cos(lon * RAD);
    const sh = Math.sin(hdg * RAD), ch = Math.cos(hdg * RAD);
    // north and east unit vectors at the point, combined by heading
    const dx = -sl * co * ch - so * sh, dy = -sl * so * ch + co * sh, dz = cl * ch;
    const a = dx * V.cL + dy * V.sL, b = dy * V.cL - dx * V.sL;
    return Math.atan2(-(V.cP * dz - V.sP * a), b) + Math.PI / 2;
  }
  function visibleAngle() {
    const halfDiag = Math.hypot(Math.max(V.tx, W - V.tx), Math.max(V.ty, H - V.ty));
    return halfDiag >= V.R ? 90 : Math.asin(halfDiag / V.R) / RAD;
  }

  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, saver ? 1 : 2);
    W = window.innerWidth; H = window.innerHeight;
    for (const c of [gCanvas, pCanvas]) { c.width = Math.round(W * DPR); c.height = Math.round(H * DPR); }
    const usableW = W >= 760 ? W - 392 : W;
    baseR = Math.min(usableW * 0.44, H * 0.33);
    setSideHeight();
    if (renderer) renderer.resize();
    updateView();
  }

  // ======================================================================
  //  Land: raster mask -> cached dot tiles
  // ======================================================================
  let land = null, LW = 0, LH = 0, landRes = 0;

  async function loadLand(url, w) {
    const topo = await (await fetch(url)).json();
    const geo = topojson.feature(topo, topo.objects.land);
    const h = w / 2;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    const eq = d3.geoEquirectangular().scale(w / (2 * Math.PI)).translate([w / 2, h / 2]).precision(0.1);
    g.fillStyle = '#000';
    g.beginPath(); d3.geoPath(eq, g)(geo); g.fill();
    const px = g.getImageData(0, 0, w, h).data;
    const m = new Uint8Array(w * h);
    for (let i = 0; i < m.length; i++) m[i] = px[i * 4 + 3] > 110 ? 1 : 0;
    if (w <= landRes) return;          // a finer map already arrived
    land = m; LW = w; LH = h; landRes = w;
    tiles.clear(); lastTileKey = '';
    globeDirty = true; requestRender();
  }
  function isLand(lon, lat) {
    let x = Math.floor((lon + 180) / 360 * LW) % LW; if (x < 0) x += LW;
    const y = clamp(Math.floor((90 - lat) / 180 * LH), 0, LH - 1);
    return land[y * LW + x] === 1;
  }

  // Dot spacing levels: d = 2^(lvl/2) degrees. Tiles are TILE_CELLS dots wide.
  const TILE_CELLS = 40;
  const tiles = new Map();              // key -> Float32Array of x,y,z unit vectors (land dots only)
  const levelDeg = (lvl) => Math.pow(2, lvl / 2);

  function buildTile(lvl, ti, tj) {
    const d = levelDeg(lvl), T = d * TILE_CELLS;
    const lat0 = -90 + ti * T, lon0 = -180 + tj * T;
    const out = [];
    const latA = Math.max(lat0, -89.5), latB = Math.min(lat0 + T, 89.5);
    for (let m = Math.ceil(latA / d); m * d < latB; m++) {
      const lat = m * d;
      const cl = Math.cos(lat * RAD), sl = Math.sin(lat * RAD);
      const dl = d / Math.max(cl, 0.03);
      const lonB = Math.min(lon0 + T, 180);
      for (let k = Math.ceil((lon0 + 180) / dl); -180 + k * dl < lonB; k++) {
        const lon = -180 + k * dl;
        if (!isLand(lon, lat)) continue;
        out.push(cl * Math.cos(lon * RAD), cl * Math.sin(lon * RAD), sl);
      }
    }
    return new Float32Array(out);
  }

  function getTile(lvl, ti, tj) {
    const key = `${lvl}|${ti}|${tj}`;
    let t = tiles.get(key);
    if (t) { tiles.delete(key); tiles.set(key, t); return t; }      // keep recently used tiles last
    t = buildTile(lvl, ti, tj);
    tiles.set(key, t);
    if (tiles.size > 900) tiles.delete(tiles.keys().next().value);  // drop the least recently used
    return t;
  }

  let lastTileKey = '', lastTiles = [];
  // The tiles that can be on screen for the current view at level lvl.
  function visibleTiles(lvl) {
    const d = levelDeg(lvl), T = d * TILE_CELLS;
    const ang = visibleAngle() + T * 0.75;
    const nI = Math.ceil(180 / T), nJ = Math.ceil(360 / T);
    const iA = Math.max(0, Math.floor((V.phi0 - ang + 90) / T)), iB = Math.min(nI - 1, Math.floor((V.phi0 + ang + 90) / T));
    const list = [];
    for (let i = iA; i <= iB; i++) {
      const latLo = -90 + i * T, latHi = latLo + T;
      const nearEq = latLo > 0 ? latLo : latHi < 0 ? -latHi : 0;
      const cl = Math.cos(Math.min(89, nearEq) * RAD);
      const half = ang >= 85 ? 180 : Math.min(180, ang / Math.max(cl, 0.02) + T);
      if (half >= 180) { for (let j = 0; j < nJ; j++) list.push(i, j); continue; }
      const jA = Math.floor((V.lam0 - half + 180) / T), jB = Math.floor((V.lam0 + half + 180) / T);
      for (let jj = jA; jj <= jB; jj++) list.push(i, ((jj % nJ) + nJ) % nJ);
    }
    const key = lvl + ':' + list.join(',');
    if (key === lastTileKey) return { key, arrays: lastTiles, changed: false };
    const arrays = [];
    for (let n = 0; n < list.length; n += 2) arrays.push(getTile(lvl, list[n], list[n + 1]));
    lastTileKey = key; lastTiles = arrays;
    return { key, arrays, changed: true };
  }

  function dotLevel(coarser) {
    const want = (W < 600 ? 5 : 6) / pxPerDeg();
    return Math.floor(2 * Math.log2(want)) + (coarser ? 1 : 0);
  }

  // ======================================================================
  //  Globe renderers: WebGL (main) and Canvas 2D (fallback)
  // ======================================================================
  function makeWebGL() {
    const gl = gCanvas.getContext('webgl', { antialias: false, alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: false });
    if (!gl) return null;
    const sh = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = (vs, fs) => {
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      return p;
    };
    try {
      // dots: rotate + project each unit vector on the GPU
      const dots = prog(`
        precision highp float;
        attribute vec3 p;
        uniform vec4 rot;   // sinLam, cosLam, sinPhi, cosPhi
        uniform vec3 tr;    // radius, centreX, centreY (CSS px)
        uniform vec2 res;   // viewport (CSS px)
        uniform float dotR, dpr;
        varying float a;
        void main() {
          float A = p.x * rot.y + p.y * rot.x;
          float B = p.y * rot.y - p.x * rot.x;
          float c = rot.z * p.z + rot.w * A;
          if (c <= 0.02) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; a = 0.0; return; }
          float sx = tr.y + tr.x * B;
          float sy = tr.z - tr.x * (rot.w * p.z - rot.z * A);
          gl_Position = vec4(sx / res.x * 2.0 - 1.0, 1.0 - sy / res.y * 2.0, 0.0, 1.0);
          gl_PointSize = 2.0 * dotR * (0.45 + 0.55 * sqrt(c)) * dpr + 1.0;
          a = 0.2 + 0.72 * smoothstep(0.02, 0.6, c);
        }`, `
        precision mediump float;
        varying float a;
        uniform float edge;
        uniform vec4 dotCol;   // colour + strength (dark dots on white, light dots on dark)
        void main() {
          float r = length(gl_PointCoord - 0.5);
          float k = a * dotCol.a * (1.0 - smoothstep(0.5 - edge, 0.5, r));
          if (k <= 0.0) discard;
          gl_FragColor = vec4(dotCol.rgb * k, k);
        }`);
      // disc: a full-screen quad shaded as the globe's body
      const disc = prog(`
        attribute vec2 q; varying vec2 v;
        void main() { v = q; gl_Position = vec4(q, 0.0, 1.0); }`, `
        #ifdef GL_FRAGMENT_PRECISION_HIGH
        precision highp float;
        #else
        precision mediump float;
        #endif
        varying vec2 v;
        uniform vec3 tr; uniform vec2 res;
        uniform vec3 c0, c1, rimCol;   // lit side, shaded side, edge colour
        void main() {
          vec2 px = vec2((v.x * 0.5 + 0.5) * res.x, (0.5 - v.y * 0.5) * res.y);
          vec2 d = (px - tr.yz) / tr.x;
          float r = length(d);
          if (r > 1.0 + 1.5 / tr.x) discard;
          float edge = 1.0 - smoothstep(1.0 - 1.0 / tr.x, 1.0 + 1.0 / tr.x, r);
          float shade = clamp(length(d - vec2(-0.35, -0.4)) / 1.3, 0.0, 1.0);
          vec3 col = mix(c0, c1, shade);
          float rim = smoothstep(1.0 - 2.5 / tr.x, 1.0, r) * 0.12;
          col = mix(col, rimCol, rim);
          gl_FragColor = vec4(col * edge, edge);
        }`);
      // plane dots (zoomed out): same projection; drawn in two passes, white halos then colour,
      // so busy areas stay readable as separate red dots
      const pts = prog(`
        precision highp float;
        attribute vec4 p;   // unit vector + kind (0 airborne, 1 on the ground)
        uniform vec4 rot; uniform vec3 tr; uniform vec2 res; uniform float size;
        varying float kind;
        void main() {
          float A = p.x * rot.y + p.y * rot.x;
          float B = p.y * rot.y - p.x * rot.x;
          float c = rot.z * p.z + rot.w * A;
          if (c <= 0.01) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; kind = 0.0; return; }
          gl_Position = vec4((tr.y + tr.x * B) / res.x * 2.0 - 1.0, 1.0 - (tr.z - tr.x * (rot.w * p.z - rot.z * A)) / res.y * 2.0, 0.0, 1.0);
          gl_PointSize = size;
          kind = p.w;
        }`, `
        precision mediump float;
        varying float kind;
        uniform float lim, aa, pass;
        uniform vec3 haloCol;
        void main() {
          float r = length(gl_PointCoord - 0.5);
          float k = 1.0 - smoothstep(lim - aa, lim, r);
          if (k <= 0.0) discard;
          vec3 col = pass < 0.5 ? haloCol : (kind > 1.5 ? vec3(0.941, 0.706, 0.0) : kind > 0.5 ? vec3(0.604, 0.604, 0.588) : vec3(0.898, 0.216, 0.169));
          k *= pass < 0.5 ? 0.9 : 1.0;
          gl_FragColor = vec4(col * k, k);
        }`);
      const pbuf = gl.createBuffer();
      let pCount = 0;
      const pu = { rot: gl.getUniformLocation(pts, 'rot'), tr: gl.getUniformLocation(pts, 'tr'), res: gl.getUniformLocation(pts, 'res'), size: gl.getUniformLocation(pts, 'size'), lim: gl.getUniformLocation(pts, 'lim'), aa: gl.getUniformLocation(pts, 'aa'), pass: gl.getUniformLocation(pts, 'pass'), halo: gl.getUniformLocation(pts, 'haloCol') };
      const aPt = gl.getAttribLocation(pts, 'p');
      const drawPlaneDots = () => {
        gl.useProgram(pts);
        gl.bindBuffer(gl.ARRAY_BUFFER, pbuf);
        gl.enableVertexAttribArray(aPt); gl.vertexAttribPointer(aPt, 4, gl.FLOAT, false, 0, 0);
        const dotR = farDotR(), halo = dotR > 2 ? 1 : 0.5;
        const size = 2 * (dotR + halo) * DPR + 2;
        gl.uniform4f(pu.rot, V.sL, V.cL, V.sP, V.cP);
        gl.uniform3f(pu.tr, V.R, V.tx, V.ty);
        gl.uniform2f(pu.res, W, H);
        gl.uniform1f(pu.size, size);
        gl.uniform1f(pu.aa, 1.2 / size);
        if (T.dark) gl.uniform3f(pu.halo, 0.07, 0.07, 0.08); else gl.uniform3f(pu.halo, 1, 1, 1);
        gl.uniform1f(pu.pass, 0); gl.uniform1f(pu.lim, (dotR + halo) * DPR / size);
        gl.drawArrays(gl.POINTS, 0, pCount);
        gl.uniform1f(pu.pass, 1); gl.uniform1f(pu.lim, dotR * DPR / size);
        gl.drawArrays(gl.POINTS, 0, pCount);
        gl.disableVertexAttribArray(aPt);
      };
      const quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const buf = gl.createBuffer();
      let count = 0, bufKey = '';
      const U = (p, n) => gl.getUniformLocation(p, n);
      const du = { rot: U(dots, 'rot'), tr: U(dots, 'tr'), res: U(dots, 'res'), dotR: U(dots, 'dotR'), dpr: U(dots, 'dpr'), edge: U(dots, 'edge'), col: U(dots, 'dotCol') };
      const cu = { tr: U(disc, 'tr'), res: U(disc, 'res'), c0: U(disc, 'c0'), c1: U(disc, 'c1'), rim: U(disc, 'rimCol') };
      const aP = gl.getAttribLocation(dots, 'p'), aQ = gl.getAttribLocation(disc, 'q');
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      let lost = false;
      gCanvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true; });
      gCanvas.addEventListener('webglcontextrestored', () => location.reload());

      return {
        kind: 'webgl',
        resize() { gl.viewport(0, 0, gCanvas.width, gCanvas.height); },
        setPlanes(arr, n) { gl.bindBuffer(gl.ARRAY_BUFFER, pbuf); gl.bufferData(gl.ARRAY_BUFFER, arr, gl.DYNAMIC_DRAW); pCount = n; },
        draw() {
          if (lost) return;
          this.drawBody();
          if (pCount && isFar()) drawPlaneDots();
        },
        drawBody() {
          gl.viewport(0, 0, gCanvas.width, gCanvas.height);
          gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
          // body
          gl.useProgram(disc);
          gl.bindBuffer(gl.ARRAY_BUFFER, quad);
          gl.enableVertexAttribArray(aQ); gl.vertexAttribPointer(aQ, 2, gl.FLOAT, false, 0, 0);
          gl.uniform3f(cu.tr, V.R, V.tx, V.ty); gl.uniform2f(cu.res, W, H);
          if (T.dark) { gl.uniform3f(cu.c0, 0.135, 0.135, 0.145); gl.uniform3f(cu.c1, 0.085, 0.085, 0.09); gl.uniform3f(cu.rim, 0.5, 0.5, 0.52); }
          else { gl.uniform3f(cu.c0, 1, 1, 1); gl.uniform3f(cu.c1, 0.922, 0.922, 0.91); gl.uniform3f(cu.rim, 0, 0, 0); }
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          gl.disableVertexAttribArray(aQ);
          if (!land) return;
          // dots
          const lvl = dotLevel(false);
          const vt = visibleTiles(lvl);
          gl.bindBuffer(gl.ARRAY_BUFFER, buf);
          if (vt.key !== bufKey) {
            let n = 0; for (const a of vt.arrays) n += a.length;
            const all = new Float32Array(n);
            let o = 0; for (const a of vt.arrays) { all.set(a, o); o += a.length; }
            gl.bufferData(gl.ARRAY_BUFFER, all, gl.DYNAMIC_DRAW);
            count = n / 3; bufKey = vt.key;
          }
          if (!count) return;
          gl.useProgram(dots);
          gl.enableVertexAttribArray(aP); gl.vertexAttribPointer(aP, 3, gl.FLOAT, false, 0, 0);
          const spacing = levelDeg(lvl) * pxPerDeg();
          gl.uniform4f(du.rot, V.sL, V.cL, V.sP, V.cP);
          gl.uniform3f(du.tr, V.R, V.tx, V.ty);
          gl.uniform2f(du.res, W, H);
          gl.uniform1f(du.dotR, Math.min(spacing * 0.32, 2.6));
          gl.uniform1f(du.dpr, DPR);
          if (T.dark) gl.uniform4f(du.col, 0.86, 0.86, 0.84, 0.8); else gl.uniform4f(du.col, 0.07, 0.07, 0.07, 1);
          gl.uniform1f(du.edge, 0.5 / Math.max(1, Math.min(spacing * 0.64, 5.2) * DPR) + 0.05);
          gl.drawArrays(gl.POINTS, 0, count);
          gl.disableVertexAttribArray(aP);
        },
      };
    } catch (e) {
      console.warn('WebGL unavailable, using Canvas 2D', e);
      return null;
    }
  }

  function makeCanvas2D() {
    const ctx = gCanvas.getContext('2d');
    const pt = [0, 0];
    return {
      kind: 'canvas2d',
      resize() {},
      draw() {
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        ctx.clearRect(0, 0, W, H);
        const { R: s, tx, ty } = V;
        const grad = ctx.createRadialGradient(tx - s * 0.35, ty - s * 0.4, s * 0.1, tx, ty, s);
        grad.addColorStop(0, T.dark ? '#232325' : '#ffffff'); grad.addColorStop(1, T.dark ? '#151517' : '#ebebe8');
        ctx.beginPath(); ctx.arc(tx, ty, s, 0, Math.PI * 2);
        ctx.fillStyle = grad; ctx.fill();
        ctx.lineWidth = 1; ctx.strokeStyle = T.dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.10)'; ctx.stroke();
        if (!land) return;
        // while the globe is moving, draw half as many dots (level of detail)
        const lvl = dotLevel(isMoving());
        const vt = visibleTiles(lvl);
        const spacing = levelDeg(lvl) * pxPerDeg();
        const baseDot = Math.min(spacing * 0.32, 2.6);
        const buckets = [[], [], [], []];
        for (const arr of vt.arrays) {
          for (let i = 0; i < arr.length; i += 3) {
            const c = projXYZ(arr[i], arr[i + 1], arr[i + 2], pt);
            if (c <= 0.02 || pt[0] < -4 || pt[0] > W + 4 || pt[1] < -4 || pt[1] > H + 4) continue;
            const b = c > 0.6 ? 3 : c > 0.35 ? 2 : c > 0.15 ? 1 : 0;
            buckets[b].push(pt[0], pt[1], baseDot * (0.45 + 0.55 * Math.sqrt(c)));
          }
        }
        const alphas = [0.25, 0.5, 0.75, 0.92];
        for (let b = 0; b < 4; b++) {
          const a = buckets[b];
          if (!a.length) continue;
          ctx.fillStyle = T.dark ? `rgba(220,220,214,${alphas[b] * 0.8})` : `rgba(18,18,18,${alphas[b]})`;
          ctx.beginPath();
          if (baseDot < 1.1) {
            for (let i = 0; i < a.length; i += 3) ctx.rect(a[i] - a[i + 2], a[i + 1] - a[i + 2], a[i + 2] * 2, a[i + 2] * 2);
          } else {
            for (let i = 0; i < a.length; i += 3) { ctx.moveTo(a[i] + a[i + 2], a[i + 1]); ctx.arc(a[i], a[i + 1], a[i + 2], 0, Math.PI * 2); }
          }
          ctx.fill();
        }
      },
    };
  }

  const forced = new URLSearchParams(location.search).get('renderer');
  const renderer = (forced !== 'canvas' && makeWebGL()) || makeCanvas2D();

  // ======================================================================
  //  Planes
  // ======================================================================
  const planes = new Map();
  let replay = null;                       // timeline playback state, null when live
  let selected = null;
  let follow = false;

  const PLANE = new Path2D('M12 1.5c.8 0 1.4.9 1.4 2v5.6l8.1 4.7v2.1l-8.1-2.5v4.8l2.3 1.7v1.7L12 20.4l-3.7 1.2v-1.7l2.3-1.7v-4.8l-8.1 2.5v-2.1l8.1-4.7V3.5c0-1.1.6-2 1.4-2z');
  const HELI = new Path2D('M12 5a3 3 0 0 1 3 3v5a3 3 0 0 1-2 2.8V20h2v1.5H9V20h2v-4.2A3 3 0 0 1 9 13V8a3 3 0 0 1 3-3zM2 4.6 3.1 3.5 21.9 20.4 20.8 21.5zM20.8 3.5l1.1 1.1L3.1 21.5 2 20.4z');

  const clean = (s) => (s || '').trim();
  const isGround = (a) => a.alt_baro === 'ground';
  const num = (n, dg = 0) => (n == null || isNaN(n) ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: dg }));
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const compass = (deg) => COMPASS[Math.round(((deg % 360) + 360) % 360 / 45) % 8];

  function planeSize(p) {
    const a = p.data;
    if (isMil(p)) return 20 * MIL_SHAPES[milShape(a)].s;   // military: size by shape family (a C-17 is bigger than a fighter)
    const c = a.category || '';
    if (c === 'A5' || c === 'A4') return 24;
    if (c === 'A3') return 21;
    if (c === 'A1' || c === 'A2' || c === 'B1' || c === 'B4') return 16;
    if (c === 'A7') return 18;
    return 19;
  }

  function travel(lat, lon, deg, nm) {
    const R = 3440.065, dd = nm / R, b = deg * RAD;
    const p1 = lat * RAD, l1 = lon * RAD;
    const p2 = Math.asin(Math.sin(p1) * Math.cos(dd) + Math.cos(p1) * Math.sin(dd) * Math.cos(b));
    const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(dd) * Math.cos(p1), Math.cos(dd) - Math.sin(p1) * Math.sin(p2));
    return [p2 / RAD, ((l2 / RAD + 540) % 360) - 180];
  }
  function distNm(lat1, lon1, lat2, lon2) {
    const a = Math.sin((lat2 - lat1) * RAD / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin((lon2 - lon1) * RAD / 2) ** 2;
    return 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function currentPos(p) {
    const a = p.data;
    if (replay || isGround(a) || !a.gs || a.track == null) return p.fix;
    const secs = Math.min(120, Math.max(0, (Date.now() - p.fixTime) / 1000));
    return travel(p.fix[0], p.fix[1], a.track, a.gs * secs / 3600);
  }

  const visible = (p) => p.hex === selected || ((showGround || !isGround(p.data)) && (!fOn || passes(p)));
  const tmp = [0, 0];
  const isFar = () => pxPerDeg() < 55;
  const farDotR = () => clamp(0.75 + pxPerDeg() * 0.035, 1.1, 2.6);   // smaller dots when zoomed out so busy areas don't merge

  // Zoomed out, the graphics chip draws the plane dots (thousands at once). Its list is rebuilt only
  // when the planes change, not every frame.
  let planeVer = 0, gpuPlaneVer = -1, lastBorn = 0;
  function planesChanged() {
    planeVer++;
    planesDirty = true;
    // new planes just arrived close up: draw frames for half a second so they fade in
    if (!isFar() && Date.now() - lastBorn < 150 && animOK()) animUntil = Math.max(animUntil, performance.now() + 500);
    if (renderer.setPlanes && isFar()) globeDirty = true;
    requestRender();
  }
  function syncGpuPlanes() {
    if (!renderer.setPlanes || gpuPlaneVer === planeVer) return;
    gpuPlaneVer = planeVer;
    const arr = new Float32Array(planes.size * 4);
    let n = 0;
    // kinds: 1 ground (grey), 0 airborne (red), 2 military (yellow); drawn in that order so military sits on top
    for (const pass of [1, 0, 2]) {
      for (const p of planes.values()) {
        if (p.hex === selected || !visible(p)) continue;
        const kind = isGround(p.data) ? 1 : isMil(p) ? 2 : 0;
        if (kind !== pass) continue;
        arr[n * 4] = p.ux; arr[n * 4 + 1] = p.uy; arr[n * 4 + 2] = p.uz; arr[n * 4 + 3] = pass;
        n++;
      }
    }
    renderer.setPlanes(arr.subarray(0, n * 4), n);
  }

  const MIL = '#f0b400', GND = '#9a9a96';
  const milHex = new Set();                          // from adsb.fi's military feed + its database flag
  const isMil = (p) => milHex.has(p.hex);
  // Only trusted from adsb.fi: the world feed's squawk codes are sometimes stale, which gave false alarms.
  const isEmerg = (a) => (a.src !== 'osky' || a.emOk) && ((a.emergency && a.emergency !== 'none') || a.squawk === '7500' || a.squawk === '7600' || a.squawk === '7700');
  const colorOf = (p) => (isGround(p.data) ? GND : isMil(p) ? MIL : RED);
  let animUntil = 0;                                 // keep drawing frames until then (short animations)
  let trailAnimAt = 0;
  const altColor = (ft) => {                         // flight path colour: light red low down, deep red at cruise
    const k = clamp((typeof ft === 'number' ? ft : 0) / 40000, 0, 1);
    return `rgb(${Math.round(246 - 70 * k)},${Math.round(160 - 140 * k)},${Math.round(150 - 135 * k)})`;
  };

  function pathPoints(p) {
    const tr = p.track || [];
    const end = tr.length ? tr[tr.length - 1][3] : 0;
    const now = currentPos(p);
    return tr.concat(p.trail.filter((t) => !end || t[3] > end), [[now[0], now[1], p.data.alt_baro, Date.now()]]);
  }

  function drawTrail(ctx, p, t) {
    const pts = pathPoints(p);
    if (pts.length < 2) return;
    const k = trailAnimAt ? clamp((t - trailAnimAt) / 900, 0, 1) : 1;   // the path draws itself in when selected
    const n = Math.max(2, Math.ceil(pts.length * (1 - Math.pow(1 - k, 3))));
    ctx.lineWidth = 3; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    let prev = null;
    for (let i = 0; i < n; i++) {
      const q = pts[i];
      const front = projLL(q[0], q[1], tmp) > 0.01;
      const cur = front ? [tmp[0], tmp[1]] : null;
      if (prev && cur) {
        ctx.strokeStyle = altColor(q[2]);
        ctx.beginPath(); ctx.moveTo(prev[0], prev[1]); ctx.lineTo(cur[0], cur[1]); ctx.stroke();
      }
      prev = cur;
    }
  }

  // ---- theme colours used on the map (light / dark) ----
  const THEMES = {
    light: { dark: false, halo: '#ffffff', ink: '#121212', apFill: '#ffffff', apEdge: '#2b2b29', apGlyph: '#2b2b29', apMed: '#8a8a86' },
    dark: { dark: true, halo: '#121214', ink: '#f4f4f2', apFill: '#26262a', apEdge: '#d9d9d5', apGlyph: '#ededea', apMed: '#77777a' },
  };
  let T = THEMES.light;

  // ---- airports: pre-drawn badge icons ----
  let airports = [];
  let showAirports = store.get('airports', true);
  const apSprites = new Map();
  // control-tower badge (rounded square); big airports bigger and darker, smaller ones lighter
  const TOWER = new Path2D('M8 9.5h8l-1.3 3h-5.4zM10.2 12.5h3.6l.7 6h-5zM10.5 7.2h3v2.3h-3z');
  const TOWER_BOX = new Path2D('M7.5 2.5h9a5 5 0 0 1 5 5v9a5 5 0 0 1-5 5h-9a5 5 0 0 1-5-5v-9a5 5 0 0 1 5-5z');
  function apSprite(big) {
    const key = (big ? 'b' : 'm') + '|' + DPR + '|' + (T.dark ? 1 : 0);
    let s = apSprites.get(key);
    if (s) return s;
    const px = big ? 17 : 12, size = px + 2;          // icon size in CSS px (+1px margin)
    const c = document.createElement('canvas'), g = c.getContext('2d');
    c.width = c.height = Math.ceil(size * DPR);
    g.scale(DPR, DPR); g.translate(1, 1); g.scale(px / 24, px / 24);
    const ink = big ? T.apEdge : T.apMed;
    g.fillStyle = T.apFill; g.fill(TOWER_BOX);
    g.lineWidth = big ? 1.9 : 2.2; g.strokeStyle = ink; g.stroke(TOWER_BOX);
    g.fillStyle = big ? T.apGlyph : T.apMed; g.fill(TOWER);
    s = { img: c, half: size / 2 };
    apSprites.set(key, s);
    return s;
  }
  function drawAirports(ctx, ppd) {
    for (const ap of airports) ap.screen = null;
    if (!showAirports || !airports.length || ppd < 14) return;
    const medium = ppd >= 110;
    const big = apSprite(true), med = apSprite(false);
    // thin out: skip an airport if one already drawn is closer than `gap` px. Airports are always tried in the
    // same order (big first), so the same one wins whichever way the map is dragged (a screen grid made them swap)
    const gap = ppd < 50 ? 30 : ppd < 110 ? 24 : 17, cell = gap, gap2 = gap * gap;
    const grid = new Map();
    const near = (x, y) => {
      const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const l = grid.get((cx + i) * 8192 + cy + j);
        if (l) for (const q of l) if ((q[0] - x) ** 2 + (q[1] - y) ** 2 < gap2) return true;
      }
      return false;
    };
    for (let i = airports.length - 1; i >= 0; i--) {
      const ap = airports[i];
      if (ap.t && !medium) continue;
      if (projXYZ(ap.ux, ap.uy, ap.uz, tmp) <= 0.02) continue;
      const x = tmp[0], y = tmp[1];
      if (x < -60 || x > W + 60 || y < -60 || y > H + 60) continue;   // a margin, so edge airports decide the same way
      if (near(x, y)) continue;
      const k = Math.floor(x / cell) * 8192 + Math.floor(y / cell);
      (grid.get(k) || grid.set(k, []).get(k)).push([x, y]);
      if (x < -20 || x > W + 20 || y < -20 || y > H + 20) continue;
      ap.screen = [x, y];
      const s = ap.t ? med : big;
      ctx.drawImage(s.img, x - s.half, y - s.half, s.half * 2, s.half * 2);
    }
  }

  // ---- emergency rings: CSS-animated elements, no redraw cost ----
  const emPool = [];
  function placeEmergencies(list) {
    const box = $('emerg');
    while (emPool.length < list.length) { const d = document.createElement('div'); d.className = 'emRing'; d.innerHTML = '<i></i>'; box.appendChild(d); emPool.push(d); }
    emPool.forEach((d, i) => {
      if (i < list.length) { d.style.transform = `translate(${list[i][0]}px, ${list[i][1]}px)`; d.style.display = ''; } else d.style.display = 'none';
    });
  }

  function drawPlanes() {
    const ctx = pCtx;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const t = performance.now(), nowMs = Date.now();
    const ppd = pxPerDeg();
    const far = ppd < 55;
    const gpuDots = far && !!renderer.setPlanes;
    const iconScale = clamp(0.7 + (ppd - 55) / 250, 0.7, 1.15);
    const dotR = farDotR();

    drawAirports(ctx, ppd);
    const sp = selected && planes.get(selected);
    if (sp) drawTrail(ctx, sp, t);

    // far away without WebGL: all dots in batched paths
    const air = new Path2D(), gnd = new Path2D(), mil = new Path2D();
    let selDraw = null;
    const margin = far ? 4 : 20;
    const ems = [];
    for (const p of planes.values()) {
      p.screen = null;
      if (!visible(p)) continue;
      // cheap cull on the last fix (no trig): planes move < 1/60 of the view between refreshes
      if (projXYZ(p.ux, p.uy, p.uz, tmp) <= 0.01) continue;
      if (tmp[0] < -60 || tmp[0] > W + 60 || tmp[1] < -60 || tmp[1] > H + 60) continue;
      let lat = p.fix[0], lon = p.fix[1];
      if (!far || p.hex === selected) {
        [lat, lon] = currentPos(p);
        if (projLL(lat, lon, tmp) <= 0.01) continue;
      }
      const x = tmp[0], y = tmp[1];
      if (x < -margin || x > W + margin || y < -margin || y > H + margin) continue;
      p.screen = [x, y];
      if (isEmerg(p.data)) ems.push([x, y]);
      if (p.hex === selected) { selDraw = { p, x, y, lat, lon }; continue; }
      if (gpuDots) continue;                           // drawn by WebGL; screen position kept for tapping
      if (far) {
        const path = isGround(p.data) ? gnd : isMil(p) ? mil : air;
        path.moveTo(x + dotR, y); path.arc(x, y, dotR, 0, Math.PI * 2);
      } else {
        const alpha = p.born && !saver ? clamp((nowMs - p.born) / 450, 0, 1) : 1;   // new planes fade in
        drawIcon(ctx, p, x, y, lat, lon, planeSize(p) * iconScale, colorOf(p), alpha);
      }
    }
    if (far && !gpuDots) {
      // halo first, then the fill on top, so dense clusters stay red
      ctx.lineWidth = dotR > 2 ? 2 : 1; ctx.strokeStyle = T.halo; ctx.globalAlpha = 0.9;
      ctx.stroke(gnd); ctx.stroke(air); ctx.stroke(mil);
      ctx.globalAlpha = 1;
      ctx.fillStyle = GND; ctx.fill(gnd);
      ctx.fillStyle = RED; ctx.fill(air);
      ctx.fillStyle = MIL; ctx.fill(mil);
    }
    const ring = $('selRing');
    if (selDraw) {
      drawIcon(ctx, selDraw.p, selDraw.x, selDraw.y, selDraw.lat, selDraw.lon, Math.max(24, planeSize(selDraw.p) * 1.3), T.ink, 1);
      ring.style.transform = `translate(${selDraw.x}px, ${selDraw.y}px)`;
      ring.classList.remove('hidden');
    } else {
      ring.classList.add('hidden');
    }
    placeEmergencies(ems);
  }

  // ---- military aircraft: own top-view shapes by type (nose up, 24x24 box) ----
  // body: filled shape; disc: rotor discs (filled faint); lines: rotor blades / propellers (thin strokes)
  const P2 = (d) => new Path2D(d);
  const MIL_SHAPES = {
    fighter: { s: 0.95, body: P2('M12 1.5L13 5L13.4 9L21 14.5L21 16L13.4 14L13.3 18L16.5 20.5L16.5 21.8L12.6 20.8L12 22L11.4 20.8L7.5 21.8L7.5 20.5L10.7 18L10.6 14L3 16L3 14.5L10.6 9L11 5Z') },
    delta: { s: 0.95, body: P2('M12 1.5L12.9 5L15 6.6L15 7.4L13.1 7.2L13.3 9L21 18.8L21 20L13.4 19.6L12.6 22L11.4 22L10.6 19.6L3 20L3 18.8L10.7 9L10.9 7.2L9 7.4L9 6.6L11.1 5Z') },
    trainer: { s: 0.85, body: P2('M12 2.5C12.8 2.5 13.2 4 13.2 6L13.2 9.5L20.5 11.5L20.5 13L13.2 12.6L12.9 18L15.8 19.6L15.8 20.8L12 20.2L8.2 20.8L8.2 19.6L11.1 18L10.8 12.6L3.5 13L3.5 11.5L10.8 9.5L10.8 6C10.8 4 11.2 2.5 12 2.5Z') },
    heavy4: { s: 1.4, body: P2('M12 1.5C13 1.5 13.4 3 13.4 5L13.4 8.2L22.5 13L22.5 14.4L13.4 12L13.3 18.4L17.5 20.8L17.5 22L12 21L6.5 22L6.5 20.8L10.7 18.4L10.6 12L1.5 14.4L1.5 13L10.6 8.2L10.6 5C10.6 3 11 1.5 12 1.5ZM16 10.2h1.4v3h-1.4ZM19.2 11.8h1.4v3h-1.4ZM6.6 10.2h1.4v3h-1.4ZM3.4 11.8h1.4v3h-1.4Z') },
    awacs: { s: 1.35, body: P2('M12 1.5C13 1.5 13.4 3 13.4 5L13.4 8.2L22.5 13L22.5 14.4L13.4 12L13.3 18.4L17.5 20.8L17.5 22L12 21L6.5 22L6.5 20.8L10.7 18.4L10.6 12L1.5 14.4L1.5 13L10.6 8.2L10.6 5C10.6 3 11 1.5 12 1.5ZM16 10.2h1.4v3h-1.4ZM19.2 11.8h1.4v3h-1.4ZM6.6 10.2h1.4v3h-1.4ZM3.4 11.8h1.4v3h-1.4Z'), radome: P2('M15.6 14.6a3.6 3.6 0 1 1-7.2 0a3.6 3.6 0 1 1 7.2 0Z') },
    jet2: { s: 1.2, body: P2('M12 1.5C12.9 1.5 13.2 3 13.2 5L13.2 9L21.5 14.2L21.5 15.6L13.2 13.2L13 18.6L16.6 20.8L16.6 22L12 21.2L7.4 22L7.4 20.8L11 18.6L10.8 13.2L2.5 15.6L2.5 14.2L10.8 9L10.8 5C10.8 3 11.1 1.5 12 1.5ZM16 10.6h1.6v3.4h-1.6ZM6.4 10.6h1.6v3.4h-1.6Z') },
    prop4: { s: 1.2, body: P2('M12 2C12.9 2 13.3 3.4 13.3 5.5L13.3 8.6L22.5 9.6L22.5 11.2L13.3 11.4L13.1 18.2L17 19.6L17 21L12 20.4L7 21L7 19.6L10.9 18.2L10.7 11.4L1.5 11.2L1.5 9.6L10.7 8.6L10.7 5.5C10.7 3.4 11.1 2 12 2ZM15.2 7.4h1.4v3h-1.4ZM18.6 7.8h1.4v2.8h-1.4ZM7.4 7.4h1.4v3h-1.4ZM4 7.8h1.4v2.8h-1.4Z'), lines: P2('M14.3 7.3h3.2M17.7 7.7h3.2M6.5 7.3h3.2M3.1 7.7h3.2') },
    prop2: { s: 0.95, body: P2('M12 2.5C12.8 2.5 13.2 3.8 13.2 5.8L13.2 9L20.5 9.8L20.5 11.3L13.2 11.5L13 18L16.2 19.3L16.2 20.6L12 20L7.8 20.6L7.8 19.3L11 18L10.8 11.5L3.5 11.3L3.5 9.8L10.8 9L10.8 5.8C10.8 3.8 11.2 2.5 12 2.5ZM15.4 7.6h1.5v3.6h-1.5ZM7.1 7.6h1.5v3.6h-1.5Z'), lines: P2('M14.5 7.5h3.3M6.2 7.5h3.3') },
    heli: { s: 1, body: P2('M12 5C14 5 15 7 15 9.6C15 12.2 14 14 12.8 14.6L12.6 20L14.6 20.6L14.6 21.6L9.4 21.6L9.4 20.6L11.4 20L11.2 14.6C10 14 9 12.2 9 9.6C9 7 10 5 12 5Z'), disc: P2('M21.4 9.6a9.4 9.4 0 1 1-18.8 0a9.4 9.4 0 1 1 18.8 0Z'), lines: P2('M5.4 3L18.6 16.2M18.6 3L5.4 16.2') },
    tandem: { s: 1.15, body: P2('M12 3C13.4 3 14 4.2 14 6L14 18.5C14 20 13.4 21 12 21C10.6 21 10 20 10 18.5L10 6C10 4.2 10.6 3 12 3Z'), disc: P2('M18 6.5a6 6 0 1 1-12 0a6 6 0 1 1 12 0ZM18 17.5a6 6 0 1 1-12 0a6 6 0 1 1 12 0Z'), lines: P2('M7.8 2.3L16.2 10.7M16.2 2.3L7.8 10.7M7.8 13.3L16.2 21.7M16.2 13.3L7.8 21.7') },
    tilt: { s: 1.05, body: P2('M12 2.5C12.9 2.5 13.3 4 13.3 6L13.3 10L18 10.4L18 12L13.3 12.2L13.2 18.5L16 19.6L16 20.8L12 20.3L8 20.8L8 19.6L10.8 18.5L10.7 12.2L6 12L6 10.4L10.7 10L10.7 6C10.7 4 11.1 2.5 12 2.5ZM17.4 8.6h1.8v5h-1.8ZM4.8 8.6h1.8v5h-1.8Z'), disc: P2('M23 8.6a4.7 4.7 0 1 1-9.4 0a4.7 4.7 0 1 1 9.4 0ZM10.4 8.6a4.7 4.7 0 1 1-9.4 0a4.7 4.7 0 1 1 9.4 0Z') },
    drone: { s: 1.1, body: P2('M12 3C13 3 13.4 4.4 13.4 6.5L13.3 9.6L23 10.4L23 11.4L13.3 11.6L13 18L15.6 21L15 21.6L12 19.6L9 21.6L8.4 21L11 18L10.7 11.6L1 11.4L1 10.4L10.7 9.6L10.6 6.5C10.6 4.4 11 3 12 3Z') },
    flywing: { s: 1.35, body: P2('M12 6L23 15.5L20.5 17L18 15.6L15.5 17L12 15.2L8.5 17L6 15.6L3.5 17L1 15.5Z') },
  };
  const MIL_TYPES = {
    fighter: 'F15 F15E F16 F18 F18H F18S F14 F4 F5 F22 F35 F117 SU27 SU30 SU33 SU34 SU35 SU57 MG29 MG31 TOR MRF1 F2 HAR AV8B JAGR J11 J16 F15J',
    delta: 'EUFI RFAL GRIF JAS39 MIR2 M2000 J10 J20 F106',
    trainer: 'HAWK T38 T7 PC7 PC9 PC21 TEX2 T6 L39 L159 M346 M326 A4 ALPJ TUCA T45 K8 G12T G120 A10 SF25 SR22 T27 KT1 L410',
    heavy4: 'C17 C5 C5M B52 K35R K35E R135 C135 E6 IL76 A124 KC10 DC10 VC10 B742 E4 A346 A343 B1',
    awacs: 'E3TF E3CF E767 E737 E2 E7 A50 KJ2K',
    jet2: 'P8 KC46 A332 A333 A310 B737 B738 B739 B752 B762 B763 C32 C40 GLF4 GLF5 GLF6 GLEX GL5T C21 C37 CL60 E135 E35L LJ35 LJ45 A319 A320 A321 TU5 F900 FA7X FA8X C560 C680 C750',
    prop4: 'C130 C30J A400 P3 AN12 L188 C30 E2C IL38',
    prop2: 'C295 CN35 C27J BE20 B350 BE9L C12 PC12 DHC6 D228 C208 SW4 C160 C2 AN26 AN32 AN30 P180 Q300 DH8B DH8C DH8D AT75 AT45 BE58 PA31 C441',
    heli: 'H60 S70 UH1 UH1Y H1 EC35 EC45 EC55 AS65 AS32 EC25 H225 NH90 EH10 LYNX WILD A139 A149 A169 A109 H64 MI8 MI17 MI24 MI28 H53 H53S B412 B429 UH72 EC30 AS50 S92 TIGR KA52 H145 H135 B06 B407 R44 R22 S61 AW59 PUMA',
    tandem: 'H47 CH47 H46',
    tilt: 'V22',
    drone: 'Q4 Q9 Q1 HRON TRIT GLHK MQ9 RQ4 MQ4',
    flywing: 'B2',
  };
  const MIL_OF = {};
  for (const [k, list] of Object.entries(MIL_TYPES)) for (const t of list.split(' ')) MIL_OF[t] = k;
  function milShape(a) {
    const k = MIL_OF[a.t];
    if (k) return k;
    if (a.category === 'A7') return 'heli';
    if (a.category === 'A1' || a.category === 'A2') return 'prop2';
    if (a.category === 'A6') return 'fighter';
    return 'jet2';
  }

  // Plane icons are pre-drawn once per (shape, colour, size) into small images ("sprites") and then
  // stamped rotated. Painting vector paths for hundreds of icons every frame was the main cost.
  const sprites = new Map();
  function sprite(shape, color, size) {
    const s = Math.round(size * 2) / 2;                 // size buckets of 0.5px
    const key = `${shape}|${color}|${s}|${DPR}|${T.dark ? 1 : 0}`;
    let sp = sprites.get(key);
    if (sp) return sp;
    const pad = 3, px = Math.ceil((s + pad * 2) * DPR);
    const c = document.createElement('canvas');
    c.width = c.height = px;
    const g = c.getContext('2d');
    const k = s / 24;
    g.setTransform(DPR * k, 0, 0, DPR * k, pad * DPR, pad * DPR);
    g.lineJoin = 'round'; g.lineCap = 'round';
    const m = MIL_SHAPES[shape];
    const body = m ? m.body : shape === 'heli' ? HELI : PLANE;
    if (m && m.disc) {                                  // rotor discs: faint fill with a thin rim
      g.globalAlpha = 0.22; g.fillStyle = color; g.fill(m.disc);
      g.globalAlpha = 0.7; g.lineWidth = 0.8 / k; g.strokeStyle = color; g.stroke(m.disc);
      g.globalAlpha = 1;
    }
    g.lineWidth = 2.6 / k; g.strokeStyle = T.halo; g.stroke(body);
    g.fillStyle = color; g.fill(body);
    if (color === MIL && !T.dark) { g.lineWidth = 0.9 / k; g.strokeStyle = 'rgba(120,85,0,0.55)'; g.stroke(body); }   // yellow needs an edge on white
    if (m && m.radome) { g.fillStyle = T.dark ? '#121214' : '#3b2c00'; g.fill(m.radome); g.lineWidth = 0.8 / k; g.strokeStyle = color; g.stroke(m.radome); }
    if (m && m.lines) { g.lineWidth = 0.9 / k; g.strokeStyle = T.dark ? '#d9d9d5' : '#3b2c00'; g.stroke(m.lines); }
    sp = { img: c, half: (s + pad * 2) / 2 };
    sprites.set(key, sp);
    if (sprites.size > 400) sprites.delete(sprites.keys().next().value);
    return sp;
  }

  function drawIcon(ctx, p, x, y, lat, lon, size, color, alpha = 1) {
    const a = p.data;
    const angle = screenHeading(lat, lon, a.track ?? a.true_heading ?? 0);
    const shape = isMil(p) ? milShape(a) : a.category === 'A7' ? 'heli' : 'plane';
    const sp = sprite(shape, color, size);
    const c = Math.cos(angle) * DPR, s = Math.sin(angle) * DPR;
    ctx.setTransform(c, s, -s, c, x * DPR, y * DPR);
    if (alpha < 1) ctx.globalAlpha = alpha;
    ctx.drawImage(sp.img, -sp.half, -sp.half, sp.half * 2, sp.half * 2);
    if (alpha < 1) ctx.globalAlpha = 1;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }

  // ======================================================================
  //  Render loop: frames only when something changed
  // ======================================================================
  let globeDirty = true, planesDirty = true, rafPending = false, lastFrame = 0;
  function requestRender() { if (!rafPending) { rafPending = true; requestAnimationFrame(frame); } }
  const isMoving = () => dragging || inertia || !!anim || spinning();
  const spinning = () => spinIdle && !saver && !selected && !dragging && !anim && Date.now() - lastInteract > 6000;

  function frame(t) {
    rafPending = false;
    const dt = Math.min(64, t - (lastFrame || t)); lastFrame = t;
    let again = false;
    if (anim) { stepAnim(t); again = true; }
    if (inertia) { stepInertia(dt); again = again || inertia; }
    if (spinning()) { rot[0] += dt * 0.0025; updateView(); viewChanged(true); again = true; }
    if (t < animUntil) { planesDirty = true; again = true; }
    if (globeDirty) { globeDirty = false; drawGlobe(); planesDirty = true; }
    if (planesDirty) { planesDirty = false; drawPlanes(); }
    if (again) requestRender();
    else if (wasMoving) { wasMoving = false; globeDirty = true; requestRender(); }   // full-detail redraw once it stops
    if (again) wasMoving = true;
  }
  let wasMoving = false;
  function drawGlobe() { syncGpuPlanes(); renderer.draw(); }

  // Planes keep moving between data updates: redraw them on a slow timer.
  // Planes move between data updates. Redraw just often enough that each step is about half a pixel:
  // a 500 kt jet covers ~0.0023°/s, so that's once a second at normal zoom and ~10 times a second fully zoomed in.
  (function planeTick() {
    const ppd = pxPerDeg();
    if (!document.hidden && planes.size) { planesDirty = true; requestRender(); }
    const ms = clamp(0.5 / (0.0023 * ppd) * 1000, 100, 1000);
    setTimeout(planeTick, saver ? Math.max(1500, ms) : ms);
  })();
  // When spin is on, the loop needs a nudge after the idle delay.
  setInterval(() => { if (spinning()) requestRender(); }, 1000);

  // ======================================================================
  //  Interaction
  // ======================================================================
  const pointers = new Map();
  let dragging = false, moved = 0, pinchDist = null, lastInteract = Date.now();
  let vel = [0, 0], lastMove = 0, inertia = false;

  function rotateBy(dx, dy) {
    const k = 1 / (V.R * RAD);
    rot[0] += dx * k;
    rot[1] = clamp(rot[1] - dy * k, -88, 88);
    updateView();
  }
  function zoomBy(f) {
    zoom = clamp(zoom * f, ZOOM_MIN, ZOOM_MAX);
    updateView();
    viewChanged();
  }

  pCanvas.addEventListener('pointerdown', (e) => {
    try { pCanvas.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    dragging = true; moved = 0; inertia = false; anim = null; vel = [0, 0];
    lastInteract = Date.now();
    pCanvas.classList.add('grabbing');
    if (pointers.size === 2) pinchDist = pinchLen();
  });
  pCanvas.addEventListener('pointermove', (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    pointers.set(e.pointerId, cur);
    lastInteract = Date.now();
    if (pointers.size === 1) {
      const dx = cur.x - prev.x, dy = cur.y - prev.y;
      moved += Math.abs(dx) + Math.abs(dy);
      if (moved > 4) {
        if (follow) setFollow(false);
        hideHint();
        rotateBy(dx, dy);
        const now = performance.now(), dt = Math.max(1, now - lastMove);
        vel = [dx / dt * 16, dy / dt * 16]; lastMove = now;
      }
    } else if (pointers.size === 2) {
      moved += 10;
      const dist = pinchLen();
      if (pinchDist) zoomBy(dist / pinchDist);
      pinchDist = dist;
      hideHint();
    }
  });
  function endPointer(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchDist = null;
    if (pointers.size === 0) {
      dragging = false;
      pCanvas.classList.remove('grabbing');
      if (moved <= 4) tap(e.clientX, e.clientY);
      else {
        if (!saver && performance.now() - lastMove < 80 && Math.hypot(vel[0], vel[1]) > 1) inertia = true;
        viewChanged();
      }
      requestRender();
    }
  }
  pCanvas.addEventListener('pointerup', endPointer);
  pCanvas.addEventListener('pointercancel', endPointer);
  pCanvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    lastInteract = Date.now();
    zoomBy(Math.exp(-e.deltaY * 0.0018));
    hideHint();
  }, { passive: false });

  function pinchLen() {
    const [a, b] = [...pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }
  // time-based, so the glide feels the same on 60 Hz and 120 Hz screens
  function stepInertia(dt = 16.7) {
    const f = dt / 16.7;
    rotateBy(vel[0] * f, vel[1] * f);
    const k = Math.pow(0.93, f);
    vel = [vel[0] * k, vel[1] * k];
    if (Math.hypot(vel[0], vel[1]) < 0.15) { inertia = false; viewChanged(); }
  }

  function tap(x, y) {
    let best = null, bestD = 22;
    for (const p of planes.values()) {
      if (!p.screen) continue;
      const dd = Math.hypot(p.screen[0] - x, p.screen[1] - y);
      if (dd < bestD) { bestD = dd; best = p; }
    }
    closeMenus();
    if (best) return select(best.hex);
    // no plane: an airport?
    let ap = null, apD = 16;
    for (const a of airports) {
      if (!a.screen) continue;
      const dd = Math.hypot(a.screen[0] - x, a.screen[1] - y);
      if (dd < apD) { apD = dd; ap = a; }
    }
    if (ap) return selectAirport(ap);
    if (selected) deselect();
    else if (apSel) closeAirport();
    else closePanel();
  }

  // ---------- fly-to ----------
  let anim = null;
  function flyTo(lat, lon, toZoom = zoom, ms = 900) {
    let tr0 = -lon;
    while (tr0 - rot[0] > 180) tr0 -= 360;
    while (tr0 - rot[0] < -180) tr0 += 360;
    anim = { t0: performance.now(), ms: Math.max(1, ms), from: [rot[0], rot[1], zoom], to: [tr0, clamp(-lat, -88, 88), clamp(toZoom, ZOOM_MIN, ZOOM_MAX)] };
    inertia = false;
    prefetch(lat, lon, anim.to[2]);       // start loading the destination now, not after the animation
    requestRender();
  }
  function stepAnim(t) {
    const k = clamp((t - anim.t0) / anim.ms, 0, 1);
    const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    rot[0] = anim.from[0] + (anim.to[0] - anim.from[0]) * e;
    rot[1] = anim.from[1] + (anim.to[1] - anim.from[1]) * e;
    zoom = Math.exp(Math.log(anim.from[2]) + (Math.log(anim.to[2]) - Math.log(anim.from[2])) * e);
    updateView();
    if (k >= 1) { anim = null; viewChanged(); }
  }

  // ======================================================================
  //  Data
  // ======================================================================
  let gate = Promise.resolve();
  let lastReq = 0;
  function throttled(fn) {
    const run = gate.then(async () => {
      const wait = MIN_GAP_MS - (Date.now() - lastReq);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastReq = Date.now();
      return fn();
    });
    gate = run.catch(() => {});
    return run;
  }
  async function rawJSON(url) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch(url, { signal: ctl.signal, headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally { clearTimeout(t); }
  }
  async function getJSON(url, retry = true) {
    try { return await throttled(() => rawJSON(url)); } catch (e) {
      if (retry && /429|abort/i.test(e.message + e.name)) return getJSON(url, false);
      throw e;
    }
  }
  async function query(build) {
    let lastErr;
    for (const key of ORDER) {
      const src = SOURCES[key];
      try {
        const data = await getJSON(src.base + build(src));
        return { list: data.aircraft || data.ac || [], src: src.name };
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('No source');
  }

  function trim(a) {
    const o = {};
    for (const k of KEEP) if (a[k] !== undefined) o[k] = a[k];
    return o;
  }
  function upsert(raw, fetchedAt, src) {
    if (replay || raw.lat == null || raw.lon == null) return null;   // a live reply arriving during replay is ignored
    const a = trim(raw);
    if (src) a.src = src; else if (!a.src) a.src = 'fi';
    const hex = a.hex.toLowerCase();
    let p = planes.get(hex);
    if (!p) { p = { hex, trail: [], screen: null, born: Date.now() }; planes.set(hex, p); lastBorn = p.born; }
    else if (p.data) {
      // the world feed has no registration/type: keep what adsb.fi told us earlier
      for (const k of ['r', 't', 'desc', 'ownOp']) if (a[k] === undefined && p.data[k] !== undefined) a[k] = p.data[k];
    }
    if (a.src === 'osky') {                           // the world feed's squawks aren't trusted; use the emergency feed's
      const e = emHex.get(hex);
      if (e && Date.now() - e.seen < 150000) { a.squawk = e.code; a.emergency = e.flag; a.emOk = true; }
    }
    const last = p.trail[p.trail.length - 1];
    if (a.dbFlags & 1) milHex.add(hex);
    if (!last || last[0] !== a.lat || last[1] !== a.lon) {
      p.trail.push([a.lat, a.lon, a.alt_baro, fetchedAt - (a.seen_pos || 0) * 1000]);   // altitude + time for the path colour and graph
      if (p.trail.length > TRAIL_MAX) p.trail.shift();
    }
    p.data = a; p.fix = [a.lat, a.lon];
    const cl = Math.cos(a.lat * RAD);
    p.ux = cl * Math.cos(a.lon * RAD); p.uy = cl * Math.sin(a.lon * RAD); p.uz = Math.sin(a.lat * RAD);
    p.fixTime = fetchedAt - (a.seen_pos || 0) * 1000;
    p.lastSeen = fetchedAt;
    return p;
  }

  // After an area is refreshed, planes inside it that weren't returned have gone (landed, left coverage).
  function dropMissing(ar, fetchedAt) {
    for (const [hex, p] of planes) {
      if (hex === selected || p.lastSeen >= fetchedAt || p.data.src === 'osky') continue;   // world-feed planes are refreshed by the world feed
      if (distNm(ar.lat, ar.lon, p.fix[0], p.fix[1]) < ar.nm * 0.95) planes.delete(hex);
    }
  }
  function prune(now) {
    for (const [hex, p] of planes) if (hex !== selected && now - p.lastSeen > STALE_MS) planes.delete(hex);
  }

  // ---------- refresh scheduler ----------
  // Areas: the circle at the view centre, plus six around it when zoomed out.
  function viewMode(z = zoom) {
    const ppd = baseR * z * RAD;
    return ppd >= 60 ? 'close' : ppd >= 20 ? 'region' : 'globe';
  }
  function areasFor(lat, lon, z) {
    const ppdv = baseR * z * RAD;
    const halfDiag = Math.hypot(W, H) / 2;
    const viewNm = (halfDiag >= baseR * z ? 90 : Math.asin(halfDiag / (baseR * z)) / RAD) * 60;
    const centre = { lat, lon, nm: Math.min(MAX_NM, Math.ceil(viewNm)) };
    const ring = [];
    // the six extra circles are only needed when the world feed isn't working
    if (viewNm > MAX_NM * 1.3 && !worldHealthy()) {
      for (let i = 0; i < 6; i++) { const [la, lo] = travel(lat, lon, i * 60 + 30, RING_NM); ring.push({ lat: la, lon: lo, nm: MAX_NM }); }
    }
    return { centre, ring, capped: viewNm > MAX_NM * 1.3, ppd: ppdv };
  }
  function intervalMs() {
    const mode = viewMode();
    // zoomed out, the world feed fills the globe; adsb.fi just keeps the centre extra fresh
    const base = mode === 'close' ? 5000 : worldHealthy() ? (mode === 'globe' ? 15000 : 8000) : (mode === 'globe' ? 8000 : 5000);
    return saver ? base * 2 : base;
  }

  // ---------- whole-world feed (OpenSky): one call fills the globe ----------
  let worldTimer = null, worldOk = 0, worldBusy = false, worldFails = 0, worldOff = false, osCredits = null, worldCount = 0;
  const worldHealthy = () => !worldOff && worldFails < 2;
  const worldWanted = () => worldHealthy() && viewMode() !== 'close';
  function worldInterval() {
    let ms = WORLD_MS[viewMode() === 'globe' ? 'globe' : 'region'];
    if (saver) ms *= 2;
    if (osCredits != null && osCredits < 300) ms = Math.max(ms, 120000);   // running low: slow right down
    return ms;
  }
  function worldKick(delay) { clearTimeout(worldTimer); worldTimer = setTimeout(worldTick, delay); }
  // called when the view changes: zooming out loads the world straight away if it's not fresh
  function worldMaybe() {
    if (worldWanted() && !worldBusy && Date.now() - worldOk > worldInterval()) worldKick(0);
  }
  function fromOpenSky(s, now) {
    const m = 3.28084;
    return {
      hex: s[0], flight: s[1] || undefined, country: s[2], lat: s[6], lon: s[5],
      alt_baro: s[8] ? 'ground' : s[7] != null ? Math.round(s[7] * m) : undefined,
      alt_geom: s[13] != null ? Math.round(s[13] * m) : undefined,
      gs: s[9] != null ? +(s[9] * 1.94384).toFixed(1) : undefined,
      track: s[10] ?? undefined,
      baro_rate: s[11] != null ? Math.round(s[11] * 196.85) : undefined,
      squawk: s[14] || undefined, category: OS_CAT[s[17]],
      seen_pos: s[3] ? Math.max(0, (now - s[3] * 1000) / 1000) : 0,
    };
  }
  async function worldTick() {
    if (worldOff) return;
    if (document.hidden || replay || viewMode() === 'close') return worldKick(5000);   // not needed now: check again shortly
    const due = worldOk + worldInterval() - Date.now();
    if (due > 1000) return worldKick(due);           // still fresh: don't spend credits early
    if (worldBusy) return;
    worldBusy = true;
    const startedAt = Date.now();
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 20000);
      let r;
      try { r = await oskyFetch(OSKY.world, { signal: ctl.signal }); } finally { clearTimeout(t); }
      const left = r.left;
      if (left) osCredits = +left;
      if (r.status === 503) { worldOff = true; return; }          // no keys: adsb.fi only
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      const now = Date.now(), fresh = now - 30000;
      let n = 0;
      for (const s of d.states || []) {
        if (s[5] == null || s[6] == null) continue;
        const old = planes.get(s[0]);
        n++;
        if (old && old.data.src !== 'osky' && old.lastSeen > fresh) { old.lastSeen = Math.max(old.lastSeen, now - 20000); continue; }   // adsb.fi is fresher and richer
        upsert(fromOpenSky(s, now), now, 'osky');
      }
      // world-feed planes not in this reply have landed or left coverage
      if (!replay) for (const [hex, p] of planes) if (p.data.src === 'osky' && p.lastSeen < startedAt && hex !== selected) planes.delete(hex);
      worldCount = n; worldOk = now; worldFails = 0;
      recordTraffic(n);
      if (!lastOk) lastOk = now;
      lastWorldSrc = 'OpenSky';
      planesChanged(); updateStats(); updateDetail(); updateSubtitle(); renderAirport(); checkEmergencies();
      if (!firstDataAt) { firstDataAt = now; saveSnapshotSoon(); }
    } catch (e) {
      worldFails++;
      if (!worldHealthy()) { const [lon, lat] = viewCenterLonLat(); setPlan(lat, lon, zoom); kick(0); }   // fall back to the adsb.fi circles
    } finally {
      worldBusy = false;
      if (!worldOff) worldKick(worldHealthy() ? worldInterval() : 60000);   // after failures, try again each minute
    }
  }
  let lastWorldSrc = '';

  // ---------- military feed: every military aircraft worldwide in one call, so they can be shown in yellow ----------
  let milOk = 0;
  async function milTick() {
    if (!document.hidden && !replay) {
      try {
        const res = await query((s) => s.mil());
        const now = Date.now();
        for (const a of res.list) { milHex.add(a.hex.toLowerCase()); upsert(a, now); }
        milOk = now;
        planesChanged(); updateStats();
        checkEmergencies();
      } catch { /* try again next time */ }
    }
    setTimeout(milTick, saver ? 120000 : 60000);
  }

  // ---------- emergency feed: every aircraft squawking 7700/7600/7500 worldwide ----------
  const emHex = new Map();                 // hex -> { code, flag, seen }
  async function emTick() {
    if (!document.hidden && !replay) {
      for (const code of ['7700', '7600', '7500']) {
        try {
          const res = await query((s) => s.sqk(code));
          const now = Date.now();
          for (const a of res.list) { emHex.set(a.hex.toLowerCase(), { code: a.squawk, flag: a.emergency, seen: now }); upsert(a, now); }
        } catch { /* next time */ }
        await new Promise((r) => setTimeout(r, 1200));   // adsb.fi: 1 request per second
      }
      planesChanged(); updateStats(); checkEmergencies();
    }
    setTimeout(emTick, saver ? 120000 : 60000);
  }

  let queue = [];               // areas waiting to be loaded right away
  let steadyStep = 0;
  let plan = null;              // the area plan for the current view
  let fetchTimer = null, nextAt = Date.now(), lastOk = 0, lastSrc = '';
  let running = false;
  let lastPrefetch = null;

  function setPlan(lat, lon, z) {
    plan = { ...areasFor(lat, lon, z), c: [lon, lat], zoom: z };
    queue = [plan.centre, ...plan.ring];
    steadyStep = 0;
  }
  function prefetch(lat, lon, z) {
    if (plan && d3.geoDistance([lon, lat], plan.c) / RAD * 60 < plan.centre.nm * 0.3 && Math.abs(Math.log(z / plan.zoom)) < 0.4) return;
    setPlan(lat, lon, z);
    lastPrefetch = Date.now();
    kick(0);
  }
  function kick(delay) {
    clearTimeout(fetchTimer);
    nextAt = Date.now() + delay;
    fetchTimer = setTimeout(tick, delay);
    ringStart(delay);
  }

  async function tick() {
    if (document.hidden || replay) return kick(intervalMs());
    if (running) return;            // the running tick re-arms itself
    running = true;
    try {
      if (!plan) { const [lon, lat] = viewCenterLonLat(); setPlan(lat, lon, zoom); }
      let ar = queue.shift();
      if (!ar) {
        // steady state: the centre every other tick, the ring circles in between
        ar = plan.ring.length && steadyStep % 2 === 1 ? plan.ring[(steadyStep >> 1) % plan.ring.length] : plan.centre;
        steadyStep++;
      }
      const startedAt = Date.now();
      const res = await query((s) => s.area(ar.lat.toFixed(4), ar.lon.toFixed(4), ar.nm));
      const now = Date.now();
      for (const a of res.list) upsert(a, now);
      dropMissing(ar, startedAt);
      lastSrc = res.src; lastOk = now;

      const sp = selected && planes.get(selected);
      if (sp && (follow || now - sp.lastSeen > 3000)) {
        try { for (const a of (await query((s) => s.hex(selected))).list) upsert(a, Date.now()); } catch { /* keep last */ }
      }
      prune(now);
      planesChanged();
      updateStats(); updateDetail(); renderAirport(); checkEmergencies();
      if (!firstDataAt) { firstDataAt = now; saveSnapshotSoon(); }
    } catch (e) {
      if (!lastOk) setSub(`Can't reach flight data · retrying`, true);
    } finally {
      running = false;
      updateSubtitle();
      kick(queue.length ? 0 : intervalMs());
    }
  }
  let firstDataAt = 0;

  // Called after the user moves the globe.
  let saveT = null;
  function viewChanged(quiet) {
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      const [lon, lat] = viewCenterLonLat();
      store.set('globeView', { lon, lat, zoom });
    }, 500);
    if (quiet) return;
    updateStats();
    const [lon, lat] = viewCenterLonLat();
    prefetch(lat, lon, zoom);
    worldMaybe();
  }

  // ---------- instant start: show the last planes seen while the first update loads ----------
  // Saved compactly (about 60 bytes a plane) so the whole world fits.
  const SNAP = ['hex', 'lat', 'lon', 'alt_baro', 'gs', 'track', 'category', 'flight', 'src', 'seen_pos'];
  function saveSnapshotSoon() {
    setInterval(() => {
      if (document.hidden) return;
      const list = [];
      for (const p of planes.values()) list.push(SNAP.map((k) => (k === 'lat' || k === 'lon' ? +p.fix[k === 'lat' ? 0 : 1].toFixed(3) : p.data[k] ?? null)));
      store.set('snapshot2', { t: Date.now(), list });
    }, 30000);
  }
  function loadSnapshot() {
    const s = store.get('snapshot2', null);
    if (!s) return;
    const age = Date.now() - s.t;
    // zoomed out, positions a few minutes old are still within a pixel or two; close up they aren't
    if (age > (viewMode() === 'close' ? 120000 : 900000)) return;
    for (const row of s.list) {
      const a = {}; SNAP.forEach((k, i) => { if (row[i] != null) a[k] = row[i]; });
      const p = upsert(a, s.t);
      if (p) p.lastSeen = Math.max(s.t, Date.now() - STALE_MS + 60000);   // gone within a minute unless a refresh confirms it
    }
    planesChanged();
  }

  // ---------- header / stats ----------
  function setSub(text, err) {
    $('subText').textContent = text;
    $('subtitle').classList.toggle('err', !!err);
  }
  function updateSubtitle() {
    if (replay) return setSub(`Replay · ${rpLabel(replay.t)}`);
    if (!lastOk) return;
    const ago = Math.round((Date.now() - lastOk) / 1000);
    if (ago > 30) setSub(`Connection lost · ${ago}s ago`, true);
    else {
      const world = worldOk && Date.now() - worldOk < 180000 && viewMode() !== 'close';
      const src = world ? (lastSrc ? `OpenSky + ${lastSrc}` : 'OpenSky') : lastSrc || 'adsb.fi';
      setSub(`Live · ${src}${saver ? ' · saver' : ''}${!world && plan && plan.capped ? ' · zoom in for more' : ''}`);
    }
  }
  setInterval(updateSubtitle, 2000);

  // bottom summary: planes in view and worldwide; tap it for the full stats sheet
  let statsT = null;
  function updateStats() {
    let n = 0;
    for (const p of planes.values()) {
      if (!visible(p)) continue;
      if (projXYZ(p.ux, p.uy, p.uz, tmp) <= 0.01) continue;
      if (tmp[0] < 0 || tmp[0] > W || tmp[1] < 0 || tmp[1] > H) continue;
      n++;
    }
    tween($('sCount'), n, (v) => int(v));
    tween($('sWorld'), planes.size, (v) => int(v));
    $('sFilt').classList.toggle('hidden', !fOn);
    if (panel === 'stats') { clearTimeout(statsT); statsT = setTimeout(renderStats, 150); }
    if (panel === 'filters') renderFilterUI(true);
  }

  // update ring: a CSS transition instead of redrawing every frame
  const RING_LEN = 106.8;
  function ringStart(ms) {
    const el = $('ringFill');
    el.style.transition = 'none';
    el.style.strokeDashoffset = String(RING_LEN);
    void el.getBoundingClientRect();
    el.style.transition = `stroke-dashoffset ${Math.max(0, ms)}ms linear`;
    el.style.strokeDashoffset = '0';
  }

  // ======================================================================
  //  Selection + detail card
  // ======================================================================
  function setSideHeight() {
    document.body.style.setProperty('--side-h', $('side').offsetHeight + 'px');
  }

  function select(hex) {
    closeAirport(true); closePanel(true);
    selected = hex;
    const p = planes.get(hex);
    if (!p) return;
    document.body.classList.add('selected');
    $('detail').classList.remove('hidden');
    detailFor = null;
    updateDetail();
    loadPhoto(p); lookupInfo(p); lookupTrack(p);
    trailAnimAt = performance.now(); animUntil = trailAnimAt + 950;   // the flight path draws itself in
    hideHint();
    requestAnimationFrame(() => { setSideHeight(); updateView(); });
    planesChanged();
  }

  function deselect(keepBody) {
    selected = null; detailFor = null;
    setFollow(false);
    if (!keepBody) document.body.classList.remove('selected');
    $('detail').classList.add('hidden');
    requestAnimationFrame(() => { setSideHeight(); updateView(); });
    planesChanged();
  }

  function setFollow(on) {
    follow = on;
    $('btnFollow').classList.toggle('on', on);
    if (on && selected && planes.get(selected)) {
      const [lat, lon] = currentPos(planes.get(selected));
      flyTo(lat, lon, Math.max(zoom, zoomForPpd(CLOSE_PPD)), 700);
    }
  }

  setInterval(() => {
    if (!follow || !selected || anim || dragging) return;
    const p = planes.get(selected);
    if (!p) return;
    const [lat, lon] = currentPos(p);
    flyTo(lat, lon, zoom, 900);
  }, 1000);

  const ICONS = {
    plane: '<path d="M12 3c.7 0 1.2.8 1.2 1.8v4.9l7 4v1.8l-7-2.2v4.2l2 1.5v1.5L12 19.4l-3.2 1.1V19l2-1.5v-4.2l-7 2.2v-1.8l7-4V4.8C10.8 3.8 11.3 3 12 3z"/>',
    owner: '<path d="M4 20V9l8-5 8 5v11"/><path d="M9 20v-6h6v6"/>',
    radio: '<rect x="4" y="8" width="16" height="11" rx="2.5"/><path d="M8 8 15.5 4"/><circle cx="9" cy="13.5" r="2"/><path d="M14 12h3M14 15h3"/>',
    arr: '<path d="M4 17h16"/><path d="m6 13 6-6 3 3 4-1"/>',
    dep: '<path d="M4 17h16"/><path d="m5 13 5-1 3-4 6-2"/>',
    clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/>',
    trend: '<path d="M4 7l6 6 4-4 6 6"/><path d="M20 10v5h-5"/>',
    tower: '<path d="M8 9.5h8l-1.3 3H9.3zM10.2 12.5h3.6l.7 7h-5zM10.5 6.5h3v3h-3z"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.8v.4"/>',
  };
  const PLANE_SVG = `<svg viewBox="0 0 24 24">${ICONS.plane}</svg>`;
  const ico = (k) => `<svg viewBox="0 0 24 24">${ICONS[k]}</svg>`;
  const row = (thumb, name, meta, val, attrs = '') =>
    `<li ${attrs}><div class="thumb">${thumb}</div><div class="txt"><div class="name">${name}</div><div class="meta">${meta}</div></div><div class="val">${val}</div></li>`;
  const int = (n) => Math.round(n).toLocaleString('en-US');
  const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dur = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; };
  const regionName = (() => { try { const d = new Intl.DisplayNames(['en'], { type: 'region' }); return (c) => { try { return d.of(c); } catch { return c; } }; } catch { return (c) => c; } })();
  // What each code means, in plain words. t = short name, d = what it means for the flight.
  const SQUAWK = {
    7700: { t: 'General emergency', d: 'The crew has declared an emergency, such as an engine problem, a medical case on board or a technical fault. Air traffic control gives this flight priority.', n: 'The crew usually tells controllers what is wrong, then either fixes it and carries on, returns to where it took off, or lands at the nearest suitable airport. Fire crews often wait by the runway as a precaution. Most 7700 flights land normally.' },
    7600: { t: 'Radio failure', d: 'The plane has lost radio contact with air traffic control. The crew follows a set plan and controllers clear the way for it.', n: 'The crew keeps to the last route and altitude they were given and lands as planned, or tries other radios. Controllers keep other planes away. It often turns out to be a stuck or wrong radio setting and is fixed within minutes.' },
    7500: { t: 'Unlawful interference', d: 'The code for a hijack or threat on board. It is sometimes set by mistake, so it is not always real.', n: 'Controllers quietly check with the crew. If it is real, military jets may be sent to escort it and it is guided to a chosen airport. Many 7500 codes are typing mistakes that are corrected quickly.' },
    7400: { t: 'Lost control link', d: 'Used by drones when the link to the ground pilot is lost.' },
    7000: { t: 'Visual flight (Europe)', d: 'Normal code for small planes flying by sight, not talking to air traffic control.' },
    1200: { t: 'Visual flight (US)', d: 'Normal code for small planes flying by sight, not talking to air traffic control.' },
    2000: { t: 'No code assigned', d: 'Normal code before air traffic control gives the plane its own code.' },
  };
  const EMERG_FLAG = {
    general: SQUAWK[7700],
    lifeguard: { t: 'Medical flight', d: 'A medical or air ambulance flight, or a medical emergency on board. It gets priority from air traffic control.', n: 'Usually a planned medical flight that gets a faster route. If it is a sick passenger, the plane may divert to the nearest big airport where an ambulance meets it.' },
    minfuel: { t: 'Low fuel', d: 'The plane is running low on fuel and needs to land soon without delays.', n: 'Controllers give it a direct route with no holding. If fuel gets lower the crew will declare a full emergency (7700).' },
    nordo: SQUAWK[7600],
    unlawful: SQUAWK[7500],
    downed: { t: 'Aircraft down', d: 'The transponder reports that the aircraft has come down.' },
    reserved: { t: 'Emergency', d: 'The transponder reports an emergency without a type.' },
  };
  const codeInfo = (a) => (a.emergency && a.emergency !== 'none' && EMERG_FLAG[a.emergency]) || SQUAWK[a.squawk] || null;
  const squawkMeaning = (a) => codeInfo(a)?.t || 'Transponder code';
  const CATS = { A1: 'Light aircraft', A2: 'Small aircraft', A3: 'Large aircraft', A4: 'Boeing 757 class', A5: 'Heavy aircraft', A6: 'High performance', A7: 'Helicopter', B1: 'Glider', B2: 'Balloon', B4: 'Ultralight', B6: 'Drone', C1: 'Emergency vehicle', C2: 'Service vehicle' };

  // Numbers roll to their new value instead of jumping.
  function tween(el, to, fmt, ms = 650) {
    if (!el) return;
    if (to == null || Number.isNaN(to)) { cancelAnimationFrame(el._raf); el._v = null; el.innerHTML = fmt(null); return; }
    const from = el._v;
    el._v = to;
    if (from == null || from === to || !animOK()) { el.innerHTML = fmt(to); return; }
    const t0 = performance.now();
    cancelAnimationFrame(el._raf);
    const step = (t) => {
      const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
      el.innerHTML = fmt(from + (to - from) * e);
      if (k < 1) el._raf = requestAnimationFrame(step);
    };
    el._raf = requestAnimationFrame(step);
  }

  // ---------- live data tiles ----------
  const TILES = [
    { k: 'alt', label: 'Altitude', v: (a) => (isGround(a) ? null : a.alt_baro), fmt: (n) => `${int(n)}<small>ft</small>`, text: (a) => (isGround(a) ? 'Ground' : null), sub: (a) => (typeof a.alt_baro === 'number' ? `${int(a.alt_baro * 0.3048)} m` + (a.alt_geom ? ` · GPS ${int(a.alt_geom)} ft` : '') : '') },
    { k: 'vs', label: 'Vertical speed', v: (a) => (isGround(a) ? null : a.baro_rate ?? a.geom_rate), fmt: (n) => `${n > 0 ? '+' : ''}${int(n)}<small>ft/min</small>`, sub: (a) => { const v = a.baro_rate ?? a.geom_rate; return v == null ? '' : Math.abs(v) < 100 ? '→ Level' : v > 0 ? '↑ Climbing' : '↓ Descending'; } },
    { k: 'gs', label: 'Ground speed', v: (a) => a.gs, fmt: (n) => `${int(n)}<small>kt</small>`, sub: (a) => (a.gs != null ? `${int(a.gs * 1.852)} km/h` : '') },
    { k: 'as', label: 'Airspeed', v: (a) => a.tas ?? a.ias, fmt: (n) => `${int(n)}<small>kt</small>`, sub: (a) => [a.tas != null && a.ias != null ? `IAS ${int(a.ias)}` : '', a.mach ? `Mach ${a.mach.toFixed(2)}` : ''].filter(Boolean).join(' · ') || (a.tas != null ? 'True airspeed' : 'Indicated') },
    { k: 'hdg', label: 'Track', v: (a) => a.track, fmt: (n) => `${int(n)}<small>°</small>`, sub: (a) => (a.track != null ? `Flying ${compass(a.track)}` + (a.true_heading != null ? ` · nose ${int(a.true_heading)}°` : '') : '') },
    { k: 'wind', label: 'Wind', v: (a) => a.ws, fmt: (n) => `${int(n)}<small>kt</small>`, sub: (a) => (a.wd != null ? `<span class="warrow" style="--r:${a.wd + 180}deg">↑</span> from ${compass(a.wd)} (${int(a.wd)}°)` : '') },
    { k: 'temp', label: 'Outside air', v: (a) => a.oat, fmt: (n) => `${int(n)}<small>°C</small>`, sub: (a) => (a.tat != null ? `TAT ${int(a.tat)}°C` : '') },
    { k: 'ap', label: 'Autopilot', v: (a) => { const v = a.nav_altitude_mcp ?? a.nav_altitude_fms; return v == null ? null : Math.round(v / 100) * 100; }, fmt: (n) => `${int(n)}<small>ft</small>`, sub: (a) => (a.nav_heading != null ? `Heading ${int(a.nav_heading)}°` : 'Selected altitude') + (a.nav_qnh ? ` · ${int(a.nav_qnh)} hPa` : '') },
    { k: 'sq', label: 'Squawk', v: () => null, text: (a) => a.squawk || null, sub: (a) => (a.squawk ? (codeInfo(a)?.t || 'Normal code') + ' · tap for meaning' : '') },
  ];
  let detailFor = null;

  function buildDetail(p) {
    detailFor = p.hex;
    $('dTiles').innerHTML = TILES.map((t, i) => `<div class="tile stag" style="--i:${i + 3}" data-k="${t.k}"><span>${t.label}</span><b></b><small></small></div>`).join('');
    $('dRoute').innerHTML = ''; $('dRoute').dataset.key = ''; $('dRoute').classList.add('hidden');
    $('dGraph').innerHTML = ''; $('dGraph').dataset.n = ''; $('dGraph').classList.add('hidden');
    $('dSafety').open = false; $('dSafety').dataset.k = ''; $('sfType').innerHTML = '';
    $('dPhoto').classList.add('hidden'); $('dImg').classList.remove('in'); $('dImg').removeAttribute('src');
    $('detail').scrollTop = 0;
  }

  function updateDetail() {
    const p = selected && planes.get(selected);
    if (!p) return;
    if (detailFor !== p.hex) buildDetail(p);
    lookupInfo(p);                                   // no-op unless the callsign changed
    const a = p.data, info = p.info || {}, ac = info.ac, rt = info.route;
    $('dTitle').textContent = clean(a.flight) || a.r || p.hex.toUpperCase();
    $('dMil').classList.toggle('hidden', !isMil(p));
    const type = ac ? `${ac.manufacturer} ${ac.type}` : a.desc || a.t;
    $('dSub').textContent = [rt && rt.airline && rt.airline.name, type || 'Unknown aircraft', a.r || (ac && ac.reg)].filter(Boolean).join(' · ');

    // emergency banner
    const em = isEmerg(a);
    $('dAlert').classList.toggle('hidden', !em);
    if (em) { const ci = codeInfo(a); $('dAlert').innerHTML = `<b>⚠ ${esc(ci ? ci.t : 'Emergency')}${a.squawk ? ' · squawk ' + esc(a.squawk) : ''}</b>${ci ? `<span>${esc(ci.d)}</span>` : ''}`; }
    renderEmergency(p, em);

    // photo banner (fades in when loaded)
    let ph = p.photo || (ac && ac.photo ? { src: ac.photo, big: ac.photo, by: 'airport-data.com', link: 'https://www.airport-data.com' } : null);
    if (!ph && p.photoDone) { loadTypePhoto(p, a.desc || (ac && ac.manufacturer ? `${ac.manufacturer} ${ac.type}` : '') || a.t); ph = p.typePhoto; }
    if (ph && $('dImg').getAttribute('src') !== ph.big) {
      $('dImg').onload = () => $('dImg').classList.add('in');
      $('dImg').src = ph.big;
      $('dPhoto').classList.remove('hidden');
      $('dCredit').textContent = ph.type ? `Same type, not this aircraft · ${ph.by}` : `© ${ph.by}`;
    }

    renderRoute(p);

    for (const t of TILES) {
      const el = $('dTiles').querySelector(`[data-k="${t.k}"]`);
      const v = t.v(a), txt = t.text ? t.text(a) : null;
      const none = v == null && txt == null;
      el.classList.toggle('none', none);
      if (none) continue;
      if (txt != null) { el.querySelector('b')._v = null; el.querySelector('b').textContent = txt; } else tween(el.querySelector('b'), v, t.fmt);
      el.querySelector(':scope > small').innerHTML = t.sub(a);
    }
    renderGraph(p);
    renderSafety(p, type);

    const thumb = p.photo ? `<img src="${esc(p.photo.src)}" alt="">` : ico('plane');
    const owner = (ac && ac.owner) || a.ownOp || (rt && rt.airline && rt.airline.name);
    const country = (ac && ac.country) || a.country;
    const srcName = a.src === 'osky' ? 'OpenSky' : a.type && a.type.startsWith('mlat') ? 'MLAT (estimated)' : a.type && a.type.startsWith('tisb') ? 'TIS-B' : 'ADS-B';
    $('rows').innerHTML = [
      row(thumb, esc(type || 'Aircraft type unknown'), esc([a.t || (ac && ac.icao_type), CATS[a.category]].filter(Boolean).join(' · ') || '—'), esc(a.r || (ac && ac.reg) || '—')),
      row(ico('owner'), esc(owner || 'Operator unknown'), esc(country || 'Country unknown'), a.year ? `<small>built</small> ${esc(a.year)}` : ''),
      row(ico('radio'), `Hex ${p.hex.toUpperCase()}`, esc(`${srcName}${a.rssi != null ? ` · signal ${a.rssi.toFixed(0)} dB` : ''}`), esc(a.squawk || '—')),
    ].join('');
    const ago = Math.round((Date.now() - p.fixTime) / 1000);
    $('dFoot').innerHTML = `Position ${ago <= 2 ? 'just now' : ago + 's ago'} · ${p.fix[0].toFixed(3)}, ${p.fix[1].toFixed(3)}`
      + (rt ? ' · Route: adsbdb' : '')
      + (ph ? ` · Photo ${ph.type ? '' : '© '}<a href="${esc(ph.link)}" target="_blank" rel="noopener">${esc(ph.by)}</a>` : '');
  }

  // ---------- route: from → to with progress and estimated arrival ----------
  const apHtml = (x, right) => `<div class="ap${right ? ' r' : ''}"><b>${esc(x.iata || x.icao || '—')}</b><span>${esc(x.city || x.name || '')}</span></div>`;
  function routeStatus(p, rt) {
    const o = rt.o, d = rt.d;
    if (!o || !d || o.lat == null || d.lat == null) return { ok: false };
    const [lat, lon] = currentPos(p);
    const L = distNm(o.lat, o.lon, d.lat, d.lon), dO = distNm(o.lat, o.lon, lat, lon), dD = distNm(lat, lon, d.lat, d.lon);
    let ok = dO + dD <= L * 1.3 + 150;                      // roughly between the two airports
    let takeoff = null;
    const tr = p.track;
    if (tr && tr.length) {
      const f = tr[0];
      if (f[2] === 'ground' || (typeof f[2] === 'number' && f[2] < 3000)) {
        takeoff = f[3];
        if (distNm(f[0], f[1], o.lat, o.lon) > 60) ok = false;   // took off somewhere else
      }
    }
    // Speed right now is misleading while climbing out; far from the destination, assume a typical cruise
    // speed for the aircraft size, and add ~12 minutes for the approach.
    const a = p.data, gs = a.gs;
    const jet = ['A3', 'A4', 'A5', 'A6'].includes(a.category) || (a.tas || gs) > 300;
    const cruise = dD > 150 && (typeof a.alt_baro !== 'number' || a.alt_baro < 25000) ? Math.max(gs || 0, jet ? 450 : 220) : gs;
    const eta = ok && gs > 60 && !isGround(a) ? Date.now() + (dD / cruise + (dD > 60 ? 0.2 : 0)) * 3600e3 : null;
    return { ok, frac: clamp(dO / (dO + dD || 1), 0, 1), flown: dO, left: dD, eta, takeoff };
  }
  function renderRoute(p) {
    const el = $('dRoute'), info = p.info;
    const rt = info && info.route;
    if (!rt || !rt.o || !rt.d) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    if (el.dataset.key !== info.key) {
      el.dataset.key = info.key;
      el.innerHTML = `<div class="r-ends">${apHtml(rt.o)}<div class="r-mid"><div class="bar"><i id="rFill"></i><span id="rPlane">${PLANE_SVG}</span></div><div id="rFlight" class="r-flight"></div></div>${apHtml(rt.d, true)}</div>
        <div class="r-meta"><span id="rLeft"></span><span id="rRight"></span></div><p id="rNote" class="r-note hidden"></p>`;
      void el.offsetWidth;                                  // start the bar at 0 so it slides to the position
    }
    const s = routeStatus(p, rt);
    el.classList.toggle('unsure', !s.ok);
    $('rFlight').textContent = [rt.iata, rt.airline && rt.airline.name].filter(Boolean).join(' · ');
    const pct = s.ok ? s.frac * 100 : 0;
    requestAnimationFrame(() => { $('rFill').style.width = pct + '%'; $('rPlane').style.left = pct + '%'; });
    if (s.ok) {
      $('rLeft').innerHTML = `<b>${int(s.flown * 1.852)} km</b> flown${s.takeoff ? ` · took off ${dur(Date.now() - s.takeoff)} ago` : ''}`;
      $('rRight').innerHTML = s.eta ? `ETA <b>${hhmm(s.eta)}</b> · in ${dur(s.eta - Date.now())}` : `<b>${int(s.left * 1.852)} km</b> to go`;
      $('rNote').classList.add('hidden');
    } else {
      $('rLeft').textContent = ''; $('rRight').textContent = '';
      $('rNote').classList.remove('hidden');
      $('rNote').textContent = 'Route not confirmed: the usual route for this flight number doesn’t match where this plane is.';
    }
  }

  // ---------- altitude graph (from take-off when OpenSky has the path) ----------
  function renderGraph(p) {
    const el = $('dGraph');
    const pts = pathPoints(p).filter((q) => q[3] && (typeof q[2] === 'number' || q[2] === 'ground')).map((q) => [q[3], q[2] === 'ground' ? 0 : q[2]]);
    if (pts.length < 3 || pts[pts.length - 1][0] - pts[0][0] < 90000) { el.classList.add('hidden'); return; }
    if (el.dataset.n === String(pts.length)) return;
    const first = !el.dataset.n;
    el.dataset.n = String(pts.length);
    const Wg = 320, Hg = 70, t0 = pts[0][0], t1 = pts[pts.length - 1][0];
    const top = Math.max(5000, ...pts.map((q) => q[1])) * 1.1;
    const xy = pts.map(([t, v]) => [((t - t0) / (t1 - t0)) * Wg, Hg - (v / top) * (Hg - 4)]);
    const line = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    el.innerHTML = `<div class="g-head"><span>Altitude</span><b>${int(Math.max(...pts.map((q) => q[1])))} ft max</b></div>
      <svg viewBox="0 0 ${Wg} ${Hg}" preserveAspectRatio="none"><path class="area" d="${line}L${Wg},${Hg}L0,${Hg}Z"/><path class="line${first && animOK() ? ' draw' : ''}" pathLength="1" d="${line}"/></svg>
      <div class="g-axis"><span>${hhmm(t0)}</span><span>now</span></div>`;
    el.classList.remove('hidden');
  }

  // ---------- extra info: route + aircraft (adsbdb, free) and the flight path (OpenSky) ----------
  const INFO_TTL = 12 * 3600e3;
  const infoStore = store.get('info1', {});
  async function lookupInfo(p) {
    const cs = clean(p.data.flight).toUpperCase();
    const key = p.hex + '|' + cs;
    if (p.info && p.info.key === key) return;
    const hit = infoStore[key];
    if (hit && Date.now() - hit.t < INFO_TTL) { p.info = hit; if (selected === p.hex) updateDetail(); return; }
    p.info = { key, t: Date.now() };
    const base = 'https://api.adsbdb.com/v0/';
    const apx = (x) => x && { iata: x.iata_code, icao: x.icao_code, name: x.name, city: x.municipality, country: x.country_name, lat: x.latitude, lon: x.longitude };
    let ac = null, route = null;
    try {
      const r = await fetch(`${base}aircraft/${p.hex}${cs ? `?callsign=${encodeURIComponent(cs)}` : ''}`);
      if (r.ok) { const j = (await r.json()).response || {}; ac = j.aircraft || null; route = j.flightroute || null; }
      if (!route && cs) { const r2 = await fetch(`${base}callsign/${encodeURIComponent(cs)}`); if (r2.ok) route = ((await r2.json()).response || {}).flightroute || null; }
    } catch { /* optional extra */ }
    const info = {
      key, t: Date.now(),
      ac: ac && { type: ac.type, manufacturer: ac.manufacturer, owner: ac.registered_owner, country: ac.registered_owner_country_name, reg: ac.registration, icao_type: ac.icao_type, photo: ac.url_photo_thumbnail },
      route: route && { iata: route.callsign_iata, airline: route.airline && { name: route.airline.name, iata: route.airline.iata }, o: apx(route.origin), d: apx(route.destination) },
    };
    p.info = info;
    infoStore[key] = info;
    const keys = Object.keys(infoStore);
    if (keys.length > 300) keys.sort((x, y) => infoStore[x].t - infoStore[y].t).slice(0, keys.length - 300).forEach((k) => delete infoStore[k]);
    store.set('info1', infoStore);
    if (selected === p.hex) updateDetail();
  }
  async function lookupTrack(p) {
    if (worldOff || (p.trackAt && Date.now() - p.trackAt < 120000)) return;
    p.trackAt = Date.now();
    try {
      const r = await oskyFetch(`tracks/all?icao24=${p.hex}&time=0`);
      if (!r.ok) return;
      const j = await r.json();
      p.track = (j.path || []).map((q) => [q[1], q[2], q[5] ? 'ground' : q[3] != null ? Math.round(q[3] * 3.28084) : null, q[0] * 1000]);
      if (selected === p.hex) { updateDetail(); planesDirty = true; requestRender(); }
    } catch { /* optional */ }
  }

  // Emergency details: since when, what changed, where it could land, what usually happens.
  function renderEmergency(p, em) {
    const box = $('dEm');
    box.classList.toggle('hidden', !em);
    if (!em) return;
    const a = p.data, ci = codeInfo(a);
    if (!p.em) p.em = { t: Date.now(), alt: a.alt_baro, gs: a.gs };
    const mins = Math.round((Date.now() - p.em.t) / 60000);
    const since = mins < 1 ? 'Just now' : mins < 60 ? `${mins} min ago` : `${Math.floor(mins / 60)} h ${mins % 60} min ago`;
    const clock = new Date(p.em.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const dAlt = typeof a.alt_baro === 'number' && typeof p.em.alt === 'number' ? a.alt_baro - p.em.alt : null;
    const dGs = a.gs != null && p.em.gs != null ? a.gs - p.em.gs : null;
    const vs = a.baro_rate ?? a.geom_rate;
    const trend = isGround(a) ? 'On the ground' : vs == null ? 'Vertical speed unknown' : vs < -500 ? `Descending ${int(-vs)} ft/min` : vs > 500 ? `Climbing ${int(vs)} ft/min` : 'Holding altitude';
    const signed = (n, u) => (n == null ? '—' : `${n > 0 ? '+' : n < 0 ? '−' : ''}${int(Math.abs(n))} ${u}`);
    const [lat, lon] = currentPos(p);
    const near = airports
      .map((x) => [x, distNm(lat, lon, x.la, x.lo)]).sort((x, y) => x[1] - y[1]).slice(0, 3);
    const gs = Math.max(a.gs || 0, 140);
    const rows = [
      row(ico('clock'), 'Started', `First seen by the app at ${clock}`, esc(since)),
      row(ico('trend'), esc(trend), `Since it started: altitude ${signed(dAlt, 'ft')} · speed ${signed(dGs, 'kt')}`,
        typeof a.alt_baro === 'number' ? `${int(a.alt_baro)} <small>ft</small>` : '—'),
      ...near.map(([x, d]) => row(ico('tower'), `${esc(x.i || x.c)} · ${esc(x.m || x.n)}`, `Nearby airport · about ${Math.max(1, Math.round(d / gs * 60))} min at current speed`, `${int(d)} <small>nm</small>`, `data-ap="${esc(x.c)}" class="tap"`)),
    ];
    box.innerHTML = `<div class="g-head"><span>Emergency details</span></div><ul class="rows">${rows.join('')}</ul>`
      + (() => { const lg = emLog.find((x) => x.hex === p.hex && !x.ended); return lg && lg.ev && lg.ev.length ? `<div class="g-head em-tl-h"><span>Timeline</span></div>${emTimeline(lg)}` : ''; })()
      + (ci && ci.n ? `<p class="em-next"><b>What usually happens</b>${esc(ci.n)}</p>` : '')
      + `<p class="em-note">Times are from when this app first saw the code. Nearby airports are a guess at where it could land, not its real plan.</p>`;
  }

  // Photo of this exact aircraft: planespotters by hex, then by registration (many military
  // and small aircraft are only filed under their registration).
  async function loadPhoto(p) {
    if (p.photo !== undefined) return;
    p.photo = null;
    const ps = (ph) => ph && { src: (ph.thumbnail || ph.thumbnail_large).src, big: (ph.thumbnail_large || ph.thumbnail).src, link: ph.link, by: ph.photographer };
    try {
      let ph = (await fetch(`https://api.planespotters.net/pub/photos/hex/${p.hex}`).then((r) => (r.ok ? r.json() : {}))).photos?.[0];
      const reg = p.data.r;
      if (!ph && reg) ph = (await fetch(`https://api.planespotters.net/pub/photos/reg/${encodeURIComponent(reg)}`).then((r) => (r.ok ? r.json() : {}))).photos?.[0];
      p.photo = ps(ph) || null;
    } catch { /* optional */ }
    p.photoDone = true;
    if (selected === p.hex) updateDetail();
  }

  // Last resort: a Wikipedia photo of the aircraft TYPE (clearly labelled as such). Cached per type.
  const wikiCache = store.get('wikiType1', {});
  // ---------- safety records: links for this exact aircraft + Wikipedia's "Accidents and incidents" for its type ----------
  const WIKI = 'https://en.wikipedia.org/w/api.php?format=json&origin=*&';
  const wikiTitles = store.get('wikiTitle1', {});
  async function wikiTitle(typeText) {
    if (wikiTitles[typeText] !== undefined) return wikiTitles[typeText];
    const j = await (await fetch(`${WIKI}action=query&list=search&srlimit=1&srsearch=${encodeURIComponent(typeText + ' aircraft')}`)).json();
    const t = j.query?.search?.[0]?.title || null;
    wikiTitles[typeText] = t;
    const ks = Object.keys(wikiTitles); if (ks.length > 300) delete wikiTitles[ks[0]];
    store.set('wikiTitle1', wikiTitles);
    return t;
  }
  const incCache = new Map();
  async function typeIncidents(title) {
    if (incCache.has(title)) return incCache.get(title);
    const pr = (async () => {
      const sec = (await (await fetch(`${WIKI}action=parse&prop=sections&redirects=1&page=${encodeURIComponent(title)}`)).json()).parse?.sections || [];
      const sc = sec.find((x) => /accident|incident/i.test(x.line));
      if (!sc) return { title, none: true };
      const html = (await (await fetch(`${WIKI}action=parse&prop=text&disableeditsection=1&redirects=1&section=${sc.index}&page=${encodeURIComponent(title)}`)).json()).parse?.text?.['*'] || '';
      const d = new DOMParser().parseFromString(html, 'text/html');
      d.querySelectorAll('style, sup, .reflist, .references, ol.references, .mw-references-wrap, table, figure, .thumb, .navbox').forEach((n) => n.remove());
      const main = [...d.querySelectorAll('.hatnote a')].map((a) => a.getAttribute('title')).filter(Boolean)[0] || null;
      const txt = (n) => n.textContent.replace(/\s+/g, ' ').replace(/\[\s*(\d+|update|citation needed)\s*\]/gi, '').trim();
      const paras = [...d.querySelectorAll('p')].map(txt).filter((x) => x.length > 30).slice(0, 2);
      const items = [...d.querySelectorAll('li')].filter((l) => !l.closest('li li')).map(txt).filter((x) => x.length > 30 && !x.startsWith('^'));
      return { title, section: sc.line, paras, items, main };
    })();
    incCache.set(title, pr);
    pr.catch(() => incCache.delete(title));
    return pr;
  }
  function renderSafety(p, typeText) {
    const a = p.data, reg = a.r || (p.info?.ac?.reg) || '';
    const code = a.t || p.info?.ac?.icao_type || '';
    const key = `${reg}|${typeText || ''}`;
    if ($('dSafety').dataset.k === key) return;
    $('dSafety').dataset.k = key;
    const link = (href, name, sub) => `<a class="sf-link" href="${esc(href)}" target="_blank" rel="noopener"><span>${esc(name)}<small>${esc(sub)}</small></span><svg viewBox="0 0 24 24"><path d="M14 5h5v5M19 5l-8 8M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"/></svg></a>`;
    const links = [];
    if (reg) {
      links.push(link(`https://aviation-safety.net/wikibase/dblist4.php?re=${encodeURIComponent(reg)}&submit=Submit`, 'Aviation Safety Network', `Accidents and incidents for ${reg}`));
      links.push(link(`https://avherald.com/h?search_term=${encodeURIComponent(reg)}&opt=0&dosearch=1`, 'Aviation Herald', `News reports mentioning ${reg}`));
      if (/^N[0-9]/i.test(reg)) {
        links.push(link(`https://registry.faa.gov/AircraftInquiry/Search/NNumberResult?nNumberTxt=${encodeURIComponent(reg)}`, 'FAA registry', 'Owner, airworthiness certificate, engines'));
        links.push(link('https://sdrs.faa.gov/', 'FAA service difficulty reports', `Search ${reg} for reported mechanical problems`));
      }
    }
    if (code) links.push(link(`https://avherald.com/h?search_term=${encodeURIComponent(code)}&opt=0&dosearch=1`, `Recent ${code} incidents`, 'Latest reports for this type on Aviation Herald'));
    $('sfLinks').innerHTML = links.length ? links.join('') : '<p class="sf-note">No registration known for this aircraft yet. Zoom in close so adsb.fi can identify it.</p>';
    $('sfType').innerHTML = '';
    $('sfSum').textContent = reg ? `Records for ${reg}${typeText ? ' and its type' : ''}` : typeText ? 'Incidents for this type' : 'Not enough information yet';
    if ($('dSafety').open) loadSafetyType(p, typeText);
  }
  async function loadSafetyType(p, typeText) {
    const box = $('sfType');
    if (!typeText) { box.innerHTML = ''; return; }
    if (box.dataset.for === typeText && box.innerHTML) return;
    box.dataset.for = typeText;
    box.innerHTML = '<p class="sf-note">Loading incidents for this type…</p>';
    try {
      const title = await wikiTitle(typeText);
      if (!title) throw new Error('no page');
      const r = await typeIncidents(title);
      if (box.dataset.for !== typeText) return;
      const url = (t) => `https://en.wikipedia.org/wiki/${encodeURIComponent(t.replace(/ /g, '_'))}`;
      if (r.none || (!r.paras.length && !r.items.length)) { box.innerHTML = `<p class="sf-note">Wikipedia's ${esc(title)} page has no accidents section.</p>`; return; }
      const items = r.items.slice(-6).reverse();         // lists are oldest first: show the latest
      box.innerHTML = `<div class="g-head"><span>${esc(title)} · ${esc(r.section)}</span></div>`
        + r.paras.map((x) => `<p class="sf-p">${esc(x)}</p>`).join('')
        + (items.length ? `<ul class="sf-list">${items.map((x) => `<li>${esc(x.length > 260 ? x.slice(0, 257) + '…' : x)}</li>`).join('')}</ul>` : '')
        + `<p class="sf-note">From Wikipedia, about the aircraft type, not this exact plane. <a href="${url(r.main || title)}#${encodeURIComponent((r.section || '').replace(/ /g, '_'))}" target="_blank" rel="noopener">Read more</a></p>`;
    } catch { box.innerHTML = '<p class="sf-note">Couldn’t load incidents for this type.</p>'; box.dataset.for = ''; }
  }
  $('dSafety').addEventListener('toggle', () => {
    if (!$('dSafety').open) return;
    const p = selected && planes.get(selected); if (!p) return;
    const ac = p.info?.ac;
    loadSafetyType(p, p.data.desc || (ac && ac.manufacturer ? `${ac.manufacturer} ${ac.type}` : '') || p.data.t);
    requestAnimationFrame(setSideHeight);
  });

  async function loadTypePhoto(p, typeText) {
    if (!typeText || p.typePhotoFor === typeText) return;
    p.typePhotoFor = typeText;
    let hit = wikiCache[typeText];
    if (hit === undefined) {
      try {
        const u = 'https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrlimit=1'
          + `&gsrsearch=${encodeURIComponent(typeText + ' aircraft')}&prop=pageimages|info&inprop=url&piprop=thumbnail&pithumbsize=640`;
        const pg = Object.values((await (await fetch(u)).json()).query?.pages || {})[0];
        hit = pg && pg.thumbnail ? { src: pg.thumbnail.source, title: pg.title, link: pg.fullurl } : null;
      } catch { return; }
      wikiCache[typeText] = hit;
      const keys = Object.keys(wikiCache); if (keys.length > 300) delete wikiCache[keys[0]];
      store.set('wikiType1', wikiCache);
    }
    p.typePhoto = hit && { src: hit.src, big: hit.src, by: `Wikipedia · ${hit.title}`, link: hit.link, type: true };
    if (selected === p.hex) updateDetail();
  }

  // ---------- emergencies anywhere in the world: one alert per aircraft ----------
  const emSeen = new Set();
  function checkEmergencies() {
    for (const p of planes.values()) {                // remember when each emergency started, and how the plane was flying then
      const a = p.data;
      if (isEmerg(a)) { if (!p.em) p.em = { t: Date.now(), alt: a.alt_baro, gs: a.gs, code: a.squawk, flag: a.emergency }; logEmergency(p); }
      else if (p.em) { endEmergency(p); p.em = null; }
    }
    renderEmergencies();                               // also keeps the menu's count current
    for (const p of planes.values()) {
      if (!isEmerg(p.data) || emSeen.has(p.hex)) continue;
      emSeen.add(p.hex);
      toast(`⚠ ${squawkMeaning(p.data)} · ${clean(p.data.flight) || p.hex.toUpperCase()} · tap to view`, 7000, () => focusPlane(p), true);
      break;                                          // one at a time; the next shows on the next update
    }
  }

  // ---------- timeline: replay the whole map for the last hour (OpenSky keeps 1 hour) ----------
  const RP_STEP = 120, RP_SPAN = 3600 - RP_STEP;      // snapshots every 2 minutes
  const rpCache = new Map();                          // time -> Promise<Map<hex, record>>
  const SPEEDS = [30, 60, 120];
  let liveSaved = null;
  const rpBounds = () => { const now = Date.now() / 1000; return [Math.ceil((now - RP_SPAN) / RP_STEP) * RP_STEP, Math.floor((now - 60) / RP_STEP) * RP_STEP]; };
  function rpLabel(t) {
    const d = new Date(t * 1000), m = Math.round((Date.now() / 1000 - t) / 60);
    return `${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${m} min ago`;
  }
  const rpBarLabel = (t) => `${new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}<small>${Math.round((Date.now() / 1000 - t) / 60)} min ago</small>`;
  function rpFrame(t) {
    if (rpCache.has(t)) return rpCache.get(t);
    if (osCredits != null && osCredits < 150) return Promise.reject(new Error('credits'));
    const pr = (async () => {
      const r = await oskyFetch(`states/all?time=${t}`);
      if (r.left) osCredits = +r.left;
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json(), m = new Map();
      for (const s of d.states || []) {
        if (s[5] == null || s[6] == null) continue;
        m.set(s[0], [s[1] ? s[1].trim() : '', s[6], s[5], s[8] ? 'ground' : s[7] != null ? Math.round(s[7] * 3.28084) : null,
          s[9] != null ? +(s[9] * 1.94384).toFixed(0) : null, s[10], s[11] != null ? Math.round(s[11] * 196.85) : null, s[2], OS_CAT[s[17]]]);
      }
      return m;
    })();
    pr.done = false; pr.then(() => { pr.done = true; rpUpdateBar(); }, () => rpCache.delete(t));
    rpCache.set(t, pr);
    return pr;
  }
  const frameReady = (t) => rpCache.has(t) && rpCache.get(t).done;
  async function rpShow(t) {
    const a = Math.floor(t / RP_STEP) * RP_STEP, b = a + RP_STEP;
    let A;
    try { A = await rpFrame(a); } catch (e) { toast(e.message === 'credits' ? 'Not enough OpenSky credits left for the timeline today' : 'Couldn’t load that time · try again', 3500); return false; }
    if (!replay) return false;
    const B = frameReady(b) ? await rpCache.get(b) : null, f = (t - a) / RP_STEP, now = Date.now();
    const seen = new Set();
    for (const [hex, r] of A) {
      const q = B && B.get(hex);
      let lat = r[1], lon = r[2], alt = r[3];
      if (q && f > 0) {
        let dl = q[2] - lon; if (dl > 180) dl -= 360; if (dl < -180) dl += 360;
        lat += (q[1] - lat) * f; lon += dl * f;
        if (typeof alt === 'number' && typeof q[3] === 'number') alt = Math.round(alt + (q[3] - alt) * f);
      }
      let p = planes.get(hex);
      if (!p) { p = { hex, trail: [], screen: null, born: 0 }; planes.set(hex, p); }
      p.data = { hex, flight: r[0] || undefined, lat, lon, alt_baro: alt ?? undefined, gs: r[4] ?? undefined, track: r[5] ?? undefined,
        baro_rate: r[6] ?? undefined, country: r[7], category: r[8], src: 'osky' };
      p.fix = [lat, lon]; p.fixTime = now; p.lastSeen = now;
      const cl = Math.cos(lat * RAD); p.ux = cl * Math.cos(lon * RAD); p.uy = cl * Math.sin(lon * RAD); p.uz = Math.sin(lat * RAD);
      seen.add(hex);
    }
    for (const hex of [...planes.keys()]) if (!seen.has(hex) && hex !== selected) planes.delete(hex);
    planesChanged(); updateStats(); updateSubtitle();
    if (selected) updateDetail();
    return true;
  }
  function rpUpdateBar() {
    if (!replay) return;
    const [lo, hi] = rpBounds();
    const r = $('rpRange'); r.min = lo; r.max = hi; r.value = replay.t;
    $('rpTime').innerHTML = rpBarLabel(replay.t);
    $('rpPlay').classList.toggle('on', replay.playing);
    $('rpPlay').setAttribute('aria-label', replay.playing ? 'Pause' : 'Play');
    $('rpSpeed').textContent = `${SPEEDS[replay.sp]}×`;
    // loaded snapshots shown as marks on the track
    const marks = []; for (let t = lo; t <= hi; t += RP_STEP) if (frameReady(t)) marks.push(((t - lo) / Math.max(1, hi - lo) * 100).toFixed(2));
    $('rpMarks').innerHTML = marks.map((x) => `<i style="left:${x}%"></i>`).join('');
    $('rpLoad').classList.toggle('hidden', !replay.waiting);
  }
  async function enterReplay() {
    if (replay) return;
    if (worldOff) { toast('The timeline needs the OpenSky world feed', 3000); return; }
    deselect(true); closeAirport(true); closePanel(true); closeMenus();
    const [, hi] = rpBounds();
    replay = { t: hi - 10 * 60, playing: false, sp: 1, waiting: true, last: 0 };
    liveSaved = new Map(planes);
    document.body.classList.add('replay');
    $('replayBar').classList.remove('hidden');
    rpUpdateBar(); requestAnimationFrame(setSideHeight);
    const ok = await rpShow(replay.t);
    if (replay) { replay.waiting = false; rpUpdateBar(); if (ok) rpFrame(Math.floor(replay.t / RP_STEP) * RP_STEP + RP_STEP).then(() => replay && rpShow(replay.t), () => {}); }
  }
  function exitReplay() {
    if (!replay) return;
    replay = null;
    planes.clear(); for (const [k, v] of liveSaved) planes.set(k, v); liveSaved = null;
    document.body.classList.remove('replay');
    $('replayBar').classList.add('hidden');
    deselect(true); document.body.classList.remove('selected');
    planesChanged(); updateStats(); updateSubtitle();
    requestAnimationFrame(setSideHeight);
    worldOk = 0; worldKick(0); kick(0);                // catch up straight away
  }
  // playback: time moves at 30/60/120x; waits when the next snapshot isn't loaded yet
  let rpTimer = null;
  function rpLoop() {
    clearTimeout(rpTimer);
    if (!replay || !replay.playing) return;
    const now = performance.now(), dt = replay.last ? (now - replay.last) / 1000 : 0;
    replay.last = now;
    const [, hi] = rpBounds();
    const a = Math.floor(replay.t / RP_STEP) * RP_STEP;
    for (const k of [1, 2]) if (a + k * RP_STEP <= hi) rpFrame(a + k * RP_STEP).catch(() => {});
    const nextReady = a + RP_STEP > hi || frameReady(a + RP_STEP);
    replay.waiting = !nextReady;
    if (nextReady) replay.t = Math.min(hi, replay.t + dt * SPEEDS[replay.sp]);
    if (replay.t >= hi) replay.playing = false;
    rpShow(replay.t); rpUpdateBar();
    rpTimer = setTimeout(rpLoop, saver ? 250 : 100);
  }
  let rpScrubT = null;
  $('rpRange').addEventListener('input', (e) => {
    if (!replay) return;
    replay.playing = false; replay.t = +e.target.value;
    $('rpTime').innerHTML = rpBarLabel(replay.t);
    clearTimeout(rpScrubT);
    rpScrubT = setTimeout(async () => { replay.waiting = true; rpUpdateBar(); await rpShow(replay.t); if (replay) { replay.waiting = false; rpUpdateBar(); } }, 200);
  });
  $('rpPlay').onclick = () => { if (!replay) return; const [, hi] = rpBounds(); if (replay.t >= hi) replay.t = rpBounds()[0]; replay.playing = !replay.playing; replay.last = 0; rpUpdateBar(); rpLoop(); };
  $('rpSpeed').onclick = () => { if (!replay) return; replay.sp = (replay.sp + 1) % SPEEDS.length; rpUpdateBar(); };
  $('rpLive').onclick = exitReplay;
  $('btnReplay').onclick = () => (replay ? exitReplay() : enterReplay());

  // ---------- emergency log: everything seen in the last 48 hours, kept on the phone ----------
  const EM_KEEP_MS = 48 * 3600e3;
  let emLog = store.get('emLog1', []).filter((e) => Date.now() - e.last < EM_KEEP_MS);
  let emSaveAt = 0;
  for (const e of emLog) if (Date.now() - e.last < 30 * 60e3) emSeen.add(e.hex);   // already alerted before a restart
  function logEmergency(p) {
    const a = p.data, now = Date.now(), ci = codeInfo(a);
    let e = emLog.find((x) => x.hex === p.hex && now - x.last < 30 * 60e3);
    const alt = typeof a.alt_baro === 'number' ? a.alt_baro : null, gnd = isGround(a), vs = a.baro_rate ?? a.geom_rate;
    const ft = (n) => (n == null ? '' : ` at ${int(n)} ft`);
    if (!e) {
      e = { hex: p.hex, start: now, ev: [] };
      emLog.unshift(e); if (emLog.length > 100) emLog.length = 100;
      e.ev.push([now, `${ci ? ci.t : 'Emergency'} · squawk ${a.squawk || '—'}${gnd ? ' on the ground' : ft(alt)}`]);
    }
    // timeline: note when something important changes
    const ev = (txt) => { e.ev.push([now, txt]); if (e.ev.length > 24) e.ev.splice(1, 1); };
    if (e.code && a.squawk && a.squawk !== e.code) ev(`Code changed to ${a.squawk}${SQUAWK[a.squawk] ? ' · ' + SQUAWK[a.squawk].t : ''}`);
    const ph = gnd ? 'gnd' : vs == null ? e.ph : vs < -1000 ? 'desc' : vs > 1000 ? 'climb' : Math.abs(vs) < 300 ? 'level' : e.ph;
    if (ph && ph !== e.ph && e.ph !== undefined) {
      if (ph === 'desc') ev(`Started descending${ft(alt)} · ${int(-vs)} ft/min`);
      else if (ph === 'climb') ev(`Climbing${ft(alt)}`);
      else if (ph === 'level') ev(`Levelled off${ft(alt)}`);
      else if (ph === 'gnd') { const n = nearestAirport(a.lat, a.lon); ev(`On the ground${n && n.d < 8 ? ' at ' + (n.ap.i || n.ap.c) + ' · ' + (n.ap.m || n.ap.n) : ''}`); }
    }
    e.ph = ph;
    if (alt != null && e.alt != null && e.alt >= 10000 && alt < 10000) ev('Below 10,000 ft');
    Object.assign(e, {
      last: now, cs: clean(a.flight) || e.cs || '', reg: a.r || e.reg || '', type: a.desc || a.t || e.type || '',
      code: a.squawk || e.code || '', title: ci ? ci.t : 'Emergency', lat: a.lat, lon: a.lon,
      alt: typeof a.alt_baro === 'number' ? a.alt_baro : isGround(a) ? 0 : e.alt, mil: isMil(p),
    });
    if (now - emSaveAt > 20000) { emSaveAt = now; store.set('emLog1', emLog); }
  }
  function endEmergency(p) {                          // the plane is still tracked but the code went back to normal
    const e = emLog.find((x) => x.hex === p.hex && Date.now() - x.last < 30 * 60e3);
    if (!e) return;
    e.ended = Date.now(); e.last = e.ended;
    e.ev.push([e.ended, `Emergency code cleared${p.data.squawk ? ' · now squawking ' + p.data.squawk : ''}`]);
    store.set('emLog1', emLog);
  }
  // timeline for one logged emergency (adds "last seen" if it simply disappeared)
  function emTimeline(e) {
    const now = Date.now(), items = (e.ev || []).slice();
    if (!e.ended && now - e.last >= 3 * 60e3) items.push([e.last, `Last seen${e.alt != null ? ' at ' + int(e.alt) + ' ft' : ''} · then out of coverage or landed`]);
    const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return `<ol class="timeline">${items.map(([t, txt], i) => `<li class="${i === 0 ? 'first' : ''}"><time>${hhmm(t)}</time><span>${esc(txt)}</span></li>`).join('')}</ol>`;
  }
  const agoText = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60} min ago` : `${Math.floor(m / 1440)} d ago`; };
  let emOpen = null;                                   // which row's timeline is open
  function renderEmergencies() {
    const now = Date.now();
    emLog = emLog.filter((e) => now - e.last < EM_KEEP_MS);
    const live = emLog.filter((e) => now - e.last < 3 * 60e3), past = emLog.filter((e) => now - e.last >= 3 * 60e3);
    const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const line = (e, on) => row(ico(on ? 'info' : 'clock'),
      `${esc(e.title)} · ${esc(e.cs || e.reg || e.hex.toUpperCase())}${e.mil ? ' <em class="tag mil">Military</em>' : ''}`,
      esc([e.type, on ? `started ${hhmm(e.start)} · ${agoText(now - e.start).replace(' ago', '')}` : `${hhmm(e.start)}–${hhmm(e.last)} · ended ${agoText(now - e.last)}`].filter(Boolean).join(' · ')),
      esc(e.code || '—'), `data-em="${esc(e.hex)}" data-t="${e.start}" class="tap${on ? ' em-now' : ''}${emOpen === e.hex + e.start ? ' open' : ''}"`)
      + (emOpen === e.hex + e.start ? `<li class="em-tl">${emTimeline(e)}<button class="chip" data-go="${esc(e.hex)}" data-t="${e.start}">${planes.has(e.hex) ? 'Show on map' : 'Show last position'}</button></li>` : '');
    $('emLive').innerHTML = live.length ? live.map((e) => line(e, true)).join('') : '<li class="empty">No emergencies right now</li>';
    $('emPast').innerHTML = past.length ? past.map((e) => line(e, false)).join('') : '<li class="empty">Nothing in the last 48 hours</li>';
    $('emMenuSub').textContent = `${live.length} now · ${emLog.length} in 48 h`;
    $('emSub').textContent = `${live.length} now · ${emLog.length} in the last 48 hours`;
  }
  $('emCard').addEventListener('click', (e) => {
    const go = e.target.closest('[data-go]');
    if (!go) {
      const li = e.target.closest('li[data-em]'); if (!li) return;
      const k = li.dataset.em + li.dataset.t;
      emOpen = emOpen === k ? null : k; renderEmergencies(); return;
    }
    const li = { dataset: { em: go.dataset.go, t: go.dataset.t } };
    const p = planes.get(li.dataset.em);
    if (p) { closePanel(true); focusPlane(p); return; }
    const en = emLog.find((x) => x.hex === li.dataset.em && String(x.start) === li.dataset.t);
    if (en && en.lat != null) { closePanel(); flyTo(en.lat, en.lon, Math.max(zoom, 40)); toast(`${en.cs || en.hex.toUpperCase()} is no longer tracked · showing its last position`, 4000); }
  });
  $('emClose').onclick = () => closePanel();
  $('btnEmerg').onclick = () => openPanel('emerg');

  // ---------- OpenSky account: the user pastes their own API client keys ----------
  function oskyStatus() {
    const mine = userKeys();
    if (mine) return osCredits != null ? `Connected · ${osCredits.toLocaleString()} credits left today` : 'Your account · saved on this phone';
    if (builtKeys) return 'Using the key built into the app';
    return NATIVE ? 'Not set · tap to add' : 'Test server logs in for you';
  }
  function renderOsky(fill) {
    const st = oskyStatus();
    $('oskMenuSub').textContent = st;
    $('oskSub').textContent = st;
    $('oskRemove').classList.toggle('hidden', !userKeys());
    if (fill) {
      const k = userKeys();
      $('oskId').value = k ? k.clientId : '';
      $('oskSecret').value = k ? k.clientSecret : '';
      $('oskSecret').type = 'password'; $('oskShow').textContent = 'Show';
      $('oskMsg').textContent = ''; $('oskMsg').className = 'osk-msg';
    }
  }
  function oskyUse(keys) {                        // switch keys and fetch the world feed again now
    OSKY_KEYS = keys; osTok = null; osTokExp = 0;
    worldOff = false; worldOk = 0; worldFails = 0;
    worldKick(300);
  }
  const oskMsg = (txt, kind) => { $('oskMsg').textContent = txt; $('oskMsg').className = 'osk-msg ' + (kind || ''); };
  $('btnOsky').onclick = () => openPanel('osky');
  $('oskClose').onclick = () => closePanel();
  $('oskShow').onclick = () => {
    const s = $('oskSecret'); s.type = s.type === 'password' ? 'text' : 'password';
    $('oskShow').textContent = s.type === 'password' ? 'Show' : 'Hide';
  };
  $('oskSave').onclick = async () => {
    const k = validKeys({ clientId: $('oskId').value, clientSecret: $('oskSecret').value });
    if (!k) return oskMsg('Paste both the client ID and the secret.', 'bad');
    const btn = $('oskSave'); btn.disabled = true; oskMsg('Checking with OpenSky…');
    try {
      if (NATIVE) await osLogin(k);              // in a desktop browser OpenSky blocks this check; the test server logs in instead
      localStorage.setItem('oskyKeys1', JSON.stringify(k));
      osCredits = null;
      oskyUse(k);
      oskMsg(NATIVE ? 'Connected. More planes will appear in a few seconds.' : 'Saved. In the browser the test server still does the login.', 'good');
    } catch (e) {
      oskMsg(e.status === 400 || e.status === 401 ? 'OpenSky said the ID or secret is wrong. Check them and try again.'
        : "Couldn't reach OpenSky. Check your internet and try again.", 'bad');
    } finally { btn.disabled = false; renderOsky(); }
  };
  $('oskRemove').onclick = () => {
    localStorage.removeItem('oskyKeys1');
    osCredits = null;
    oskyUse(builtKeys);
    renderOsky(true);
    oskMsg('Removed from this phone.');
  };
  renderOsky();
  setInterval(renderOsky, 30000);                 // keep the credits count fresh
  if (NATIVE && !OSKY_KEYS && !store.get('oskyHint1', false)) {
    store.set('oskyHint1', true);
    setTimeout(() => toast('Add your free OpenSky account for 10,000+ more planes. Tap here.', 7000, () => openPanel('osky')), 6000);
  }
  $('stEmTile').onclick = () => openPanel('emerg');

  // nearest airport to a point (prefers a big one when two are about as close)
  function nearestAirport(lat, lon) {
    let best = null, bd = Infinity;
    for (const x of airports) { const d = distNm(lat, lon, x.la, x.lo); if (d < bd || (d < bd + 15 && x.t === 0 && best && best.t !== 0)) { bd = d; best = x; } }
    return best && { ap: best, d: bd };
  }

  // ---------- airports ----------
  const AIRPORTS_URL = 'https://davidmegginson.github.io/ourairports-data/airports.csv';
  function csvRow(line) {
    const out = []; let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else if (ch !== '\r') cur += ch;
    }
    out.push(cur); return out;
  }
  function parseAirports(txt) {
    const lines = txt.split('\n');
    const head = csvRow(lines[0]), ix = (n) => head.indexOf(n);
    const [iT, iId, iN, iLa, iLo, iE, iC, iM, iS, iI] = ['type', 'ident', 'name', 'latitude_deg', 'longitude_deg', 'elevation_ft', 'iso_country', 'municipality', 'scheduled_service', 'iata_code'].map(ix);
    const out = [];
    for (let i = 1; i < lines.length; i++) {
      const L = lines[i];
      if (!L || (!L.includes('large_airport') && !L.includes('medium_airport'))) continue;   // quick skip
      const f = csvRow(L);
      const big = f[iT] === 'large_airport';
      if (!big && (f[iT] !== 'medium_airport' || f[iS] !== 'yes' || !f[iI])) continue;
      out.push([f[iI] || '', f[iId], f[iN], f[iM], f[iC], big ? 0 : 1, +(+f[iLa]).toFixed(4), +(+f[iLo]).toFixed(4), f[iE] ? +f[iE] : null]);
    }
    return out;
  }
  function setAirports(list) {
    airports = list.map(([i, c, n, m, k, t, la, lo, e]) => { const cl = Math.cos(la * RAD); return { i, c, n, m, k, t, la, lo, e, ux: cl * Math.cos(lo * RAD), uy: cl * Math.sin(lo * RAD), uz: Math.sin(la * RAD), screen: null }; });
    // big airports at the end: drawing walks backwards, so they win when two are close
    airports.sort((x, y) => y.t - x.t);
    planesDirty = true; requestRender();
  }
  async function loadAirports() {
    const c = store.get('airports1', null);
    if (c && Date.now() - c.t < 30 * 864e5) return setAirports(c.list);
    try {
      const txt = await (await fetch(AIRPORTS_URL)).text();
      const list = parseAirports(txt);
      store.set('airports1', { t: Date.now(), list });
      setAirports(list);
    } catch (e) { console.warn('airports failed', e); }
  }

  let apSel = null;
  function selectAirport(ap) {
    if (selected) deselect(true);
    closePanel(true);
    apSel = ap;
    document.body.classList.add('selected');
    $('apCard').classList.remove('hidden');
    $('apCounts').innerHTML = ['Arriving', 'Departing', 'On ground'].map((l, i) => `<div class="tile stag" style="--i:${i + 1}"><span>${l}</span><b>0</b><small></small></div>`).join('');
    renderAirport();
    hideHint();
    requestAnimationFrame(() => { setSideHeight(); updateView(); flyTo(ap.la, ap.lo, Math.max(zoom, zoomForPpd(60)), 800); });
  }
  function closeAirport(keepBody) {
    if (!apSel) return;
    apSel = null;
    $('apCard').classList.add('hidden');
    if (!selected && !keepBody) document.body.classList.remove('selected');
    requestAnimationFrame(() => { setSideHeight(); updateView(); });
  }
  function renderAirport() {
    const ap = apSel;
    if (!ap) return;
    $('apTitle').textContent = ap.i || ap.c;
    $('apSub').textContent = [ap.n, ap.m, regionName(ap.k)].filter(Boolean).join(' · ');
    const elev = ap.e || 0, near = [];
    let arr = 0, dep = 0, gnd = 0;
    for (const p of planes.values()) {
      const a = p.data;
      const d = distNm(ap.la, ap.lo, p.fix[0], p.fix[1]);
      if (d > 22) continue;
      const alt = typeof a.alt_baro === 'number' ? a.alt_baro - elev : 0;
      if (!isGround(a) && alt > 12000) continue;
      const vs = a.baro_rate ?? a.geom_rate ?? 0;
      const st = isGround(a) || alt < 150 ? 'On ground' : vs < -250 ? 'Arriving' : vs > 250 ? 'Departing' : 'Nearby';
      if (st === 'On ground') gnd++; else if (st === 'Arriving') arr++; else if (st === 'Departing') dep++;
      near.push({ p, d, st });
    }
    const b = $('apCounts').querySelectorAll('b');
    [arr, dep, gnd].forEach((n, i) => tween(b[i], n, (v) => int(v)));
    near.sort((x, y) => (x.st === 'On ground') - (y.st === 'On ground') || x.d - y.d);
    $('apList').innerHTML = near.slice(0, 10).map(({ p, d, st }) => {
      const a = p.data;
      return row(ico(st === 'Departing' ? 'dep' : st === 'Arriving' ? 'arr' : 'plane'), esc(clean(a.flight) || a.r || p.hex.toUpperCase()),
        esc(`${st} · ${int(d * 1.852)} km${a.t ? ' · ' + a.t : ''}`), isGround(a) ? 'GND' : `${int(a.alt_baro || 0)}<small>ft</small>`, `data-hex="${p.hex}" class="tap"`);
    }).join('') || '<li class="empty">No aircraft near this airport right now</li>';
    $('apFoot').textContent = `${ap.c}${ap.e != null ? ` · elevation ${int(ap.e)} ft` : ''} · planes within 40 km`;
  }
  $('apList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-hex]');
    const p = li && planes.get(li.dataset.hex);
    if (p) { closeAirport(); focusPlane(p); }
  });
  $('apClose').onclick = closeAirport;
  $('apZoom').onclick = () => apSel && flyTo(apSel.la, apSel.lo, zoomForPpd(260), 1100);

  // ======================================================================
  //  Side panels: only one open at a time (flight, airport, filters, stats)
  // ======================================================================
  let panel = null;                                  // 'filters' | 'stats' | 'emerg' | null
  function openPanel(name) {
    if (selected) deselect(true);
    closeAirport(true);
    closeMenus();
    for (const [n, id] of [['filters', 'filterCard'], ['stats', 'statsCard'], ['emerg', 'emCard'], ['osky', 'oskCard']]) $(id).classList.toggle('hidden', n !== name);
    panel = name;
    document.body.classList.add('selected');
    $('btnFilter').classList.toggle('on', name === 'filters');
    if (name === 'stats') renderStats();
    if (name === 'filters') renderFilterUI();
    if (name === 'emerg') renderEmergencies();
    if (name === 'osky') renderOsky(true);
    hideHint();
    requestAnimationFrame(() => { setSideHeight(); updateView(); });
  }
  function closePanel(keepBody) {
    if (!panel) return;
    $('filterCard').classList.add('hidden'); $('statsCard').classList.add('hidden'); $('emCard').classList.add('hidden'); $('oskCard').classList.add('hidden');
    $('btnFilter').classList.remove('on');
    panel = null;
    if (!keepBody && !selected && !apSel) document.body.classList.remove('selected');
    requestAnimationFrame(() => { setSideHeight(); updateView(); });
  }

  // ---------- airline names (ICAO callsign prefix) for filters and stats ----------
  const AIRLINES = {
    AAL: 'American', DAL: 'Delta', UAL: 'United', SWA: 'Southwest', ASA: 'Alaska', JBU: 'JetBlue', NKS: 'Spirit', FFT: 'Frontier', SKW: 'SkyWest', RPA: 'Republic',
    ENY: 'Envoy', EDV: 'Endeavor', JIA: 'PSA', FDX: 'FedEx', UPS: 'UPS', GTI: 'Atlas Air', ACA: 'Air Canada', WJA: 'WestJet', JZA: 'Jazz', AMX: 'Aeroméxico',
    VOI: 'Volaris', BAW: 'British Airways', VIR: 'Virgin Atlantic', EZY: 'easyJet', EJU: 'easyJet Europe', EZS: 'easyJet Switzerland', RYR: 'Ryanair', RUK: 'Ryanair UK', LDM: 'Lauda', TOM: 'TUI UK',
    EXS: 'Jet2', SHT: 'BA Shuttle', LOG: 'Loganair', EIN: 'Aer Lingus', DLH: 'Lufthansa', CLH: 'Lufthansa CityLine', EWG: 'Eurowings', CFG: 'Condor', TUI: 'TUIfly', AFR: 'Air France',
    HOP: 'Air France Hop', TVF: 'Transavia France', KLM: 'KLM', TRA: 'Transavia', SWR: 'Swiss', AUA: 'Austrian', BEL: 'Brussels', SAS: 'SAS', NOZ: 'Norwegian', NSZ: 'Norwegian Sweden',
    FIN: 'Finnair', IBE: 'Iberia', IBS: 'Iberia Express', VLG: 'Vueling', AEA: 'Air Europa', TAP: 'TAP Portugal', ITY: 'ITA Airways', WZZ: 'Wizz Air', WUK: 'Wizz Air UK', WMT: 'Wizz Air Malta',
    LOT: 'LOT Polish', THY: 'Turkish', PGT: 'Pegasus', SXS: 'SunExpress', AEE: 'Aegean', UAE: 'Emirates', ETD: 'Etihad', QTR: 'Qatar', FDB: 'flydubai', SVA: 'Saudia',
    ELY: 'El Al', MSR: 'EgyptAir', RAM: 'Royal Air Maroc', ETH: 'Ethiopian', KQA: 'Kenya Airways', SAA: 'South African', AIC: 'Air India', IGO: 'IndiGo', SEJ: 'SpiceJet', CPA: 'Cathay Pacific',
    CCA: 'Air China', CES: 'China Eastern', CSN: 'China Southern', CHH: 'Hainan', JAL: 'Japan Airlines', ANA: 'All Nippon', KAL: 'Korean Air', AAR: 'Asiana', SIA: 'Singapore', MAS: 'Malaysia',
    THA: 'Thai', GIA: 'Garuda', PAL: 'Philippine', QFA: 'Qantas', VOZ: 'Virgin Australia', JST: 'Jetstar', ANZ: 'Air New Zealand', LAN: 'LATAM', TAM: 'LATAM Brasil', GLO: 'GOL',
    AZU: 'Azul', AVA: 'Avianca', CMP: 'Copa', ARG: 'Aerolíneas Argentinas', CLX: 'Cargolux', BOX: 'AeroLogic', DHK: 'DHL', BCS: 'DHL (EAT)', ABW: 'AirBridgeCargo', GEC: 'Lufthansa Cargo',
  };
  const airlineCode = (a) => { const m = /^([A-Z]{3})\d/.exec(clean(a.flight).toUpperCase()); return m ? m[1] : null; };
  const airlineName = (code) => AIRLINES[code] || code;

  // ---------- filters ----------
  const F_DEF = { mode: 'all', airline: '', type: '', altMin: 0, altMax: 50000 };
  const F = Object.assign({}, F_DEF, store.get('filters', {}));
  if (!['all', 'mil', 'heli'].includes(F.mode)) F.mode = 'all';   // the old 'emergency' filter was removed
  let fOn = false, fAir = [], fType = [];
  const HELI_T = new Set(MIL_TYPES.heli.split(' ').concat(MIL_TYPES.tandem.split(' '), MIL_TYPES.tilt.split(' ')));
  const toks = (s) => s.toUpperCase().split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  function applyFilters() {
    fAir = toks(F.airline); fType = toks(F.type);
    fOn = F.mode !== 'all' || fAir.length > 0 || fType.length > 0 || F.altMin > 0 || F.altMax < 50000;
    $('btnFilter').classList.toggle('active', fOn);
    store.set('filters', F);
    planesChanged(); updateStats();
    if (panel === 'filters') renderFilterUI(true);
    if (panel === 'stats') renderStats();
  }
  function passes(p) {
    const a = p.data;
    if (F.mode === 'mil' && !isMil(p)) return false;
    if (F.mode === 'heli' && !(a.category === 'A7' || HELI_T.has(a.t))) return false;
    if (fAir.length) {
      const code = airlineCode(a), name = (AIRLINES[code] || '').toUpperCase(), cs = clean(a.flight).toUpperCase();
      if (!fAir.some((x) => code === x || cs.startsWith(x) || (x.length >= 3 && name.includes(x)))) return false;
    }
    if (fType.length) {
      const t = (a.t || '').toUpperCase(), d = (a.desc || '').toUpperCase();
      if (!fType.some((x) => t.startsWith(x) || (x.length >= 3 && d.includes(x)))) return false;
    }
    if (F.altMin > 0 || F.altMax < 50000) {
      if (isGround(a)) return F.altMin === 0;
      if (typeof a.alt_baro !== 'number') return false;
      if (a.alt_baro < F.altMin || (F.altMax < 50000 && a.alt_baro > F.altMax)) return false;
    }
    return true;
  }
  const altTxt = () => (F.altMin === 0 && F.altMax >= 50000 ? 'Any' : `${int(F.altMin)} – ${F.altMax >= 50000 ? '50,000+' : int(F.altMax)} ft`);
  function renderFilterUI(countOnly) {
    if (!countOnly) {
      $('fAirline').value = F.airline; $('fType').value = F.type;
      $('fAltMin').value = F.altMin; $('fAltMax').value = F.altMax;
    }
    $('fMode').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.m === F.mode));
    $('fAltTxt').textContent = altTxt();
    const lo = F.altMin / 500, hi = F.altMax / 500;
    $('fRange').style.setProperty('--lo', lo + '%'); $('fRange').style.setProperty('--hi', hi + '%');
    let n = 0, total = 0;
    for (const p of planes.values()) { if (!showGround && isGround(p.data)) continue; total++; if (!fOn || passes(p)) n++; }
    $('fCount').textContent = fOn ? `Showing ${int(n)} of ${int(total)} aircraft worldwide` : `Showing all ${int(total)} aircraft`;
    $('fSummary').textContent = fOn ? 'Filters on' : 'Showing everything';
  }
  $('fMode').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { F.mode = b.dataset.m; applyFilters(); } });
  let fT = null;
  const fLater = () => { clearTimeout(fT); fT = setTimeout(applyFilters, 250); };
  $('fAirline').addEventListener('input', (e) => { F.airline = e.target.value; fLater(); });
  $('fType').addEventListener('input', (e) => { F.type = e.target.value; fLater(); });
  for (const id of ['fAltMin', 'fAltMax']) {
    $(id).addEventListener('input', () => {
      let lo = +$('fAltMin').value, hi = +$('fAltMax').value;
      if (lo > hi) { if (id === 'fAltMin') hi = lo; else lo = hi; $('fAltMin').value = lo; $('fAltMax').value = hi; }
      F.altMin = lo; F.altMax = hi;
      renderFilterUI(true); fLater();
    });
  }
  $('fReset').onclick = () => { Object.assign(F, F_DEF); renderFilterUI(); applyFilters(); };
  $('fClose').onclick = () => closePanel();
  $('btnFilter').onclick = () => (panel === 'filters' ? closePanel() : openPanel('filters'));

  // ---------- stats ----------
  function inView(p) {
    if (!visible(p) || projXYZ(p.ux, p.uy, p.uz, tmp) <= 0.01) return false;
    return tmp[0] >= 0 && tmp[0] <= W && tmp[1] >= 0 && tmp[1] <= H;
  }
  const bars = (items, max, cls = '') => items.map(([name, n, sub, attrs], i) =>
    `<li ${attrs || ''} class="${cls}" style="--i:${i}"><div class="b-top"><span>${name}</span><b>${int(n)}</b></div>${sub ? `<small>${sub}</small>` : ''}<div class="b-bar"><i style="--w:${Math.max(3, n / max * 100)}%"></i></div></li>`).join('');
  function busiestAirports() {
    // bucket low/ground planes into 1° cells, then count around each big airport
    const cells = new Map();
    for (const p of planes.values()) {
      const a = p.data;
      if (!isGround(a) && !(typeof a.alt_baro === 'number' && a.alt_baro < 10000)) continue;
      const k = Math.floor(p.fix[0]) * 1000 + Math.floor(p.fix[1]);
      let c = cells.get(k); if (!c) cells.set(k, (c = [])); c.push(p);
    }
    const out = [];
    for (const ap of airports) {
      if (ap.t) continue;
      let n = 0;
      const la = Math.floor(ap.la), lo = Math.floor(ap.lo);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const c = cells.get((la + i) * 1000 + lo + j);
        if (c) for (const p of c) if (distNm(ap.la, ap.lo, p.fix[0], p.fix[1]) < 22) n++;
      }
      if (n) out.push([ap, n]);
    }
    return out.sort((x, y) => y[1] - x[1]).slice(0, 5);
  }
  // Country of registration from the aircraft's ICAO address block (works for every plane, even without a registration)
  const HEX_C = [[0x008000,0x00FFFF,'South Africa'],[0x010000,0x017FFF,'Egypt'],[0x020000,0x027FFF,'Morocco'],[0x040000,0x040FFF,'Ethiopia'],
    [0x04C000,0x04CFFF,'Kenya'],[0x064000,0x064FFF,'Nigeria'],[0x06A000,0x06AFFF,'Qatar'],[0x0D0000,0x0D7FFF,'Mexico'],[0x100000,0x1FFFFF,'Russia'],
    [0x300000,0x33FFFF,'Italy'],[0x340000,0x37FFFF,'Spain'],[0x380000,0x3BFFFF,'France'],[0x3C0000,0x3FFFFF,'Germany'],[0x400000,0x43FFFF,'United Kingdom'],
    [0x440000,0x447FFF,'Austria'],[0x448000,0x44FFFF,'Belgium'],[0x458000,0x45FFFF,'Denmark'],[0x460000,0x467FFF,'Finland'],[0x468000,0x46FFFF,'Greece'],
    [0x470000,0x477FFF,'Hungary'],[0x478000,0x47FFFF,'Norway'],[0x480000,0x487FFF,'Netherlands'],[0x488000,0x48FFFF,'Poland'],[0x490000,0x497FFF,'Portugal'],
    [0x498000,0x49FFFF,'Czechia'],[0x4A0000,0x4A7FFF,'Romania'],[0x4A8000,0x4AFFFF,'Sweden'],[0x4B0000,0x4B7FFF,'Switzerland'],[0x4B8000,0x4BFFFF,'Turkey'],
    [0x4CA000,0x4CAFFF,'Ireland'],[0x4CC000,0x4CCFFF,'Iceland'],[0x4D0000,0x4D03FF,'Luxembourg'],[0x508000,0x50FFFF,'Ukraine'],[0x706000,0x706FFF,'Kuwait'],
    [0x70C000,0x70C3FF,'Oman'],[0x710000,0x717FFF,'Saudi Arabia'],[0x718000,0x71FFFF,'South Korea'],[0x728000,0x72FFFF,'Iraq'],[0x730000,0x737FFF,'Iran'],
    [0x738000,0x73FFFF,'Israel'],[0x740000,0x747FFF,'Jordan'],[0x750000,0x757FFF,'Malaysia'],[0x758000,0x75FFFF,'Philippines'],[0x760000,0x767FFF,'Pakistan'],
    [0x768000,0x76FFFF,'Singapore'],[0x780000,0x7BFFFF,'China'],[0x7C0000,0x7FFFFF,'Australia'],[0x800000,0x83FFFF,'India'],[0x840000,0x87FFFF,'Japan'],
    [0x880000,0x887FFF,'Thailand'],[0x888000,0x88FFFF,'Vietnam'],[0x894000,0x894FFF,'Bahrain'],[0x896000,0x896FFF,'United Arab Emirates'],
    [0x899000,0x8993FF,'Taiwan'],[0x8A0000,0x8AFFFF,'Indonesia'],[0xA00000,0xAFFFFF,'United States'],[0xC00000,0xC3FFFF,'Canada'],
    [0xC80000,0xC87FFF,'New Zealand'],[0xE00000,0xE3FFFF,'Argentina'],[0xE40000,0xE7FFFF,'Brazil'],[0xE80000,0xE80FFF,'Chile']];
  function hexCountry(hex) {
    const v = parseInt(hex, 16);
    for (const [lo, hi, c] of HEX_C) if (v >= lo && v <= hi) return c;
    return null;
  }
  const countryOf = (p) => p.data.country || hexCountry(p.hex);
  function regionOf(lat, lon) {
    if (lat >= 12 && lat <= 38 && lon >= 34 && lon <= 63) return 'Middle East';
    if (lat >= 35 && lat <= 72 && lon >= -25 && lon <= 45) return 'Europe';
    if (lat > 7 && lon >= -170 && lon <= -50) return 'North America';
    if (lat <= 13 && lat >= -60 && lon >= -95 && lon <= -30) return 'South America';
    if (lat >= -36 && lat <= 37 && lon >= -20 && lon <= 52) return 'Africa';
    if (lat < -10 && (lon >= 110 || lon <= -150)) return 'Oceania';
    if (lat >= -11 && lon >= 45 && lon <= 180) return 'Asia';
    return 'Over the oceans';
  }
  // worldwide traffic over time (only while the app is open), kept for 24 hours
  let traffic = store.get('traffic1', []).filter((x) => Date.now() - x[0] < 24 * 3600e3);
  let trafficSaved = 0;
  function recordTraffic(n) {
    const now = Date.now();
    if (traffic.length && now - traffic[traffic.length - 1][0] < 50000) return;
    traffic.push([now, n]);
    while (traffic.length && now - traffic[0][0] > 24 * 3600e3) traffic.shift();
    if (now - trafficSaved > 5 * 60e3) { trafficSaved = now; store.set('traffic1', traffic); }
  }
  function trafficGraph() {
    if (traffic.length < 3) return '<p class="sf-note">Builds up while the app is open: check back in a few minutes.</p>';
    const W = 300, H = 70, t0 = traffic[0][0], t1 = traffic[traffic.length - 1][0];
    let lo = Infinity, hi = 0; for (const [, n] of traffic) { lo = Math.min(lo, n); hi = Math.max(hi, n); }
    const pad = Math.max(50, (hi - lo) * 0.15); lo -= pad; hi += pad;
    const pts = traffic.map(([t, n]) => `${((t - t0) / Math.max(1, t1 - t0) * W).toFixed(1)},${(H - (n - lo) / (hi - lo) * H).toFixed(1)}`);
    const hh = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const last = traffic[traffic.length - 1][1], first = traffic[0][1], d = last - first;
    return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path class="fill" d="M0,${H} L${pts.join(' L')} L${W},${H}Z"/><path class="ln" d="M${pts.join(' L')}"/></svg>`
      + `<div class="rlabels"><span>${hh(t0)}</span><span>${int(last)} now · ${d >= 0 ? '+' : '−'}${int(Math.abs(d))} since ${hh(t0)}</span><span>${hh(t1)}</span></div>`;
  }

  function renderStats() {
    if (panel !== 'stats') return;
    let n = 0, mil = 0, emerg = 0, worldMil = 0, worldEm = 0;
    const alt = [0, 0, 0, 0], al = new Map(), ty = new Map(), tyDesc = {};
    let hi = null, fast = null, climb = null, typed = 0;
    const phase = [0, 0, 0, 0], size = new Map(), ctry = new Map(), reg = new Map(), milC = new Map();
    let altSum = 0, altN = 0, gsSum = 0, gsN = 0;
    const SIZE = { A5: 'Heavy (wide-body jets)', A4: 'Large (757 class)', A3: 'Large (narrow-body jets)', A2: 'Small (business jets, props)', A1: 'Light (private planes)', A7: 'Helicopters', A6: 'High performance (military jets)', B1: 'Gliders', B6: 'Drones' };
    for (const p of planes.values()) {
      const a = p.data;
      if (isMil(p)) { worldMil++; const c = countryOf(p) || 'Unknown'; milC.set(c, (milC.get(c) || 0) + 1); }
      if (isEmerg(a)) worldEm++;
      if (!isGround(a) && a.lat != null) { const r = regionOf(a.lat, a.lon); reg.set(r, (reg.get(r) || 0) + 1); }
      if (!inView(p)) continue;
      n++;
      if (isMil(p)) mil++;
      if (isEmerg(a)) emerg++;
      const h = a.alt_baro;
      alt[isGround(a) ? 0 : typeof h !== 'number' ? 2 : h < 10000 ? 1 : h < 30000 ? 2 : 3]++;
      const code = airlineCode(a);
      if (code) al.set(code, (al.get(code) || 0) + 1);
      if (a.t) { typed++; ty.set(a.t, (ty.get(a.t) || 0) + 1); if (a.desc) tyDesc[a.t] = a.desc; }
      const vsx = a.baro_rate ?? a.geom_rate;
      phase[isGround(a) ? 3 : vsx == null ? 1 : vsx > 500 ? 0 : vsx < -500 ? 2 : 1]++;
      if (SIZE[a.category]) size.set(a.category, (size.get(a.category) || 0) + 1);
      const c = countryOf(p); if (c) ctry.set(c, (ctry.get(c) || 0) + 1);
      if (!isGround(a)) {
        if (typeof h === 'number' && h > 0 && h < 60000) { altSum += h; altN++; }
        if (a.gs && a.gs < 760) { gsSum += a.gs; gsN++; }
        if (typeof h === 'number' && h <= (isMil(p) ? 75000 : 51000) && (!hi || h > hi.data.alt_baro)) hi = p;
        if (a.gs && a.gs < 760 && (!fast || a.gs > fast.data.gs)) fast = p;
        const vs = a.baro_rate ?? a.geom_rate;
        if (vs != null && vs < 8000 && (!climb || vs > (climb.data.baro_rate ?? climb.data.geom_rate))) climb = p;
      }
    }
    const top = $('stTop').querySelectorAll('b');
    [n, planes.size, worldMil, worldEm].forEach((v, i) => tween(top[i], v, (x) => int(x)));
    $('stSub').textContent = fOn ? 'With your filters' : 'Live, updates as you move the globe';
    // altitude mix
    const tot = Math.max(1, alt.reduce((s, v) => s + v, 0));
    const names = ['Ground', 'Below 10k ft', '10–30k ft', 'Above 30k ft'];
    $('stAlt').innerHTML = alt.map((v, i) => `<i class="a${i}" style="--w:${v / tot * 100}%"></i>`).join('');
    $('stAltKey').innerHTML = alt.map((v, i) => `<span><i class="a${i}"></i>${names[i]} <b>${Math.round(v / tot * 100)}%</b></span>`).join('');
    // top airlines + types
    const topA = [...al].sort((x, y) => y[1] - x[1]).slice(0, 5);
    $('stAirlines').innerHTML = topA.length ? bars(topA.map(([c, v]) => [esc(airlineName(c)), v, c, `data-airline="${c}"`]), topA[0][1], 'tap') : '<li class="empty">No airline flights in view</li>';
    const topT = typed >= n * 0.5 ? [...ty].sort((x, y) => y[1] - x[1]).slice(0, 5) : [];   // the world feed has no types: only show when most planes in view have one
    $('stTypes').innerHTML = topT.length ? bars(topT.map(([t, v]) => [esc(t), v, esc(tyDesc[t] || ''), `data-type="${esc(t)}"`]), topT[0][1], 'tap') : '<li class="empty">Zoom in closer to see aircraft types</li>';
    const busy = busiestAirports();
    $('stAirports').innerHTML = busy.length ? bars(busy.map(([ap, v]) => [`${esc(ap.i || ap.c)} · ${esc(ap.m || ap.n)}`, v, 'planes nearby, low or on the ground', `data-ap="${esc(ap.c)}"`]), busy[0][1], 'tap') : '<li class="empty">Loading airports…</li>';
    // records
    const rec = (p, label, val) => (p ? row(ico('plane'), label, esc(`${clean(p.data.flight) || p.r || p.hex.toUpperCase()}${p.data.t ? ' · ' + p.data.t : ''}`), val, `data-hex="${p.hex}" class="tap"`) : '');
    $('stRecords').innerHTML = [
      rec(hi, 'Highest', hi && `${int(hi.data.alt_baro)}<small>ft</small>`),
      rec(fast, 'Fastest', fast && `${int(fast.data.gs)}<small>kt</small>`),
      rec(climb, 'Climbing fastest', climb && `${int(climb.data.baro_rate ?? climb.data.geom_rate)}<small>ft/min</small>`),
    ].join('') || '<li class="empty">No aircraft in view</li>';
    // averages
    $('stAvg').innerHTML = [
      ['Average altitude', altN ? int(Math.round(altSum / altN / 100) * 100) : '—', 'ft, flying'],
      ['Average speed', gsN ? int(gsSum / gsN) : '—', `kt · ${gsN ? int(gsSum / gsN * 1.852) : '—'} km/h`],
      ['Type known', n ? Math.round(typed / n * 100) : 0, '% of aircraft'],
    ].map(([l, v, u]) => `<div class="tile"><span>${l}</span><b>${v}</b><small>${u}</small></div>`).join('');
    // flight phase
    const pt = Math.max(1, phase.reduce((s2, v) => s2 + v, 0)), pn = ['Climbing', 'Cruising', 'Descending', 'On the ground'];
    $('stPhase').innerHTML = phase.map((v, i) => `<i class="ph${i}" style="--w:${v / pt * 100}%"></i>`).join('');
    $('stPhaseKey').innerHTML = phase.map((v, i) => (i === 3 && !showGround ? '' : `<span><i class="ph${i}"></i>${pn[i]} <b>${int(v)}</b></span>`)).join('');
    // size, countries, regions, military countries
    const sizeT = [...size].sort((x, y) => y[1] - x[1]), sizeKnown = sizeT.reduce((s2, x) => s2 + x[1], 0);
    $('stSize').innerHTML = sizeT.length ? bars(sizeT.slice(0, 6).map(([k, v]) => [esc(SIZE[k]), v, `${Math.round(v / Math.max(1, sizeKnown) * 100)}% of ${int(sizeKnown)} with a known size`]), sizeT[0][1]) : '<li class="empty">No size information in view</li>';
    const cT = [...ctry].sort((x, y) => y[1] - x[1]).slice(0, 6);
    $('stCountries').innerHTML = cT.length ? bars(cT.map(([k, v]) => [esc(k), v, `${Math.round(v / Math.max(1, n) * 100)}% of aircraft in view`]), cT[0][1]) : '<li class="empty">No aircraft in view</li>';
    const rT = [...reg].sort((x, y) => y[1] - x[1]);
    $('stRegions').innerHTML = rT.length ? bars(rT.map(([k, v]) => [esc(k), v, '']), rT[0][1]) : '<li class="empty">Waiting for the world feed</li>';
    const mT = [...milC].filter(([k]) => k !== 'Unknown').sort((x, y) => y[1] - x[1]).slice(0, 6);
    $('stMilC').innerHTML = mT.length ? bars(mT.map(([k, v]) => [esc(k), v, '']), mT[0][1]) : '<li class="empty">Waiting for the military feed</li>';
    $('stTraffic').innerHTML = trafficGraph();
  }
  $('statsCard').addEventListener('click', (e) => {
    const li = e.target.closest('li');
    if (!li) return;
    if (li.dataset.hex && planes.get(li.dataset.hex)) { closePanel(true); focusPlane(planes.get(li.dataset.hex)); }
    else if (li.dataset.ap) { const ap = airports.find((x) => x.c === li.dataset.ap); if (ap) { closePanel(true); selectAirport(ap); } }
    else if (li.dataset.airline) { F.airline = li.dataset.airline; applyFilters(); toast(`Showing only ${airlineName(li.dataset.airline)} · change in Filters`); }
    else if (li.dataset.type) { F.type = li.dataset.type; applyFilters(); toast(`Showing only ${li.dataset.type} · change in Filters`); }
  });
  $('stClose').onclick = () => closePanel();
  $('summary').onclick = () => openPanel('stats');

  // ---------- theme: light / dark / auto ----------
  let themeMode = store.get('theme', 'light');
  const darkMQ = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
  function applyTheme() {
    const dark = themeMode === 'dark' || (themeMode === 'auto' && darkMQ && darkMQ.matches);
    T = dark ? THEMES.dark : THEMES.light;
    document.body.classList.toggle('dark', dark);
    document.querySelector('meta[name="theme-color"]').setAttribute('content', dark ? '#0e0e10' : '#f5f5f3');
    sprites.clear(); apSprites.clear();
    $('optTheme').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.t === themeMode));
    globeDirty = planesDirty = true; requestRender();
  }
  $('optTheme').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; themeMode = b.dataset.t; store.set('theme', themeMode); applyTheme(); });
  if (darkMQ && darkMQ.addEventListener) darkMQ.addEventListener('change', () => { if (themeMode === 'auto') applyTheme(); });

  // ---------- search ----------
  async function search(raw) {
    const q = raw.trim().toUpperCase().replace(/\s+/g, '');
    if (!q) return;
    const flat = (s) => (s || '').toUpperCase().replace(/-/g, '');
    for (const p of planes.values()) {
      const a = p.data;
      if (clean(a.flight).toUpperCase() === q || flat(a.r) === flat(q) || p.hex.toUpperCase() === q) return focusPlane(p);
    }
    toast(`Searching ${q}…`, 8000);
    const tries = [];
    if (/^[0-9A-F]{6}$/.test(q)) tries.push((s) => s.hex(q.toLowerCase()));
    tries.push((s) => s.callsign(q));
    tries.push((s) => s.reg(q));
    for (const t of tries) {
      try {
        const now = Date.now();
        const found = (await query(t)).list.map((a) => upsert(a, now)).filter(Boolean);
        if (found.length) { $('toast').classList.add('hidden'); return focusPlane(found[0]); }
      } catch { /* next */ }
    }
    toast(`No live flight found for “${raw.trim()}”`);
  }

  function focusPlane(p) {
    closeMenus();
    select(p.hex);
    const [lat, lon] = currentPos(p);
    requestAnimationFrame(() => flyTo(lat, lon, Math.max(zoom, zoomForPpd(CLOSE_PPD)), 1200));
  }

  // ---------- small UI bits ----------
  function toast(msg, ms = 2600, onTap = null, alert = false) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.toggle('alert', alert);
    t.classList.toggle('tap', !!onTap);
    t.onclick = onTap ? () => { t.classList.add('hidden'); onTap(); } : null;
    t.classList.remove('hidden');
    t.style.animation = 'none'; void t.offsetWidth; t.style.animation = '';   // replay the slide-in
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add('hidden'), ms);
  }

  let hintGone = false;
  function hideHint() { if (!hintGone) { hintGone = true; $('hint').classList.add('gone'); } }
  setTimeout(hideHint, 9000);

  function closeMenus() {
    $('menu').classList.add('hidden'); $('btnMenu').classList.remove('on');
    $('search').classList.add('hidden'); $('btnSearch').classList.remove('on');
    $('q').blur();
  }

  $('btnSearch').onclick = () => {
    const open = $('search').classList.contains('hidden');
    closeMenus();
    if (open) { $('search').classList.remove('hidden'); $('btnSearch').classList.add('on'); $('q').focus(); }
  };
  $('searchClose').onclick = closeMenus;
  // Android Back button: close whatever is open, one step at a time; on the bare map, go to the home screen
  if (NATIVE && window.Capacitor.Plugins && window.Capacitor.Plugins.App) {
    window.Capacitor.Plugins.App.addListener('backButton', () => {
      if (!$('search').classList.contains('hidden') || !$('menu').classList.contains('hidden')) { closeMenus(); $('search').classList.add('hidden'); $('btnSearch').classList.remove('on'); }
      else if (replay) exitReplay();
      else if (selected) deselect();
      else if (apSel) closeAirport();
      else if (panel) closePanel();
      else window.Capacitor.Plugins.App.minimizeApp();
    });
  }
  $('search').addEventListener('submit', (e) => { e.preventDefault(); search($('q').value); });
  $('q').addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenus(); });

  $('btnMenu').onclick = () => {
    const open = $('menu').classList.contains('hidden');
    closeMenus();
    if (open) { $('menu').classList.remove('hidden'); $('btnMenu').classList.add('on'); }
  };
  $('optGround').checked = showGround;
  $('optGround').onchange = (e) => { showGround = e.target.checked; store.set('ground', showGround); planesChanged(); updateStats(); };
  $('optSpin').checked = spinIdle;
  $('optSpin').onchange = (e) => { spinIdle = e.target.checked; store.set('spin', spinIdle); lastInteract = 0; requestRender(); };
  $('optAirports').checked = showAirports;
  $('optAirports').onchange = (e) => { showAirports = e.target.checked; store.set('airports', showAirports); if (!showAirports) closeAirport(); planesDirty = true; requestRender(); };
  $('optSaver').checked = saver;
  $('optSaver').onchange = (e) => { saver = e.target.checked; store.set('saver', saver); resize(); kick(intervalMs()); updateSubtitle(); };

  $('btnClose').onclick = () => deselect();
  $('btnFollow').onclick = () => setFollow(!follow);
  // tap a nearby airport in the emergency details
  $('dEm').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-ap]'); if (!li) return;
    const ap = airports.find((x) => x.c === li.dataset.ap); if (ap) selectAirport(ap);
  });
  // tap the Squawk tile: explain the code
  $('dTiles').addEventListener('click', (e) => {
    if (!e.target.closest('[data-k="sq"]')) return;
    const p = planes.get(selected); if (!p || !p.data.squawk) return;
    const ci = codeInfo(p.data);
    toast(ci ? `Squawk ${p.data.squawk} · ${ci.t}: ${ci.d}` : `Squawk ${p.data.squawk} is a normal code that air traffic control gave this flight so it shows up on their radar. Emergency codes are 7500, 7600 and 7700.`, 8000);
  });
  $('btnIn').onclick = () => { anim = null; flyTo(-rot[1], -rot[0], zoom * 2, 350); };
  $('btnOut').onclick = () => { anim = null; flyTo(-rot[1], -rot[0], zoom / 2, 350); };

  $('btnLocate').onclick = () => {
    if (!navigator.geolocation) return toast('Location not available');
    navigator.geolocation.getCurrentPosition(
      (pos) => flyTo(pos.coords.latitude, pos.coords.longitude, Math.max(zoom, zoomForPpd(CLOSE_PPD)), 1200),
      () => toast('Could not get your location'),
      { enableHighAccuracy: true, timeout: 10000 });
  };

  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { kick(0); worldMaybe(); requestRender(); } });

  // ---------- test hooks (used by tests/perf-test.js) ----------
  let markedGlobe = false, markedPlanes = false;
  const cost = { globe: [], planes: [] };
  const _drawGlobe = drawGlobe;
  drawGlobe = function () { const t = performance.now(); _drawGlobe(); cost.globe.push(performance.now() - t); if (land && !markedGlobe) { markedGlobe = true; performance.mark('globe-ready'); } };
  const _drawPlanes = drawPlanes;
  drawPlanes = function () { const t = performance.now(); if (window.__sky && window.__sky.skipPlanes) pCtx.clearRect(0, 0, pCanvas.width, pCanvas.height); else _drawPlanes(); cost.planes.push(performance.now() - t); if (!markedPlanes && [...planes.values()].some((p) => p.screen)) { markedPlanes = true; performance.mark('first-aircraft'); } };
  window.__sky = {
    cost,
    renderer: renderer.kind,
    flyTo: (lat, lon, ppd, ms = 1) => flyTo(lat, lon, ppd === 0 ? 1 : ppd ? zoomForPpd(ppd) : zoom, ms),
    visibleCount() {
      let n = 0;
      for (const p of planes.values()) {
        if (!visible(p)) continue;
        const [lat, lon] = currentPos(p);
        if (projLL(lat, lon, tmp) <= 0.01) continue;
        if (tmp[0] >= 0 && tmp[0] <= W && tmp[1] >= 0 && tmp[1] <= H) n++;
      }
      return n;
    },
    loadedCount: () => planes.size,
    ppd: () => pxPerDeg(),
    zoom: () => zoom,
    apShown: () => airports.filter((a) => a.screen).map((a) => [a.c, Math.round(a.screen[0]), Math.round(a.screen[1])]),   // test
    pos: (hex) => { const p = planes.get(hex); return p && { s: p.screen && [p.screen[0], p.screen[1]], src: p.data.src, fix: p.fix, ft: p.fixTime }; },   // test: where a plane is drawn
    planeOnScreen() { for (const p of planes.values()) if (p.screen && p.hex !== selected && p.screen[0] > 30 && p.screen[0] < W - 30 && p.screen[1] > 120 && p.screen[1] < H - 160) return { hex: p.hex, x: p.screen[0], y: p.screen[1] }; return null; },
    selected: () => selected,
    following: () => follow,
    select: (hex) => focusPlane(planes.get(hex)),
    militaryCount: () => milHex.size,
    airportCount: () => airports.length,
    selectAirport: (code) => { const a = airports.find((x) => x.i === code); if (a) selectAirport(a); return !!a; },
    find: (re) => { const r = new RegExp(re); for (const p of planes.values()) if (p.screen && r.test(clean(p.data.flight)) && p.data.src !== 'osky') return p.hex; return null; },
    sheet: () => {   // debug: all military shapes + airport badges, drawn big
      const names = [...Object.keys(MIL_SHAPES), 'plane'];
      const c = document.createElement('canvas'), W = 90;
      c.width = W * 5; c.height = W * Math.ceil((names.length + 2) / 5);
      const g = c.getContext('2d'); g.fillStyle = T.dark ? '#111' : '#fff'; g.fillRect(0, 0, c.width, c.height);
      names.concat(['apB', 'apM']).forEach((n, i) => {
        const sp = (n === 'apB' ? apSprite(true) : n === 'apM' ? apSprite(false) : sprite(n, n === 'plane' ? '#e0301e' : MIL, 30)).img;
        const x = (i % 5) * W, y = Math.floor(i / 5) * W, sc = 64 / Math.max(sp.width, sp.height);
        g.drawImage(sp, x + 8, y + 4, sp.width * sc, sp.height * sc);
        g.fillStyle = T.dark ? '#ccc' : '#333'; g.font = '11px sans-serif'; g.fillText(n, x + 8, y + 84);
      });
      return c.toDataURL();
    },
    milList: () => [...planes.values()].filter((p) => milHex.has(p.hex) && !isGround(p.data)).map((p) => ({ hex: p.hex, t: p.data.t, lat: p.data.lat, lon: p.data.lon })),
    world: () => ({ ok: worldOk, count: worldCount, credits: osCredits, healthy: worldHealthy(), off: worldOff }),
  };

  // ---------- start ----------
  resize();
  try { localStorage.removeItem('snapshot'); } catch { /* old format */ }
  applyTheme();
  applyFilters();
  loadSnapshot();
  worldKick(0);
  setTimeout(milTick, 1500);
  setTimeout(emTick, 4000);
  setTimeout(loadAirports, 1200);                 // after the first planes, so it never slows the start
  // intro: the globe swings into place
  if (animOK()) {
    const v = savedView, z = zoom;
    rot = [-v.lon - 50, -v.lat * 0.3]; zoom = z * 0.55;
    updateView();
    anim = { t0: performance.now(), ms: 1500, from: [rot[0], rot[1], zoom], to: [-v.lon, -v.lat, z] };
    prefetch(v.lat, v.lon, z);                     // load where it will land, not where it starts
  }
  loadLand(LAND.coarse, 2048).catch(() => {}).then(() => loadLand(LAND.fine, 4096)).catch((e) => {
    console.warn('land data failed', e);
    if (!land) toast('Could not load the globe map');
  });
  kick(0);
  requestRender();
})();
