/* ============================================================================================================
   Den Collective: Google sign-in + cloud sync.  Cloudflare Pages "advanced mode" worker (ONE file, no build step).

   - Handles ONLY /api/*  (see _routes.json). The website itself is served by Cloudflare directly and never passes
     through this file, so a mistake here can never take the booth offline.
   - Safe to re-upload the site any time: bindings (D1 + R2) and secrets live in the Cloudflare dashboard, not in the zip.
   - Needs:  D1 binding  DB  |  R2 binding  FILES  |  secrets  SESSION_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET.
   - The database tables create themselves the first time they are needed (no SQL to paste).
   - Every sign-in failure is logged (Cloudflare "Real-time Logs") and reported to the page with an exact reason code.
   Sections: 1 helpers · 2 sessions · 3 Google · 4 auth routes · 5 sync routes · 6 diagnostics · 7 router
   ============================================================================================================ */

/* ---------- 1. helpers ---------- */
const enc = new TextEncoder(), dec = new TextDecoder();
const b64uEnc = (buf) => { const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const b64uDec = (str) => { str = String(str).replace(/-/g, '+').replace(/_/g, '/'); while (str.length % 4) str += '='; const bin = atob(str), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const hex = (u) => [...u].map((v) => v.toString(16).padStart(2, '0')).join('');
const now = () => Date.now();
const NO_STORE = { 'Cache-Control': 'no-store, private' };
const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE, ...extra } });
const fail = (status, code) => json({ ok: false, error: code }, status);
const clean = (v) => String(v == null ? '' : v).replace(/^[\s"']+|[\s"']+$/g, '');          // secrets pasted with a space / new line / quotes still work
const cfg = (env) => ({ secret: clean(env.SESSION_SECRET), gid: clean(env.GOOGLE_CLIENT_ID), gsec: clean(env.GOOGLE_CLIENT_SECRET) });
const log = (event, data) => { try { console.log(JSON.stringify({ event, ...data })); } catch (e) { /* logging never breaks a request */ } };
class AuthError extends Error { constructor(stage, code, desc) { super(code); this.stage = stage; this.code = String(code || 'unknown').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40); this.desc = String(desc || '').slice(0, 300); } }
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

function parseCookies(req) { const out = {}; (req.headers.get('Cookie') || '').split(/;\s*/).forEach((p) => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i)] = decodeURIComponent(p.slice(i + 1)); }); return out; }
function cookie(name, value, o) { return `${name}=${encodeURIComponent(value)}; Path=${o.path || '/'}; HttpOnly; Secure; SameSite=${o.sameSite || 'Lax'}; Max-Age=${o.maxAge}`; }

/* the tables create themselves once per worker start (IF NOT EXISTS), so there is no SQL to paste and nothing to forget */
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, picture TEXT, created INTEGER, last_login INTEGER, epoch INTEGER DEFAULT 0, settings_ts INTEGER DEFAULT 0, bytes INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL, email TEXT, PRIMARY KEY (provider, subject))',
  'CREATE TABLE IF NOT EXISTS records (user_id TEXT NOT NULL, store TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER, size INTEGER, PRIMARY KEY (user_id, store, id))',
  'CREATE INDEX IF NOT EXISTS idx_records_user ON records (user_id)',
  'CREATE TABLE IF NOT EXISTS auth_throttle (k TEXT PRIMARY KEY, n INTEGER, ts INTEGER)',
  'CREATE TABLE IF NOT EXISTS booth_rooms (code TEXT PRIMARY KEY, host_tok TEXT, guest_tok TEXT, created INTEGER, host_seen INTEGER, guest_seen INTEGER)',
  'CREATE TABLE IF NOT EXISTS booth_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, to_role TEXT, body TEXT, ts INTEGER)',
  'CREATE INDEX IF NOT EXISTS idx_booth_msgs ON booth_msgs (code, to_role, id)'];
/* An older or half-finished setup can leave a table that exists but is missing columns (that makes every insert fail). Any missing column is added automatically. */
const EXPECT = {
  users: { id: 'TEXT', email: 'TEXT', name: 'TEXT', picture: 'TEXT', created: 'INTEGER', last_login: 'INTEGER', epoch: 'INTEGER DEFAULT 0', settings_ts: 'INTEGER DEFAULT 0', bytes: 'INTEGER DEFAULT 0', password_hash: 'TEXT', auth_provider: 'TEXT', email_verified: 'INTEGER DEFAULT 0' },
  auth_throttle: { k: 'TEXT', n: 'INTEGER', ts: 'INTEGER' },
  booth_rooms: { code: 'TEXT', host_tok: 'TEXT', guest_tok: 'TEXT', created: 'INTEGER', host_seen: 'INTEGER', guest_seen: 'INTEGER' },
  booth_msgs: { id: 'INTEGER', code: 'TEXT', to_role: 'TEXT', body: 'TEXT', ts: 'INTEGER' },
  identities: { provider: 'TEXT', subject: 'TEXT', user_id: 'TEXT', email: 'TEXT' },
  records: { user_id: 'TEXT', store: 'TEXT', id: 'TEXT', ts: 'INTEGER', size: 'INTEGER' } };
let schemaReady = null, schemaProblems = [];
async function migrateSchema(env) {
  const problems = [];
  for (const t of Object.keys(EXPECT)) {
    const info = await env.DB.prepare(`PRAGMA table_info(${t})`).all(), have = new Set((info.results || []).map((r) => r.name));
    for (const c of Object.keys(EXPECT[t])) if (!have.has(c)) {
      try { await env.DB.prepare(`ALTER TABLE ${t} ADD COLUMN ${c} ${EXPECT[t][c]}`).run(); log('schema_migrated', { table: t, column: c }); }
      catch (e) { problems.push(`${t}.${c}`); log('schema_migrate_failed', { table: t, column: c, message: String(e && e.message) }); }
    }
  }
  return problems;
}
const ensureSchema = (env) => (schemaReady = schemaReady || (async () => { await env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q))); schemaProblems = await migrateSchema(env); })().catch((e) => { schemaReady = null; log('schema_error', { message: String(e && e.message) }); }));

/* ---------- 2. signed tokens + sessions (stateless, HMAC-SHA256) ---------- */
const hmacKey = (env) => crypto.subtle.importKey('raw', enc.encode(cfg(env).secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
async function signToken(env, payload, ttlSec) {
  const body = b64uEnc(enc.encode(JSON.stringify({ ...payload, exp: Math.floor(now() / 1000) + ttlSec })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(body));
  return body + '.' + b64uEnc(sig);
}
async function readToken(env, token) {
  try {
    const [body, sig] = String(token || '').split('.'); if (!body || !sig) return null;
    if (!(await crypto.subtle.verify('HMAC', await hmacKey(env), b64uDec(sig), enc.encode(body)))) return null;
    const p = JSON.parse(dec.decode(b64uDec(body))); return p.exp > Math.floor(now() / 1000) ? p : null;
  } catch (e) { return null; }
}
const SESSION_DAYS = 180;                                  // long-lived, and renewed on use (see /api/me): a person who keeps using the booth is never signed out by the clock
async function currentUser(req, env) {
  if (!env.DB || !cfg(env).secret) return null;
  await ensureSchema(env);
  const t = await readToken(env, parseCookies(req).den_session); if (!t || !t.u) return null;
  const u = await env.DB.prepare('SELECT id, email, name, picture, epoch, settings_ts, bytes, password_hash FROM users WHERE id = ?').bind(t.u).first();
  if (!u || (u.epoch || 0) !== (t.e || 0)) return null;
  u.sessExp = t.exp; u.sessEpoch = t.e || 0;                 // lets /api/me slide the expiry forward
  return u;
}
/* state-changing calls must come from our own pages: custom header + same Origin (blocks cross-site forgery) */
function sameSiteOk(req, url) { if (req.headers.get('X-Den-Cloud') !== '1') return false; const o = req.headers.get('Origin'); return !o || o === url.origin; }

/* ---------- 3. Google sign-in (OAuth 2.0 authorization-code flow + PKCE + OpenID Connect) ---------- */
const GOOGLE = { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', jwks: 'https://www.googleapis.com/oauth2/v3/certs', issuers: ['https://accounts.google.com', 'accounts.google.com'] };
const googleReady = (env) => { const c = cfg(env); return !!(c.gid && c.gsec); };
const redirectUri = (origin) => `${origin}/api/auth/google/callback`;
const form = (o) => new URLSearchParams(o).toString();

/** Decodes the ID token Google sent back, checks who it is for and when, and (when Google's keys are reachable) its signature.
    The token arrives straight from Google's token endpoint over HTTPS, so if only the key download fails we still accept it (OpenID Connect Core 3.1.3.7). */
async function readIdToken(idToken, aud, nonce) {
  const parts = String(idToken || '').split('.'); if (parts.length !== 3) throw new AuthError('idtoken', 'malformed');
  let head, claims; try { head = JSON.parse(dec.decode(b64uDec(parts[0]))); claims = JSON.parse(dec.decode(b64uDec(parts[1]))); } catch (e) { throw new AuthError('idtoken', 'unreadable'); }
  if (!GOOGLE.issuers.includes(claims.iss)) throw new AuthError('idtoken', 'wrong_issuer', claims.iss);
  if (claims.aud !== aud) throw new AuthError('idtoken', 'wrong_audience', 'token is for another client id');
  if (!(claims.exp > Math.floor(now() / 1000) - 120)) throw new AuthError('idtoken', 'expired');
  if (nonce && claims.nonce !== nonce) throw new AuthError('idtoken', 'wrong_nonce');
  try {
    const keys = (await (await fetch(GOOGLE.jwks)).json()).keys || [], jwk = keys.find((k) => k.kid === head.kid); if (!jwk) throw new Error('key_not_found');
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64uDec(parts[2]), enc.encode(parts[0] + '.' + parts[1])))) throw new AuthError('idtoken', 'bad_signature');
  } catch (e) { if (e instanceof AuthError) throw e; log('jwks_unavailable', { message: String(e && e.message) }); }   // keys unreachable: claims were still checked above
  return claims;
}
/** one-time code -> verified Google profile.  Every failure becomes an AuthError that says exactly what Google (or our check) rejected. */
async function exchangeCode(env, origin, code, st) {
  const c = cfg(env);
  let res, j;
  try { res = await fetch(GOOGLE.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: form({ grant_type: 'authorization_code', code, client_id: c.gid, client_secret: c.gsec, redirect_uri: redirectUri(origin), code_verifier: st.v }) }); j = await res.json().catch(() => ({})); }
  catch (e) { throw new AuthError('token', 'network', String(e && e.message)); }
  if (!res.ok || !j.id_token) throw new AuthError('token', j.error || 'http_' + res.status, j.error_description);
  const claims = await readIdToken(j.id_token, c.gid, st.n);
  return { provider: 'google', subject: String(claims.sub), email: claims.email || '', verified: claims.email_verified === true || claims.email_verified === 'true', name: claims.name || '', picture: claims.picture || '' };
}

/* ---------- 4. auth routes ---------- */
const safeReturn = (r) => (typeof r === 'string' && /^\/[^/\\]*/.test(r) && !r.startsWith('//') ? r : '/');
const toLogin = (origin, reason, detail) => `${origin}/?cloud=error&reason=${encodeURIComponent(reason)}${detail ? '&detail=' + encodeURIComponent(detail) : ''}`;
const clearOauth = () => cookie('den_oauth', '', { path: '/api/auth', maxAge: 0 });
const clearOauthRoot = () => cookie('den_oauth', '', { path: '/', maxAge: 0 });
/* coarse network address (IPv4 /24, IPv6 /48): ties a cookie-less sign-in to the network it started on */
const netOf = (req) => { const ip = (req.headers.get('CF-Connecting-IP') || '').trim(); if (!ip) return ''; return ip.includes(':') ? ip.split(':').slice(0, 3).join(':') : ip.split('.').slice(0, 3).join('.'); };
async function authStart(req, env, url) {
  const c = cfg(env); if (!googleReady(env) || !c.secret) { log('oauth_start_blocked', { reason: 'not_configured', hasId: !!c.gid, hasSecret: !!c.gsec, hasSession: !!c.secret }); return Response.redirect(toLogin(url.origin, 'not_configured'), 302); }
  const state = hex(rand(16)), nonce = hex(rand(16)), verifier = b64uEnc(rand(32));
  const q = { response_type: 'code', client_id: c.gid, redirect_uri: redirectUri(url.origin), scope: 'openid email profile', state, nonce, prompt: 'select_account',
    code_challenge: b64uEnc(await crypto.subtle.digest('SHA-256', enc.encode(verifier))), code_challenge_method: 'S256' };
  /* The sign-in details travel in TWO places: the cookie, and the signed `state` itself. Some browsers (an installed iPhone/iPad app, Safari private mode, in-app browsers) keep a separate cookie jar for the Google page, so the cookie can be missing when Google sends the person back. */
  const tok = await signToken(env, { s: state, n: nonce, v: verifier, r: safeReturn(url.searchParams.get('return')), i: netOf(req) }, 600);
  q.state = tok;
  const h = new Headers({ Location: GOOGLE.auth + '?' + form(q), ...NO_STORE });
  h.append('Set-Cookie', cookie('den_oauth', tok, { path: '/', maxAge: 600 }));
  return new Response(null, { status: 302, headers: h });
}
async function upsertUser(env, p) {
  const db = env.DB, t = now();
  const idn = await db.prepare('SELECT user_id FROM identities WHERE provider = ? AND subject = ?').bind(p.provider, p.subject).first();
  let user = null;
  if (idn) user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(idn.user_id).first();
  const email = (p.email || '').trim().toLowerCase();
  if (!user && email && p.verified) user = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();   // same verified email = same person (and the same cloud data)
  if (user && !idn && user.password_hash && !user.email_verified) {
    /* An email + password account that nobody proved the email for, now met by the real owner signing in with Google. The password could have been set by someone else, so it is cleared (and every old login is signed out); the Google login owns the account, and its owner can set a new password from the menu. */
    await db.prepare('UPDATE users SET password_hash = NULL, epoch = COALESCE(epoch, 0) + 1 WHERE id = ?').bind(user.id).run();
    user.password_hash = null; log('password_cleared_on_google_link', {});
  }
  if (!user) {
    const id = 'u_' + hex(rand(16)), mail = email || `${p.provider}-${p.subject}@social.den.local`;
    await db.prepare('INSERT INTO users (id, email, name, picture, created, last_login, epoch, settings_ts, bytes, auth_provider, email_verified) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, \'google\', 1)').bind(id, mail, p.name || mail.split('@')[0], p.picture || '', t, t).run();
    user = { id, email: mail, name: p.name || mail.split('@')[0] };
  } else {
    await db.prepare('UPDATE users SET last_login = ?, name = CASE WHEN name = \'\' OR name IS NULL THEN ? ELSE name END, picture = CASE WHEN picture = \'\' OR picture IS NULL THEN ? ELSE picture END WHERE id = ?').bind(t, p.name || '', p.picture || '', user.id).run();
  }
  if (!idn) await db.prepare('INSERT OR IGNORE INTO identities (provider, subject, user_id, email) VALUES (?, ?, ?, ?)').bind(p.provider, p.subject, user.id, email).run();
  if (p.verified) await db.prepare("UPDATE users SET email_verified = 1, auth_provider = CASE WHEN password_hash IS NOT NULL AND password_hash != '' THEN 'hybrid' ELSE 'google' END WHERE id = ?").bind(user.id).run();
  return user.id;
}
async function authCallback(req, env, url) {
  const c = cfg(env), fb = (reason, detail, extra) => { log('oauth_error', { provider: 'google', reason, detail: detail || '', host: url.host, clientIdTail: c.gid.slice(-12), redirectUri: redirectUri(url.origin), ...(extra || {}) }); const h = new Headers({ Location: toLogin(url.origin, reason, detail), ...NO_STORE }); h.append('Set-Cookie', clearOauth()); h.append('Set-Cookie', clearOauthRoot()); return new Response(null, { status: 303, headers: h }); };
  if (!googleReady(env) || !c.secret || !env.DB) return fb('not_configured', !env.DB ? 'no_database' : 'missing_secret');
  const err = url.searchParams.get('error');
  if (err) return fb(err === 'access_denied' ? 'cancelled' : 'google_' + String(err).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40), url.searchParams.get('error_description') || '');
  const cookieTok = parseCookies(req).den_oauth, code = url.searchParams.get('code'), stateParam = url.searchParams.get('state') || '';
  let st;
  if (cookieTok) {                                                                   // normal path: the cookie and the state sent back by Google must be the same signed value
    st = await readToken(env, cookieTok);
    if (!st) return fb('state', 'expired');
    if (!code || stateParam !== cookieTok) return fb('state', 'mismatch');
  } else {                                                                           // no cookie came back (separate cookie jar / blocked): trust the signed state, but only from the same network it started on
    st = await readToken(env, stateParam);
    const here = netOf(req);
    if (!st || !st.i || !here || st.i !== here || !code) return fb('state', 'no_cookie');
    log('oauth_state_fallback', { host: url.host });
  }
  let profile;
  try { profile = await exchangeCode(env, url.origin, code, st); }
  catch (e) { const a = e instanceof AuthError ? e : new AuthError('token', 'unexpected', e && e.message); return fb(a.stage === 'token' ? 'google_' + a.code : 'token_' + a.code, a.desc, { stage: a.stage, error: a.code, description: a.desc }); }
  let uid;
  try {
    await ensureSchema(env);
    try { uid = await upsertUser(env, profile); }
    catch (e) { if (!/no such table|no column named|no such column|has no column/i.test(String(e && e.message))) throw e; schemaReady = null; await ensureSchema(env); uid = await upsertUser(env, profile); }   // tables missing: create them and try once more
  }
  catch (e) { return fb('db', String(e && e.message).replace(/^D1_ERROR:\s*/i, '').slice(0, 110), { message: String(e && e.message) }); }
  try {
    const u = await env.DB.prepare('SELECT epoch FROM users WHERE id = ?').bind(uid).first();
    const sess = await signToken(env, { u: uid, e: (u && u.epoch) || 0 }, SESSION_DAYS * 86400);
    const back = st.r || '/', h = new Headers({ Location: `${url.origin}${back}${back.includes('?') ? '&' : '?'}cloud=ok`, ...NO_STORE });
    h.append('Set-Cookie', cookie('den_session', sess, { maxAge: SESSION_DAYS * 86400 })); h.append('Set-Cookie', clearOauth()); h.append('Set-Cookie', clearOauthRoot());
    log('oauth_ok', { provider: 'google', host: url.host });
    return new Response(null, { status: 303, headers: h });
  } catch (e) { return fb('login_failed', 'session', { message: String(e && e.message) }); }
}
/* ---------- email + password accounts: the same users table, the same sessions and the same cloud storage as Google ---------- */
const PW_ITER = 100000;                                         // Cloudflare Workers allows at most 100000 PBKDF2 iterations
async function pwHash(pw, salt) {
  salt = salt || rand(16);
  const key = await crypto.subtle.importKey('raw', enc.encode(String(pw).normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PW_ITER }, key, 256);
  return 'pbkdf2$' + PW_ITER + '$' + b64uEnc(salt) + '$' + b64uEnc(bits);
}
async function pwVerify(pw, stored) {
  const m = /^pbkdf2\$(\d+)\$([\w-]+)\$([\w-]+)$/.exec(String(stored || '')); if (!m) return false;
  const iter = Math.min(PW_ITER, parseInt(m[1], 10) || PW_ITER), salt = b64uDec(m[2]), want = b64uDec(m[3]);
  for (const cand of new Set([String(pw), String(pw).trim()])) {          // phone keyboards like to add a trailing space
    const key = await crypto.subtle.importKey('raw', enc.encode(cand.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
    const got = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256));
    let d = got.length ^ want.length; for (let i = 0; i < got.length; i++) d |= got[i] ^ (want[i] || 0);
    if (d === 0) return true;
  }
  return false;
}
const DUMMY_HASH = 'pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';   // makes "no such email" take as long as "wrong password"
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
async function readBody(req) { const t = await req.text(); if (t.length > 4000) return null; try { const j = JSON.parse(t); return j && typeof j === 'object' ? j : null; } catch (e) { return null; } }
const THROTTLE = { max: 10, windowMs: 15 * 60 * 1000 };
async function throttleKeys(req, email) { return ['e:' + email, 'i:' + (netOf(req) || '?')]; }
async function isLocked(env, keys) {
  for (const k of keys) { const r = await env.DB.prepare('SELECT n, ts FROM auth_throttle WHERE k = ?').bind(k).first(); if (r && r.n >= THROTTLE.max && now() - r.ts < THROTTLE.windowMs) return true; }
  return false;
}
async function noteFail(env, keys) {
  for (const k of keys) await env.DB.prepare('INSERT INTO auth_throttle (k, n, ts) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN ? - ts > ? THEN 1 ELSE n + 1 END, ts = ?').bind(k, now(), now(), THROTTLE.windowMs, now()).run();
}
async function noteOk(env, keys) { try { await env.DB.prepare('DELETE FROM auth_throttle WHERE k = ?').bind(keys[0]).run(); } catch (e) { /* best effort */ } }
async function sessionFor(env, uid) {
  const u = await env.DB.prepare('SELECT epoch FROM users WHERE id = ?').bind(uid).first();
  const tok = await signToken(env, { u: uid, e: (u && u.epoch) || 0 }, SESSION_DAYS * 86400);
  return { 'Set-Cookie': cookie('den_session', tok, { maxAge: SESSION_DAYS * 86400 }) };
}
const pubUser = (u, hasPw) => ({ id: u.id, email: u.email, name: u.name || '', picture: u.picture || '', hasPassword: !!hasPw });
async function authRegister(req, env, user) {
  const b = await readBody(req); if (!b) return fail(400, 'bad_request');
  const email = String(b.email || '').normalize('NFKC').trim().toLowerCase(), pw = String(b.password || ''), name = String(b.name || '').trim().slice(0, 40);
  if (!EMAIL_RE.test(email) || email.length > 254) return fail(400, 'bad_email');
  if (pw.length < 6 || pw.length > 100) return fail(400, 'bad_password');
  if (email === OWNER_EMAIL) return fail(403, 'reserved');                              // reserved for the verified owner: only Google sign-in can open this account
  const keys = await throttleKeys(req, email); if (await isLocked(env, keys)) return fail(429, 'too_many');
  const row = await env.DB.prepare('SELECT id, email, name, picture, password_hash FROM users WHERE LOWER(email) = ?').bind(email).first();
  if (row) {
    if (row.password_hash) return fail(409, 'exists');                                   // same person: log in instead
    if (user && user.id === row.id) return authSetPassword(req, env, user, { password: pw });   // already signed in to this very account (Google): this just adds the password
    return fail(409, 'google_account');                                                  // never let a stranger attach a password to somebody else's Google account
  }
  const id = 'u_' + hex(rand(16)), t = now(), hash = await pwHash(pw);
  await env.DB.prepare('INSERT INTO users (id, email, name, picture, created, last_login, epoch, settings_ts, bytes, password_hash, auth_provider, email_verified) VALUES (?, ?, ?, \'\', ?, ?, 0, 0, 0, ?, \'email\', 0)').bind(id, email, name || email.split('@')[0], t, t, hash).run();
  await env.DB.prepare('INSERT OR IGNORE INTO identities (provider, subject, user_id, email) VALUES (\'password\', ?, ?, ?)').bind(email, id, email).run();
  log('register_ok', {});
  return json({ ok: true, user: pubUser({ id, email, name: name || email.split('@')[0] }, true) }, 200, await sessionFor(env, id));
}
async function authLogin(req, env) {
  const b = await readBody(req); if (!b) return fail(400, 'bad_request');
  const email = String(b.email || '').normalize('NFKC').trim().toLowerCase(), pw = String(b.password || '');
  if (!EMAIL_RE.test(email) || !pw || pw.length > 100) return fail(401, 'invalid');
  const keys = await throttleKeys(req, email); if (await isLocked(env, keys)) return fail(429, 'too_many');
  const row = await env.DB.prepare('SELECT id, email, name, picture, password_hash FROM users WHERE LOWER(email) = ?').bind(email).first();
  const ok = await pwVerify(pw, row && row.password_hash ? row.password_hash : DUMMY_HASH);
  if (!row) { await noteFail(env, keys); return fail(401, 'invalid'); }
  if (!row.password_hash) { await noteFail(env, keys); return fail(401, 'google_only'); }   // this email exists but only signs in with Google (no password set yet)
  if (!ok) { await noteFail(env, keys); return fail(401, 'invalid'); }
  await noteOk(env, keys);
  await env.DB.prepare('UPDATE users SET last_login = ? WHERE id = ?').bind(now(), row.id).run();
  return json({ ok: true, user: pubUser(row, true) }, 200, await sessionFor(env, row.id));
}
/** Signed-in people can add a password to a Google account (bridging both log-ins), or change the one they have. */
async function authSetPassword(req, env, user, preset) {
  const b = preset || await readBody(req); if (!b) return fail(400, 'bad_request');
  const pw = String(b.password || ''), cur = String(b.current || '');
  if (pw.length < 6 || pw.length > 100) return fail(400, 'bad_password');
  const row = await env.DB.prepare('SELECT id, password_hash FROM users WHERE id = ?').bind(user.id).first(); if (!row) return fail(401, 'signed_out');
  if (row.password_hash && !preset) { const keys = ['e:' + String(user.email).toLowerCase()]; if (await isLocked(env, keys)) return fail(429, 'too_many'); if (!(await pwVerify(cur, row.password_hash))) { await noteFail(env, keys); return fail(403, 'wrong_current'); } }
  const g = await env.DB.prepare("SELECT 1 AS x FROM identities WHERE user_id = ? AND provider = 'google'").bind(user.id).first();
  await env.DB.prepare("UPDATE users SET password_hash = ?, auth_provider = ?, email_verified = CASE WHEN ? THEN 1 ELSE email_verified END WHERE id = ?").bind(await pwHash(pw), g ? 'hybrid' : 'email', g ? 1 : 0, user.id).run();
  log('password_set', {});
  return json({ ok: true, user: pubUser(user, true) });
}
function logout() { return json({ ok: true }, 200, { 'Set-Cookie': cookie('den_session', '', { maxAge: 0 }) }); }

/* ---------- 5. sync routes (D1 = index, R2 = the data itself) ---------- */
const STORES = new Set(['photos', 'templates', 'layouts', 'welcome']);
const ID_RE = /^[A-Za-z0-9._~-]{1,100}$/;
const limits = (env) => ({ user: num(env.MAX_USER_BYTES, 1024 * 1024 * 1024), object: num(env.MAX_OBJECT_BYTES, 80 * 1024 * 1024) });
const rkey = (uid, store, id) => `u/${uid}/${store}/${id}`;

async function syncManifest(env, user) {
  const rows = await env.DB.prepare('SELECT store, id, ts, size FROM records WHERE user_id = ?').bind(user.id).all(), list = rows.results || [];
  /* the stored-bytes counter can drift (an upload that stopped half way, an old version): re-count it from the index so a wrong number never blocks uploads with a false "storage full" */
  try { const lst = await env.FILES.list({ prefix: `u/${user.id}/tmp/`, limit: 100 }); const old = (lst.objects || []).filter((o) => now() - new Date(o.uploaded).getTime() > 3600 * 1000).map((o) => o.key); if (old.length) await env.FILES.delete(old); } catch (e) { /* leftovers of abandoned uploads are cleaned up next time */ }
  const real = list.reduce((n, r) => n + (Number(r.size) || 0), 0); let bytes = user.bytes || 0;
  if (real !== bytes) { bytes = real; try { await env.DB.prepare('UPDATE users SET bytes = ? WHERE id = ?').bind(real, user.id).run(); } catch (e) { log('bytes_fix_failed', { message: String(e && e.message) }); } }
  return json({ ok: true, records: list, count: list.length, settingsTs: user.settings_ts || 0, bytes, quota: limits(env).user });
}
/* stores one finished record (used by both the single-request upload and the chunked one) */
async function commitRecord(env, user, store, id, buf, ts) {
  const L = limits(env);
  if (buf.byteLength > L.object || !buf.byteLength) return fail(413, 'too_big');
  const prev = await env.DB.prepare('SELECT size FROM records WHERE user_id = ? AND store = ? AND id = ?').bind(user.id, store, id).first();
  const grow = buf.byteLength - ((prev && prev.size) || 0);
  if ((user.bytes || 0) + grow > L.user) return fail(507, 'quota');
  await env.FILES.put(rkey(user.id, store, id), buf, { httpMetadata: { contentType: 'application/octet-stream' } });
  try { await env.DB.batch([
    env.DB.prepare('INSERT INTO records (user_id, store, id, ts, size) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, store, id) DO UPDATE SET ts = excluded.ts, size = excluded.size').bind(user.id, store, id, ts, buf.byteLength),
    env.DB.prepare('UPDATE users SET bytes = MAX(0, bytes + ?) WHERE id = ?').bind(grow, user.id)]); }
  catch (e) { log('sync_put_index_failed', { store, message: String(e && e.message) }); if (!prev) { try { await env.FILES.delete(rkey(user.id, store, id)); } catch (e2) { /* nothing to undo */ } } return fail(500, 'server_error'); }   // the app retries this one automatically
  return json({ ok: true, ts, size: buf.byteLength });
}
async function syncPut(req, env, user, store, id, url) {
  if (!STORES.has(store) || !ID_RE.test(id)) return fail(400, 'bad_id');
  const L = limits(env), declared = Number(req.headers.get('Content-Length') || 0);
  if (declared > L.object) return fail(413, 'too_big');
  const buf = await req.arrayBuffer();
  return commitRecord(env, user, store, id, buf, Math.floor(num(url.searchParams.get('ts'), now())));
}
/* Chunked upload for big records on weak mobile connections: the app sends the record in small parts (u = upload id, i = part number, n = number of parts).
   Parts wait in temporary storage; the last part assembles them and stores the record. Re-sending a part is harmless, so a dropped connection only repeats that one small part. */
const UP_RE = /^[a-z0-9]{8,40}$/;
async function syncChunk(req, env, user, store, id, url) {
  if (!STORES.has(store) || !ID_RE.test(id)) return fail(400, 'bad_id');
  const u = url.searchParams.get('u') || '', i = parseInt(url.searchParams.get('i'), 10), n = parseInt(url.searchParams.get('n'), 10), L = limits(env);
  if (!UP_RE.test(u) || !(n >= 1 && n <= 200) || !(i >= 0 && i < n)) return fail(400, 'bad_chunk');
  const part = await req.arrayBuffer(); if (!part.byteLength || part.byteLength > 8 * 1024 * 1024) return fail(413, 'too_big');
  const tk = (k) => `u/${user.id}/tmp/${u}/${k}`;
  if (i < n - 1) { await env.FILES.put(tk(i), part); return json({ ok: true, part: i }); }
  const parts = [], total = [];
  let size = part.byteLength;
  for (let k = 0; k < n - 1; k++) { const o = await env.FILES.get(tk(k)); if (!o) return fail(409, 'missing_part'); const ab = await o.arrayBuffer(); size += ab.byteLength; if (size > L.object) return fail(413, 'too_big'); parts.push(ab); }
  const out = new Uint8Array(size); let pos = 0; for (const ab of parts) { out.set(new Uint8Array(ab), pos); pos += ab.byteLength; } out.set(new Uint8Array(part), pos);
  const res = await commitRecord(env, user, store, id, out.buffer, Math.floor(num(url.searchParams.get('ts'), now())));
  for (let k = 0; k < n - 1; k++) { try { await env.FILES.delete(tk(k)); } catch (e) { /* cleaned up later */ } }
  return res;
}
async function syncGet(env, user, store, id) {
  if (!STORES.has(store) || !ID_RE.test(id)) return fail(400, 'bad_id');
  const o = await env.FILES.get(rkey(user.id, store, id)); if (!o) return fail(404, 'not_found');
  return new Response(o.body, { headers: { 'Content-Type': 'application/octet-stream', ...NO_STORE } });
}
async function syncDelete(env, user, store, id) {
  if (!STORES.has(store) || !ID_RE.test(id)) return fail(400, 'bad_id');
  const prev = await env.DB.prepare('SELECT size FROM records WHERE user_id = ? AND store = ? AND id = ?').bind(user.id, store, id).first();
  await env.FILES.delete(rkey(user.id, store, id));
  await env.DB.batch([env.DB.prepare('DELETE FROM records WHERE user_id = ? AND store = ? AND id = ?').bind(user.id, store, id), env.DB.prepare('UPDATE users SET bytes = MAX(0, bytes - ?) WHERE id = ?').bind((prev && prev.size) || 0, user.id)]);
  return json({ ok: true });
}
async function settingsGet(env, user) {
  const o = await env.FILES.get(`u/${user.id}/settings.json`); if (!o) return json({ ok: true, ts: 0, data: null });
  return json({ ok: true, ts: user.settings_ts || 0, data: JSON.parse(await o.text()) });
}
async function settingsPut(req, env, user) {
  const text = await req.text(); if (text.length > 6 * 1024 * 1024) return fail(413, 'too_big');
  let data; try { data = JSON.parse(text); } catch (e) { return fail(400, 'bad_json'); }
  const ts = now();
  await env.FILES.put(`u/${user.id}/settings.json`, JSON.stringify(data), { httpMetadata: { contentType: 'application/json' } });
  await env.DB.prepare('UPDATE users SET settings_ts = ? WHERE id = ?').bind(ts, user.id).run();
  return json({ ok: true, ts });
}
async function deleteAccount(env, user) {                        // "Delete my cloud data": removes everything stored for this account
  let cursor; do { const l = await env.FILES.list({ prefix: `u/${user.id}/`, cursor }); for (const o of l.objects) await env.FILES.delete(o.key); cursor = l.truncated ? l.cursor : null; } while (cursor);
  await env.DB.batch([env.DB.prepare('DELETE FROM records WHERE user_id = ?').bind(user.id), env.DB.prepare('DELETE FROM identities WHERE user_id = ?').bind(user.id), env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id)]);
  return json({ ok: true }, 200, { 'Set-Cookie': cookie('den_session', '', { maxAge: 0 }) });
}

/* ---------- 6. diagnostics: open  /api/health?check=1  to see exactly what is set up and what is missing (never shows secrets) ---------- */
async function diagnose(env, url) {
  const c = cfg(env), checks = [], add = (name, ok, hint) => checks.push({ name, ok: !!ok, hint: ok ? '' : hint });
  add('Database binding "DB"', !!env.DB, 'Pages project > Settings > Bindings > add a D1 binding named DB.');
  add('Storage binding "FILES"', !!env.FILES, 'Pages project > Settings > Bindings > add an R2 binding named FILES.');
  add('SESSION_SECRET', c.secret.length >= 32, 'Add a Secret called SESSION_SECRET with at least 32 random characters.');
  add('GOOGLE_CLIENT_ID', /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/i.test(c.gid), 'Must look like 123456-abc.apps.googleusercontent.com (copy it again from Google Cloud > Credentials).');
  add('GOOGLE_CLIENT_SECRET', c.gsec.length >= 20, 'Add a Secret called GOOGLE_CLIENT_SECRET (usually starts with GOCSPX-).');
  add('No hidden spaces in the secrets', clean(env.GOOGLE_CLIENT_SECRET) === String(env.GOOGLE_CLIENT_SECRET || '') && clean(env.GOOGLE_CLIENT_ID) === String(env.GOOGLE_CLIENT_ID || ''), 'The values had spaces or quotes. They are ignored automatically, but re-paste them cleanly.');
  if (env.DB) { try { await ensureSchema(env); const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('users','identities','records')").first(); add('Database tables (users, identities, records)', r && r.n === 3, 'Tables could not be created. Make sure the D1 binding points to your den-db database.'); } catch (e) { add('Database tables (users, identities, records)', false, 'Database error: ' + String(e && e.message).slice(0, 120)); } }
  if (env.DB) add('Database columns are complete', schemaProblems.length === 0, 'These columns are missing and could not be added: ' + schemaProblems.join(', ') + '. In D1 Console run: DROP TABLE users; DROP TABLE identities; DROP TABLE records; (safe if nobody has synced yet), then retry.');
  if (env.FILES) { try { await env.FILES.head('health-check'); add('Storage reachable', true); } catch (e) { add('Storage reachable', false, 'R2 bucket could not be read: ' + String(e && e.message).slice(0, 120)); } }
  return { ok: checks.every((x) => x.ok), checks, googleClientId: c.gid || null, addThisRedirectUriInGoogleCloud: redirectUri(url.origin), addThisJavaScriptOriginInGoogleCloud: url.origin };
}


/* ---------- 6b. Long-distance booth: signalling only. The video, voice and chat go straight between the two devices (WebRTC);
   this just passes the "hello, here is how to reach me" notes. It never reads or writes the login cookie or any account. ---------- */
const BOOTH = { ttlMs: 30 * 24 * 3600e3, seenMs: 25e3, maxBody: 24000, perHour: 30, alphabet: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' };
const boothCode = () => { const r = rand(6); return [...r].map((v) => BOOTH.alphabet[v % BOOTH.alphabet.length]).join(''); };
const boothNorm = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
async function boothLimit(env, k, max, win) {                  // true = over the limit; counts this call
  const t = now(), r = await env.DB.prepare('SELECT n, ts FROM auth_throttle WHERE k = ?').bind(k).first();
  if (r && t - r.ts < win && r.n >= max) return true;
  await env.DB.prepare('INSERT INTO auth_throttle (k, n, ts) VALUES (?, 1, ?) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN ? - ts > ? THEN 1 ELSE n + 1 END, ts = CASE WHEN ? - ts > ? THEN ? ELSE ts END').bind(k, t, t, win, t, win, t).run();
  return false;
}
async function boothSweep(env) { const old = now() - BOOTH.ttlMs; try { await env.DB.batch([env.DB.prepare('DELETE FROM booth_msgs WHERE ts < ?').bind(old), env.DB.prepare('DELETE FROM booth_rooms WHERE MAX(created, COALESCE(host_seen, 0), COALESCE(guest_seen, 0)) < ?').bind(old)]); } catch (e) { /* tidy-up only */ } }
const roomStub = (env, code) => env.ROOMS.get(env.ROOMS.idFromName(code));
// WebSocket link between the booth and its remote. Browsers cannot send X-Den-Cloud here, so the Origin must match and the room token (sent as a subprotocol, not in the URL) is checked.
async function boothSocket(req, env, url) {
  if (!env.ROOMS) return fail(503, 'no_relay');
  if (req.headers.get('Upgrade') !== 'websocket' || req.headers.get('Origin') !== url.origin) return fail(403, 'forbidden');
  const [proto, tok] = String(req.headers.get('Sec-WebSocket-Protocol') || '').split(',').map((x) => x.trim()), code = boothNorm(url.searchParams.get('code'));
  if (proto !== 'den' || !tok || code.length < 4) return fail(400, 'bad_code');
  const room = await env.DB.prepare('SELECT * FROM booth_rooms WHERE code = ?').bind(code).first();
  const role = room && tok === room.host_tok ? 'host' : room && tok === room.guest_tok ? 'guest' : '';
  if (!role) return fail(403, 'bad_token');
  return roomStub(env, code).fetch(new Request('https://room/ws?role=' + role, req));
}
async function boothRoute(req, env, url, path) {
  if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
  const t = now();
  if (path === '/api/booth/create' && req.method === 'POST') {
    if (await boothLimit(env, 'b:' + (netOf(req) || '?'), BOOTH.perHour, 3600e3)) return fail(429, 'too_many');
    if (Math.random() < 0.1) await boothSweep(env);
    for (let i = 0; i < 6; i++) {
      const code = boothCode(), tok = hex(rand(16));
      try { await env.DB.prepare('INSERT INTO booth_rooms (code, host_tok, guest_tok, created, host_seen, guest_seen) VALUES (?, ?, NULL, ?, ?, 0)').bind(code, tok, t, t).run(); return json({ ok: true, code, token: tok, role: 'host' }); }
      catch (e) { /* code already used: try another */ }
    }
    return fail(500, 'no_code');
  }
  let body = {}; if (req.method === 'POST') { try { body = await req.json(); } catch (e) { return fail(400, 'bad_json'); } }
  const code = boothNorm(body.code || url.searchParams.get('code')); if (code.length < 4) return fail(400, 'bad_code');
  const room = await env.DB.prepare('SELECT * FROM booth_rooms WHERE code = ?').bind(code).first();
  if (!room || t - Math.max(room.created || 0, room.host_seen || 0, room.guest_seen || 0) > BOOTH.ttlMs) return fail(404, 'no_room');   // 30 days since the room was last used
  if (path === '/api/booth/join' && req.method === 'POST') {
    if (await boothLimit(env, 'j:' + (netOf(req) || '?'), 120, 3600e3)) return fail(429, 'too_many');
    const tok = String(body.token || '');
    if (tok && tok === room.guest_tok) return json({ ok: true, code, token: tok, role: 'guest' });          // coming back after a reload
    if (tok && tok === room.host_tok) return json({ ok: true, code, token: tok, role: 'host' });
    if (room.guest_tok && t - (room.guest_seen || 0) < BOOTH.seenMs * 2) return fail(409, 'full');
    const g = hex(rand(16));
    await env.DB.batch([env.DB.prepare('UPDATE booth_rooms SET guest_tok = ?, guest_seen = ? WHERE code = ?').bind(g, t, code), env.DB.prepare('DELETE FROM booth_msgs WHERE code = ?').bind(code)]);
    return json({ ok: true, code, token: g, role: 'guest' });
  }
  const tok = String(body.token || url.searchParams.get('token') || ''), role = tok && tok === room.host_tok ? 'host' : tok && tok === room.guest_tok ? 'guest' : '';
  if (!role) return fail(403, 'bad_token');
  const other = role === 'host' ? 'guest' : 'host';
  if (path === '/api/booth/send' && req.method === 'POST') {
    const msg = typeof body.msg === 'string' ? body.msg : JSON.stringify(body.msg || ''); if (!msg || msg.length > BOOTH.maxBody) return fail(400, 'bad_msg');
    await env.DB.prepare('INSERT INTO booth_msgs (code, to_role, body, ts) VALUES (?, ?, ?, ?)').bind(code, other, msg, t).run();
    if (env.ROOMS) { try { await roomStub(env, code).fetch('https://room/poke?role=' + other); } catch (e) { /* the other side still polls */ } }
    return json({ ok: true });
  }
  if (path === '/api/booth/poll' && req.method === 'GET') {
    const after = Math.max(0, parseInt(url.searchParams.get('after'), 10) || 0);
    const rows = (await env.DB.prepare('SELECT id, body FROM booth_msgs WHERE code = ? AND to_role = ? AND id > ? ORDER BY id LIMIT 50').bind(code, role, after).all()).results || [];
    const mine = role === 'host' ? room.host_seen : room.guest_seen, theirs = role === 'host' ? room.guest_seen : room.host_seen;
    if (!mine || t - mine > BOOTH.seenMs / 2) await env.DB.prepare(`UPDATE booth_rooms SET ${role}_seen = ? WHERE code = ?`).bind(t, code).run();   // a write only every ~12 s
    return json({ ok: true, msgs: rows, peer: !!theirs && t - theirs < BOOTH.seenMs * 2, peerJoined: role === 'host' ? !!room.guest_tok : true });
  }
  if (path === '/api/booth/leave' && req.method === 'POST') {
    if (role === 'guest') await env.DB.prepare('UPDATE booth_rooms SET guest_tok = NULL, guest_seen = 0 WHERE code = ?').bind(code).run();
    else await env.DB.batch([env.DB.prepare('DELETE FROM booth_rooms WHERE code = ?').bind(code), env.DB.prepare('DELETE FROM booth_msgs WHERE code = ?').bind(code)]);
    return json({ ok: true });
  }
  return fail(404, 'not_found');
}


/* ---------- 6b-2. Group booth lobby (3 to 4 people): only "who is in the room". Same promise as the long-distance booth: it never reads or writes the login cookie,
   never touches users / records / sessions, and needs no account. Its two tables are created by themselves in their OWN step the first time a group is made, so they can never
   affect sign-in. Names are plain text (cleaned, 16 characters). Every call after joining needs the long random token that only that person was given. ---------- */
const GROUP = { ttlMs: 8 * 3600e3, seenMs: 25e3, max: 4, createPerHour: 12, joinPerHour: 120 };
let groupReady = null;
const ensureGroupSchema = (env) => (groupReady = groupReady || env.DB.batch([
  env.DB.prepare('CREATE TABLE IF NOT EXISTS booth_groups (code TEXT PRIMARY KEY, host_tok TEXT, created INTEGER, started INTEGER DEFAULT 0)'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS booth_group_members (code TEXT NOT NULL, mid INTEGER NOT NULL, tok TEXT, name TEXT, seen INTEGER, PRIMARY KEY (code, mid))'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS booth_group_msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, to_mid INTEGER NOT NULL, from_mid INTEGER NOT NULL, body TEXT, ts INTEGER)'),
  env.DB.prepare('CREATE INDEX IF NOT EXISTS booth_group_msgs_to ON booth_group_msgs (code, to_mid, id)')]).catch((e) => { groupReady = null; throw e; }));
const groupName = (n, d) => { const t = String(n == null ? '' : n).replace(/[\u0000-\u001f\u007f<>"'`\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 16); return t || d; };
async function groupRoute(req, env, url, path) {
  if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
  if (!env.DB) return fail(503, 'not_configured');
  try { await ensureGroupSchema(env); } catch (e) { return fail(503, 'group_unavailable'); }
  const t = now(), act = path.slice('/api/booth/group/'.length);
  if (act === 'create' && req.method === 'POST') {
    let body = {}; try { body = await req.json(); } catch (e) { return fail(400, 'bad_json'); }
    if (await boothLimit(env, 'gc:' + (netOf(req) || '?'), GROUP.createPerHour, 3600e3)) return fail(429, 'too_many');
    if (Math.random() < 0.1) { try { const old = t - GROUP.ttlMs; await env.DB.batch([env.DB.prepare('DELETE FROM booth_group_msgs WHERE code IN (SELECT code FROM booth_groups WHERE created < ?)').bind(old), env.DB.prepare('DELETE FROM booth_group_members WHERE code IN (SELECT code FROM booth_groups WHERE created < ?)').bind(old), env.DB.prepare('DELETE FROM booth_groups WHERE created < ?').bind(old)]); } catch (e) { /* tidy-up only */ } }
    for (let i = 0; i < 6; i++) {
      const code = boothCode(), tok = hex(rand(16));
      try {
        await env.DB.prepare('INSERT INTO booth_groups (code, host_tok, created, started) VALUES (?, ?, ?, 0)').bind(code, tok, t).run();
        await env.DB.prepare('INSERT INTO booth_group_members (code, mid, tok, name, seen) VALUES (?, 0, ?, ?, ?)').bind(code, tok, groupName(body.name, 'Host'), t).run();
        return json({ ok: true, code, token: tok, mid: 0, role: 'host' });
      } catch (e) { /* code already used: try another */ }
    }
    return fail(500, 'no_code');
  }
  let body = {}; if (req.method === 'POST') { try { body = await req.json(); } catch (e) { return fail(400, 'bad_json'); } }
  const code = boothNorm(body.code || url.searchParams.get('code')); if (code.length < 4) return fail(400, 'bad_code');
  const room = await env.DB.prepare('SELECT * FROM booth_groups WHERE code = ?').bind(code).first();
  if (!room || t - room.created > GROUP.ttlMs) return fail(404, 'no_room');
  if (act === 'join' && req.method === 'POST') {
    if (await boothLimit(env, 'gj:' + (netOf(req) || '?'), GROUP.joinPerHour, 3600e3)) return fail(429, 'too_many');
    const name = groupName(body.name, 'Friend'), tok0 = String(body.token || '');
    if (tok0) { const mine = await env.DB.prepare('SELECT mid FROM booth_group_members WHERE code = ? AND tok = ?').bind(code, tok0).first(); if (mine) { await env.DB.prepare('UPDATE booth_group_members SET name = ?, seen = ? WHERE code = ? AND mid = ?').bind(name, t, code, mine.mid).run(); return json({ ok: true, code, token: tok0, mid: mine.mid, role: mine.mid === 0 ? 'host' : 'guest' }); } }
    if (room.started) return fail(409, 'started');
    const tok = hex(rand(16));
    for (let mid = 1; mid < GROUP.max; mid++) {                         // a free seat, or one whose person has not been seen for a while
      const r = await env.DB.prepare('INSERT INTO booth_group_members (code, mid, tok, name, seen) VALUES (?, ?, ?, ?, ?) ON CONFLICT(code, mid) DO UPDATE SET tok = excluded.tok, name = excluded.name, seen = excluded.seen WHERE booth_group_members.seen < ?').bind(code, mid, tok, name, t, t - GROUP.seenMs * 2).run();
      if (r && r.meta && r.meta.changes > 0) return json({ ok: true, code, token: tok, mid, role: 'guest' });
    }
    return fail(409, 'full');
  }
  const tok = String(body.token || url.searchParams.get('token') || ''); if (!tok) return fail(403, 'bad_token');
  const me = await env.DB.prepare('SELECT mid FROM booth_group_members WHERE code = ? AND tok = ?').bind(code, tok).first(); if (!me) return fail(403, 'bad_token');
  if (act === 'poll' && req.method === 'GET') {
    const rows = (await env.DB.prepare('SELECT mid, name, seen FROM booth_group_members WHERE code = ? ORDER BY mid').bind(code).all()).results || [];
    const mine = rows.find((r) => r.mid === me.mid);
    if (!mine || t - (mine.seen || 0) > GROUP.seenMs / 2) await env.DB.prepare('UPDATE booth_group_members SET seen = ? WHERE code = ? AND mid = ?').bind(t, code, me.mid).run();   // a write only every ~12 s
    const members = rows.map((r) => ({ mid: r.mid, name: r.name, on: r.mid === me.mid || t - (r.seen || 0) < GROUP.seenMs * 2 })).filter((m) => m.on);
    return json({ ok: true, you: me.mid, members, started: !!room.started });
  }
  if (act === 'start' && req.method === 'POST') {
    if (me.mid !== 0 || tok !== room.host_tok) return fail(403, 'host_only');
    const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM booth_group_members WHERE code = ? AND mid > 0 AND seen > ?').bind(code, t - GROUP.seenMs * 2).first()) || { n: 0 };
    if (!n.n) return fail(409, 'nobody');
    await env.DB.prepare('UPDATE booth_groups SET started = 1 WHERE code = ?').bind(code).run();
    return json({ ok: true });
  }
  /* signalling between the 3 to 4 people (WebRTC "here is how to reach me" notes only: video, shots and the countdown go straight between the devices). A note is addressed to one seat,
     is at most 24 KB, is kept for a couple of minutes, and only a person holding a valid seat token of THIS room can send or read. Nothing here touches users, sessions or cookies. */
  if (act === 'sig' && req.method === 'POST') {
    if (!room.started) return fail(409, 'not_started');
    const to = Number.isInteger(body.to) ? body.to : -1, msg = typeof body.msg === 'string' ? body.msg : JSON.stringify(body.msg || '');
    if (to < 0 || to >= GROUP.max || to === me.mid) return fail(400, 'bad_to'); if (!msg || msg.length > 24000) return fail(400, 'bad_msg');
    const dest = await env.DB.prepare('SELECT mid FROM booth_group_members WHERE code = ? AND mid = ?').bind(code, to).first(); if (!dest) return fail(404, 'no_seat');
    const pend = (await env.DB.prepare('SELECT COUNT(*) AS n FROM booth_group_msgs WHERE code = ? AND to_mid = ?').bind(code, to).first()) || { n: 0 };
    if (pend.n > 200) return fail(429, 'too_many');
    await env.DB.prepare('INSERT INTO booth_group_msgs (code, to_mid, from_mid, body, ts) VALUES (?, ?, ?, ?, ?)').bind(code, to, me.mid, msg, t).run();
    return json({ ok: true });
  }
  if (act === 'sig' && req.method === 'GET') {
    const after = Math.max(0, parseInt(url.searchParams.get('after'), 10) || 0);
    if (Math.random() < 0.05) { try { await env.DB.prepare('DELETE FROM booth_group_msgs WHERE code = ? AND ts < ?').bind(code, t - 180e3).run(); } catch (e) { /* tidy-up only */ } }
    const rows = (await env.DB.prepare('SELECT id, from_mid, body FROM booth_group_msgs WHERE code = ? AND to_mid = ? AND id > ? ORDER BY id LIMIT 50').bind(code, me.mid, after).all()).results || [];
    const seatRows = (await env.DB.prepare('SELECT mid, seen FROM booth_group_members WHERE code = ? ORDER BY mid').bind(code).all()).results || [], mine = seatRows.find((r) => r.mid === me.mid);
    if (!mine || t - (mine.seen || 0) > GROUP.seenMs / 2) await env.DB.prepare('UPDATE booth_group_members SET seen = ? WHERE code = ? AND mid = ?').bind(t, code, me.mid).run();
    return json({ ok: true, you: me.mid, msgs: rows.map((r) => ({ id: r.id, from: r.from_mid, msg: r.body })), here: seatRows.filter((r) => r.mid === me.mid || t - (r.seen || 0) < GROUP.seenMs * 2).map((r) => r.mid) });
  }
  if (act === 'leave' && req.method === 'POST') {
    if (me.mid === 0) await env.DB.batch([env.DB.prepare('DELETE FROM booth_group_msgs WHERE code = ?').bind(code), env.DB.prepare('DELETE FROM booth_group_members WHERE code = ?').bind(code), env.DB.prepare('DELETE FROM booth_groups WHERE code = ?').bind(code)]);
    else await env.DB.batch([env.DB.prepare('DELETE FROM booth_group_msgs WHERE code = ? AND (to_mid = ? OR from_mid = ?)').bind(code, me.mid, me.mid), env.DB.prepare('DELETE FROM booth_group_members WHERE code = ? AND mid = ?').bind(code, me.mid)]);
    return json({ ok: true });
  }
  return fail(404, 'not_found');
}


/* ---------- 6c. Guest share links (the QR on the final page): kept for 24 hours, independent of the booth screen ----------
   The session's strip / photos / live GIF are uploaded to R2 (share/<token>/...) and indexed in D1 (tables shares + share_files, created by
   themselves the first time they are needed, in their OWN step so they can never affect sign-in). expires_at = created + 24 h.
   Past that time the viewer shows "expired" and a tidy-up deletes the R2 files. This never reads or writes the login cookie, never touches
   users / records (the saved Photo Archive) and never needs an account: the secret write key below is what protects an upload. ---------- */
const SHARE = { ttlMs: 86400e3, perHour: 300, maxFile: 40 * 1024 * 1024, maxTotal: 150 * 1024 * 1024, maxFiles: 60, tombMs: 30 * 86400e3,
  kinds: new Set(['preview', 'strip-web', 'strip', 'photo', 'live']), types: new Set(['image/jpeg', 'image/png', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime']) };
let shareReady = null;
const ensureShareSchema = (env) => (shareReady = shareReady || env.DB.batch([
  env.DB.prepare('CREATE TABLE IF NOT EXISTS shares (token TEXT PRIMARY KEY, wkey TEXT, event TEXT, meta TEXT, created INTEGER, expires_at INTEGER, done INTEGER DEFAULT 0, bytes INTEGER DEFAULT 0, purged INTEGER DEFAULT 0)'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS share_files (token TEXT NOT NULL, kind TEXT NOT NULL, idx INTEGER NOT NULL, name TEXT, type TEXT, size INTEGER, seq INTEGER, PRIMARY KEY (token, kind, idx))'),
  env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_shares_exp ON shares (expires_at)')]).catch((e) => { shareReady = null; throw e; }));
const shareObj = (t, kind, i) => `share/${t}/${kind}.${i}`;
async function shareSweep(env) {                       // deletes ONLY expired guest-share files; the row stays (as a tiny "expired" marker) for 30 days, then goes too
  const t = now();
  try {
    const rows = (await env.DB.prepare('SELECT token FROM shares WHERE expires_at < ? AND purged = 0 LIMIT 20').bind(t).all()).results || [];
    for (const r of rows) {
      const fs = (await env.DB.prepare('SELECT kind, idx FROM share_files WHERE token = ?').bind(r.token).all()).results || [];
      if (fs.length) await env.FILES.delete(fs.map((f) => shareObj(r.token, f.kind, f.idx)));
      await env.DB.batch([env.DB.prepare('DELETE FROM share_files WHERE token = ?').bind(r.token), env.DB.prepare("UPDATE shares SET purged = 1, meta = '', bytes = 0 WHERE token = ?").bind(r.token)]);
    }
    await env.DB.prepare('DELETE FROM shares WHERE expires_at < ?').bind(t - SHARE.tombMs).run();
  } catch (e) { log('share_sweep_failed', { message: String(e && e.message) }); }
}
const shareMeta = (b) => {                              // only plain numbers / flags are kept from what the booth sends
  const m = b && typeof b.meta === 'object' && b.meta ? b.meta : {}, pars = Array.isArray(m.pars) ? m.pars.slice(0, 40).map((v) => Math.round((Number(v) || 1.3) * 1e4) / 1e4) : [];
  return { photos: Math.max(0, Math.min(40, parseInt(m.photos, 10) || 0)), live: !!m.live, ar: Math.round((Number(m.ar) || 0) * 1e4) / 1e4, pars, files: Math.max(0, Math.min(SHARE.maxFiles, parseInt(m.files, 10) || 0)) };
};
async function shareRoute(req, env, url, path) {
  try {
    await ensureShareSchema(env);
    const t = now();
    if (path === '/api/share/create' && req.method === 'POST') {
      if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
      if (await boothLimit(env, 'sc:' + (netOf(req) || '?'), SHARE.perHour, 3600e3)) return fail(429, 'too_many');
      let body = {}; try { body = await req.json(); } catch (e) { return fail(400, 'bad_json'); }
      if (Math.random() < 0.1) await shareSweep(env);
      const ca = Number(body && body.capturedAt) || 0;                                                         // v570: the 24 h window starts when the photo was CAPTURED (never later than now, never more than 24 h ago)
      if (ca && ca <= t - SHARE.ttlMs) return fail(410, 'expired');
      const id = hex(rand(16)), key = hex(rand(16)), exp = (ca && ca <= t ? ca : t) + SHARE.ttlMs, ev = String((body && body.event) || '').slice(0, 80);
      await env.DB.prepare('INSERT INTO shares (token, wkey, event, meta, created, expires_at, done, bytes, purged) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0)').bind(id, key, ev, JSON.stringify(shareMeta(body)), t, exp).run();
      return json({ ok: true, token: 'den-v' + id, key, expires_at: exp, ttl: Math.round(SHARE.ttlMs / 1000) });
    }
    const m = /^\/api\/share\/den-v([0-9a-f]{32})(?:\/(done)|\/f\/([a-z-]{1,12})\/(\d{1,2}))?$/.exec(path); if (!m) return fail(404, 'not_found');
    const id = m[1], row = await env.DB.prepare('SELECT * FROM shares WHERE token = ?').bind(id).first();
    if (!row) return fail(404, 'no_share');
    const gone = t >= row.expires_at || !!row.purged;
    if (gone) { if (Math.random() < 0.05) await shareSweep(env); return fail(410, 'expired'); }                 // the clean "Link expired after 24 hours" case
    const keyOk = String(req.headers.get('X-Share-Key') || '') === row.wkey;
    if (m[3] === undefined && m[2] === undefined) {                                                             // GET /api/share/<token>: what is ready so far
      if (req.method !== 'GET') return fail(405, 'method');
      const files = ((await env.DB.prepare('SELECT kind, idx, name, type, size FROM share_files WHERE token = ? ORDER BY seq').bind(id).all()).results || []).map((f) => ({ kind: f.kind, i: f.idx, name: f.name, type: f.type, size: f.size }));
      let meta = {}; try { meta = JSON.parse(row.meta || '{}'); } catch (e) { /* empty */ }
      return json({ ok: true, event: row.event || '', meta, files, done: !!row.done, expires_at: row.expires_at, now: t });
    }
    if (m[2] === 'done') {
      if (req.method !== 'POST') return fail(405, 'method'); if (!sameSiteOk(req, url)) return fail(403, 'forbidden'); if (!keyOk) return fail(403, 'bad_key');
      await env.DB.prepare('UPDATE shares SET done = 1 WHERE token = ?').bind(id).run(); return json({ ok: true });
    }
    const kind = m[3], idx = parseInt(m[4], 10);
    if (!SHARE.kinds.has(kind) || idx > 39) return fail(400, 'bad_file');
    if (req.method === 'GET') {                                                                                  // a guest downloading one of the files
      const o = await env.FILES.get(shareObj(id, kind, idx)); if (!o) return fail(404, 'not_found');
      const f = await env.DB.prepare('SELECT name, type FROM share_files WHERE token = ? AND kind = ? AND idx = ?').bind(id, kind, idx).first();
      return new Response(o.body, { headers: { 'Content-Type': (f && f.type) || 'application/octet-stream', 'Cache-Control': 'private, max-age=600', 'Content-Disposition': `inline; filename="${(f && f.name) || kind}"`, 'X-Content-Type-Options': 'nosniff' } });
    }
    if (req.method !== 'PUT') return fail(405, 'method'); if (!sameSiteOk(req, url)) return fail(403, 'forbidden'); if (!keyOk) return fail(403, 'bad_key');
    const type = String(req.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase(); if (!SHARE.types.has(type)) return fail(415, 'bad_type');
    if (Number(req.headers.get('Content-Length') || 0) > SHARE.maxFile) return fail(413, 'too_big');
    const buf = await req.arrayBuffer(); if (!buf.byteLength) return fail(400, 'empty'); if (buf.byteLength > SHARE.maxFile) return fail(413, 'too_big');
    const cur = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS n, COUNT(*) AS c FROM share_files WHERE token = ? AND NOT (kind = ? AND idx = ?)').bind(id, kind, idx).first();
    if ((cur.n || 0) + buf.byteLength > SHARE.maxTotal || (cur.c || 0) >= SHARE.maxFiles) return fail(413, 'too_big');
    let name = String(req.headers.get('X-Share-Name') || ''); if (!/^[A-Za-z0-9._-]{1,60}$/.test(name)) name = `${kind}-${idx}`;
    await env.FILES.put(shareObj(id, kind, idx), buf, { httpMetadata: { contentType: type } });
    await env.DB.batch([
      env.DB.prepare('INSERT INTO share_files (token, kind, idx, name, type, size, seq) VALUES (?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM share_files WHERE token = ?)) ON CONFLICT(token, kind, idx) DO UPDATE SET name = excluded.name, type = excluded.type, size = excluded.size').bind(id, kind, idx, name, type, buf.byteLength, id),
      env.DB.prepare('UPDATE shares SET bytes = (SELECT COALESCE(SUM(size), 0) FROM share_files WHERE token = ?) WHERE token = ?').bind(id, id)]);
    return json({ ok: true });
  } catch (e) { shareReady = null; log('share_error', { path, message: String(e && e.message) }); return fail(500, 'server_error'); }
}

/* ---------- 6d. Owner access (Part 1) ----------
   The owner is ONE verified person: densprem02@gmail.com signed in through Google (the account must have a Google identity AND a verified email).
   Everything under /api/owner/ answers 404 to anybody else, so the panel is invisible to every other user and to signed-out visitors.
   - /api/owner/me      { owner: true, signing: true|false }
   - /api/owner/visits  names, emails and visit times of signed-in people. NEVER photos, archives or any stored file.
   - /api/owner/sign    makes a Den+ key, a password reset code or an account recovery link with the SAME formats and the SAME private key your key maker uses.
                        The private key lives only in the Cloudflare secret DEN_SIGN_JWK (never in the website or the browser).
   Nothing here reads or writes a login cookie, a token, a session or the users table, so every existing login keeps working. ---------- */
const OWNER_EMAIL = 'densprem02@gmail.com';
const DEN_PUB = 'BDG-UjAPDeCTpPia6ZX6jsXpA032zmQSgG6ntOn8gQ3KSwGze25l-88qQq5-L9LDX5-iLGPe4ZXuYluKrNu2Xbg';   // same public key the website checks codes with
async function ownerOk(env, user) {
  try {
    if (!user || String(user.email || '').trim().toLowerCase() !== OWNER_EMAIL) return false;
    const r = await env.DB.prepare('SELECT email_verified, auth_provider FROM users WHERE id = ?').bind(user.id).first();
    if (!r || Number(r.email_verified) !== 1) return false;
    const g = await env.DB.prepare("SELECT 1 AS x FROM identities WHERE user_id = ? AND provider = 'google'").bind(user.id).first();
    // a Google identity row, OR the account was marked google/hybrid + verified by the Google sign-in code itself (the only code that sets it; the owner address cannot be registered with a password)
    return !!g || r.auth_provider === 'google' || r.auth_provider === 'hybrid';
  } catch (e) { return false; }
}
let visitsReady = null;
const ensureVisits = (env) => (visitsReady = visitsReady || (async () => {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS den_visits (email TEXT PRIMARY KEY, name TEXT, first_ts INTEGER, last_ts INTEGER, n INTEGER)').run();
  for (const c of ['city TEXT', 'region TEXT', 'country TEXT', 'lat REAL', 'lon REAL', 'shoot_n INTEGER', 'shoot_ts INTEGER', 'print_n INTEGER', 'print_ts INTEGER']) { try { await env.DB.prepare('ALTER TABLE den_visits ADD COLUMN ' + c).run(); } catch (e) { /* column already there */ } }   // approximate place from Cloudflare's own request data
})().catch((e) => { visitsReady = null; throw e; }));
const cfText = (v, n) => String(v == null ? '' : v).normalize('NFKC').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
function cfPlace(req) {                                              // approximate only: city / region / country, and a position rounded to ~11 km. No browser GPS.
  const cf = (req && req.cf) || {}, lat = Number(cf.latitude), lon = Number(cf.longitude), ok = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && cf.latitude !== '' && cf.longitude !== '';
  return { city: cfText(cf.city, 60) || null, region: cfText(cf.region, 60) || null, country: /^[A-Za-z]{2}$/.test(cf.country || '') ? String(cf.country).toUpperCase() : null, lat: ok ? Math.round(lat * 10) / 10 : null, lon: ok ? Math.round(lon * 10) / 10 : null };
}
async function noteVisit(env, user, req) {                               // best effort, at most one write per person per 10 minutes, never blocks or changes a login
  try {
    const email = String(user.email || '').trim().toLowerCase(); if (!email || /@social\.den\.local$/.test(email)) return;
    await ensureVisits(env); const t = now();
    const pl = cfPlace(req);
    await env.DB.prepare('INSERT INTO den_visits (email, name, first_ts, last_ts, n, city, region, country, lat, lon) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET name = excluded.name, n = den_visits.n + (CASE WHEN den_visits.last_ts < excluded.last_ts - 600000 THEN 1 ELSE 0 END), last_ts = (CASE WHEN den_visits.last_ts < excluded.last_ts - 600000 THEN excluded.last_ts ELSE den_visits.last_ts END), city = COALESCE(excluded.city, den_visits.city), region = COALESCE(excluded.region, den_visits.region), country = COALESCE(excluded.country, den_visits.country), lat = COALESCE(excluded.lat, den_visits.lat), lon = COALESCE(excluded.lon, den_visits.lon) WHERE den_visits.last_ts < excluded.last_ts - 600000 OR (den_visits.country IS NULL AND excluded.country IS NOT NULL)')
      .bind(email, String(user.name || '').slice(0, 60), t, t, pl.city, pl.region, pl.country, pl.lat, pl.lon).run();
  } catch (e) { /* never affects the request */ }
}
/* Guest visits (people who are NOT signed in): a separate table, so den_visits and every login stay exactly as they were.
   Stored: a one-way fingerprint of network address + browser (the address itself is never saved), a short device summary, Cloudflare's approximate place, times.
   Best effort, at most one write per device per 10 minutes, bots skipped, rows older than 90 days dropped. Reads no cookie and writes none. */
let guestReady = null;
const ensureGuests = (env) => (guestReady = guestReady || (async () => {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS den_guest_visits (gid TEXT PRIMARY KEY, device TEXT, first_ts INTEGER, last_ts INTEGER, n INTEGER, city TEXT, region TEXT, country TEXT, lat REAL, lon REAL)').run();
  for (const c of ['shoot_n INTEGER', 'shoot_ts INTEGER', 'print_n INTEGER', 'print_ts INTEGER']) { try { await env.DB.prepare('ALTER TABLE den_guest_visits ADD COLUMN ' + c).run(); } catch (e) { /* column already there */ } }
})().catch((e) => { guestReady = null; throw e; }));
function deviceOf(ua) {
  ua = String(ua || ''); let os = 'Unknown device', br = '';
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && /Mobile/i.test(ua))) os = 'iPad';
  else if (/iPhone|iPod/i.test(ua)) os = 'iPhone';
  else if (/Android/i.test(ua)) os = /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  else if (/Windows/i.test(ua)) os = 'Windows PC';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'Mac';
  else if (/CrOS/i.test(ua)) os = 'Chromebook';
  else if (/Linux/i.test(ua)) os = 'Linux PC';
  if (/EdgA?\/|Edg\//.test(ua)) br = 'Edge'; else if (/OPR\/|Opera/.test(ua)) br = 'Opera'; else if (/SamsungBrowser/.test(ua)) br = 'Samsung Internet'; else if (/FxiOS|Firefox/.test(ua)) br = 'Firefox'; else if (/CriOS|Chrome/.test(ua)) br = 'Chrome'; else if (/Safari/.test(ua)) br = 'Safari';
  if (/; wv\)|DenCollective|\bwv\b/i.test(ua)) br = 'App';
  return cfText(br ? os + ' · ' + br : os, 60);
}
async function noteGuestVisit(env, req) {
  try {
    const ua = req.headers.get('User-Agent') || ''; if (!ua || /bot|crawl|spider|slurp|curl|wget|python|headless|lighthouse|monitor|preview|facebookexternalhit/i.test(ua)) return;
    await ensureGuests(env); const t = now(), ip = req.headers.get('CF-Connecting-IP') || '';
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('den-guest|' + ip + '|' + ua.slice(0, 200)))); let gid = ''; for (let i = 0; i < 10; i++) gid += h[i].toString(16).padStart(2, '0');
    const pl = cfPlace(req), dev = deviceOf(ua);
    await env.DB.prepare('INSERT INTO den_guest_visits (gid, device, first_ts, last_ts, n, city, region, country, lat, lon) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?) ON CONFLICT(gid) DO UPDATE SET device = excluded.device, n = den_guest_visits.n + 1, last_ts = excluded.last_ts, city = COALESCE(excluded.city, den_guest_visits.city), region = COALESCE(excluded.region, den_guest_visits.region), country = COALESCE(excluded.country, den_guest_visits.country), lat = COALESCE(excluded.lat, den_guest_visits.lat), lon = COALESCE(excluded.lon, den_guest_visits.lon) WHERE den_guest_visits.last_ts < excluded.last_ts - 600000')
      .bind(gid, dev, t, t, pl.city, pl.region, pl.country, pl.lat, pl.lon).run();
    if (h[10] < 3) await env.DB.prepare('DELETE FROM den_guest_visits WHERE last_ts < ?').bind(t - 90 * 86400000).run();
  } catch (e) { /* never affects the request */ }
}
async function signingKey(env) {
  const raw = clean(env.DEN_SIGN_JWK); if (!raw) return null;
  const alg = { name: 'ECDSA', namedCurve: 'P-256' };
  try {
    if (raw.startsWith('{')) return await crypto.subtle.importKey('jwk', JSON.parse(raw), alg, false, ['sign']);
    return await crypto.subtle.importKey('pkcs8', b64uDec(raw.replace(/\s+/g, '')), alg, false, ['sign']);
  } catch (e) { return null; }
}
async function signPayload(env, text) {                            // returns [payloadB64u, signatureB64u] or null; proves the key matches the website's public key
  const key = await signingKey(env); if (!key) return null;
  const bytes = enc.encode(text), sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, bytes));
  const pub = await crypto.subtle.importKey('raw', b64uDec(DEN_PUB), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, bytes))) return 'mismatch';
  return [b64uEnc(bytes), b64uEnc(sig)];
}
/* "Did they actually use it?" for the owner's Who visited. The booth machine reports two things only: a finished shoot (all photos taken) and a tap on Print on the final page.
   Just two counters + the last time, on the person's existing visit row (signed in) or the guest row (not signed in). No photo, no file, no text from the person. Never touches a login, cookie, token or session. */
async function denUse(req, env, url, user) {
  if (req.method !== 'POST') return fail(405, 'method'); if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
  let b = null; try { b = JSON.parse((await req.text()).slice(0, 200)); } catch (e) { b = null; }
  const k = b && b.k === 'print' ? 'print' : b && b.k === 'shoot' ? 'shoot' : ''; if (!k) return fail(400, 'bad_request');
  const c1 = k + '_n', c2 = k + '_ts', t = now();
  try {
    if (user) {
      const email = String(user.email || '').trim().toLowerCase(); if (!email || /@social\.den\.local$/.test(email)) return json({ ok: true });
      await ensureVisits(env);
      const q = () => env.DB.prepare('UPDATE den_visits SET ' + c1 + ' = COALESCE(' + c1 + ', 0) + 1, ' + c2 + ' = ? WHERE email = ?').bind(t, email).run();
      const r = await q(); if (!(r && r.meta && r.meta.changes > 0)) { await noteVisit(env, user, req); await q(); }
    } else {
      const ua = req.headers.get('User-Agent') || ''; if (!ua || /bot|crawl|spider|slurp|curl|wget|python|headless|lighthouse|monitor|preview|facebookexternalhit/i.test(ua)) return json({ ok: true });
      await ensureGuests(env); const ip = req.headers.get('CF-Connecting-IP') || '';
      const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('den-guest|' + ip + '|' + ua.slice(0, 200)))); let gid = ''; for (let i = 0; i < 10; i++) gid += h[i].toString(16).padStart(2, '0');
      const q = () => env.DB.prepare('UPDATE den_guest_visits SET ' + c1 + ' = COALESCE(' + c1 + ', 0) + 1, ' + c2 + ' = ? WHERE gid = ?').bind(t, gid).run();
      const r = await q(); if (!(r && r.meta && r.meta.changes > 0)) { await noteGuestVisit(env, req); await q(); }
    }
  } catch (e) { /* best effort: never affects the booth */ }
  return json({ ok: true });
}
/* Owner "last photo" check (Who visited). Keeps ONE small JPEG per visitor (the newest strip), overwritten by the next shoot and deleted after 7 days.
   Stored in the existing R2 bucket under last/ (never under u/, so "Delete my cloud data" and every login are untouched) + one row in den_last_photo.
   Only the verified owner can read it. Never touches a cookie, token or session. */
const LAST_DAYS = 7;
let lastReady = null;
const ensureLast = (env) => (lastReady = lastReady || env.DB.prepare('CREATE TABLE IF NOT EXISTS den_last_photo (id TEXT PRIMARY KEY, tpl TEXT, tpl_label TEXT, ts INTEGER, k TEXT)').run().catch((e) => { lastReady = null; throw e; }));
async function lastId(req, user) {
  if (user) { const email = String(user.email || '').trim().toLowerCase(); if (!email || /@social\.den\.local$/.test(email)) return ''; return 'e:' + email; }
  const ua = req.headers.get('User-Agent') || ''; if (!ua || /bot|crawl|spider|slurp|curl|wget|python|headless|lighthouse|monitor|preview|facebookexternalhit/i.test(ua)) return '';
  const ip = req.headers.get('CF-Connecting-IP') || '';
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('den-guest|' + ip + '|' + ua.slice(0, 200)))); let gid = ''; for (let i = 0; i < 10; i++) gid += h[i].toString(16).padStart(2, '0');
  return 'g:' + gid;
}
const lastKey = async (id) => { const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('den-last|' + id))); let s = ''; for (let i = 0; i < 16; i++) s += h[i].toString(16).padStart(2, '0'); return 'last/' + s + '.jpg'; };
async function denLast(req, env, url, user) {
  if (req.method !== 'POST') return fail(405, 'method'); if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
  try {
    const t = await req.text(); if (t.length > 900000) return fail(413, 'too_large');
    let b; try { b = JSON.parse(t); } catch (e) { return fail(400, 'bad_request'); }
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(String(b && b.img || '')); if (!m) return fail(400, 'bad_request');
    const id = await lastId(req, user); if (!id) return json({ ok: true });
    const bin = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)); if (bin.length < 200 || bin.length > 600000 || bin[0] !== 0xff || bin[1] !== 0xd8) return fail(400, 'bad_request');
    await ensureLast(env); const key = await lastKey(id), ts = now();
    await env.FILES.put(key, bin, { httpMetadata: { contentType: 'image/jpeg' } });
    await env.DB.prepare('INSERT INTO den_last_photo (id, tpl, tpl_label, ts, k) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET tpl = excluded.tpl, tpl_label = excluded.tpl_label, ts = excluded.ts, k = excluded.k')
      .bind(id, cfText(b.tpl, 40), cfText(b.label, 80), ts, key).run();
    const h = crypto.getRandomValues(new Uint8Array(1))[0];
    if (h < 26) {                                                    // housekeeping now and then: drop photos older than 7 days
      const old = await env.DB.prepare('SELECT id, k FROM den_last_photo WHERE ts < ? LIMIT 50').bind(ts - LAST_DAYS * 86400000).all();
      for (const r of (old.results || [])) { try { await env.FILES.delete(r.k); } catch (e) { /* ignore */ } await env.DB.prepare('DELETE FROM den_last_photo WHERE id = ?').bind(r.id).run(); }
    }
  } catch (e) { /* best effort: never affects the booth */ }
  return json({ ok: true });
}
async function ownerRoute(req, env, url, path, user) {
  if (!(await ownerOk(env, user))) return fail(404, 'not_found');   // identical answer for everyone who is not the owner
  if (req.method !== 'GET' && !sameSiteOk(req, url)) return fail(403, 'forbidden');
  if (path === '/api/owner/me' && req.method === 'GET') return json({ ok: true, owner: true, signing: !!(await signingKey(env)) });
  if (path === '/api/owner/visits' && req.method === 'GET') {
    try { await ensureVisits(env); await ensureAvatars(env); const r = await env.DB.prepare('SELECT v.email, v.name, v.first_ts, v.last_ts, v.n, v.shoot_n, v.shoot_ts, v.print_n, v.print_ts, v.city, v.region, v.country, v.lat, v.lon, a.v AS av, (SELECT u.picture FROM users u WHERE LOWER(u.email) = v.email LIMIT 1) AS pic FROM den_visits v LEFT JOIN den_avatars a ON a.email = v.email ORDER BY v.last_ts DESC LIMIT 300').all(); return json({ ok: true, visits: (r.results || []).map((v) => ({ shootN: v.shoot_n || 0, shootTs: v.shoot_ts || 0, printN: v.print_n || 0, printTs: v.print_ts || 0, email: v.email, name: v.name || '', first: v.first_ts, last: v.last_ts, n: v.n, city: v.city || '', region: v.region || '', country: v.country || '', lat: v.lat == null ? null : v.lat, lon: v.lon == null ? null : v.lon, av: v.av || 0, pic: /^https:\/\//.test(v.pic || '') ? String(v.pic).slice(0, 400) : '' })) }); }
    catch (e) { return fail(500, 'visits_failed'); }
  }
  if (path === '/api/owner/last-photo' && req.method === 'GET') {            // owner only: the newest photo of one visitor + template + time
    try {
      const em = String(url.searchParams.get('email') || '').trim().toLowerCase(), gd = String(url.searchParams.get('gid') || '').replace(/[^0-9a-f]/g, '');
      const id = em ? 'e:' + em : gd ? 'g:' + gd : ''; if (!id) return json({ ok: true, photo: null });
      await ensureLast(env); const r = await env.DB.prepare('SELECT tpl, tpl_label, ts, k FROM den_last_photo WHERE id = ?').bind(id).first();
      if (!r || r.ts < now() - LAST_DAYS * 86400000) return json({ ok: true, photo: null });
      const o = await env.FILES.get(r.k); if (!o) return json({ ok: true, photo: null });
      const buf = new Uint8Array(await o.arrayBuffer()); let s = ''; for (let i = 0; i < buf.length; i += 8192) s += String.fromCharCode.apply(null, buf.subarray(i, i + 8192));
      return json({ ok: true, photo: 'data:image/jpeg;base64,' + btoa(s), template: r.tpl_label || r.tpl || '', tplId: r.tpl || '', ts: r.ts });
    } catch (e) { return fail(500, 'last_failed'); }
  }
  if (path === '/api/owner/guests' && req.method === 'GET') {                  // not-signed-in visitors: device + approximate place + times. Never a photo, a name or an address.
    try { await ensureGuests(env); const r = await env.DB.prepare('SELECT gid, device, first_ts, last_ts, n, shoot_n, shoot_ts, print_n, print_ts, city, region, country, lat, lon FROM den_guest_visits ORDER BY last_ts DESC LIMIT 300').all();
      return json({ ok: true, guests: (r.results || []).map((g) => ({ gid: g.gid, shootN: g.shoot_n || 0, shootTs: g.shoot_ts || 0, printN: g.print_n || 0, printTs: g.print_ts || 0, device: g.device || '', first: g.first_ts, last: g.last_ts, n: g.n, city: g.city || '', region: g.region || '', country: g.country || '', lat: g.lat == null ? null : g.lat, lon: g.lon == null ? null : g.lon })) }); }
    catch (e) { return fail(500, 'visits_failed'); }
  }
  if (path === '/api/owner/sign' && req.method === 'POST') {
    const t = await req.text(); if (t.length > 1800000) return fail(413, 'too_large');
    let b; try { b = JSON.parse(t); } catch (e) { return fail(400, 'bad_request'); } if (!b || typeof b !== 'object') return fail(400, 'bad_request');
    const email = String(b.email || '').normalize('NFKC').trim().toLowerCase(), kind = String(b.kind || '');
    if (!EMAIL_RE.test(email) || email.length > 254 || /[|\s]/.test(email)) return fail(400, 'bad_email');
    if (!(await signingKey(env))) return fail(503, 'signing_not_set');
    let out;
    if (kind === 'plus') {                                                     // DENPLUS.<v1|email|YYYY-MM-DD|days>.<sig>
      const days = Math.max(1, Math.min(365, Math.round(Number(b.days)) || 31)), d = new Date().toISOString().slice(0, 10);
      const sg = await signPayload(env, ['v1', email, d, days].join('|')); if (sg === 'mismatch') return fail(500, 'wrong_key'); out = { code: 'DENPLUS.' + sg[0] + '.' + sg[1], days };
    } else if (kind === 'reset') {                                             // DENRESET.<r1|email|issuedMs|hours|nonce>.<sig>
      const hours = Math.max(1, Math.min(168, Math.round(Number(b.hours)) || 48));
      const sg = await signPayload(env, ['r1', email, now(), hours, hex(rand(8))].join('|')); if (sg === 'mismatch') return fail(500, 'wrong_key'); out = { code: 'DENRESET.' + sg[0] + '.' + sg[1], hours };
    } else if (kind === 'recovery') {                                          // DENBACKUP.<b1|email|issuedMs|hours|nonce|gz|sha256>.<sig>.<gzipped account bundle>  (account recovery link, no file needed)
      const hours = Math.max(1, Math.min(168, Math.round(Number(b.hours)) || 72)), days = Math.max(0, Math.min(365, Math.round(Number(b.days)) || 0)), rc = b.rec || {};
      const nm = String(rc.name || '').trim().slice(0, 40);                      // the password is hashed in the browser (PBKDF2 120000, the app's own rule); only the salt + hash arrive here
      if (!nm || !/^[A-Za-z0-9+/]{22,24}={0,2}$/.test(String(rc.salt || '')) || !/^[A-Za-z0-9+/]{42,44}={0,2}$/.test(String(rc.hash || ''))) return fail(400, 'bad_login');
      const bundle = { den: 'account', v: 2, email, rec: { name: nm, salt: rc.salt, hash: rc.hash, created: now() }, data: { layouts: [], templates: [], photos: [] } };
      if (days > 0) { const kg = await signPayload(env, ['v1', email, new Date().toISOString().slice(0, 10), days].join('|')); if (kg === 'mismatch') return fail(500, 'wrong_key'); bundle.key = 'DENPLUS.' + kg[0] + '.' + kg[1]; }
      const gz = new Uint8Array(await new Response(new Blob([enc.encode(JSON.stringify(bundle))]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
      const sha = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', gz))), issued = now();
      const sg = await signPayload(env, ['b1', email, issued, hours, b64uEnc(rand(9)), 'gz', sha].join('|')); if (sg === 'mismatch') return fail(500, 'wrong_key');
      const code = 'DENBACKUP.' + sg[0] + '.' + sg[1] + '.' + b64uEnc(gz); out = { code, link: url.origin + '/#restore=' + code, hours, days, exp: issued + hours * 36e5 };
    } else return fail(400, 'bad_kind');
    log('owner_sign', { kind }); return json({ ok: true, ...out });
  }
  if (path === '/api/owner/avatar' && req.method === 'GET') {                 // a visitor's picture, for the owner's map and list only
    try {
      await ensureAvatars(env); const e = String(url.searchParams.get('e') || '').trim().toLowerCase().slice(0, 200); if (!e) return fail(404, 'not_found');
      const r = await env.DB.prepare('SELECT uid, ctype FROM den_avatars WHERE email = ?').bind(e).first(); if (!r) return fail(404, 'not_found');
      const o = await env.FILES.get('avatars/' + r.uid); if (!o) return fail(404, 'not_found');
      return new Response(o.body, { headers: { 'Content-Type': r.ctype || 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' } });
    } catch (e) { return fail(500, 'avatar_failed'); }
  }
  if (path === '/api/owner/subs' || path.startsWith('/api/owner/subs/')) return subsOwner(req, env, url, path);
  if (path === '/api/owner/frames' || path.startsWith('/api/owner/frames/')) return framesOwner(req, env, url, path);   // community frames review list (owner only)
  if (path.startsWith('/api/owner/featured')) return featuredOwner(req, env, url, path);
  if (path === '/api/owner/oh-song' || path.startsWith('/api/owner/oh-song/')) return ohSongOwner(req, env, url, path);   // Other Half lyrics + audio manager (owner only)
  if (path === '/api/owner/strip-msgs' || path.startsWith('/api/owner/strip-msgs/')) return stripOwner(req, env, url, path);
  return fail(404, 'not_found');
}

/* ---------- 6k. Other Half song: lyrics + audio + per-lyric timers (Part 144) ----------
   Everybody can READ the track (GET /api/oh-song, GET /api/oh-song/audio): the first person and the other half load the SAME audio file, the SAME lines and the SAME computed timers.
   Only the verified owner (ownerOk) can change it, through /api/owner/oh-song...: 404 for everybody else.
   The audio file lives in R2 (ohsong/audio). The lyrics, the track length and the computed timers live in ONE row of the D1 table oh_track (created by itself the first time it is needed).
   Nothing here touches a cookie, a token, a session, the users table or anybody's Photo Archive. ---------- */
const OHS_BYTES = 14 * 1024 * 1024, OHS_COUNT = 3000, OHS_HOLD = 900, OHS_MIN_WIN = 5400, OHS_MAX_WIN = 20000, OHS_SHOT_MIN = 3, OHS_SHOT_MAX = 4, OHS_AFTER_MAX = 12;
let ohsReady = null;
const ensureOhs = (env) => (ohsReady = ohsReady || (async () => {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS oh_track (id INTEGER PRIMARY KEY, audio_name TEXT, audio_type TEXT, audio_size INTEGER, audio_v INTEGER, duration_ms INTEGER, lyrics_json TEXT, timers_json TEXT, updated INTEGER)').run();
})().catch((e) => { ohsReady = null; throw e; }));
function ohsSniff(u) {
  if (u.length > 12 && ((u[0] === 0x49 && u[1] === 0x44 && u[2] === 0x33) || (u[0] === 0xFF && (u[1] & 0xE0) === 0xE0))) return 'audio/mpeg';
  if (u.length > 12 && u[4] === 0x66 && u[5] === 0x74 && u[6] === 0x79 && u[7] === 0x70) return 'audio/mp4';
  if (u.length > 12 && u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46 && u[8] === 0x57 && u[9] === 0x41 && u[10] === 0x56 && u[11] === 0x45) return 'audio/wav';
  if (u.length > 12 && u[0] === 0x4F && u[1] === 0x67 && u[2] === 0x67 && u[3] === 0x53) return 'audio/ogg';
  return '';
}
/* The automatic timer: the track length is shared between ALL the lines (pose lines first, then the lines that carry on while the link is sent), a longer line gets a little more time.
   A pose line's window = pose time + 3-2-1 + hold, kept between 5.4 s and 20 s so a photo is never rushed or dragged. The same function is in the Owner Panel preview. */
function ohsTimers(shots, after, durMs) {
  const wt = (s) => 1 + 0.6 * Math.max(1, String(s).trim().split(/\s+/).length), D = Math.max(1000, Math.round(Number(durMs) || 0));
  const W = shots.concat(after).reduce((a, s) => a + wt(s), 0) || 1, r100 = (v) => Math.round(v / 100) * 100;
  const sh = shots.map((s) => { const win = Math.min(OHS_MAX_WIN, Math.max(OHS_MIN_WIN, r100(D * wt(s) / W))); return { winMs: win, poseMs: win - OHS_COUNT - OHS_HOLD, countMs: OHS_COUNT, holdMs: OHS_HOLD }; });
  const af = after.map((s) => ({ ms: Math.min(12000, Math.max(2500, r100(D * wt(s) / W))) }));
  const total = sh.reduce((a, x) => a + x.winMs, 0) + af.reduce((a, x) => a + x.ms, 0);
  return { shots: sh, after: af, trackMs: D, totalMs: total, loops: total > D };
}
const ohsRow = async (env) => { await ensureOhs(env); return await env.DB.prepare('SELECT audio_name, audio_type, audio_size, audio_v, duration_ms, lyrics_json, timers_json, updated FROM oh_track WHERE id = 1').first(); };
function ohsShape(r) {
  let lyr = { shots: [], after: [] }, tim = null;
  if (r) { try { const l = JSON.parse(r.lyrics_json || '{}'); lyr = { shots: Array.isArray(l.shots) ? l.shots : [], after: Array.isArray(l.after) ? l.after : [] }; } catch (e) { /* empty */ } try { tim = r.timers_json ? JSON.parse(r.timers_json) : null; } catch (e) { tim = null; } }
  const hasAudio = !!(r && r.audio_v), ok = hasAudio && lyr.shots.length >= OHS_SHOT_MIN && !!tim;
  return { ok: true, configured: ok, audio: hasAudio ? { url: '/api/oh-song/audio?v=' + r.audio_v, name: r.audio_name || 'Song', type: r.audio_type || 'audio/mpeg', size: r.audio_size || 0, durationMs: r.duration_ms || 0, v: r.audio_v } : null, shots: lyr.shots, after: lyr.after, timers: tim, updated: r ? r.updated || 0 : 0 };
}
async function ohSongPublic(req, env, url, path) {                  // read-only, no login, no cookies
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, 'method');
  try {
    const r = await ohsRow(env);
    if (path === '/api/oh-song') { const t = ohsShape(r); return json({ ok: true, configured: t.configured, audio: t.configured ? t.audio : null, shots: t.configured ? t.shots : [], after: t.configured ? t.after : [], timers: t.configured ? t.timers : null, updated: t.updated }); }
    if (path !== '/api/oh-song/audio' || !r || !r.audio_v) return fail(404, 'not_found');
    const hdr = req.headers.get('Range'), o = await env.FILES.get('ohsong/audio', hdr ? { range: req.headers } : undefined); if (!o) return fail(404, 'not_found');
    const size = o.size, h = { 'Content-Type': r.audio_type || 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' };
    if (hdr && o.range) {
      let off = o.range.offset, len = o.range.length;
      if (off == null && o.range.suffix != null) { len = Math.min(o.range.suffix, size); off = size - len; } if (off == null) off = 0; if (len == null) len = size - off;
      h['Content-Range'] = 'bytes ' + off + '-' + (off + len - 1) + '/' + size; h['Content-Length'] = String(len);
      return new Response(req.method === 'HEAD' ? null : o.body, { status: 206, headers: h });
    }
    h['Content-Length'] = String(size); return new Response(req.method === 'HEAD' ? null : o.body, { status: 200, headers: h });
  } catch (e) { return fail(500, 'oh_song_failed'); }
}
async function ohSongOwner(req, env, url, path) {                   // only reached after ownerOk(): 404 for everyone else
  try {
    await ensureOhs(env);
    const save = async (patch) => {
      const r = (await ohsRow(env)) || {}, m = Object.assign({ audio_name: r.audio_name || null, audio_type: r.audio_type || null, audio_size: r.audio_size || 0, audio_v: r.audio_v || 0, duration_ms: r.duration_ms || 0, lyrics_json: r.lyrics_json || JSON.stringify({ shots: [], after: [] }), timers_json: r.timers_json || null }, patch);
      await env.DB.prepare('INSERT INTO oh_track (id, audio_name, audio_type, audio_size, audio_v, duration_ms, lyrics_json, timers_json, updated) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET audio_name = excluded.audio_name, audio_type = excluded.audio_type, audio_size = excluded.audio_size, audio_v = excluded.audio_v, duration_ms = excluded.duration_ms, lyrics_json = excluded.lyrics_json, timers_json = excluded.timers_json, updated = excluded.updated')
        .bind(m.audio_name, m.audio_type, m.audio_size, m.audio_v, m.duration_ms, m.lyrics_json, m.timers_json, now()).run();
      return ohsShape(await ohsRow(env));
    };
    const retime = (lyrics, dur) => (dur > 0 && lyrics.shots.length >= OHS_SHOT_MIN ? JSON.stringify(ohsTimers(lyrics.shots, lyrics.after, dur)) : null);
    if (path === '/api/owner/oh-song' && req.method === 'GET') return json(ohsShape(await ohsRow(env)));
    if (path === '/api/owner/oh-song/audio' && req.method === 'PUT') {
      const len = Number(req.headers.get('Content-Length') || 0); if (len > OHS_BYTES + 1024) return fail(413, 'too_large');
      const u = new Uint8Array(await req.arrayBuffer()); if (u.length > OHS_BYTES) return fail(413, 'too_large'); const type = ohsSniff(u); if (!type) return fail(415, 'bad_type');
      const dur = Math.round(Number(url.searchParams.get('dur')) * 1000); if (!(dur >= 3000 && dur <= 20 * 60 * 1000)) return fail(400, 'bad_duration');
      const cur = await ohsRow(env); let lyr = { shots: [], after: [] }; try { lyr = JSON.parse((cur && cur.lyrics_json) || '{}'); lyr.shots = lyr.shots || []; lyr.after = lyr.after || []; } catch (e) { /* none yet */ }
      await env.FILES.put('ohsong/audio', u, { httpMetadata: { contentType: type } });
      return json(await save({ audio_name: featText(url.searchParams.get('name'), 80) || 'Song', audio_type: type, audio_size: u.length, audio_v: now(), duration_ms: dur, timers_json: retime(lyr, dur) }));
    }
    if (path === '/api/owner/oh-song/audio/delete' && req.method === 'POST') {
      try { await env.FILES.delete('ohsong/audio'); } catch (e) { /* the row below is what switches it off */ }
      return json(await save({ audio_name: null, audio_type: null, audio_size: 0, audio_v: 0, duration_ms: 0, timers_json: null }));
    }
    if (path === '/api/owner/oh-song/lyrics' && req.method === 'POST') {
      let b; try { b = await req.json(); } catch (e) { return fail(400, 'bad_request'); } b = b || {};
      const clean = (a, max) => (Array.isArray(a) ? a : []).map((s) => featText(s, 80)).filter(Boolean).slice(0, max);
      const shots = clean(b.shots, OHS_SHOT_MAX), after = clean(b.after, OHS_AFTER_MAX);
      if (shots.length < OHS_SHOT_MIN) return fail(400, 'need_pose_lines');
      const cur = await ohsRow(env), lyr = { shots, after };
      return json(await save({ lyrics_json: JSON.stringify(lyr), timers_json: retime(lyr, cur ? cur.duration_ms : 0) }));
    }
    return fail(404, 'not_found');
  } catch (e) { return fail(500, 'oh_song_failed'); }
}

/* ---------- 6e. Featured Photos (Part 2) ----------
   The weekly showcase on the front page. Everybody can READ it (GET /api/featured and the pictures). Only the verified owner (ownerOk above) can change it:
   every write goes through /api/owner/featured..., which answers 404 to anybody else. Pictures live in R2 (featured/<id>) and are indexed in the D1 table
   `featured` (created by itself the first time it is needed). Nothing here touches a cookie, a token, a session, the users table or anybody's Photo Archive. ---------- */
const FEAT_MAX = 6, FEAT_BYTES = 6 * 1024 * 1024, FEAT_ID = /^[a-f0-9]{20}$/;
let featReady = null;
const ensureFeat = (env) => (featReady = featReady || (async () => {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS featured (id TEXT PRIMARY KEY, pos INTEGER, caption TEXT, credit TEXT, ctype TEXT, size INTEGER, v INTEGER, created INTEGER)').run();
  for (const col of ['x', 'y', 'rot', 'sc']) { try { await env.DB.prepare('ALTER TABLE featured ADD COLUMN ' + col + ' REAL').run(); } catch (e) { /* already there */ } }   // free-position board (null = automatic centred layout)
})().catch((e) => { featReady = null; throw e; }));
const featList = async (env) => ((await env.DB.prepare('SELECT id, pos, caption, credit, v, x, y, rot, sc FROM featured ORDER BY pos ASC, created ASC').all()).results || []).map((r) => ({ id: r.id, caption: r.caption || '', credit: r.credit || '', v: r.v, at: r.x == null || r.y == null ? null : { x: r.x, y: r.y, rot: r.rot || 0, sc: r.sc || 1 } }));
function sniffImage(u) {
  if (u.length > 12 && u[0] === 0xFF && u[1] === 0xD8 && u[2] === 0xFF) return 'image/jpeg';
  if (u.length > 12 && u[0] === 0x89 && u[1] === 0x50 && u[2] === 0x4E && u[3] === 0x47) return 'image/png';
  if (u.length > 12 && u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46 && u[8] === 0x57 && u[9] === 0x45 && u[10] === 0x42 && u[11] === 0x50) return 'image/webp';
  return '';
}
const featText = (v, n) => String(v == null ? '' : v).normalize('NFKC').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const FEAT_ANIMS = ['none', 'fade', 'slide', 'zoom', 'flip', 'float', 'bounce', 'sway'], HEX = /^#[0-9a-fA-F]{6}$/;
const featCfg = async (env) => {
  const d = { anim: 'fade', speed: 5, mode: 'image', bg1: '#eaf3fb', bg2: '#f3e9d6', bg3: '', ang: 160, bgv: 0, desc: 'Every week we put a few favorite photostrips from the Den Collective community up on the board.', week: '', tg: 'denblake123', layout: 'auto' };
  try { const o = await env.FILES.get('featured/_cfg'); if (o) { const c = JSON.parse(o.text ? await o.text() : '') || {}; if (FEAT_ANIMS.includes(c.anim)) d.anim = c.anim; if (HEX.test(c.bg1)) d.bg1 = c.bg1; if (HEX.test(c.bg2)) d.bg2 = c.bg2; if (c.bg3 === '' || HEX.test(c.bg3)) d.bg3 = c.bg3 || ''; if (['solid', 'gradient', 'image'].includes(c.mode)) d.mode = c.mode; const sp = Number(c.speed), an = Number(c.ang), bv = Number(c.bgv); if (sp >= 1 && sp <= 10) d.speed = Math.round(sp); if (an >= 0 && an <= 360) d.ang = Math.round(an); if (bv > 0) d.bgv = bv; if (typeof c.desc === 'string') d.desc = featText(c.desc, 200); if (typeof c.week === 'string') d.week = featText(c.week, 40); if (typeof c.tg === 'string' && /^[A-Za-z0-9_]{0,32}$/.test(c.tg)) d.tg = c.tg; if (c.layout === 'free' || c.layout === 'auto') d.layout = c.layout; if (['image/jpeg', 'image/png', 'image/webp'].includes(c.bgt)) d.bgt = c.bgt; } } catch (e) { /* defaults */ }
  if (d.mode === 'image' && !d.bgv) d.mode = 'gradient';
  return d;
};
async function featuredPublic(req, env, url, path) {                // read-only, no login, no cookies
  if (req.method !== 'GET') return fail(405, 'method');
  try {
    await ensureFeat(env);
    if (path === '/api/featured') return json({ ok: true, items: await featList(env), cfg: await featCfg(env) }, 200, { 'Cache-Control': 'public, max-age=15' });
    if (path === '/api/featured/bg') { const o = await env.FILES.get('featured/_bg'); if (!o) return fail(404, 'not_found'); const c = await featCfg(env); return new Response(o.body, { headers: { 'Content-Type': c.bgt || 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' } }); }
    const m = /^\/api\/featured\/img\/([a-f0-9]{20})$/.exec(path); if (!m) return fail(404, 'not_found');
    const row = await env.DB.prepare('SELECT ctype FROM featured WHERE id = ?').bind(m[1]).first(); if (!row) return fail(404, 'not_found');
    const o = await env.FILES.get('featured/' + m[1]); if (!o) return fail(404, 'not_found');
    return new Response(o.body, { headers: { 'Content-Type': row.ctype || 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' } });   // the address carries ?v=, so a replaced picture is a new address
  } catch (e) { return fail(500, 'featured_failed'); }
}
/* ---------- 6h. Message on the Strip (home page marquee) ----------
   Anybody can read (GET /api/strip-msgs) and post one short note (POST /api/strip-msgs: same-site header + same Origin, <= 90 characters, no links, 5 an hour and 20 a day per network,
   at most 300 kept). A post is live at once (no approval). Only the verified owner can list or delete them (/api/owner/strip-msgs..., 404 for everybody else).
   Its two small D1 tables are created by themselves the first time they are needed. No cookie, token, session, user row, R2 object or Cloudflare setting is touched or needed. ---------- */
const SM_CATS = ['note', 'birthday', 'love', 'shout'], SM_MAX = 90, SM_KEEP = 300, SM_SHOW = 40, SM_PER_HOUR = 5, SM_PER_DAY = 20;
let smReady = null;
const ensureStripMsgs = (env) => (smReady = smReady || (async () => {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS den_strip_msgs (id TEXT PRIMARY KEY, cat TEXT, msg TEXT, who TEXT, created INTEGER)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS den_strip_rl (k TEXT, t INTEGER)').run();
})().catch((e) => { smReady = null; throw e; }));
const smClean = (v, n) => Array.from(String(v == null ? '' : v).normalize('NFKC').replace(/[\u0000-\u001f\u007f<>\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim()).slice(0, n).join('');
const smLink = (s) => { const t = String(s).toLowerCase(), c = t.replace(/[\s\u200b]+/g, ''); return /(https?|ftp):|www\.|:\/\/|[a-z0-9-]+\.(com|net|org|ph|ly|gg|xyz|app|link|site|online|info|tv|ai|dev|cc|ws|ru|cn|tk|ml|ga|cf|gq|shop|store|top|club|vip)\b|(t|wa)\.me\/|bit\.ly|@[a-z0-9-]+\.[a-z]{2,}/.test(t) || /https?:|www\./.test(c); };
const smOut = (r) => ({ id: r.id, cat: SM_CATS.includes(r.cat) ? r.cat : 'note', msg: r.msg, who: r.who || 'Anonymous', at: r.created });
async function stripPublic(req, env, url) {
  try {
    await ensureStripMsgs(env);
    if (req.method === 'GET') {
      const rows = (await env.DB.prepare('SELECT id, cat, msg, who, created FROM den_strip_msgs ORDER BY created DESC LIMIT ?').bind(SM_SHOW).all()).results || [];
      return json({ ok: true, items: rows.map(smOut) }, 200, { 'Cache-Control': 'public, max-age=8' });
    }
    if (req.method !== 'POST') return fail(405, 'method');
    if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
    if (Number(req.headers.get('Content-Length') || 0) > 2048) return fail(413, 'too_large');
    let b; try { b = JSON.parse((await req.text()).slice(0, 4096)); } catch (e) { return fail(400, 'bad_json'); }
    b = b && typeof b === 'object' ? b : {};
    const msg = smClean(b.msg, SM_MAX); if (!msg) return fail(400, 'empty'); if (smLink(msg)) return fail(400, 'no_links');
    let who = smClean(b.who, 24).replace(/[^\p{L}\p{N} ._@-]/gu, '').replace(/^@+/, '@').trim(); if (smLink(who)) return fail(400, 'no_links'); if (!who || who === '@') who = 'Anonymous';
    const cat = SM_CATS.includes(b.cat) ? b.cat : 'note';
    const k = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode((netOf(req) || 'x') + '|strip')))).slice(0, 20), t = now();   // only a coarse network fingerprint, used for the limit below
    await env.DB.prepare('DELETE FROM den_strip_rl WHERE t < ?').bind(t - 172800000).run();
    const h = await env.DB.prepare('SELECT COUNT(*) AS c FROM den_strip_rl WHERE k = ? AND t > ?').bind(k, t - 3600000).first(), d = await env.DB.prepare('SELECT COUNT(*) AS c FROM den_strip_rl WHERE k = ? AND t > ?').bind(k, t - 86400000).first();
    if ((h && h.c >= SM_PER_HOUR) || (d && d.c >= SM_PER_DAY)) return fail(429, 'too_many');
    const id = hex(rand(8));
    await env.DB.prepare('INSERT INTO den_strip_msgs (id, cat, msg, who, created) VALUES (?, ?, ?, ?, ?)').bind(id, cat, msg, who, t).run();
    await env.DB.prepare('INSERT INTO den_strip_rl (k, t) VALUES (?, ?)').bind(k, t).run();
    await env.DB.prepare('DELETE FROM den_strip_msgs WHERE id NOT IN (SELECT id FROM den_strip_msgs ORDER BY created DESC LIMIT ?)').bind(SM_KEEP).run();
    return json({ ok: true, item: smOut({ id, cat, msg, who, created: t }) });
  } catch (e) { return fail(500, 'strip_failed'); }
}
async function stripOwner(req, env, url, path) {                      // only reached after ownerOk(): 404 for everyone else
  try {
    await ensureStripMsgs(env);
    const list = async () => ((await env.DB.prepare('SELECT id, cat, msg, who, created FROM den_strip_msgs ORDER BY created DESC LIMIT ?').bind(SM_KEEP).all()).results || []).map(smOut);
    if (path === '/api/owner/strip-msgs' && req.method === 'GET') return json({ ok: true, items: await list() });
    const m = /^\/api\/owner\/strip-msgs\/([a-f0-9]{16})\/delete$/.exec(path);
    if (m && req.method === 'POST') { await env.DB.prepare('DELETE FROM den_strip_msgs WHERE id = ?').bind(m[1]).run(); return json({ ok: true, items: await list() }); }
    return fail(404, 'not_found');
  } catch (e) { return fail(500, 'strip_failed'); }
}
/* ---------- 6g. Spotlight submissions ("Get featured" form) ----------
   A signed-in person can send ONE photo at a time to the owner: POST /api/spotlight/submit (same-site header + same Origin, image only, magic-byte checked, <= 3 MB, 3 a day per person, 300 waiting in total).
   The picture goes to R2 (subs/<id>) and a row to D1 (den_subs, status pending). Nothing is public until the owner approves it: the owner-only routes /api/owner/subs... (404 for everybody else) list, preview,
   approve (copies it onto the public DEN PICKS board) or remove. No cookie, token, session or other table is touched here. ---------- */
const SUB_MAX = 3 * 1024 * 1024, SUB_PER_DAY = 3, SUB_WAIT_MAX = 300;
let subReady = null;
const ensureSubs = (env) => (subReady = subReady || env.DB.prepare('CREATE TABLE IF NOT EXISTS den_subs (id TEXT PRIMARY KEY, uid TEXT, email TEXT, handle TEXT, title TEXT, ctype TEXT, size INTEGER, status TEXT, created INTEGER)').run().catch((e) => { subReady = null; throw e; }));
const subHandle = (v) => featText(v, 40).replace(/^@+/, '').replace(/[^A-Za-z0-9._]/g, '').slice(0, 30);
const subsList = async (env) => ((await env.DB.prepare("SELECT id, handle, title, email, created FROM den_subs WHERE status = 'pending' ORDER BY created ASC LIMIT 200").all()).results || []).map((r) => ({ id: r.id, handle: r.handle || '', title: r.title || '', email: r.email || '', at: r.created }));
async function subsSubmit(req, env, url, user) {
  if (req.method !== 'POST') return fail(405, 'method');
  if (!user) return fail(401, 'unauthorized');
  if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
  try {
    await ensureSubs(env);
    const len = Number(req.headers.get('Content-Length') || 0); if (len > SUB_MAX + 1024) return fail(413, 'too_large');
    const u = new Uint8Array(await req.arrayBuffer()); if (u.length > SUB_MAX) return fail(413, 'too_large');
    const type = sniffImage(u); if (!type) return fail(415, 'bad_type');
    const mine = await env.DB.prepare('SELECT COUNT(*) AS c FROM den_subs WHERE uid = ? AND created > ?').bind(user.id, now() - 86400000).first(); if (mine && mine.c >= SUB_PER_DAY) return fail(429, 'too_many');
    const wait = await env.DB.prepare("SELECT COUNT(*) AS c FROM den_subs WHERE status = 'pending'").first(); if (wait && wait.c >= SUB_WAIT_MAX) return fail(429, 'busy');
    const id = hex(rand(10)), t = now();
    await env.FILES.put('subs/' + id, u, { httpMetadata: { contentType: type } });
    await env.DB.prepare('INSERT INTO den_subs (id, uid, email, handle, title, ctype, size, status, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, user.id, String(user.email || '').trim().toLowerCase(), subHandle(url.searchParams.get('ig')), featText(url.searchParams.get('title'), 60), type, u.length, 'pending', t).run();
    return json({ ok: true });
  } catch (e) { return fail(500, 'submit_failed'); }
}
async function subsOwner(req, env, url, path) {                     // only reached after ownerOk(): 404 for everyone else
  try {
    await ensureSubs(env);
    if (path === '/api/owner/subs' && req.method === 'GET') return json({ ok: true, subs: await subsList(env) });
    let m = /^\/api\/owner\/subs\/img\/([a-f0-9]{20})$/.exec(path);
    if (m && req.method === 'GET') {
      const row = await env.DB.prepare("SELECT ctype FROM den_subs WHERE id = ? AND status = 'pending'").bind(m[1]).first(); if (!row) return fail(404, 'not_found');
      const o = await env.FILES.get('subs/' + m[1]); if (!o) return fail(404, 'not_found');
      return new Response(o.body, { headers: { 'Content-Type': row.ctype || 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    m = /^\/api\/owner\/subs\/([a-f0-9]{20})\/(approve|delete)$/.exec(path);
    if (m && req.method === 'POST') {
      const id = m[1], row = await env.DB.prepare('SELECT id, handle, title, status FROM den_subs WHERE id = ?').bind(id).first(); if (!row) return fail(404, 'not_found');
      if (m[2] === 'delete') { try { await env.FILES.delete('subs/' + id); } catch (e) { /* already gone */ } await env.DB.prepare('DELETE FROM den_subs WHERE id = ?').bind(id).run(); return json({ ok: true, subs: await subsList(env) }); }
      if (row.status !== 'pending') return fail(409, 'done');
      await ensureFeat(env);
      const n = (await env.DB.prepare('SELECT COUNT(*) AS c, COALESCE(MAX(pos), 0) AS m FROM featured').first()) || { c: 0, m: 0 }; if (n.c >= FEAT_MAX) return fail(409, 'full');
      const o = await env.FILES.get('subs/' + id); if (!o) return fail(404, 'not_found');
      const u = new Uint8Array(await o.arrayBuffer()), type = sniffImage(u); if (!type) return fail(415, 'bad_type');
      const fid = hex(rand(10)), t = now();
      await env.FILES.put('featured/' + fid, u, { httpMetadata: { contentType: type } });
      await env.DB.prepare('INSERT INTO featured (id, pos, caption, credit, ctype, size, v, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(fid, Number(n.m) + 1, featText(row.title, 80), featText(row.handle, 40), type, u.length, t, t).run();
      await env.DB.prepare("UPDATE den_subs SET status = 'approved' WHERE id = ?").bind(id).run();
      try { await env.FILES.delete('subs/' + id); } catch (e) { /* the copy on the board is what matters */ }
      return json({ ok: true, items: await featList(env), cfg: await featCfg(env), subs: await subsList(env) });
    }
    return fail(404, 'not_found');
  } catch (e) { return fail(500, 'subs_failed'); }
}

async function featuredOwner(req, env, url, path) {                 // only reached after ownerOk(): 404 for everyone else
  try {
    await ensureFeat(env);
    const read = async (lim) => {
      lim = lim || FEAT_BYTES; const len = Number(req.headers.get('Content-Length') || 0); if (len > lim + 1024) return { err: fail(413, 'too_large') };
      const u = new Uint8Array(await req.arrayBuffer()); if (u.length > lim) return { err: fail(413, 'too_large') };
      const type = sniffImage(u); if (!type) return { err: fail(415, 'bad_type') }; return { u, type };
    };
    if (path === '/api/owner/featured' && req.method === 'POST') {            // add a picture
      const n = (await env.DB.prepare('SELECT COUNT(*) AS c, COALESCE(MAX(pos), 0) AS m FROM featured').first()) || { c: 0, m: 0 }; if (n.c >= FEAT_MAX) return fail(409, 'full');
      const r = await read(); if (r.err) return r.err; const id = hex(rand(10)), t = now();
      await env.FILES.put('featured/' + id, r.u, { httpMetadata: { contentType: r.type } });
      await env.DB.prepare('INSERT INTO featured (id, pos, caption, credit, ctype, size, v, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(id, Number(n.m) + 1, featText(url.searchParams.get('caption'), 80), featText(url.searchParams.get('credit'), 40), r.type, r.u.length, t, t).run();
      return json({ ok: true, items: await featList(env), cfg: await featCfg(env), id });
    }
    if (path === '/api/owner/featured/cfg' && req.method === 'POST') {        // animation + background colours for the whole gallery
      let b; try { b = await req.json(); } catch (e) { return fail(400, 'bad_request'); } b = b || {}; const c = await featCfg(env);
      if (b.anim != null) { if (!FEAT_ANIMS.includes(String(b.anim))) return fail(400, 'bad_anim'); c.anim = String(b.anim); }
      for (const k of ['bg1', 'bg2']) if (b[k] != null) { if (!HEX.test(String(b[k]))) return fail(400, 'bad_color'); c[k] = String(b[k]); }
      if (b.bg3 != null) { if (b.bg3 !== '' && !HEX.test(String(b.bg3))) return fail(400, 'bad_color'); c.bg3 = String(b.bg3); }
      if (b.mode != null) { if (!['solid', 'gradient', 'image'].includes(b.mode)) return fail(400, 'bad_mode'); c.mode = b.mode; }
      if (b.speed != null) { const v = Number(b.speed); if (!(v >= 1 && v <= 10)) return fail(400, 'bad_speed'); c.speed = Math.round(v); }
      if (b.ang != null) { const v = Number(b.ang); if (!(v >= 0 && v <= 360)) return fail(400, 'bad_angle'); c.ang = Math.round(v); }
      if (b.mode != null && b.mode === 'image' && !c.bgv) return fail(400, 'no_image');
      if (b.desc != null) c.desc = featText(b.desc, 200);
      if (b.week != null) c.week = featText(b.week, 40);
      if (b.tg != null) { const t = String(b.tg).replace(/^@/, '').trim(); if (!/^[A-Za-z0-9_]{0,32}$/.test(t)) return fail(400, 'bad_handle'); c.tg = t; }
      if (b.layout != null) { if (b.layout !== 'free' && b.layout !== 'auto') return fail(400, 'bad_layout'); c.layout = b.layout; }
      await env.FILES.put('featured/_cfg', JSON.stringify(c), { httpMetadata: { contentType: 'application/json' } });
      return json({ ok: true, items: await featList(env), cfg: c });
    }
    if (path === '/api/owner/featured/bg' && req.method === 'PUT') {          // custom board background picture
      const r = await read(4 * 1024 * 1024); if (r.err) return r.err; const c = await featCfg(env);
      await env.FILES.put('featured/_bg', r.u, { httpMetadata: { contentType: r.type } }); c.bgv = now(); c.bgt = r.type; c.mode = 'image';
      await env.FILES.put('featured/_cfg', JSON.stringify(c), { httpMetadata: { contentType: 'application/json' } });
      return json({ ok: true, items: await featList(env), cfg: c });
    }
    if (path === '/api/owner/featured/bg/delete' && req.method === 'POST') {
      const c = await featCfg(env); try { await env.FILES.delete('featured/_bg'); } catch (e) { /* the cfg below is what hides it */ } c.bgv = 0; delete c.bgt; if (c.mode === 'image') c.mode = 'gradient';
      await env.FILES.put('featured/_cfg', JSON.stringify(c), { httpMetadata: { contentType: 'application/json' } });
      return json({ ok: true, items: await featList(env), cfg: c });
    }
    if (path === '/api/owner/featured/pos' && req.method === 'POST') {        // where each strip sits on the board (percent of the board) | auto: back to the centred layout
      let b; try { b = await req.json(); } catch (e) { return fail(400, 'bad_request'); } b = b || {};
      if (b.auto) { await env.DB.prepare('UPDATE featured SET x = NULL, y = NULL, rot = NULL, sc = NULL').run(); const c = await featCfg(env); c.layout = 'auto'; await env.FILES.put('featured/_cfg', JSON.stringify(c), { httpMetadata: { contentType: 'application/json' } }); return json({ ok: true, items: await featList(env), cfg: c }); }
      const num = (v, lo, hi) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null; };
      for (const it of (Array.isArray(b.items) ? b.items : []).slice(0, FEAT_MAX)) {
        if (!it || !FEAT_ID.test(String(it.id))) continue; const x = num(it.x, 0, 100), y = num(it.y, 0, 100), rot = num(it.rot == null ? 0 : it.rot, -45, 45), sc = num(it.sc == null ? 1 : it.sc, 0.5, 2); if (x == null || y == null || rot == null || sc == null) continue;
        await env.DB.prepare('UPDATE featured SET x = ?, y = ?, rot = ?, sc = ? WHERE id = ?').bind(x, y, rot, sc, it.id).run();
      }
      const c = await featCfg(env); c.layout = 'free'; await env.FILES.put('featured/_cfg', JSON.stringify(c), { httpMetadata: { contentType: 'application/json' } });
      return json({ ok: true, items: await featList(env), cfg: c });
    }
    if (path === '/api/owner/featured/order' && req.method === 'POST') {      // new order
      let b; try { b = await req.json(); } catch (e) { return fail(400, 'bad_request'); } const ids = Array.isArray(b && b.ids) ? b.ids.filter((x) => FEAT_ID.test(String(x))).slice(0, FEAT_MAX) : [];
      for (let i = 0; i < ids.length; i++) await env.DB.prepare('UPDATE featured SET pos = ? WHERE id = ?').bind(i + 1, ids[i]).run();
      return json({ ok: true, items: await featList(env), cfg: await featCfg(env) });
    }
    const m = /^\/api\/owner\/featured\/([a-f0-9]{20})(\/image|\/delete)?$/.exec(path); if (!m) return fail(404, 'not_found');
    const id = m[1], row = await env.DB.prepare('SELECT id FROM featured WHERE id = ?').bind(id).first(); if (!row) return fail(404, 'not_found');
    if (m[2] === '/image' && req.method === 'PUT') {                          // swap the picture, keep the slot, caption and credit
      const r = await read(); if (r.err) return r.err; const t = now();
      await env.FILES.put('featured/' + id, r.u, { httpMetadata: { contentType: r.type } });
      await env.DB.prepare('UPDATE featured SET ctype = ?, size = ?, v = ? WHERE id = ?').bind(r.type, r.u.length, t, id).run(); return json({ ok: true, items: await featList(env), cfg: await featCfg(env) });
    }
    if (m[2] === '/delete' && req.method === 'POST') { try { await env.FILES.delete('featured/' + id); } catch (e) { /* the row below is what hides it */ } await env.DB.prepare('DELETE FROM featured WHERE id = ?').bind(id).run(); return json({ ok: true, items: await featList(env), cfg: await featCfg(env) }); }
    if (!m[2] && req.method === 'POST') {                                     // caption + credit
      let b; try { b = await req.json(); } catch (e) { return fail(400, 'bad_request'); }
      await env.DB.prepare('UPDATE featured SET caption = ?, credit = ? WHERE id = ?').bind(featText(b && b.caption, 80), featText(b && b.credit, 40), id).run(); return json({ ok: true, items: await featList(env), cfg: await featCfg(env) });
    }
    return fail(404, 'not_found');
  } catch (e) { return fail(500, 'featured_failed'); }
}

/* ---------- 6i. Community frames ("Publish your frame" -> owner review -> Community Edition on the Templates page) ----------
   A signed-in person sends a finished frame (a transparent PNG with empty photo slots + a few details): POST /api/frames/submit (same-site header + same Origin, real PNG header checked,
   RGBA only, right shape for a 2x6 strip or 4x6 print, <= 5 MB, 3 waiting + 5 a day per person, 300 waiting in total). The picture goes to R2 (frames/<id>), the details to D1 (community_frames, status pending).
   Nothing is public until the owner approves it: /api/owner/frames... (404 for everybody else) list, preview, approve or delete. The public only ever gets GET /api/frames (approved ones: no emails)
   and GET /api/frames/img/<id> (approved only). Reads no cookie and writes none: no login, token, session or other table is touched here. ---------- */
const FR_MAX = 5 * 1024 * 1024, FR_PENDING_EACH = 3, FR_PER_DAY = 5, FR_WAIT_MAX = 300, FR_PUBLIC_MAX = 200;
const FR_KEYS = { 'std:two': 3, 'std:three': 3, 'std:four': 3, 'std:six': 1.5 };            // layout key -> required height / width
const FR_ID = /^[a-f0-9]{32}$/;
let frReady = null;
const ensureFrames = (env) => (frReady = frReady || (async () => {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS community_frames (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, creator TEXT NOT NULL, instagram TEXT NOT NULL DEFAULT \'\', note TEXT NOT NULL DEFAULT \'\', layout_key TEXT NOT NULL, meta TEXT NOT NULL DEFAULT \'{}\', r2_key TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT \'pending\', created_at INTEGER NOT NULL, approved_at INTEGER)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_cf_status ON community_frames(status, created_at)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_cf_email ON community_frames(email, created_at)').run();
})().catch((e) => { frReady = null; throw e; }));
function frPngInfo(u) {                                                               // real PNG header: never trust the browser's content-type
  const sig = [137, 80, 78, 71, 13, 10, 26, 10]; if (u.length < 33 || sig.some((b, i) => u[i] !== b)) return null;
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  if (dv.getUint32(8) !== 13 || dv.getUint32(12) !== 0x49484452) return null;           // IHDR must come first
  return { w: dv.getUint32(16), h: dv.getUint32(20), depth: u[24], color: u[25] };
}
const frNum = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
function frMeta(m, key) {                                                             // only known, bounded fields are kept; the browser's JSON is never stored as it came
  m = m && typeof m === 'object' ? m : {}; const o = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  const tone = (t) => { t = o(t); const r = {}; for (const k of Object.keys(t).slice(0, 24)) { const v = t[k]; if (typeof v === 'number' && Number.isFinite(v)) r[featText(k, 20)] = Math.round(v * 1000) / 1000; else if (typeof v === 'string') r[featText(k, 20)] = featText(v, 24); } return r; };
  return { v: 1, key, layout: featText(o(m.layout).id, 12), count: frNum(m.count, 1, 8, 0), W: frNum(m.W, 100, 4000, 0), H: frNum(m.H, 100, 4000, 0), slots: frNum(m.slots, 1, 8, 0),
    bg: /^#[0-9a-fA-F]{3,8}$/.test(String(m.bg)) ? String(m.bg) : '', radius: frNum(m.radius, 0, 200, 0), border: frNum(m.border, 0, 100, 0), tex: featText(m.tex, 24), str: frNum(m.str, 0, 100, 0), fm: m.fm === 'photo' ? 'photo' : 'tpl',
    ft: tone(m.ft), fp: tone(m.fp), items: frNum(m.items, 0, 200, 0), text: frNum(m.text, 0, 200, 0), stickers: frNum(m.stickers, 0, 200, 0), upload: !!m.upload };
}
const frOwnerList = async (env) => ((await env.DB.prepare("SELECT id, name, creator, instagram, note, layout_key, meta, email, status, created_at FROM community_frames ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 300").all()).results || [])
  .map((r) => { let meta = {}; try { meta = JSON.parse(r.meta || '{}'); } catch (e) { /* keep {} */ } return { id: r.id, name: r.name, creator: r.creator, instagram: r.instagram || '', note: r.note || '', key: r.layout_key, meta, email: r.email || '', status: r.status, at: r.created_at }; });
async function framesPublic(req, env, url, path) {                                    // no login needed: approved frames only
  if (req.method !== 'GET') return fail(405, 'method');
  try {
    await ensureFrames(env);
    if (path === '/api/frames') {
      const r = ((await env.DB.prepare("SELECT id, name, creator, instagram, layout_key, approved_at, created_at FROM community_frames WHERE status = 'approved' ORDER BY approved_at DESC LIMIT ?").bind(FR_PUBLIC_MAX).all()).results || [])
        .map((x) => ({ id: x.id, name: x.name, creator: x.creator, instagram: x.instagram || '', key: x.layout_key, at: x.approved_at || x.created_at }));
      return json({ ok: true, frames: r }, 200, { 'Cache-Control': 'public, max-age=60' });
    }
    const m = /^\/api\/frames\/img\/([a-f0-9]{32})$/.exec(path); if (!m) return fail(404, 'not_found');
    const row = await env.DB.prepare("SELECT r2_key FROM community_frames WHERE id = ? AND status = 'approved'").bind(m[1]).first(); if (!row) return fail(404, 'not_found');
    const o = await env.FILES.get(row.r2_key); if (!o) return fail(404, 'not_found');
    return new Response(o.body, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
  } catch (e) { return fail(500, 'frames_failed'); }
}
async function framesSubmit(req, env, url, user) {
  if (req.method !== 'POST') return fail(405, 'method');
  if (!user) return fail(401, 'unauthorized');
  if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
  try {
    await ensureFrames(env);
    const len = Number(req.headers.get('Content-Length') || 0); if (len > FR_MAX + 65536) return fail(413, 'too_large');
    let fd; try { fd = await req.formData(); } catch (e) { return fail(400, 'bad_form'); }
    const file = fd.get('png'), raw = fd.get('meta'); if (!file || typeof file === 'string' || typeof raw !== 'string' || raw.length > 12000) return fail(400, 'bad_form');
    if (file.size > FR_MAX) return fail(413, 'too_large');
    let meta; try { meta = JSON.parse(raw); } catch (e) { return fail(400, 'bad_form'); }
    const key = String(meta.key || ''), ratio = FR_KEYS[key]; if (!ratio) return fail(400, 'bad_layout');
    const name = featText(meta.name, 40), creator = featText(meta.creator, 40), note = featText(meta.note, 500), ig = subHandle(meta.instagram);
    if (!name || !creator) return fail(400, 'bad_fields');
    const u = new Uint8Array(await file.arrayBuffer()), info = frPngInfo(u);
    if (!info || info.color !== 6 || info.depth !== 8) return fail(415, 'bad_type');                    // must be a real 8-bit transparent (RGBA) PNG
    if (info.w < 300 || info.w > 2400 || info.h > 3800 || Math.abs(info.h / info.w - ratio) > 0.02 * ratio) return fail(400, 'bad_size');
    const email = String(user.email || '').trim().toLowerCase(), t = now();
    const day = await env.DB.prepare('SELECT COUNT(*) AS c FROM community_frames WHERE email = ? AND created_at > ?').bind(email, t - 86400000).first(); if (day && day.c >= FR_PER_DAY) return fail(429, 'too_many');
    const pend = await env.DB.prepare("SELECT COUNT(*) AS c FROM community_frames WHERE email = ? AND status = 'pending'").bind(email).first(); if (pend && pend.c >= FR_PENDING_EACH) return fail(429, 'too_many');
    const wait = await env.DB.prepare("SELECT COUNT(*) AS c FROM community_frames WHERE status = 'pending'").first(); if (wait && wait.c >= FR_WAIT_MAX) return fail(429, 'busy');
    const id = hex(rand(16)), r2 = 'frames/' + id;
    await env.FILES.put(r2, u, { httpMetadata: { contentType: 'image/png' } });
    try {
      await env.DB.prepare('INSERT INTO community_frames (id, email, name, creator, instagram, note, layout_key, meta, r2_key, bytes, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, email, name, creator, ig, note, key, JSON.stringify(frMeta(meta, key)).slice(0, 6000), r2, u.length, 'pending', t).run();
    } catch (e) { try { await env.FILES.delete(r2); } catch (x) { /* nothing was saved */ } throw e; }   // never leave an orphan file behind
    return json({ ok: true });
  } catch (e) { return fail(500, 'submit_failed'); }
}
async function framesOwner(req, env, url, path) {                                     // only reached after ownerOk(): 404 for everyone else
  try {
    await ensureFrames(env);
    if (path === '/api/owner/frames' && req.method === 'GET') return json({ ok: true, frames: await frOwnerList(env) });
    let m = /^\/api\/owner\/frames\/img\/([a-f0-9]{32})$/.exec(path);
    if (m && req.method === 'GET') {
      const row = await env.DB.prepare('SELECT r2_key FROM community_frames WHERE id = ?').bind(m[1]).first(); if (!row) return fail(404, 'not_found');
      const o = await env.FILES.get(row.r2_key); if (!o) return fail(404, 'not_found');
      return new Response(o.body, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
    }
    m = /^\/api\/owner\/frames\/([a-f0-9]{32})\/(approve|delete)$/.exec(path);
    if (m && req.method === 'POST') {
      const row = await env.DB.prepare('SELECT id, r2_key, status FROM community_frames WHERE id = ?').bind(m[1]).first(); if (!row) return fail(404, 'not_found');
      if (m[2] === 'approve') { if (row.status === 'approved') return fail(409, 'done'); await env.DB.prepare("UPDATE community_frames SET status = 'approved', approved_at = ? WHERE id = ?").bind(now(), row.id).run(); }
      else { try { await env.FILES.delete(row.r2_key); } catch (e) { /* already gone */ } await env.DB.prepare('DELETE FROM community_frames WHERE id = ?').bind(row.id).run(); }   // file and row go together
      return json({ ok: true, frames: await frOwnerList(env) });
    }
    return fail(404, 'not_found');
  } catch (e) { return fail(500, 'frames_failed'); }
}

/* ---------- 6f. Profile pictures (Part 3) ----------
   Each signed-in person can set a small square picture of themselves. It lives in R2 (avatars/<user id>) and is indexed in the D1 table `den_avatars`
   (created by itself). Only that person can read or change it (GET /api/avatar/me, PUT /api/avatar); the verified owner can also read it for the
   "Who visited" map (GET /api/owner/avatar). It never touches the users table, a cookie, a token or a session, and it is separate from every Photo Archive. ---------- */
const AV_MAX = 256 * 1024;
let avReady = null;
const ensureAvatars = (env) => (avReady = avReady || env.DB.prepare('CREATE TABLE IF NOT EXISTS den_avatars (uid TEXT PRIMARY KEY, email TEXT, ctype TEXT, size INTEGER, v INTEGER)').run().catch((e) => { avReady = null; throw e; }));
async function avatarRoute(req, env, url, path, user) {
  if (!user) return fail(401, 'unauthorized');
  try {
    await ensureAvatars(env);
    if (path === '/api/avatar/info' && req.method === 'GET') { const r = await env.DB.prepare('SELECT v FROM den_avatars WHERE uid = ?').bind(user.id).first(); return json({ ok: true, v: r ? r.v : 0 }, 200, { 'Cache-Control': 'no-store' }); }
    if (path === '/api/avatar/me' && req.method === 'GET') {
      const r = await env.DB.prepare('SELECT ctype FROM den_avatars WHERE uid = ?').bind(user.id).first(); if (!r) return fail(404, 'not_found');
      const o = await env.FILES.get('avatars/' + user.id); if (!o) return fail(404, 'not_found');
      return new Response(o.body, { headers: { 'Content-Type': r.ctype || 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' } });
    }
    if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
    if (path === '/api/avatar' && req.method === 'PUT') {
      const len = Number(req.headers.get('Content-Length') || 0); if (len > AV_MAX + 1024) return fail(413, 'too_large');
      const u = new Uint8Array(await req.arrayBuffer()); if (u.length > AV_MAX) return fail(413, 'too_large');
      const type = sniffImage(u); if (!type) return fail(415, 'bad_type'); const t = now();
      await env.FILES.put('avatars/' + user.id, u, { httpMetadata: { contentType: type } });
      await env.DB.prepare('INSERT INTO den_avatars (uid, email, ctype, size, v) VALUES (?, ?, ?, ?, ?) ON CONFLICT(uid) DO UPDATE SET email = excluded.email, ctype = excluded.ctype, size = excluded.size, v = excluded.v').bind(user.id, String(user.email || '').trim().toLowerCase(), type, u.length, t).run();
      return json({ ok: true, v: t });
    }
    if (path === '/api/avatar/delete' && req.method === 'POST') { try { await env.FILES.delete('avatars/' + user.id); } catch (e) { /* the row below is what hides it */ } await env.DB.prepare('DELETE FROM den_avatars WHERE uid = ?').bind(user.id).run(); return json({ ok: true, v: 0 }); }
    return fail(404, 'not_found');
  } catch (e) { return fail(500, 'avatar_failed'); }
}

/* ---------- 6b. booth-named share links: the normal app page with a booth-specific link preview (title, text, cover). Reads nothing private, sets no cookie. ---------- */
const BOOTH_SHARE = {
  'other-half': { title: 'Other Half Booth \u00b7 Den Collective', desc: 'Both halves, one strip. Complete your half!', img: 'og-other-half.png' },
  'duo-booth': { title: 'Duo Booth \u00b7 Den Collective', desc: 'Two cameras, one strip. Join my Duo booth and pose together, far apart.', img: 'og-duo-booth.png' },
  'group-booth': { title: 'Group Booth \u00b7 Den Collective', desc: 'Join my Group booth (3\u20134 people) and shoot one shared strip together.', img: 'og-group-booth.png' },
};
async function boothSharePage(req, env, url, path) {
  const m = path.match(/^\/(other-half|duo-booth|group-booth)(?:\/([A-Za-z0-9]{4,8}))?$/i), kind = m[1].toLowerCase(), o = BOOTH_SHARE[kind];
  const page = await env.ASSETS.fetch(new Request(url.origin + '/', { method: 'GET', headers: req.headers }));
  if (!page.ok) return page;
  const pageUrl = url.origin + '/' + kind + (m[2] ? '/' + m[2].toUpperCase() : ''), img = url.origin + '/' + o.img + '?v=1';
  const set = (sel, v) => ({ selector: sel, v });
  const rw = new HTMLRewriter();
  [['meta[property="og:title"]', o.title], ['meta[name="twitter:title"]', o.title], ['meta[property="og:description"]', o.desc], ['meta[name="twitter:description"]', o.desc], ['meta[name="description"]', o.desc],
    ['meta[property="og:url"]', pageUrl], ['meta[property="og:image"]', img], ['meta[name="twitter:image"]', img]].forEach(([sel, v]) => { rw.on(sel, { element(e) { e.setAttribute('content', v); } }); });
  rw.on('title', { element(e) { e.setInnerContent(o.title); } });
  /* the home page now carries its own og:image size/type/alt tags; a booth link replaces them so the preview never shows two sets */
  ['meta[property="og:image:secure_url"]', 'meta[property="og:image:width"]', 'meta[property="og:image:height"]', 'meta[property="og:image:type"]', 'meta[property="og:image:alt"]', 'meta[name="twitter:image:alt"]'].forEach((sel) => { rw.on(sel, { element(e) { e.remove(); } }); });
  rw.on('meta[property="og:image"]', { element(e) { e.after('<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:type" content="image/png"><meta property="og:image:alt" content="' + o.title + '">', { html: true }); } });
  const res = new Response(page.body, { status: 200, headers: page.headers });
  res.headers.set('Cache-Control', 'public, max-age=300'); res.headers.delete('Content-Length');
  return rw.transform(res);
}

/* ---------- 6j. Kiosk session codes (event QR gate) ----------
   POST /api/session-code (signed in) makes a 6-character code; GET /api/session-code?code= tells a kiosk whether it is valid. Its table creates itself; no other table, cookie or session is changed. */
let codeReady = null;
const ensureCodes = (env) => (codeReady = codeReady || env.DB.prepare('CREATE TABLE IF NOT EXISTS den_session_codes (code TEXT PRIMARY KEY, uid TEXT, title TEXT, starts INTEGER, ends INTEGER)').run().then(() => env.DB.prepare('ALTER TABLE den_session_codes ADD COLUMN revoked INTEGER DEFAULT 0').run().catch(() => {})).catch((e) => { codeReady = null; throw e; }));
async function sessionCodeRoute(req, env, url, user) {
  await ensureCodes(env);
  if (req.method === 'GET') {
    if (await boothLimit(env, 'kc:' + (netOf(req) || '?'), 120, 3600e3)) return fail(429, 'too_many');
    const r = await env.DB.prepare('SELECT title, starts, ends, revoked FROM den_session_codes WHERE code = ?').bind(String(url.searchParams.get('code') || '').toUpperCase().slice(0, 6)).first();
    if (!r) return json({ ok: true, status: 'invalid' });
    return json({ ok: true, status: r.revoked ? 'replaced' : now() < r.starts ? 'not_started' : now() > r.ends ? 'expired' : 'ok', title: r.title, starts: r.starts, ends: r.ends });
  }
  if (req.method !== 'POST') return fail(405, 'method');
  if (!user) return fail(401, 'signed_out');
  if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
  if (await boothLimit(env, 'km:' + user.id, 60, 3600e3)) return fail(429, 'too_many');
  const b = await readBody(req); if (!b) return fail(400, 'bad_request');
  const title = featText(b.title, 60), s = Number(b.starts), e = Number(b.ends);
  if (!title || !Number.isFinite(s) || !Number.isFinite(e) || e <= s || e < now()) return fail(400, 'bad_request');
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  for (let i = 0; i < 20; i++) {
    const code = [...rand(6)].map((v) => A[v % A.length]).join('');
    if (!/[A-Z]/.test(code) || !/\d/.test(code)) continue;
    const r = await env.DB.prepare('INSERT OR IGNORE INTO den_session_codes (code, uid, title, starts, ends) VALUES (?, ?, ?, ?, ?)').bind(code, user.id, title, s, e).run();
    if (r.meta && r.meta.changes) {
      await env.DB.prepare('UPDATE den_session_codes SET revoked = 1 WHERE uid = ? AND lower(title) = lower(?) AND code <> ?').bind(user.id, title, code).run();   // only the newest code of an event stays valid
      return json({ ok: true, code });
    }
  }
  return fail(500, 'no_code');
}

/* ---------- 7. router ---------- */
export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname.replace(/\/+$/, '');
    if ((req.method === 'GET' || req.method === 'HEAD') && env.ASSETS && /^\/(long-distance|templates|spotlight|settings|setup|capture|editing|final)$/i.test(path)) {   // the app's own pages: always the app itself (never a 404), the page script then opens the matching view
      const pg = await env.ASSETS.fetch(new Request(url.origin + '/', { method: 'GET', headers: req.headers })), out = new Response(pg.body, { status: pg.status, headers: pg.headers }); out.headers.set('Cache-Control', 'no-cache'); return out;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && env.ASSETS && /^\/(other-half|duo-booth|group-booth)(\/[A-Za-z0-9]{4,8})?$/i.test(path)) return boothSharePage(req, env, url, path);   // booth-named invite links: same app, booth-specific link preview
    if ((req.method === 'GET' || req.method === 'HEAD') && env.ASSETS && /^\/studio\/[a-z0-9-]+$/i.test(path)) {   // Studio sub-pages (/studio/settings): the Studio page itself, so reloads and bookmarks never 404
      const pg = await env.ASSETS.fetch(new Request(url.origin + '/studio/', { method: 'GET', headers: req.headers })), out = new Response(pg.body, { status: pg.status, headers: pg.headers }); out.headers.set('Cache-Control', 'no-cache'); return out;
    }
    if (!path.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });   // everything that is not /api is the normal website
    try {
      const c = cfg(env), storage = !!(env.DB && env.FILES && c.secret);
      if (path === '/api/health') { if (url.searchParams.get('check')) return json(await diagnose(env, url)); return json({ ok: true, storage, providers: { google: storage && googleReady(env) } }); }
      if (path === '/api/auth/google/start') return req.method === 'GET' ? authStart(req, env, url) : fail(405, 'method');
      if (path === '/api/auth/google/callback') return req.method === 'GET' ? authCallback(req, env, url) : fail(405, 'method');
      if (!storage) return fail(503, 'not_configured');
      await ensureSchema(env);
      if (path === '/api/auth/logout' && req.method === 'POST') return sameSiteOk(req, url) ? logout() : fail(403, 'forbidden');
      if ((path === '/api/auth/register' || path === '/api/auth/login') && req.method === 'POST') {
        if (!sameSiteOk(req, url)) return fail(403, 'forbidden');
        return path === '/api/auth/login' ? authLogin(req, env) : authRegister(req, env, await currentUser(req, env));
      }
      if (path === '/api/strip-msgs') return stripPublic(req, env, url);   // the home page "Message on the Strip" banner: public read + post, owner-only delete below
      if (path === '/api/oh-song' || path === '/api/oh-song/audio') return ohSongPublic(req, env, url, path);   // the Other Half track: public read-only (same audio + lines + timers for both people), no login, no cookie touched
      if (path === '/api/featured' || path.startsWith('/api/featured/')) return featuredPublic(req, env, url, path);   // public read-only showcase, no login needed
      if (path === '/api/frames' || path.startsWith('/api/frames/img/')) return framesPublic(req, env, url, path);   // approved Community Edition frames: public read-only, no login needed, no cookie touched
      if (path === '/api/booth/ws') return boothSocket(req, env, url);
      if (path.startsWith('/api/booth/group/')) return groupRoute(req, env, url, path);   // group booth lobby: same rules as below, its own tables
      if (path.startsWith('/api/booth/')) return boothRoute(req, env, url, path);   // before the login lookup on purpose: guests need no account, and this never touches a session
      if (path.startsWith('/api/share/')) return shareRoute(req, env, url, path);   // guest QR links: before the login lookup on purpose (guests need no account; this never touches a session)
      const user = await currentUser(req, env);
      if (path === '/api/session-code') return sessionCodeRoute(req, env, url, user);   // kiosk session codes: anyone may check one, only signed-in people may make one
      if (path === '/api/frames/submit') return framesSubmit(req, env, url, user);   // a signed-in person sends a frame to the owner's review list (nothing becomes public by itself)
      if (path === '/api/spotlight/submit') return subsSubmit(req, env, url, user);   // a signed-in person sends a photo to the owner's review list (nothing becomes public by itself)
      if (path === '/api/den-last') return denLast(req, env, url, user);   // the booth uploads ONE small last-strip photo (overwritten, auto-deleted after 7 days; only the owner can view)
      if (path === '/api/den-use') return denUse(req, env, url, user);   // the booth machine reports: finished a shoot / tapped Print (counters for the owner's Who visited)
      if (path === '/api/avatar' || path.startsWith('/api/avatar/')) return avatarRoute(req, env, url, path, user);   // a person's own picture only
      if (path.startsWith('/api/owner/')) return ownerRoute(req, env, url, path, user);   // 404 for everyone except the verified owner
      if (path === '/api/me' && req.method === 'GET' && !user) await noteGuestVisit(env, req);   // not signed in: device + approximate place only, for the owner's "Who visited"
      if (path === '/api/me' && req.method === 'GET' && user) await noteVisit(env, user, req);   // names + emails + times only, for the owner's "Who visited"
      if (path === '/api/me' && req.method === 'GET' && user && user.sessExp && user.sessExp - Math.floor(now() / 1000) < (SESSION_DAYS - 1) * 86400) {   // sliding session: re-issue the same login with a fresh full lifetime (at most about once a day)
        const fresh = await signToken(env, { u: user.id, e: user.sessEpoch }, SESSION_DAYS * 86400);
        return json({ ok: true, user: { id: user.id, email: user.email, name: user.name, picture: user.picture || '', hasPassword: !!user.password_hash }, bytes: user.bytes || 0 }, 200, { 'Set-Cookie': cookie('den_session', fresh, { maxAge: SESSION_DAYS * 86400 }) });
      }
      if (path === '/api/me' && req.method === 'GET') return user ? json({ ok: true, user: { id: user.id, email: String(user.email || '').trim().toLowerCase(), name: user.name, picture: user.picture || '', hasPassword: !!user.password_hash }, bytes: user.bytes || 0 }) : fail(401, 'signed_out');
      if (!user) return fail(401, 'signed_out');
      if (req.method !== 'GET' && !sameSiteOk(req, url)) return fail(403, 'forbidden');
      if (path === '/api/auth/password' && req.method === 'POST') return authSetPassword(req, env, user);
      if (path === '/api/me' && req.method === 'DELETE') return deleteAccount(env, user);
      if (path === '/api/sync/manifest' && req.method === 'GET') return syncManifest(env, user);
      if (path === '/api/sync/settings') return req.method === 'GET' ? settingsGet(env, user) : req.method === 'PUT' ? settingsPut(req, env, user) : fail(405, 'method');
      const ck = /^\/api\/sync\/chunk\/([a-z]+)\/([^/]+)$/.exec(path);
      if (ck) return req.method === 'PUT' ? syncChunk(req, env, user, ck[1], decodeURIComponent(ck[2]), url) : fail(405, 'method');
      const m = /^\/api\/sync\/rec\/([a-z]+)\/([^/]+)$/.exec(path);
      if (m) { const id = decodeURIComponent(m[2]); return req.method === 'PUT' ? syncPut(req, env, user, m[1], id, url) : req.method === 'GET' ? syncGet(env, user, m[1], id) : req.method === 'DELETE' ? syncDelete(env, user, m[1], id) : fail(405, 'method'); }
      return fail(404, 'not_found');
    } catch (e) { if (/no such table|no column named|no such column|has no column/i.test(String(e && e.message))) schemaReady = null; log('server_error', { path, message: String(e && e.message) }); return fail(500, 'server_error'); }   // never leaks details; the booth keeps working offline either way
  },
};
