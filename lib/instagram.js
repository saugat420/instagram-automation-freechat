// Talking to Instagram through the Instagram API with Unified Login (graph.facebook.com).
//
// Important differences from the old Instagram Login API:
// - Host is graph.facebook.com, never graph.instagram.com.
// - The token is a Business Integration System User token. /me is that SYSTEM USER, not the
//   Instagram account, so every call uses the Instagram account ID from /me/assigned_instagram_accounts.
// - System user tokens normally never expire, so there is no refresh step. We only check its health.
import crypto from 'node:crypto';
import { redis, K, parse, recordUsage, addLog, budgetOk } from './db.js';
import { appSecret } from './security.js';

export const GRAPH_VERSION = process.env.GRAPH_API_VERSION || 'v27.0';
const BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const DAY = 24 * 60 * 60 * 1000;

// "Slow down" codes → pause everything. Hiccup codes → retry this one later. Anything else is a real "no".
const RATE_CODES = new Set([4, 17, 32, 613, 80002, 80006]);
const TEMP_CODES = new Set([1, 2]);

export const accessToken = () => process.env.META_ACCESS_TOKEN || '';

// Proves to Meta that calls come from the app owner's server (needed if "Require app secret" is on).
const appSecretProof = (token) => crypto.createHmac('sha256', appSecret()).update(token).digest('hex');

// Other tokens in use (e.g. the Facebook Page token). Never written anywhere, only kept in memory.
export const extraSecrets = new Set();

// Never let a token or the app secret appear in a log or an error message.
export function scrub(text) {
  let s = String(text ?? '');
  for (const secret of [accessToken(), appSecret(), ...extraSecrets]) {
    if (secret && secret.length > 8) s = s.split(secret).join('[secret]');
  }
  return s.replace(/(access_token|appsecret_proof|input_token)=[^&\s"]+/g, '$1=[secret]');
}

// Runtime switch set from the dashboard setting before each sending run.
export const runtime = { dryRun: true };

// ---------------------------------------------------------------- requests
// token: which token to use (default: META_ACCESS_TOKEN). The Facebook Page uses its own Page token.
export async function request(method, pathOrUrl, { query, body, token: useToken } = {}) {
  const token = useToken || accessToken();
  if (!token) return { ok: false, status: 0, error: { kind: 'fail', code: 0, message: 'META_ACCESS_TOKEN is not set in Vercel' } };

  const url = new URL(pathOrUrl.startsWith('http') ? pathOrUrl : BASE + pathOrUrl);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, String(v));
  url.searchParams.delete('access_token'); // the token always goes in the header, never the address
  if (appSecret()) url.searchParams.set('appsecret_proof', appSecretProof(token));

  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return { ok: false, status: 0, error: { kind: 'temp', code: 0, message: scrub(`Network problem: ${e.message}`) } };
  }

  await recordUsage(res.headers.get('x-app-usage'), res.headers.get('x-business-use-case-usage'));

  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (res.ok && !data?.error) return { ok: true, status: res.status, data };

  const err = data?.error || {};
  const code = Number(err.code) || 0;
  let kind = 'fail';
  if (res.status === 429 || RATE_CODES.has(code)) kind = 'rate';
  else if (res.status >= 500 || TEMP_CODES.has(code) || err.is_transient === true) kind = 'temp';
  const detail = err.error_subcode ? ` (code ${code}/${err.error_subcode})` : code ? ` (code ${code})` : '';
  return {
    ok: false,
    status: res.status,
    error: { kind, code, subcode: err.error_subcode, message: scrub((err.error_user_msg || err.message || `HTTP ${res.status}`) + detail) },
  };
}

export const ig = {
  get: (path, query) => request('GET', path, { query }),
  post: (path, body, query) => request('POST', path, { body, query }),
};

// ---------------------------------------------------------------- the Instagram account
let accountCache = null;
let accountCachedAt = 0;

// Returns {id, username} of your Instagram professional account, from /me/assigned_instagram_accounts.
// If the token can reach several accounts, IG_ACCOUNT_ID picks which one.
export async function getAccount({ force = false } = {}) {
  if (!force && accountCache && Date.now() - accountCachedAt < 10 * 60 * 1000) return accountCache;
  const saved = parse(await redis.hget(K.state, 'account'));
  const savedAt = Number(await redis.hget(K.state, 'account_at')) || 0;
  if (!force && saved?.id && Date.now() - savedAt < DAY) {
    accountCache = saved;
    accountCachedAt = Date.now();
    return saved;
  }
  if (!(await budgetOk())) return saved?.id ? saved : null;

  const r = await ig.get('/me/assigned_instagram_accounts', { fields: 'id,username', limit: 100 });
  if (!r.ok) {
    const error = `Could not find your Instagram account: ${r.error.message}`;
    await redis.hset(K.state, { account_error: error });
    await addLog({ type: 'system', result: 'error', error });
    return saved?.id ? saved : null;
  }
  const list = (r.data?.data || []).map((a) => ({ id: String(a.id), username: a.username || '' }));
  const wanted = (process.env.IG_ACCOUNT_ID || '').trim();
  let account = null;
  let error = '';
  if (wanted) {
    account = list.find((a) => a.id === wanted) || null;
    if (!account) error = `IG_ACCOUNT_ID ${wanted} is not one of the accounts this token can use (${list.map((a) => `@${a.username} = ${a.id}`).join(', ') || 'none'}).`;
  } else if (list.length === 1) {
    account = list[0];
  } else if (list.length === 0) {
    error = 'This token has no Instagram account assigned. Re-run the Unified Login setup and share your Instagram account with the app.';
  } else {
    error = `This token can use ${list.length} accounts. Set IG_ACCOUNT_ID in Vercel to one of: ${list.map((a) => `@${a.username} = ${a.id}`).join(', ')}.`;
  }

  if (!account) {
    await redis.hset(K.state, { account_error: error });
    await addLog({ type: 'system', result: 'error', error });
    return null;
  }
  await redis.hset(K.state, { account: JSON.stringify(account), account_at: Date.now(), account_error: '' });
  accountCache = account;
  accountCachedAt = Date.now();
  return account;
}

export function isMine(account, id, username) {
  if (!account) return false;
  if (id && String(id) === account.id) return true;
  return Boolean(username && account.username && String(username).toLowerCase() === account.username.toLowerCase());
}

// ---------------------------------------------------------------- sending
const DM_MAX = 1000;
const TEMPLATE_MAX = 640;

// Plain-text version: the links go on their own lines right after the first line, so they're never lost.
function plainWithLinks(text, buttons) {
  const lines = String(text).split('\n');
  const first = lines[0].slice(0, 600);
  const links = buttons.map((b) => (buttons.length > 1 ? `${b.title}: ${b.url}` : b.url));
  const rest = lines.slice(1).join('\n');
  return [first, ...links, ...(rest ? [rest] : [])].join('\n').slice(0, DM_MAX);
}

const buttonMessage = (text, buttons) => ({
  attachment: {
    type: 'template',
    payload: {
      template_type: 'button',
      text,
      buttons: buttons.map((b) => ({ type: 'web_url', url: b.url, title: b.title })),
    },
  },
});

// Shared by Instagram and Facebook Messenger (same message format).
// post(body) sends one message. recipient is {comment_id} for a private reply or {id} for a normal DM.
// buttons: 0 to 3 of {title, url}. With buttons: try the button message first. If it is refused, resend
// as plain text with the links on their own lines, so the links are never lost.
export async function sendWithButtons(post, recipient, text, buttons = [], extra = {}) {
  if (runtime.dryRun) return { ok: true, dry: true };
  const list = (buttons || []).filter((b) => b && b.url && b.title).slice(0, 3);
  const t = String(text);
  if (list.length && t.length <= TEMPLATE_MAX) {
    const first = await post({ ...extra, recipient, message: buttonMessage(t, list) });
    if (first.ok || first.error.kind !== 'fail') return first;
    if (!(await budgetOk())) return { ok: false, error: { kind: 'rate', code: 0, message: 'Budget used up before the plain-text retry' } };
    const second = await post({ ...extra, recipient, message: { text: plainWithLinks(t, list) } });
    if (second.ok) second.note = `The link button was refused (${first.error.message}), so it was sent as plain text with the link`;
    return second;
  }
  const plain = list.length ? plainWithLinks(t, list) : t.slice(0, DM_MAX);
  return post({ ...extra, recipient, message: { text: plain } });
}

export async function sendMessage(account, recipient, text, buttons = []) {
  return sendWithButtons((body) => ig.post(`/${account.id}/messages`, body), recipient, text, buttons);
}

export async function replyToComment(commentId, text) {
  if (runtime.dryRun) return { ok: true, dry: true };
  return ig.post(`/${commentId}/replies`, { message: String(text) });
}

// ---------------------------------------------------------------- webhooks (account level)
export const WEBHOOK_FIELDS = ['comments', 'messages'];

export async function subscribeWebhooks(account) {
  return ig.post(`/${account.id}/subscribed_apps`, null, { subscribed_fields: WEBHOOK_FIELDS.join(',') });
}

export async function getSubscriptions(account) {
  const r = await ig.get(`/${account.id}/subscribed_apps`);
  if (!r.ok) return { ok: false, error: r.error.message };
  const appId = String(process.env.META_APP_ID || '');
  const apps = r.data?.data || [];
  const mine = apps.find((a) => String(a.id ?? a.app_id) === appId) || (appId ? null : apps[0]) || null;
  const fields = (mine?.subscribed_fields || []).map(String);
  return {
    ok: true,
    subscribed: Boolean(mine) && WEBHOOK_FIELDS.every((f) => fields.includes(f)),
    fields,
    otherApps: apps.filter((a) => a !== mine).map((a) => a.name || a.id || a.app_id).filter(Boolean),
  };
}

// ---------------------------------------------------------------- token health
// Uses Meta's debug_token. Needs META_APP_ID and META_APP_SECRET.
export async function checkToken() {
  const token = accessToken();
  const appId = process.env.META_APP_ID;
  if (!token) return { ok: false, error: 'META_ACCESS_TOKEN is not set' };
  if (!appId || !appSecret()) return { ok: false, error: 'META_APP_ID and META_APP_SECRET are needed to check the token' };
  const url = new URL(`${BASE}/debug_token`);
  url.searchParams.set('input_token', token);
  url.searchParams.set('access_token', `${appId}|${appSecret()}`);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const json = await res.json();
    const d = json?.data;
    if (!d) return { ok: false, error: scrub(json?.error?.message || `HTTP ${res.status}`) };
    return {
      ok: true,
      valid: Boolean(d.is_valid),
      type: d.type || 'unknown',
      appMatches: String(d.app_id) === String(appId),
      expiresAt: Number(d.expires_at) ? Number(d.expires_at) * 1000 : 0, // 0 = never
      dataAccessExpiresAt: Number(d.data_access_expires_at) ? Number(d.data_access_expires_at) * 1000 : 0,
      scopes: d.scopes || [],
      error: d.error?.message ? scrub(d.error.message) : '',
    };
  } catch (e) {
    return { ok: false, error: scrub(e.message) };
  }
}

export const REQUIRED_SCOPES = ['instagram_basic', 'instagram_manage_comments', 'instagram_manage_messages'];

// Cached token check (every 6 hours, or when forced). Logs a warning when something is wrong.
export async function tokenHealth({ force = false } = {}) {
  const checkedAt = Number(await redis.hget(K.state, 'token_checked_at')) || 0;
  const saved = parse(await redis.hget(K.state, 'token_info'));
  // A short fingerprint (never the token itself) so a new token in Vercel is checked straight away.
  const fp = crypto.createHash('sha256').update(String(accessToken() || '')).digest('hex').slice(0, 12);
  if (!force && saved && saved.fp === fp && Date.now() - checkedAt < 6 * 3600 * 1000) return saved;

  const info = await checkToken();
  info.missingScopes = info.ok ? REQUIRED_SCOPES.filter((s) => !info.scopes.includes(s)) : [];
  info.fp = fp;
  await redis.hset(K.state, { token_info: JSON.stringify(info), token_checked_at: Date.now() });

  const problems = [];
  if (!info.ok) problems.push(info.error);
  else {
    if (!info.valid) problems.push(`The access token is not valid${info.error ? `: ${info.error}` : ''}`);
    if (!info.appMatches) problems.push('The access token belongs to a different Meta app than META_APP_ID');
    if (info.expiresAt && info.expiresAt - Date.now() < 7 * DAY) problems.push(`The access token expires on ${new Date(info.expiresAt).toISOString()}`);
    if (info.missingScopes.length) problems.push(`The token is missing permissions: ${info.missingScopes.join(', ')}`);
  }
  if (problems.length && (!saved || JSON.stringify(saved) !== JSON.stringify(info))) {
    await addLog({ type: 'system', result: 'token problem', error: problems.join('. ') });
  }
  return info;
}
