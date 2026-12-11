// Database (Upstash Redis), settings, the activity log, and the API budget.
import { Redis } from '@upstash/redis';

const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

// The local preview (npm run dev) supplies its own file-based database; on Vercel this is always Upstash.
export const redis = globalThis.__freechatLocalRedis || (url && token ? new Redis({ url, token }) : null);

export const NO_DB_MESSAGE =
  'The database is not connected. In Vercel open your project → Storage → connect Upstash Redis, then redeploy.';

// Every key this app uses, in one place.
export const K = {
  state: 'state', // hash: started_at, last_poll, last_scan, usage, pause_until, account, token info…
  settings: 'settings', // hash: dry_run, paused
  automations: 'automations', // hash: automation id → automation JSON
  stats: 'stats', // hash: "<automation id>:<metric>" → count
  log: 'log', // list of activity entries, newest first, max 500
  qdm: 'queue:dm', // sorted set of DM jobs (score = when it is due)
  qcomment: 'queue:comment', // sorted set of comment jobs
  qdata: 'queue:data', // hash: job id → job details
  postState: 'posts:state', // hash: post id → {c: comments_count, t: last checked}
  convs: 'convs:updated', // hash: conversation id → last updated_time seen
  lock: 'lock:drain', // only one sender runs at a time
};

export const LOG_LIMIT = 500;

// Upstash sometimes hands back parsed JSON and sometimes strings. Accept both.
export function parse(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export async function getState() {
  return (await redis.hgetall(K.state)) || {};
}

// ---------------------------------------------------------------- settings
const truthy = (v) => v === true || v === 1 || /^(1|true|yes|on)$/i.test(String(v ?? '').trim());

// DRY_RUN=true in Vercel forces dry run whatever the dashboard says.
export const DRY_RUN_FORCED = truthy(process.env.DRY_RUN);

export async function getSettings() {
  const s = (await redis.hgetall(K.settings)) || {};
  const dashboardDry = s.dry_run === undefined || s.dry_run === null ? true : truthy(s.dry_run); // safe default: dry run
  return {
    dryRun: DRY_RUN_FORCED || dashboardDry,
    dryRunForced: DRY_RUN_FORCED,
    paused: truthy(s.paused),
  };
}

export async function saveSettings({ dry_run, paused }) {
  const update = {};
  if (dry_run !== undefined) update.dry_run = dry_run ? 1 : 0;
  if (paused !== undefined) update.paused = paused ? 1 : 0;
  if (Object.keys(update).length) await redis.hset(K.settings, update);
  return getSettings();
}

// ---------------------------------------------------------------- activity log
export async function addLog(entry) {
  const e = { t: Date.now(), ...entry };
  console.log('[event]', JSON.stringify(e));
  try {
    await redis.pipeline().lpush(K.log, JSON.stringify(e)).ltrim(K.log, 0, LOG_LIMIT - 1).exec();
  } catch (err) {
    console.error('Could not write to the activity log:', err.message);
  }
}

// ---------------------------------------------------------------- the budget
// Meta reports usage as percentages in X-Business-Use-Case-Usage (Instagram) and X-App-Usage.
// At 90% we pause all calls for a while. If Meta says "estimated_time_to_regain_access",
// we wait that many minutes. When Instagram answers "rate limited" we stop at once.
export const STOP_AT_PERCENT = 90;
const USAGE_PAUSE_MS = 10 * 60 * 1000;

let localPauseUntil = 0;

export async function startPause(ms, reason) {
  const now = Date.now();
  const until = now + ms;
  const previous = Number(await redis.hget(K.state, 'pause_until')) || 0;
  if (previous >= until) {
    localPauseUntil = previous;
    return;
  }
  localPauseUntil = until;
  await redis.hset(K.state, { pause_until: until, pause_reason: reason });
  if (previous <= now) {
    await addLog({
      type: 'budget',
      result: 'waiting',
      note: `${reason}. Sending is paused until ${new Date(until).toISOString()}.`,
    });
  }
}

// Call this BEFORE spending an API call. false = do not call Instagram now.
export async function budgetOk() {
  const now = Date.now();
  if (now < localPauseUntil) return false;
  const until = Number(await redis.hget(K.state, 'pause_until')) || 0;
  if (!until) return true;
  if (now < until) {
    localPauseUntil = until;
    return false;
  }
  const removed = await redis.hdel(K.state, 'pause_until');
  if (removed) await addLog({ type: 'budget', result: 'resumed', note: 'The budget wait is over. Sending again.' });
  return true;
}

// Reads both usage headers. Missing on some responses: then we keep the last value.
export async function recordUsage(appHeader, bucHeader) {
  let pct = null;
  let regainMinutes = 0;
  const take = (u) => {
    if (!u || typeof u !== 'object') return;
    const p = Math.max(Number(u.call_count) || 0, Number(u.total_cputime) || 0, Number(u.total_time) || 0);
    pct = Math.max(pct ?? 0, p);
    regainMinutes = Math.max(regainMinutes, Number(u.estimated_time_to_regain_access) || 0);
  };
  try {
    if (appHeader) take(JSON.parse(appHeader));
  } catch {
    /* ignore */
  }
  try {
    if (bucHeader) for (const list of Object.values(JSON.parse(bucHeader))) for (const u of [].concat(list)) take(u);
  } catch {
    /* ignore */
  }
  if (pct === null) return;
  await redis.hset(K.state, { usage: pct, usage_at: Date.now() });
  if (regainMinutes > 0) {
    await startPause(regainMinutes * 60 * 1000, `Meta has limited this account for about ${regainMinutes} minute(s) (usage ${pct}%)`);
  } else if (pct >= STOP_AT_PERCENT) {
    await startPause(USAGE_PAUSE_MS, `Meta's API budget is at ${pct}%`);
  }
}
