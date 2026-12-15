// The backup check: finds comments and DMs the webhook missed.
// Runs at most every 5 minutes, and only when there is budget to spare.
import { redis, K, parse, addLog, budgetOk } from './db.js';
import { ig, getAccount, isMine } from './instagram.js';
import { activeRules, matchRules, toMs, postKey } from './automations.js';
import { enqueue } from './engine.js';
import { getPage, isMyPage, fbRecentPosts, fbComments, fbConversations, fbConversation } from './facebook.js';

const MINUTE = 60 * 1000;
export const SCAN_EVERY = 5 * MINUTE;
const SKIP_SCAN_AT_PERCENT = 70; // leave the rest of the budget for sending
const OVERLAP = 10 * MINUTE; // look a little further back than needed, to be safe
const MAX_CONVERSATIONS = 10;

export async function scan(state, deadline) {
  const usage = Number(state.usage) || 0;
  const usageAt = Number(state.usage_at) || 0;
  if (usage >= SKIP_SCAN_AT_PERCENT && Date.now() - usageAt < 15 * MINUTE) {
    return { skipped: `app budget at ${usage}%, saving what is left for sending` };
  }
  if (!(await budgetOk())) return { skipped: 'waiting on the hourly budget' };

  await redis.hset(K.state, { last_scan: Date.now() });
  const rules = await activeRules();
  if (!rules.length) return { skipped: 'no active automations' };
  const account = await getAccount();
  if (!account) return { skipped: 'could not find your Instagram account' };

  const startedAt = Number(state.started_at) || Date.now();
  // If genuine webhooks arrived recently, they are doing the real work: keep this check light.
  const webhookHealthy = Date.now() - (Number(state.last_webhook) || 0) < 30 * MINUTE;
  const ctx = { rules, account, startedAt, deadline, pagesPerPost: webhookHealthy ? 1 : 10, pagesLeft: webhookHealthy ? 5 : 20 };

  const igRules = rules.filter((r) => (r.platforms || ['instagram']).includes('instagram'));
  const fbRules = rules.filter((r) => (r.platforms || []).includes('facebook'));
  let result = { light: webhookHealthy };
  if (igRules.length) {
    const ig = { ...ctx, rules: igRules };
    result = { ...result, ...(await scanPosts(ig)), ...(await scanConversations(ig)) };
    ctx.pagesLeft = ig.pagesLeft;
  }
  if (fbRules.length && !outOfTime(ctx)) {
    result.facebook = await scanFacebook({ ...ctx, rules: fbRules });
  }
  return result;
}

// ---------------------------------------------------------------- Facebook
// Same idea as Instagram: only posts whose comment count changed are read, newest comments first.
// Database keys get an "fb:" prefix so they never mix with Instagram's.
async function scanFacebook(ctx) {
  const page = await getPage({ igAccountId: ctx.account.id });
  if (!page) return { skipped: 'Facebook is not connected' };
  if (!(await budgetOk())) return { skipped: 'waiting on the hourly budget' };

  const r = await fbRecentPosts(page, 100);
  if (!r.ok) {
    await addLog({ type: 'system', platform: 'facebook', result: 'error', error: `Backup check could not list your Facebook posts: ${r.error.message}` });
    return { posts: 0 };
  }
  const posts = r.data?.data || [];
  const { checked, newComments } = await checkFbPosts(page, posts, ctx);
  const dms = await scanFbConversations(page, ctx);
  return { posts: posts.length, postsChecked: checked, newComments, ...dms };
}

// The quick check, every minute between full backup checks: only the Facebook posts an automation was
// set up for (or the newest few, for "all posts" automations), using one call to see if their comment
// counts changed. Facebook doesn't send instant notifications for people without a role on the app
// until it grants Advanced Access, so this keeps the delay to about a minute.
export async function quickFacebook(deadline) {
  const rules = (await activeRules()).filter((r) => (r.platforms || []).includes('facebook'));
  if (!rules.length) return { skipped: 'no Facebook automations' };
  if (!(await budgetOk())) return { skipped: 'waiting on the hourly budget' };
  const page = await getPage();
  if (!page) return { skipped: 'Facebook is not connected' };
  const state = (await redis.hgetall(K.state)) || {};
  const ctx = { rules, startedAt: Number(state.started_at) || Date.now(), deadline, pagesPerPost: 1, pagesLeft: 5 };
  const r = await fbRecentPosts(page, 25);
  if (!r.ok) return { error: r.error.message };
  const posts = (r.data?.data || []).filter((post, i) => wantedPost(rules)(post, i));
  const { checked, newComments } = await checkFbPosts(page, posts, ctx, { onlyWanted: true });
  return { posts: posts.length, postsChecked: checked, newComments };
}

// Posts an automation was set up for, or the newest few when an automation covers every post.
const wantedPost = (rules) => {
  const wanted = new Set(rules.flatMap((r) => r.postKeys || []));
  const anyPost = rules.some((r) => !r.postIds.length);
  return (post, i) => wanted.has(postKey('facebook', post.id)) || (anyPost && i < 5);
};

// Reads new comments on posts whose comment count changed since last time.
// The first look at a wanted post also answers comments from the last 2 hours, so a comment made
// just before Facebook was switched on isn't missed.
async function checkFbPosts(page, posts, ctx, { onlyWanted = false } = {}) {
  const previous = (await redis.hgetall(K.postState)) || {};
  const updates = {};
  let checked = 0;
  let newComments = 0;
  const now = Date.now();

  const isWanted = onlyWanted ? () => true : wantedPost(ctx.rules);
  for (const [i, post] of posts.entries()) {
    const key = `fb:${post.id}`;
    const before = parse(previous[key]);
    const count = Number(post.comments?.summary?.total_count) || 0;
    let firstLook = false;
    if (!before) {
      if (count === 0) {
        updates[key] = JSON.stringify({ c: count, t: now });
        continue;
      }
      if (toMs(post.created_time) < ctx.startedAt) {
        if (!isWanted(post, i)) {
          updates[key] = JSON.stringify({ c: count, t: now });
          continue;
        }
        firstLook = true;
      }
    } else if (Number(before.c) === count) {
      continue;
    }
    if (outOfTime(ctx) || ctx.pagesLeft <= 0 || !(await budgetOk())) break;
    const since = firstLook
      ? Math.max(ctx.startedAt, now - FIRST_LOOK)
      : Math.max(ctx.startedAt, (Number(before?.t) || ctx.startedAt) - OVERLAP);
    const result = await scanFbComments(page, post, since, ctx);
    checked++;
    newComments += result.queued;
    if (result.complete) updates[key] = JSON.stringify({ c: count, t: now });
  }
  if (Object.keys(updates).length) await redis.hset(K.postState, updates);
  return { checked, newComments };
}

async function scanFbComments(page, post, since, ctx) {
  let after = '';
  let pages = 0;
  let queued = 0;
  while (true) {
    if (pages >= ctx.pagesPerPost || ctx.pagesLeft <= 0) return { complete: true, queued };
    if (outOfTime(ctx) || !(await budgetOk())) return { complete: false, queued };
    const r = await fbComments(page, post.id, after);
    pages++;
    ctx.pagesLeft--;
    if (!r.ok) return { complete: r.error.kind === 'fail', queued };

    const jobs = [];
    let reachedOld = false;
    for (const c of r.data?.data || []) {
      const t = toMs(c.created_time);
      if (t && t < since) {
        reachedOld = true;
        break;
      }
      if (!t || t < ctx.startedAt) continue;
      if (isMyPage(page, c.from?.id)) continue;
      if (!matchRules(ctx.rules, c.message, 'comments', 'facebook').length) continue;
      jobs.push({
        member: `fc:${c.id}`,
        kind: 'comment',
        platform: 'facebook',
        id: String(c.id),
        text: c.message ?? '',
        username: c.from?.name || null,
        fromId: c.from?.id ? String(c.from.id) : null,
        mediaId: String(post.id),
        permalink: post.permalink_url || null,
        time: t,
        source: 'backup check',
      });
    }
    const added = await enqueue(jobs);
    queued += added;
    if (reachedOld || (jobs.length && added === 0)) break;
    after = r.data?.paging?.next ? r.data?.paging?.cursors?.after || '' : '';
    if (!after) break;
  }
  return { complete: true, queued };
}

async function scanFbConversations(page, ctx) {
  if (!ctx.rules.some((r) => r.dms) || outOfTime(ctx) || !(await budgetOk())) return { newDms: 0 };
  const r = await fbConversations(page);
  if (!r.ok) {
    await addLog({ type: 'system', platform: 'facebook', result: 'error', error: `Backup check could not list your Messenger chats: ${r.error.message}` });
    return { newDms: 0 };
  }
  const previous = (await redis.hgetall(K.convs)) || {};
  const updates = {};
  let newDms = 0;
  let fetched = 0;
  for (const conv of r.data?.data || []) {
    const key = `fb:${conv.id}`;
    const updated = toMs(conv.updated_time);
    if (!updated || updated < ctx.startedAt) break;
    const before = Number(previous[key]) || 0;
    if (before && updated <= before) break;
    if (fetched >= MAX_CONVERSATIONS || outOfTime(ctx) || !(await budgetOk())) break;
    const m = await fbConversation(page, conv.id);
    fetched++;
    if (!m.ok) {
      if (m.error.kind === 'fail') continue;
      break;
    }
    const since = Math.max(ctx.startedAt, before ? before - OVERLAP : ctx.startedAt);
    const jobs = [];
    for (const msg of m.data?.messages?.data || []) {
      const t = toMs(msg.created_time);
      if (!t || t < since || !msg.message || !msg.id) continue;
      if (isMyPage(page, msg.from?.id)) continue;
      if (!matchRules(ctx.rules, msg.message, 'dms', 'facebook').length) continue;
      jobs.push({
        member: `fd:${msg.id}`,
        kind: 'dm',
        platform: 'facebook',
        id: String(msg.id),
        text: msg.message,
        senderId: String(msg.from?.id || ''),
        username: msg.from?.name || null,
        time: t,
        source: 'backup check',
      });
    }
    newDms += await enqueue(jobs.filter((j) => j.senderId));
    updates[key] = updated;
  }
  if (Object.keys(updates).length) await redis.hset(K.convs, updates);
  return { conversationsChecked: fetched, newDms };
}

// How far back the first look at a Facebook post goes (older comments were there before the automation).
const FIRST_LOOK = 2 * 60 * 60 * 1000;
const outOfTime = (ctx) => Date.now() > ctx.deadline;

async function scanPosts(ctx) {
  // 1. Every post (100 per page).
  const posts = [];
  let next = `/${ctx.account.id}/media`;
  let query = { fields: 'id,permalink,comments_count,timestamp', limit: 100 };
  while (next) {
    if (outOfTime(ctx) || !(await budgetOk())) break;
    const r = await ig.get(next, query);
    if (!r.ok) {
      await addLog({ type: 'system', result: 'error', error: `Backup check could not list your posts: ${r.error.message}` });
      break;
    }
    posts.push(...(r.data?.data || []));
    next = r.data?.paging?.next || null;
    query = undefined;
  }
  if (!posts.length) return { posts: 0, newComments: 0 };

  // 2. Only posts whose comment count changed since last time.
  const previous = (await redis.hgetall(K.postState)) || {};
  const updates = {};
  let newComments = 0;
  let checked = 0;
  const now = Date.now();

  for (const post of posts) {
    const before = parse(previous[post.id]);
    const count = Number(post.comments_count) || 0;
    if (!before) {
      // First time we see this post. Old posts just get a starting point; a brand-new post gets checked.
      if (toMs(post.timestamp) < ctx.startedAt || count === 0) {
        updates[post.id] = JSON.stringify({ c: count, t: now });
        continue;
      }
    } else if (Number(before.c) === count) {
      continue;
    }
    if (outOfTime(ctx) || ctx.pagesLeft <= 0 || !(await budgetOk())) break; // the rest waits for next time
    const since = Math.max(ctx.startedAt, (Number(before?.t) || ctx.startedAt) - OVERLAP);
    const result = await scanComments(post, since, ctx);
    checked++;
    newComments += result.queued;
    if (result.complete) updates[post.id] = JSON.stringify({ c: count, t: now });
  }
  if (Object.keys(updates).length) await redis.hset(K.postState, updates);
  return { posts: posts.length, postsChecked: checked, newComments };
}

// Newest comments first; stops once it reaches comments older than the last check.
async function scanComments(post, since, ctx) {
  let next = `/${post.id}/comments`;
  let query = { fields: 'id,text,username,timestamp,from', limit: 50 };
  let pages = 0;
  let queued = 0;

  while (next) {
    if (pages >= ctx.pagesPerPost || ctx.pagesLeft <= 0) return { complete: true, queued };
    if (outOfTime(ctx) || !(await budgetOk())) return { complete: false, queued };
    const r = await ig.get(next, query);
    pages++;
    ctx.pagesLeft--;
    if (!r.ok) {
      // A real "no" (e.g. comments turned off) would repeat forever, so count it as done.
      return { complete: r.error.kind === 'fail', queued };
    }

    const jobs = [];
    let reachedOld = false;
    const list = r.data?.data || [];
    for (const c of list) {
      const t = toMs(c.timestamp);
      if (t && t < since) {
        reachedOld = true;
        break;
      }
      if (!t || t < ctx.startedAt) continue;
      if (isMine(ctx.account, c.from?.id, c.username)) continue;
      if (!matchRules(ctx.rules, c.text, 'comments').length) continue;
      jobs.push({
        member: `c:${c.id}`,
        kind: 'comment',
        id: String(c.id),
        text: c.text ?? '',
        username: c.username || c.from?.username || null,
        fromId: c.from?.id ? String(c.from.id) : null,
        mediaId: String(post.id),
        permalink: post.permalink || null,
        time: t,
        source: 'backup check',
      });
    }
    const added = await enqueue(jobs);
    queued += added;
    if (reachedOld) break;
    // Every matching comment on this page was already known: the webhook got these.
    if (jobs.length && added === 0) break;
    next = r.data?.paging?.next || null;
    query = undefined;
  }
  return { complete: true, queued };
}

async function scanConversations(ctx) {
  if (outOfTime(ctx) || !(await budgetOk())) return { newDms: 0 };
  const r = await ig.get(`/${ctx.account.id}/conversations`, { platform: 'instagram', fields: 'id,updated_time', limit: 20 });
  if (!r.ok) {
    await addLog({ type: 'system', result: 'error', error: `Backup check could not list your DMs: ${r.error.message}` });
    return { newDms: 0 };
  }

  const previous = (await redis.hgetall(K.convs)) || {};
  const updates = {};
  let newDms = 0;
  let fetched = 0;

  for (const conv of r.data?.data || []) {
    const updated = toMs(conv.updated_time);
    if (!updated || updated < ctx.startedAt) break; // newest first: the rest are older
    const before = Number(previous[conv.id]) || 0;
    if (before && updated <= before) break;
    if (fetched >= MAX_CONVERSATIONS || outOfTime(ctx) || !(await budgetOk())) break;

    const m = await ig.get(`/${conv.id}`, { fields: 'messages.limit(10){id,message,from,created_time}' });
    fetched++;
    if (!m.ok) {
      if (m.error.kind === 'fail') continue;
      break;
    }
    const since = Math.max(ctx.startedAt, before ? before - OVERLAP : ctx.startedAt);
    const jobs = [];
    for (const msg of m.data?.messages?.data || []) {
      const t = toMs(msg.created_time);
      if (!t || t < since || !msg.message || !msg.id) continue;
      if (isMine(ctx.account, msg.from?.id, msg.from?.username)) continue;
      if (!matchRules(ctx.rules, msg.message, 'dms').length) continue;
      jobs.push({
        member: `d:${msg.id}`,
        kind: 'dm',
        id: String(msg.id),
        text: msg.message,
        senderId: String(msg.from?.id || ''),
        username: msg.from?.username || null,
        time: t,
        source: 'backup check',
      });
    }
    newDms += await enqueue(jobs.filter((j) => j.senderId));
    updates[conv.id] = updated;
  }
  if (Object.keys(updates).length) await redis.hset(K.convs, updates);
  return { conversationsChecked: fetched, newDms };
}
