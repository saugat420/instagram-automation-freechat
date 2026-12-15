// /api/poll?key=CRON_SECRET — called every minute by cron-job.org.
// Every call: sends whatever is waiting in the queue (cheap when it's empty).
// Every 5 minutes: the backup check for missed comments and DMs.
// In between: a quick look at the Facebook posts your automations are set up for.
// Every 6 hours: checks that the access token is still healthy (system user tokens don't need refreshing).
import { redis, K, NO_DB_MESSAGE, addLog, getSettings } from '../lib/db.js';
import { hasCronKey } from '../lib/security.js';
import { tokenHealth } from '../lib/instagram.js';
import { ensureStarted, drain } from '../lib/engine.js';
import { scan, quickFacebook, SCAN_EVERY } from '../lib/scan.js';

export async function GET(request) {
  if (!process.env.CRON_SECRET) return new Response('CRON_SECRET is not set in Vercel', { status: 500 });
  if (!hasCronKey(request)) return new Response('Forbidden', { status: 403 });
  if (!redis) return new Response(NO_DB_MESSAGE, { status: 500 });

  const t0 = Date.now();
  const result = {};
  try {
    const state = await ensureStarted();
    await redis.hset(K.state, { last_poll: t0 });

    if (t0 - (Number(state.token_checked_at) || 0) > 6 * 3600 * 1000) {
      const info = await tokenHealth();
      result.token = info.ok ? (info.valid ? 'healthy' : 'NOT valid') : info.error;
    }

    // 1. Answer anything already waiting (DMs first).
    result.send = await drain(t0 + 20000);

    // 2. The backup check, at most every 5 minutes (not while paused).
    const lastScan = Number(state.last_scan) || 0;
    if ((await getSettings()).paused) {
      result.scan = { skipped: 'automations are paused on the dashboard' };
    } else if (t0 - lastScan >= SCAN_EVERY - 15000) {
      result.scan = await scan(state, t0 + 40000);
      // 3. Answer anything the backup check found.
      result.sendAfterScan = await drain(t0 + 50000);
    } else {
      result.scan = { skipped: `next backup check in ${Math.round((SCAN_EVERY - (t0 - lastScan)) / 1000)}s` };
      result.facebook = await quickFacebook(t0 + 40000);
      if (result.facebook.newComments) result.sendAfterScan = await drain(t0 + 50000);
    }
  } catch (e) {
    console.error('Poll error:', e.message);
    await addLog({ type: 'system', result: 'error', error: `Backup check: ${e.message}` }).catch(() => {});
    return Response.json({ ok: false, error: e.message, ...result }, { status: 200 });
  }
  return Response.json({ ok: true, seconds: (Date.now() - t0) / 1000, ...result });
}
