// Security helpers: constant-time comparison, webhook signatures, cron key, dashboard sessions.
import crypto from 'node:crypto';
import { redis } from './db.js';

export function safeEqual(a, b) {
  const A = Buffer.from(String(a ?? ''));
  const B = Buffer.from(String(b ?? ''));
  return A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
}

export const appSecret = () => process.env.META_APP_SECRET || '';

// Meta signs every webhook: X-Hub-Signature-256: sha256=<HMAC-SHA256 of the raw body, keyed with the App Secret>
export function verifySignature(rawBytes, header, secret = appSecret()) {
  if (!header || !secret) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBytes).digest('hex');
  return safeEqual(expected, String(header).trim().toLowerCase());
}

// /api/poll: the secret comes as ?key=… or as "Authorization: Bearer …".
export function hasCronKey(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const key = new URL(request.url).searchParams.get('key');
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return safeEqual(key, secret) || safeEqual(bearer, secret);
}

// ---------------------------------------------------------------- dashboard sessions
// The session cookie is "<expiry>.<signature>". The signing key comes from the dashboard password
// and the app secret, so changing the password logs everyone out.
const COOKIE = 'fc_session';
const SESSION_DAYS = 30;
const MAX_FAILED_LOGINS = 10;
const LOCKOUT_SECONDS = 15 * 60;

export const dashboardPassword = () => process.env.DASHBOARD_PASSWORD || '';
export const passwordConfigured = () => dashboardPassword().length >= 10;

function sessionKey() {
  return crypto.createHash('sha256').update(`dashboard-session\n${dashboardPassword()}\n${appSecret()}`).digest();
}

function sign(value) {
  return crypto.createHmac('sha256', sessionKey()).update(value).digest('base64url');
}

export function makeSessionCookie() {
  const expires = Date.now() + SESSION_DAYS * 24 * 3600 * 1000;
  const value = `${expires}.${sign(String(expires))}`;
  return `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 24 * 3600}`;
}

export const clearSessionCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

export function hasSession(request) {
  if (!passwordConfigured()) return false;
  const cookies = request.headers.get('cookie') || '';
  const match = cookies.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
  if (!match) return false;
  const [expires, signature] = match.slice(COOKIE.length + 1).split('.');
  if (!expires || !signature || Number(expires) < Date.now()) return false;
  return safeEqual(signature, sign(expires));
}

const clientIp = (request) =>
  (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || request.headers.get('x-real-ip') || 'unknown';

// Returns {ok} or {ok:false, status, error}. Locks an address out after 10 wrong passwords for 15 minutes.
export async function checkLogin(request, password) {
  if (!passwordConfigured()) {
    return { ok: false, status: 500, error: 'DASHBOARD_PASSWORD is not set in Vercel (it must be at least 10 characters).' };
  }
  const key = `login:fail:${clientIp(request)}`;
  const fails = Number(await redis.get(key)) || 0;
  if (fails >= MAX_FAILED_LOGINS) {
    return { ok: false, status: 429, error: 'Too many wrong passwords. Try again in 15 minutes.' };
  }
  const expected = crypto.createHash('sha256').update(dashboardPassword()).digest('hex');
  const given = crypto.createHash('sha256').update(String(password ?? '')).digest('hex');
  if (safeEqual(expected, given)) {
    await redis.del(key);
    return { ok: true };
  }
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, LOCKOUT_SECONDS);
  return { ok: false, status: 401, error: 'Wrong password.' };
}

// Blocks other websites from making the browser send dashboard requests.
export function sameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true; // same-origin fetches from older browsers may omit it; SameSite=Strict still applies
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}
