// Tiny local server for testing the tracker in a browser.
// - Serves the app from ./www
// - Proxies the free flight-data APIs (they don't send CORS headers,
//   so a browser can't call them directly). In the APK this proxy
//   isn't needed: the app calls the APIs natively.
// No dependencies: run with `node server.js`, then open http://localhost:8080

const http = require('http');
const https = require('https');
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

const PORT = process.env.PORT || 8080;
const WWW = path.join(__dirname, 'www');
const TESTS = path.join(__dirname, 'tests');

const UPSTREAMS = {
  '/api/fi/': 'https://opendata.adsb.fi/api/v2/',
  '/api/lol/': 'https://api.adsb.lol/v2/',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Short cache so several quick requests for the same area cost one upstream call.
const cache = new Map();
const CACHE_MS = 1500;

// Compressed responses are passed through still compressed (about 4x smaller), the same way
// the APK will receive them. Clients that don't accept gzip get it unpacked here.
function proxy(req, res, target) {
  const wantsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const send = (status, body, enc) => {
    if (enc === 'gzip' && !wantsGzip) { body = zlib.gunzipSync(body); enc = null; }
    const h = { 'Content-Type': 'application/json' };
    if (enc) h['Content-Encoding'] = enc;
    res.writeHead(status, h);
    res.end(body);
  };
  const hit = cache.get(target);
  if (hit && Date.now() - hit.t < CACHE_MS) return send(hit.status, hit.body, hit.enc);
  const up = https.get(target, { headers: { 'User-Agent': 'PersonalFlightTracker/0.1', Accept: 'application/json', 'Accept-Encoding': 'gzip' }, timeout: 15000 }, (r) => {
    const chunks = [];
    r.on('data', (c) => chunks.push(c));
    r.on('end', () => {
      const body = Buffer.concat(chunks);
      const enc = r.headers['content-encoding'] === 'gzip' ? 'gzip' : null;
      if (r.statusCode === 200) cache.set(target, { t: Date.now(), status: 200, body, enc });
      send(r.statusCode, body, enc);
    });
  });
  up.on('timeout', () => up.destroy(new Error('timeout')));
  up.on('error', (e) => {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  });
}

// ---- OpenSky (whole world in one call). Needs the free account keys in config.local.js.
// The login token lasts 30 minutes; it's fetched here so the keys never reach the browser.
let CFG = {};
try { CFG = require('./config.local.js'); } catch { console.log('No config.local.js: OpenSky disabled'); }
let osToken = null, osTokenExp = 0, osTokenWait = null;
function openskyToken() {
  if (osToken && Date.now() < osTokenExp - 60000) return Promise.resolve(osToken);
  if (osTokenWait) return osTokenWait;
  const o = CFG.opensky || {};
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: o.clientId || '', client_secret: o.clientSecret || '' }).toString();
  osTokenWait = new Promise((ok, no) => {
    const r = https.request('https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
      { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, timeout: 15000 }, (res) => {
        const c = []; res.on('data', (d) => c.push(d));
        res.on('end', () => {
          try { const j = JSON.parse(Buffer.concat(c)); if (!j.access_token) throw new Error('login failed ' + res.statusCode); osToken = j.access_token; osTokenExp = Date.now() + j.expires_in * 1000; ok(osToken); } catch (e) { no(e); }
        });
      });
    r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', no); r.end(body);
  }).finally(() => { osTokenWait = null; });
  return osTokenWait;
}
const osCache = new Map();
const OS_CACHE_MS = 8000;               // OpenSky data only changes about every 5-10 s
function opensky(req, res, pathAndQuery) {
  const fail = (code, msg) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: msg })); };
  if (!CFG.opensky) return fail(503, 'no OpenSky keys');
  const hit = osCache.get(pathAndQuery);
  const send = (h) => { res.writeHead(h.status, { 'Content-Type': 'application/json', 'X-Credits-Left': h.left || '' }); res.end(h.body); };
  if (hit && Date.now() - hit.t < OS_CACHE_MS) return send(hit);
  openskyToken().then((tok) => {
    const up = https.get('https://opensky-network.org/api/' + pathAndQuery, { headers: { Authorization: 'Bearer ' + tok, 'User-Agent': 'PersonalFlightTracker/0.1' }, timeout: 20000 }, (r) => {
      const c = []; r.on('data', (d) => c.push(d));
      r.on('end', () => {
        if (r.statusCode === 401) osToken = null;
        const h = { t: Date.now(), status: r.statusCode, body: Buffer.concat(c), left: r.headers['x-rate-limit-remaining'] };
        if (h.left) console.log('OpenSky credits left today:', h.left);
        if (r.statusCode === 200) osCache.set(pathAndQuery, h);
        send(h);
      });
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', (e) => fail(502, e.message));
  }, (e) => fail(502, e.message));
}

http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url.startsWith('/api/osky/')) return opensky(req, res, req.url.slice('/api/osky/'.length));
  for (const prefix in UPSTREAMS) {
    if (url.startsWith(prefix)) return proxy(req, res, UPSTREAMS[prefix] + req.url.slice(prefix.length));
  }
  // /tests/... serves the test suite (not part of the app itself)
  const root = url.startsWith('/tests/') ? TESTS : WWW;
  const rel = url.startsWith('/tests/') ? url.slice('/tests'.length) : (url === '/' ? '/index.html' : url);
  let file = path.normalize(path.join(root, decodeURIComponent(rel)));
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err && url === '/config.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end('// keys stay on the test server'); }   // only the APK build makes a real one
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}).listen(PORT, () => console.log(`Flight tracker running at http://localhost:${PORT}`));
