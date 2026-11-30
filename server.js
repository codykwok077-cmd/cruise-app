'use strict';
/**
 * Cruise server — zero dependencies, just Node 18+.
 *  - serves ./public
 *  - REST API for cruises (route + stops)
 *  - Server-Sent Events for live route + car positions
 * Cruises live in memory (DATA_FILE keeps their routes across restarts).
 * Accounts, saved routes and public routes live in DB_FILE (set it to a path on a persistent disk).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const DATA_FILE = process.env.DATA_FILE || '';
const DB_FILE = process.env.DB_FILE || '';   // accounts + saved routes (needs a persistent disk to survive restarts)
const PERSISTENT = !!DB_FILE;
const CRUISE_TTL = 48 * 3600 * 1000;   // forget cruises idle for 48h
const CAR_TTL = 90 * 1000;             // drop cars that stop reporting for 90s
const MAX_PHOTOS = 80;                 // per cruise
const MAX_PHOTO_BYTES = 40 * 1024 * 1024; // per cruise, all photos together
const MAX_FULL = 900 * 1024, MAX_THUMB = 80 * 1024;

const cruises = new Map();
let persistDirty = false;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.ico': 'image/x-icon'
};

/* ---------- persistence (optional) ---------- */
function load() {
  if (!DATA_FILE) return;
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const c of raw) cruises.set(c.code, { ...c, info: c.info || emptyInfo(), cars: new Map(), clients: new Set(), carsDirty: false, changed: new Set(), metaDirty: new Set(), gone: [], photos: [], photoBytes: 0 });
    console.log('Loaded', cruises.size, 'cruises');
  } catch (e) { /* first run */ }
}
function save() {
  if (!DATA_FILE || !persistDirty) return;
  persistDirty = false;
  const out = [...cruises.values()].map(({ code, name, adminKey, points, paths, steps, info, updated, ownerId, ownerName, listed }) => ({ code, name, adminKey, points, paths, steps, info, updated, ownerId, ownerName, listed }));
  fs.writeFile(DATA_FILE, JSON.stringify(out), err => { if (err) console.error('save failed', err.message); });
}

/* ---------- helpers ---------- */
function send(res, status, obj, headers) {
  const body = obj == null ? '' : JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(headers || {}) });
  res.end(body);
}
function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
const num = v => (typeof v === 'number' && isFinite(v)) ? v : null;
const str = (v, n) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f]/g, '').slice(0, n);
function genCode() {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  for (;;) {
    let s = ''; const b = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) s += a[b[i] % a.length];
    if (!cruises.has(s)) return s;
  }
}
function cleanPoints(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, 300).map(p => {
    const lat = num(p && p.lat), lng = num(p && p.lng);
    if (lat == null || lng == null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    return { lat: +lat.toFixed(6), lng: +lng.toFixed(6), stop: !!p.stop, name: str(p.name, 40) };
  }).filter(Boolean);
}
function cleanPaths(arr, nPoints) {
  const want = Math.max(0, nPoints - 1);
  const out = [];
  for (let i = 0; i < want; i++) {
    const v = Array.isArray(arr) ? arr[i] : null;
    out.push(typeof v === 'string' && v.length < 200000 ? v : null);
  }
  return out;
}
function cleanSteps(arr, nPoints) {
  const want = Math.max(0, nPoints - 1), out = [];
  for (let i = 0; i < want; i++) {
    const seg = Array.isArray(arr) ? arr[i] : null;
    if (!Array.isArray(seg)) { out.push(null); continue; }
    out.push(seg.slice(0, 400).map(st => {
      const la = num(st && st.la), ln = num(st && st.ln);
      if (la == null || ln == null || Math.abs(la) > 90 || Math.abs(ln) > 180) return null;
      const x = num(st.x), b = num(st.b);
      return {
        la: +la.toFixed(6), ln: +ln.toFixed(6), t: str(st.t, 24), m: str(st.m, 24), n: str(st.n, 60),
        d: Math.max(0, Math.round(num(st.d) || 0)), u: Math.max(0, Math.round(num(st.u) || 0)),
        x: x != null ? Math.max(0, Math.min(20, Math.round(x))) : null,
        b: b != null ? ((Math.round(b) % 360) + 360) % 360 : null
      };
    }).filter(Boolean));
  }
  return out;
}
const emptyInfo = () => ({ date: '', meet: '', end: '', notes: '' });
function cleanInfo(b) {
  b = b && typeof b === 'object' ? b : {};
  return {
    date: /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : '',
    meet: /^([01]\d|2[0-3]):[0-5]\d$/.test(b.meet) ? b.meet : '',
    end: /^([01]\d|2[0-3]):[0-5]\d$/.test(b.end) ? b.end : '',
    notes: (typeof b.notes === 'string' ? b.notes : '').replace(/[\u0000-\u0009\u000b-\u001f]/g, '').slice(0, 1000)
  };
}
const publicState = c => ({ code: c.code, name: c.name, points: c.points, paths: c.paths, steps: c.steps || [], info: c.info || emptyInfo(), listed: !!c.listed, host: c.ownerName || '' });
const carsList = c => [...c.cars.values()].map(({ id, name, color, car, lat, lng, hd, sp, t }) => ({ id, name, color, car, lat, lng, hd, sp, t }));
const photosMeta = c => c.photos.map(({ id, by, name, t, lat, lng }) => ({ id, by, name, t, lat, lng }));
function decodeJpeg(dataUrl, max) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(typeof dataUrl === 'string' ? dataUrl : '');
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  if (!buf.length || buf.length > max) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;   // must really be a JPEG
  return buf;
}
function sse(res, event, data) {
  if (res.writableLength > 1_000_000) { res.destroy(); return; }   // a stuck or very slow phone must not pile up memory
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}
function touch(c) { c.updated = Date.now(); persistDirty = true; }
function sameKey(a, b) {
  const A = Buffer.from(String(a || '')), B = Buffer.from(String(b || ''));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}


/* ---------- accounts, saved routes, discovery ---------- */
const db = { users: {}, sessions: {}, routes: {} };
const emailIndex = new Map();
let dbDirty = false, dbWriting = false;
const SESSION_MS = 30 * 24 * 3600 * 1000;
const MAX_USERS = 20000, MAX_ROUTES_PER_USER = 30, MAX_PUBLIC_PER_USER = 15, MAX_ROUTES_TOTAL = 5000;
const scrypt = util.promisify(crypto.scrypt);
const DUMMY_SALT = crypto.randomBytes(16);

function dbLoad() {
  if (!DB_FILE) { console.log('Accounts are held in memory only. Set DB_FILE to keep them across restarts.'); return; }
  try { fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); } catch (e) {}
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db.users = raw.users || {}; db.sessions = raw.sessions || {}; db.routes = raw.routes || {};
  } catch (e) { /* first run */ }
  for (const u of Object.values(db.users)) emailIndex.set(u.email, u.id);
  console.log('Loaded', Object.keys(db.users).length, 'accounts,', Object.keys(db.routes).length, 'saved routes');
}
function dbSave(sync) {
  if (!DB_FILE || !dbDirty || dbWriting) return;
  dbDirty = false;
  const data = JSON.stringify(db), tmp = DB_FILE + '.tmp';
  if (sync) { try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, DB_FILE); } catch (e) { console.error('db save failed', e.message); } return; }
  dbWriting = true;
  fs.writeFile(tmp, data, err => {
    if (err) { dbWriting = false; dbDirty = true; console.error('db save failed', err.message); return; }
    fs.rename(tmp, DB_FILE, e2 => { dbWriting = false; if (e2) { dbDirty = true; console.error('db save failed', e2.message); } });
  });
}

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const cleanEmail = v => { const e = (typeof v === 'string' ? v : '').trim().toLowerCase(); return e.length <= 254 && EMAIL_RE.test(e) ? e : null; };
const cleanColor = v => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) ? v : null;
async function hashPassword(pw, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const h = await scrypt(pw, salt, 64);
  return { salt: salt.toString('hex'), hash: h.toString('hex') };
}
async function checkPassword(pw, user) {            // always does the same work, so timing doesn't reveal which emails exist
  const { hash } = await hashPassword(pw, user ? user.salt : DUMMY_SALT.toString('hex'));
  return !!user && sameKey(hash, user.hash);
}
const userView = u => ({ email: u.email, name: u.name, car: u.car || '', color: u.color || null });

function getCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (e) { return ''; } }
  }
  return '';
}
function sessionUser(req) {
  const t = getCookie(req, 'cruise_session');
  if (!t || t.length > 128) return null;
  const s = db.sessions[sha256(t)];
  if (!s || s.exp < Date.now()) return null;
  return db.users[s.uid] || null;
}
const isSecure = req => req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
const cookieHeader = (req, token, maxAge) => 'cruise_session=' + token + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAge + (isSecure(req) ? '; Secure' : '');
function startSession(req, uid) {
  const mine = Object.entries(db.sessions).filter(([, s]) => s.uid === uid).sort((a, b) => a[1].exp - b[1].exp);
  while (mine.length >= 8) delete db.sessions[mine.shift()[0]];          // at most 8 signed-in devices per account
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[sha256(token)] = { uid, exp: Date.now() + SESSION_MS }; dbDirty = true;
  return { 'Set-Cookie': cookieHeader(req, token, SESSION_MS / 1000) };
}
function endSession(req) {
  const t = getCookie(req, 'cruise_session');
  if (t) { delete db.sessions[sha256(t)]; dbDirty = true; }
  return { 'Set-Cookie': cookieHeader(req, '', 0) };
}
const xhrOk = req => req.headers['x-requested-with'] === 'cruise';   // plain cross-site forms can't set this header

const attempts = new Map();
const clientIp = req => ((req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'x');
function tooMany(key, max, windowMs) { const now = Date.now(), a = (attempts.get(key) || []).filter(t => now - t < windowMs); attempts.set(key, a); return a.length >= max; }
function noteAttempt(key) { const a = attempts.get(key) || []; a.push(Date.now()); attempts.set(key, a); }

/* geometry for route stats and discovery */
const rad = d => d * Math.PI / 180;
function hav(aLat, aLng, bLat, bLng) {
  const dl = rad(bLat - aLat), dg = rad(bLng - aLng);
  const x = Math.sin(dl / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dg / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(x));
}
function decodePoly(str) {
  let i = 0, lat = 0, lng = 0; const out = [];
  while (i < str.length) {
    let b, s = 0, r = 0;
    do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << s; s += 5; } while (b >= 32);
    lat += (r & 1) ? ~(r >> 1) : (r >> 1); s = 0; r = 0;
    do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << s; s += 5; } while (b >= 32);
    lng += (r & 1) ? ~(r >> 1) : (r >> 1);
    out.push([lat / 1e5, lng / 1e5]);
  }
  return out;
}
function routeDistance(points, paths) {
  let t = 0;
  for (let i = 0; i < points.length - 1; i++) {
    let seg = null;
    try { if (paths[i]) seg = decodePoly(paths[i]); } catch (e) {}
    if (!seg || seg.length < 2) seg = [[points[i].lat, points[i].lng], [points[i + 1].lat, points[i + 1].lng]];
    for (let k = 1; k < seg.length; k++) t += hav(seg[k - 1][0], seg[k - 1][1], seg[k][0], seg[k][1]);
  }
  return Math.round(t);
}
const routeMeta = r => ({ id: r.id, name: r.name, distance: r.distance, stops: r.stops, uses: (r.usedBy || []).length, isPublic: !!r.isPublic,
  createdAt: r.createdAt, drivenAt: r.drivenAt || null, start: r.start, by: (db.users[r.userId] || {}).name || 'Driver' });
const routeFull = r => ({ ...routeMeta(r), points: r.points, paths: r.paths, steps: r.steps });
const userRoutes = uid => Object.values(db.routes).filter(r => r.userId === uid);

async function accountApi(req, res, url) {
  const p = url.pathname, M = req.method;

  if (p === '/api/config' && M === 'GET') return send(res, 200, { persistent: PERSISTENT });

  if (p === '/api/account/me' && M === 'GET') { const u = sessionUser(req); return send(res, 200, { user: u ? userView(u) : null }); }

  if (p.startsWith('/api/account/') && M !== 'GET' && !xhrOk(req)) return send(res, 403, { error: 'bad request' });

  if (p === '/api/account/register' && M === 'POST') {
    const ip = clientIp(req);
    if (tooMany('reg:' + ip, 10, 3600e3)) return send(res, 429, { error: 'Too many attempts. Please try again later.' });
    noteAttempt('reg:' + ip);
    const b = await readBody(req, 10_000), email = cleanEmail(b.email), pw = typeof b.password === 'string' ? b.password : '';
    if (!email) return send(res, 400, { error: 'Enter a valid email address.' });
    if (pw.length < 8 || pw.length > 128) return send(res, 400, { error: 'Your password needs to be 8 to 128 characters.' });
    if (pw.toLowerCase() === email) return send(res, 400, { error: 'Your password can’t be your email address.' });
    if (emailIndex.has(email)) return send(res, 409, { error: 'That email already has an account. Try signing in.' });
    if (Object.keys(db.users).length >= MAX_USERS) return send(res, 503, { error: 'Sign-ups are closed right now.' });
    const { salt, hash } = await hashPassword(pw);
    if (emailIndex.has(email)) return send(res, 409, { error: 'That email already has an account. Try signing in.' });   // someone beat us to it while hashing
    const u = { id: crypto.randomBytes(8).toString('hex'), email, salt, hash, createdAt: Date.now(),
      name: str(b.name, 20) || email.split('@')[0].slice(0, 20) || 'Driver', car: str(b.car, 40), color: cleanColor(b.color) };
    db.users[u.id] = u; emailIndex.set(email, u.id); dbDirty = true;
    return send(res, 201, { user: userView(u) }, startSession(req, u.id));
  }

  if (p === '/api/account/login' && M === 'POST') {
    const ip = clientIp(req), b = await readBody(req, 10_000), email = cleanEmail(b.email), pw = typeof b.password === 'string' ? b.password.slice(0, 128) : '';
    if (tooMany('login:' + ip, 30, 600e3) || (email && tooMany('fail:' + email, 8, 900e3))) return send(res, 429, { error: 'Too many attempts. Please wait a few minutes and try again.' });
    const u = email ? db.users[emailIndex.get(email)] : null;
    if (!(await checkPassword(pw, u))) { noteAttempt('login:' + ip); if (email) noteAttempt('fail:' + email); return send(res, 401, { error: 'Wrong email or password.' }); }
    attempts.delete('fail:' + email);
    return send(res, 200, { user: userView(u) }, startSession(req, u.id));
  }

  if (p === '/api/account/logout' && M === 'POST') return send(res, 200, { ok: true }, endSession(req));

  if (p === '/api/account/me' && M === 'PUT') {
    const u = sessionUser(req); if (!u) return send(res, 401, { error: 'Sign in first.' });
    const b = await readBody(req, 10_000);
    if (b.name !== undefined) u.name = str(b.name, 20) || u.name;
    if (b.car !== undefined) u.car = str(b.car, 40);
    if (b.color !== undefined) u.color = cleanColor(b.color);
    dbDirty = true; return send(res, 200, { user: userView(u) });
  }

  if (p === '/api/account/delete' && M === 'POST') {
    const u = sessionUser(req); if (!u) return send(res, 401, { error: 'Sign in first.' });
    const b = await readBody(req, 10_000);
    if (tooMany('fail:' + u.email, 8, 900e3)) return send(res, 429, { error: 'Too many attempts. Please wait a few minutes and try again.' });
    if (!(await checkPassword(typeof b.password === 'string' ? b.password.slice(0, 128) : '', u))) { noteAttempt('fail:' + u.email); return send(res, 401, { error: 'That password isn’t right.' }); }
    for (const r of userRoutes(u.id)) delete db.routes[r.id];
    for (const [k, s] of Object.entries(db.sessions)) if (s.uid === u.id) delete db.sessions[k];
    for (const c of cruises.values()) if (c.ownerId === u.id) { c.listed = false; c.ownerId = null; c.ownerName = ''; persistDirty = true; }
    for (const r of Object.values(db.routes)) if (r.usedBy) r.usedBy = r.usedBy.filter(x => x !== u.id);
    emailIndex.delete(u.email); delete db.users[u.id]; dbDirty = true;
    return send(res, 200, { ok: true }, endSession(req));
  }

  /* saved routes */
  const rm = p.match(/^\/api\/routes(?:\/([a-f0-9]{6,16})(?:\/(use))?)?$/);
  if (rm) {
    const u = sessionUser(req), rid = rm[1], act = rm[2];
    if (M !== 'GET' && !xhrOk(req)) return send(res, 403, { error: 'bad request' });

    if (!rid && M === 'GET') { if (!u) return send(res, 401, { error: 'Sign in first.' }); return send(res, 200, { routes: userRoutes(u.id).sort((a, b) => b.createdAt - a.createdAt).map(routeMeta) }); }

    if (!rid && M === 'POST') {
      if (!u) return send(res, 401, { error: 'Sign in to save routes.' });
      const b = await readBody(req, 3_000_000), pts = cleanPoints(b.points);
      if (pts.length < 2) return send(res, 400, { error: 'A route needs at least two points.' });
      const mine = userRoutes(u.id);
      if (mine.length >= MAX_ROUTES_PER_USER) return send(res, 409, { error: 'You’ve saved ' + MAX_ROUTES_PER_USER + ' routes. Delete one to save another.' });
      if (Object.keys(db.routes).length >= MAX_ROUTES_TOTAL) return send(res, 503, { error: 'Saving is full right now.' });
      const isPublic = !!b.isPublic;
      if (isPublic && mine.filter(r => r.isPublic).length >= MAX_PUBLIC_PER_USER) return send(res, 409, { error: 'You can share up to ' + MAX_PUBLIC_PER_USER + ' routes publicly.' });
      const paths = cleanPaths(b.paths, pts.length), steps = cleanSteps(b.steps, pts.length);
      const dn = num(b.drivenAt);
      const r = { id: crypto.randomBytes(5).toString('hex'), userId: u.id, name: str(b.name, 60) || 'My route', points: pts, paths, steps,
        distance: routeDistance(pts, paths), stops: pts.filter(x => x.stop).length, start: { lat: pts[0].lat, lng: pts[0].lng },
        createdAt: Date.now(), drivenAt: dn != null && dn > 0 && dn <= Date.now() + 86400e3 ? Math.round(dn) : null, isPublic, usedBy: [] };
      db.routes[r.id] = r; dbDirty = true;
      return send(res, 201, { route: routeMeta(r) });
    }

    const r = rid ? db.routes[rid] : null;
    if (rid && !r) return send(res, 404, { error: 'no such route' });
    const mineOk = !!(u && r && r.userId === u.id);

    if (rid && !act && M === 'GET') { if (!mineOk && !r.isPublic) return send(res, 404, { error: 'no such route' }); return send(res, 200, { route: routeFull(r) }); }

    if (rid && !act && M === 'PUT') {
      if (!mineOk) return send(res, 404, { error: 'no such route' });
      const b = await readBody(req, 10_000);
      if (b.name !== undefined) r.name = str(b.name, 60) || r.name;
      if (b.isPublic !== undefined) {
        const want = !!b.isPublic;
        if (want && !r.isPublic && userRoutes(u.id).filter(x => x.isPublic).length >= MAX_PUBLIC_PER_USER) return send(res, 409, { error: 'You can share up to ' + MAX_PUBLIC_PER_USER + ' routes publicly.' });
        r.isPublic = want;
      }
      dbDirty = true; return send(res, 200, { route: routeMeta(r) });
    }

    if (rid && !act && M === 'DELETE') { if (!mineOk) return send(res, 404, { error: 'no such route' }); delete db.routes[rid]; dbDirty = true; return send(res, 204, null); }

    if (rid && act === 'use' && M === 'POST') {
      if (!r.isPublic) return send(res, 404, { error: 'no such route' });
      if (u && r.userId !== u.id) { r.usedBy = r.usedBy || []; if (!r.usedBy.includes(u.id) && r.usedBy.length < 100000) { r.usedBy.push(u.id); dbDirty = true; } }
      return send(res, 200, { uses: (r.usedBy || []).length });
    }
    return send(res, 405, { error: 'method not allowed' });
  }

  /* discovery: public cruises and popular public routes near a point */
  if (p === '/api/discover' && M === 'GET') {
    const lat = parseFloat(url.searchParams.get('lat')), lng = parseFloat(url.searchParams.get('lng'));
    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return send(res, 400, { error: 'lat and lng required' });
    const km = Math.max(1, Math.min(500, parseFloat(url.searchParams.get('km')) || 50)), maxM = km * 1000;
    const routes = [];
    for (const r of Object.values(db.routes)) {
      if (!r.isPublic) continue;
      const d = hav(lat, lng, r.start.lat, r.start.lng);
      if (d <= maxM) routes.push({ ...routeMeta(r), away: Math.round(d) });
    }
    routes.sort((a, b) => b.uses - a.uses || b.createdAt - a.createdAt);
    const cutoff = new Date(Date.now() - 36 * 3600e3).toISOString().slice(0, 10), list = [];
    for (const c of cruises.values()) {
      if (!c.listed || !c.points.length) continue;
      const info = c.info || emptyInfo();
      if (info.date && info.date < cutoff) continue;
      const d = hav(lat, lng, c.points[0].lat, c.points[0].lng);
      if (d <= maxM) list.push({ code: c.code, name: c.name, host: c.ownerName || 'Driver', date: info.date, meet: info.meet, end: info.end, notes: (info.notes || '').slice(0, 140), away: Math.round(d), stops: c.points.filter(x => x.stop).length });
    }
    list.sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || (a.meet || '').localeCompare(b.meet || '') || a.away - b.away);
    return send(res, 200, { routes: routes.slice(0, 30), cruises: list.slice(0, 30), km });
  }

  return null;
}

/* ---------- API ---------- */
async function api(req, res, url) {
  const p = url.pathname;

  if (p === '/api/config' || p.startsWith('/api/account/') || p === '/api/discover' || p === '/api/routes' || p.startsWith('/api/routes/')) {
    const out = await accountApi(req, res, url);
    if (out !== null) return out;
    return send(res, 404, { error: 'not found' });
  }

  if (p === '/api/cruises' && req.method === 'POST') {
    const b = await readBody(req, 3_000_000);
    const code = genCode();
    const pts = cleanPoints(b.points);   // optional: start from a saved route
    const owner = sessionUser(req);
    const c = {
      ownerId: owner ? owner.id : null, ownerName: owner ? owner.name : '', listed: false,
      code, name: str(b.name, 40) || 'Sunday cruise', adminKey: crypto.randomBytes(16).toString('hex'),
      points: pts, paths: cleanPaths(b.paths, pts.length), steps: cleanSteps(b.steps, pts.length), updated: Date.now(), cars: new Map(), clients: new Set(), carsDirty: false, changed: new Set(), metaDirty: new Set(), gone: [],
      photos: [], photoBytes: 0, info: emptyInfo()
    };
    cruises.set(code, c); persistDirty = true;
    return send(res, 201, { ...publicState(c), adminKey: c.adminKey });
  }

  const m = p.match(/^\/api\/cruises\/([a-z0-9]{4,10})(?:\/(events|pos|photos)(?:\/([a-f0-9]{8,24})(?:\/(thumb))?)?)?$/);
  if (!m) return send(res, 404, { error: 'not found' });
  const c = cruises.get(m[1]);
  if (!c) return send(res, 404, { error: 'no such cruise' });

  if (!m[2] && req.method === 'GET') return send(res, 200, publicState(c));

  if (!m[2] && req.method === 'PUT') {
    if (!sameKey(req.headers['x-admin-key'], c.adminKey)) return send(res, 403, { error: 'not the organiser' });
    const b = await readBody(req, 3_000_000);
    if (b.name !== undefined) c.name = str(b.name, 40) || c.name;
    if (b.points !== undefined) { c.points = cleanPoints(b.points); c.paths = cleanPaths(b.paths, c.points.length); c.steps = cleanSteps(b.steps, c.points.length); }
    if (b.info !== undefined) c.info = cleanInfo(b.info);
    if (b.listed !== undefined) {
      const u = sessionUser(req);
      if (!u) return send(res, 401, { error: 'Sign in to list this cruise.' });
      if (c.ownerId && c.ownerId !== u.id) return send(res, 403, { error: 'Only the account that started this cruise can list it.' });
      if (b.listed) {
        if (!c.points.length) return send(res, 400, { error: 'Draw a route first, so people can see where it starts.' });
        if ([...cruises.values()].filter(x => x !== c && x.listed && x.ownerId === u.id).length >= 3) return send(res, 409, { error: 'You can list up to 3 cruises at a time.' });
        c.ownerId = u.id; c.ownerName = u.name; c.listed = true;
      } else c.listed = false;
    }
    touch(c);
    const state = publicState(c);
    for (const r of c.clients) sse(r, 'state', state);
    return send(res, 200, state);
  }

  if (m[2] === 'pos' && req.method === 'POST') {
    const b = await readBody(req, 4000);
    const id = str(b.id, 24);
    if (!id) return send(res, 400, { error: 'id required' });
    const lat = num(b.lat), lng = num(b.lng);
    const ok = lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    const name = str(b.name, 20) || 'Driver', color = /^#[0-9a-f]{6}$/i.test(b.color) ? b.color : '#475569', carName = str(b.car, 40);
    const prev = c.cars.get(id);
    if (!prev || prev.name !== name || prev.color !== color || prev.car !== carName) c.metaDirty.add(id);
    c.cars.set(id, { id, name, color, car: carName, lat: ok ? lat : null, lng: ok ? lng : null, hd: num(b.hd), sp: num(b.sp), t: Date.now() });
    c.changed.add(id); c.updated = Date.now();
    return send(res, 204, null);
  }

  if (m[2] === 'events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'
    });
    res.write('retry: 2000\n\n');
    sse(res, 'state', publicState(c));
    sse(res, 'cars', carsList(c));
    sse(res, 'photos', photosMeta(c));
    c.clients.add(res);
    req.on('close', () => c.clients.delete(res));
    return;
  }

  if (m[2] === 'photos') {
    // upload
    if (!m[3] && req.method === 'POST') {
      const b = await readBody(req, 1_600_000);
      const full = decodeJpeg(b.image, MAX_FULL), thumb = decodeJpeg(b.thumb, MAX_THUMB);
      if (!full || !thumb) return send(res, 400, { error: 'photo must be a JPEG under the size limit' });
      if (c.photos.length >= MAX_PHOTOS) return send(res, 413, { error: 'This cruise has reached its photo limit' });
      if (c.photoBytes + full.length + thumb.length > MAX_PHOTO_BYTES) return send(res, 413, { error: 'This cruise has run out of photo space' });
      const lat = num(b.lat), lng = num(b.lng);
      const ok = lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
      const photo = {
        id: crypto.randomBytes(6).toString('hex'), token: crypto.randomBytes(12).toString('hex'),
        by: str(b.by, 24), name: str(b.name, 20) || 'Driver', t: Date.now(),
        lat: ok ? +lat.toFixed(6) : null, lng: ok ? +lng.toFixed(6) : null, full, thumb
      };
      c.photos.push(photo); c.photoBytes += full.length + thumb.length; c.updated = Date.now();
      const meta = photosMeta(c);
      for (const r of c.clients) sse(r, 'photos', meta);
      return send(res, 201, { id: photo.id, token: photo.token });
    }
    const ph = m[3] ? c.photos.find(x => x.id === m[3]) : null;
    // view
    if (m[3] && req.method === 'GET') {
      if (!ph) return send(res, 404, { error: 'no such photo' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400, immutable', 'X-Content-Type-Options': 'nosniff' });
      return res.end(m[4] ? ph.thumb : ph.full);
    }
    // delete (uploader's token, or the organiser's key)
    if (m[3] && !m[4] && req.method === 'DELETE') {
      if (!ph) return send(res, 404, { error: 'no such photo' });
      const allowed = sameKey(req.headers['x-photo-token'], ph.token) || sameKey(req.headers['x-admin-key'], c.adminKey);
      if (!allowed) return send(res, 403, { error: 'not allowed' });
      c.photos = c.photos.filter(x => x !== ph); c.photoBytes -= ph.full.length + ph.thumb.length; c.updated = Date.now();
      const meta = photosMeta(c);
      for (const r of c.clients) sse(r, 'photos', meta);
      return send(res, 204, null);
    }
  }

  return send(res, 405, { error: 'method not allowed' });
}

/* ---------- static ---------- */
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB + path.sep) && file !== PUB) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': /\.(png|ico)$/.test(file) ? 'public, max-age=86400' : 'no-cache'   // always pick up new versions of the app
    });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, cruises: cruises.size, persistent: PERSISTENT });
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, url);
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: 'bad request' }); else res.end();
  }
});

/* ---------- timers ---------- */
setInterval(() => {                       // push car positions once a second
  const now = Date.now();
  for (const c of cruises.values()) {
    for (const [id, car] of c.cars) if (now - car.t > CAR_TTL) { c.cars.delete(id); c.gone.push(id); c.changed.delete(id); }
    if (c.clients.size && (c.changed.size || c.gone.length)) {
      // compact delta: [id, lat, lng, heading, speed] for cars that moved; names/colours only when new or changed
      const u = [], m = {};
      for (const id of c.changed) {
        const car = c.cars.get(id); if (!car) continue;
        u.push([id, car.lat == null ? null : +car.lat.toFixed(5), car.lng == null ? null : +car.lng.toFixed(5), car.hd == null ? null : Math.round(car.hd), car.sp == null ? null : +car.sp.toFixed(1)]);
        if (c.metaDirty.has(id)) m[id] = [car.name, car.color, car.car || ''];
      }
      const msg = { u, m, g: c.gone };
      for (const r of c.clients) sse(r, 'cd', msg);
    }
    c.changed.clear(); c.metaDirty.clear(); c.gone = [];
  }
}, 1000);
setInterval(() => { for (const c of cruises.values()) for (const r of c.clients) r.write(': ping\n\n'); }, 25000);
setInterval(() => {                       // forget idle cruises
  const now = Date.now();
  for (const [code, c] of cruises) if (!c.clients.size && now - c.updated > CRUISE_TTL) { cruises.delete(code); persistDirty = true; }
}, 600000);
setInterval(save, 30000);
setInterval(() => dbSave(false), 5000);
setInterval(() => {                       // tidy expired sign-ins and old rate-limit records
  const now = Date.now();
  for (const [k, s] of Object.entries(db.sessions)) if (s.exp < now) { delete db.sessions[k]; dbDirty = true; }
  for (const [k, a] of attempts) { const f = a.filter(t => now - t < 3600e3); if (f.length) attempts.set(k, f); else attempts.delete(k); }
}, 3600e3);

load(); dbLoad();
server.listen(PORT, () => console.log('Cruise running on http://localhost:' + PORT));
process.on('SIGTERM', () => { persistDirty = true; save(); dbDirty = true; dbSave(true); process.exit(0); });
