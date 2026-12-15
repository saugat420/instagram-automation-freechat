// /api/webhook — Instagram and your Facebook Page tell us about new comments and messages here, instantly.
import { redis, K, parse, addLog, getSettings, NO_DB_MESSAGE } from '../lib/db.js';
import { safeEqual, verifySignature } from '../lib/security.js';
import { activeRules } from '../lib/automations.js';
import { ensureStarted, enqueue, drain, webhookJobs } from '../lib/engine.js';

// Meta's one-time check when you save the callback URL.
export async function GET(request) {
  const params = new URL(request.url).searchParams;
  const mode = params.get('hub.mode');
  const verifyToken = params.get('hub.verify_token');
  const challenge = params.get('hub.challenge') || '';
  if (mode === 'subscribe' && process.env.WEBHOOK_VERIFY_TOKEN && safeEqual(verifyToken, process.env.WEBHOOK_VERIFY_TOKEN)) {
    return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  return new Response('Forbidden', { status: 403 });
}

// New comments and messages. Always answers 200 quickly, so Meta doesn't keep resending.
export async function POST(request) {
  const started = Date.now();
  const ok = () => new Response('OK', { status: 200 });

  // The signature is computed over the exact bytes Meta sent, so read them untouched.
  const rawBytes = Buffer.from(await request.arrayBuffer());
  if (!redis) {
    console.error(NO_DB_MESSAGE);
    return ok();
  }

  let body;
  try {
    body = JSON.parse(rawBytes.toString('utf8'));
  } catch {
    return ok();
  }

  try {
    const signed = verifySignature(rawBytes, request.headers.get('x-hub-signature-256'));
    const state = await ensureStarted();
    await redis.hset(K.state, signed ? { last_webhook: Date.now() } : { last_bad_signature: Date.now() });

    const settings = await getSettings();
    if (settings.paused) return ok(); // paused on the dashboard: ignore new events

    const rules = await activeRules();
    if (!rules.length) return ok();

    const account = parse(state.account);
    const page = parse(state.page);
    const { jobs, ignoredDms } = webhookJobs(body, signed, rules, account?.id || null, page?.id || null);

    if (!signed) {
      await addLog({
        type: 'system',
        result: 'warning',
        note:
          `Webhook signature missing or wrong, so its contents were not trusted. ` +
          `${jobs.length} comment id(s) will be looked up first` +
          (ignoredDms ? `; ${ignoredDms} DM(s) left for the backup check` : '') +
          '. If this keeps happening, check META_APP_SECRET (README, "If something goes wrong").',
      });
    }

    // Save everything to the database BEFORE trying to send anything.
    await enqueue(jobs);

    // Then answer what we can in a few seconds. Anything left is picked up by the next backup check.
    if (jobs.length) await drain(started + 8000);
  } catch (e) {
    console.error('Webhook error:', e.message);
    await addLog({ type: 'system', result: 'error', error: `Webhook: ${e.message}` }).catch(() => {});
  }
  return ok();
}
