// /api/admin?action=… — everything the dashboard needs. All actions except "session" and "login"
// require you to be logged in (a signed, HttpOnly cookie set after entering DASHBOARD_PASSWORD).
import { redis, K, parse, getSettings, saveSettings, NO_DB_MESSAGE, STOP_AT_PERCENT, budgetOk } from '../lib/db.js';
import {
  hasSession,
  checkLogin,
  makeSessionCookie,
  clearSessionCookie,
  sameOrigin,
  passwordConfigured,
} from '../lib/security.js';
import { ig, getAccount, tokenHealth, getSubscriptions, subscribeWebhooks, accessToken, GRAPH_VERSION, WEBHOOK_FIELDS } from '../lib/instagram.js';
import { listAutomations, saveAutomation, setActive, deleteAutomation, allStats, simulate } from '../lib/automations.js';
import { ensureStarted, queueSizes } from '../lib/engine.js';
import { getPage, fbSubscribe, fbSubscriptions, fbMediaPage, FB_WEBHOOK_FIELDS, FB_REQUIRED_SCOPES } from '../lib/facebook.js';

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
const fail = (error, status = 400) => json({ ok: false, error }, status);

// ---------------------------------------------------------------- reading
async function status(request, { refresh = false } = {}) {
  const state = await ensureStarted();
  const account = await getAccount({ force: refresh });
  const [settings, queue, token] = await Promise.all([getSettings(), queueSizes(), tokenHealth({ force: refresh })]);

  // Webhook subscription for your account (cached for 10 minutes).
  let subscription = parse(state.subscription);
  const subscriptionAt = Number(state.subscription_at) || 0;
  if (account && (refresh || !subscription || Date.now() - subscriptionAt > 10 * 60 * 1000) && (await budgetOk())) {
    subscription = await getSubscriptions(account);
    await redis.hset(K.state, { subscription: JSON.stringify(subscription), subscription_at: Date.now() });
  }

  // Your Facebook Page (optional: Instagram works without it).
  const page = await getPage({ force: refresh, igAccountId: account?.id || null });
  let fbSubscription = parse(state.fb_subscription);
  const fbSubscriptionAt = Number(state.fb_subscription_at) || 0;
  if (page && (refresh || !fbSubscription || Date.now() - fbSubscriptionAt > 10 * 60 * 1000) && (await budgetOk())) {
    fbSubscription = await fbSubscriptions(page);
    await redis.hset(K.state, { fb_subscription: JSON.stringify(fbSubscription), fb_subscription_at: Date.now() });
  }

  const origin = new URL(request.url).origin;
  return {
    ok: true,
    account,
    facebook: {
      page: page ? { id: page.id, name: page.name } : null,
      error: page ? '' : (await redis.hget(K.state, 'page_error')) || 'Not looked up yet',
      subscription: page ? fbSubscription : null,
      fields: FB_WEBHOOK_FIELDS,
      missingScopes: token?.ok ? FB_REQUIRED_SCOPES.filter((s) => !(token.scopes || []).includes(s)) : [],
    },
    accountError: account ? '' : (await redis.hget(K.state, 'account_error')) || 'Not looked up yet',
    token,
    webhook: {
      callbackUrl: `${origin}/api/webhook`,
      fields: WEBHOOK_FIELDS,
      subscription,
      lastWebhook: Number(state.last_webhook) || 0,
      lastBadSignature: Number(state.last_bad_signature) || 0,
    },
    settings,
    budget: {
      usage: state.usage === undefined ? null : Number(state.usage),
      usageAt: Number(state.usage_at) || 0,
      pauseUntil: Number(state.pause_until) || 0,
      pauseReason: state.pause_reason || '',
      stopAt: STOP_AT_PERCENT,
    },
    queue,
    startedAt: Number(state.started_at) || 0,
    lastPoll: Number(state.last_poll) || 0,
    lastScan: Number(state.last_scan) || 0,
    graphVersion: GRAPH_VERSION,
    config: {
      META_APP_ID: Boolean(process.env.META_APP_ID),
      META_APP_SECRET: Boolean(process.env.META_APP_SECRET),
      META_ACCESS_TOKEN: Boolean(accessToken()),
      WEBHOOK_VERIFY_TOKEN: Boolean(process.env.WEBHOOK_VERIFY_TOKEN),
      CRON_SECRET: Boolean(process.env.CRON_SECRET),
      DASHBOARD_PASSWORD: passwordConfigured(),
    },
  };
}

// Your posts and reels, 24 at a time, for the post picker. Cached for 10 minutes to save API calls.
// platform=facebook lists your Facebook Page's posts and reels instead.
async function media(url) {
  const after = url.searchParams.get('after') || '';
  if (after && !/^[A-Za-z0-9_\-=]{1,500}$/.test(after)) return fail('Bad page cursor');
  const facebook = url.searchParams.get('platform') === 'facebook';
  const cacheKey = `media:${facebook ? 'fb' : 'page'}:${after || 'first'}`;
  const cached = parse(await redis.get(cacheKey));
  if (cached && typeof cached === 'object') return json(cached);

  if (facebook) {
    const account = await getAccount();
    const fbPage = await getPage({ igAccountId: account?.id || null });
    if (!fbPage) return fail((await redis.hget(K.state, 'page_error')) || 'Facebook is not connected yet.', 503);
    if (!(await budgetOk())) return fail('The API budget is used up right now. Try again in a few minutes.', 503);
    const r = await fbMediaPage(fbPage, after);
    if (!r.ok) return fail(`Facebook said: ${r.error}`, 502);
    const result = { ok: true, items: r.items, next: r.next };
    await redis.set(cacheKey, JSON.stringify(result), { ex: 600 });
    return json(result);
  }

  const account = await getAccount();
  if (!account) return fail('Could not find your Instagram account. Check the status panel.', 503);
  if (!(await budgetOk())) return fail('The API budget is used up right now. Try again in a few minutes.', 503);

  const query = {
    fields: 'id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp,comments_count',
    limit: 24,
  };
  if (after) query.after = after;
  const r = await ig.get(`/${account.id}/media`, query);
  if (!r.ok) return fail(`Instagram said: ${r.error.message}`, 502);

  const page = {
    ok: true,
    items: (r.data?.data || []).map((m) => ({
      id: String(m.id),
      platform: 'instagram',
      caption: String(m.caption || '').slice(0, 300),
      type: m.media_product_type === 'REELS' ? 'REEL' : m.media_type === 'CAROUSEL_ALBUM' ? 'CAROUSEL' : m.media_type === 'VIDEO' ? 'VIDEO' : 'POST',
      permalink: m.permalink || '',
      thumb: m.thumbnail_url || (m.media_type !== 'VIDEO' ? m.media_url : '') || '',
      timestamp: m.timestamp || '',
      comments: Number(m.comments_count) || 0,
    })),
    next: r.data?.paging?.next ? r.data?.paging?.cursors?.after || '' : '',
  };
  await redis.set(cacheKey, JSON.stringify(page), { ex: 600 });
  return json(page);
}

async function logs(url) {
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 200, 1), 500);
  const entries = (await redis.lrange(K.log, 0, limit - 1)).map(parse).filter((e) => e && typeof e === 'object');
  return json({ ok: true, entries });
}

// ---------------------------------------------------------------- handlers
export async function GET(request) {
  if (!redis) return fail(NO_DB_MESSAGE, 500);
  const url = new URL(request.url);
  const action = url.searchParams.get('action');

  if (action === 'session') return json({ ok: true, loggedIn: hasSession(request), passwordConfigured: passwordConfigured() });
  if (!hasSession(request)) return fail('Please log in.', 401);

  try {
    if (action === 'status') return json(await status(request, { refresh: url.searchParams.get('refresh') === '1' }));
    if (action === 'automations') {
      const [automations, stats] = await Promise.all([listAutomations(), allStats()]);
      return json({ ok: true, automations: automations.map((a) => ({ ...a, stats: stats[a.id] || {} })) });
    }
    if (action === 'media') return await media(url);
    if (action === 'logs') return await logs(url);
  } catch (e) {
    console.error('Admin error:', e.message);
    return fail(`Something went wrong: ${e.message}`, 500);
  }
  return fail('Unknown action', 404);
}

export async function POST(request) {
  if (!redis) return fail(NO_DB_MESSAGE, 500);
  if (!sameOrigin(request)) return fail('Request blocked (wrong origin).', 403);
  if (!(request.headers.get('content-type') || '').includes('application/json')) return fail('Expected JSON.', 415);

  const action = new URL(request.url).searchParams.get('action');
  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    return fail('Expected JSON.', 400);
  }

  if (action === 'login') {
    const result = await checkLogin(request, body.password);
    if (!result.ok) return fail(result.error, result.status);
    return json({ ok: true }, 200, { 'Set-Cookie': makeSessionCookie() });
  }
  if (action === 'logout') return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() });
  if (!hasSession(request)) return fail('Please log in.', 401);

  try {
    if (action === 'save') return json({ ok: true, automation: await saveAutomation(body.automation) });
    if (action === 'toggle') return json({ ok: true, automation: await setActive(body.id, body.active) });
    // Safe: only works out what WOULD be sent. Never calls Instagram or Facebook.
    if (action === 'test') return json({ ok: true, result: await simulate(body) });
    if (action === 'delete') {
      await deleteAutomation(body.id);
      return json({ ok: true });
    }
    if (action === 'settings') {
      return json({ ok: true, settings: await saveSettings({ dry_run: body.dry_run, paused: body.paused }) });
    }
    if (action === 'subscribe') {
      const account = await getAccount({ force: true });
      if (!account) return fail('Could not find your Instagram account. Check the status panel.', 503);
      const r = await subscribeWebhooks(account);
      if (!r.ok) return fail(`Instagram refused the subscription: ${r.error.message}`, 502);
      const subscription = await getSubscriptions(account);
      await redis.hset(K.state, { subscription: JSON.stringify(subscription), subscription_at: Date.now() });
      return json({ ok: true, subscription });
    }
    if (action === 'subscribe_page') {
      const account = await getAccount();
      const page = await getPage({ force: true, igAccountId: account?.id || null });
      if (!page) return fail((await redis.hget(K.state, 'page_error')) || 'Facebook is not connected yet.', 503);
      const r = await fbSubscribe(page);
      if (!r.ok) return fail(`Facebook refused the subscription: ${r.error.message}`, 502);
      const subscription = await fbSubscriptions(page);
      await redis.hset(K.state, { fb_subscription: JSON.stringify(subscription), fb_subscription_at: Date.now() });
      return json({ ok: true, subscription });
    }
  } catch (e) {
    // Validation errors from the automation editor arrive here with a plain-English message.
    return fail(e.message, 400);
  }
  return fail('Unknown action', 404);
}
