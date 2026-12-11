// The queue: every comment and DM is saved here first, then answered when the budget allows.
//
// Job ids ("members"):
//   c:<comment id>   a comment to answer
//   d:<message id>   a DM to answer
//   or:<random>      a delayed public reply (e.g. "Sent 📩" that hit the budget)
//   od:<random>      a delayed DM (e.g. a follow-up that hit the budget)
// DM jobs are always answered before comment jobs: a DM reply expires after 24 hours,
// a comment's private reply after 7 days.
import crypto from 'node:crypto';
import { redis, K, parse, addLog, getState, getSettings, budgetOk, startPause } from './db.js';
import { ig, getAccount, isMine, sendMessage, replyToComment, runtime } from './instagram.js';
import { activeRules, matchRules, appliesToPost, fill, pick, recordStat } from './automations.js';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const COMMENT_WINDOW = 7 * DAY;
const DM_WINDOW = DAY;
const MAX_TRIES = 3;
const RATE_LIMIT_PAUSE = 15 * MINUTE;
const HANDLED_TTL = 30 * 24 * 3600; // seconds
const COMMENT_COOLDOWN = 24 * 3600; // seconds
const DM_COOLDOWN = 10 * 60; // seconds

export const handledKey = (member) => `handled:${member}`;
const queueOf = (member) => (member.startsWith('d:') || member.startsWith('od:') ? K.qdm : K.qcomment);
const at = (username) => (username ? `@${username}` : '');
const dry = (label) => (runtime.dryRun ? `${label} (dry run)` : label);

// ---------------------------------------------------------------- first run
export async function ensureStarted() {
  const st = await getState();
  if (st.started_at) return st;
  const set = await redis.hsetnx(K.state, 'started_at', Date.now());
  if (set) {
    await addLog({ type: 'system', result: 'started', note: 'First run. Every comment and message from before this moment will be ignored.' });
  }
  return getState();
}

// ---------------------------------------------------------------- adding jobs
// Saves jobs straight away (before any sending). Skips ones already handled or already queued.
export async function enqueue(jobs) {
  if (!jobs.length) return 0;
  const check = redis.pipeline();
  for (const j of jobs) check.exists(handledKey(j.member));
  const handled = await check.exec();
  const fresh = jobs.filter((_, i) => !Number(handled[i]));
  if (!fresh.length) return 0;

  const write = redis.pipeline();
  for (const j of fresh) {
    const { member, ...job } = j;
    if (!job.time) job.time = Date.now();
    write.hsetnx(K.qdata, member, JSON.stringify(job));
    write.zadd(queueOf(member), { nx: true }, { score: Date.now(), member });
  }
  const results = await write.exec();
  return results.filter((r, i) => i % 2 === 1 && Number(r) === 1).length;
}

async function queueOut(action, target, text, logBase) {
  const member = `${action === 'dm' ? 'od' : 'or'}:${crypto.randomUUID()}`;
  const job = { kind: 'out', action, target, text, log: logBase, time: Date.now() };
  await redis
    .pipeline()
    .hset(K.qdata, { [member]: JSON.stringify(job) })
    .zadd(queueOf(member), { score: Date.now() + MINUTE, member })
    .exec();
}

async function finish(member, markHandled) {
  const p = redis.pipeline();
  p.zrem(queueOf(member), member);
  p.hdel(K.qdata, member);
  if (markHandled) p.set(handledKey(member), 1, { ex: HANDLED_TTL });
  await p.exec();
  return 'next';
}

async function reschedule(member, job, delayMs) {
  await redis
    .pipeline()
    .hset(K.qdata, { [member]: JSON.stringify(job) })
    .zadd(queueOf(member), { score: Date.now() + delayMs, member })
    .exec();
}

// A send failed in a way that is not the person's fault.
// Rate limited → put it back, pause everything, stop the loop now.
// Temporary   → try again in a few minutes, up to 3 tries.
async function retryLater(member, job, err, what, logBase) {
  if (err.kind === 'rate') {
    await reschedule(member, job, MINUTE);
    await startPause(RATE_LIMIT_PAUSE, `Instagram said "too many requests" while ${what}${err.code ? ` (code ${err.code})` : ''}`);
    return 'stop';
  }
  job.attempts = (job.attempts || 0) + 1;
  if (job.attempts >= MAX_TRIES) {
    await finish(member, true);
    await addLog({ ...logBase, result: 'gave up', error: `${err.message}. Tried ${MAX_TRIES} times while ${what}.` });
    if (logBase?.ruleId) await recordStat(logBase.ruleId, 'failed');
    return 'next';
  }
  await reschedule(member, job, job.attempts * 2 * MINUTE);
  await addLog({ ...logBase, result: 'will retry', error: `${err.message} (try ${job.attempts} of ${MAX_TRIES}, while ${what})` });
  return 'next';
}

// Public reply under a comment. Returns {status, text, error, stop}.
async function publicReply(commentId, template, vars, logBase) {
  if (!template) return { status: 'none' };
  const text = fill(template, vars);
  if (!(await budgetOk())) {
    await queueOut('reply', commentId, text, logBase);
    return { status: 'queued', text, stop: true };
  }
  const r = await replyToComment(commentId, text);
  if (r.ok) return { status: 'replied', text };
  if (r.error.kind === 'fail') return { status: 'failed', text, error: r.error.message };
  await queueOut('reply', commentId, text, logBase);
  if (r.error.kind === 'rate') {
    await startPause(RATE_LIMIT_PAUSE, `Instagram said "too many requests" while replying to a comment (code ${r.error.code})`);
    return { status: 'queued', text, stop: true };
  }
  return { status: 'queued', text };
}

function describeReply(reply) {
  if (reply.status === 'replied') return `Replied: "${reply.text}"`;
  if (reply.status === 'queued') return `Public reply "${reply.text}" is queued until the budget allows`;
  if (reply.status === 'failed') return `Public reply failed: ${reply.error}`;
  return '';
}

// ---------------------------------------------------------------- comments
async function fetchComment(job) {
  const r = await ig.get(`/${job.id}`, { fields: 'id,text,username,timestamp,from,media{id,permalink}' });
  if (r.ok) {
    const c = r.data || {};
    job.text = c.text ?? '';
    job.username = c.username || c.from?.username || job.username || null;
    job.fromId = c.from?.id ? String(c.from.id) : job.fromId || null;
    job.mediaId = c.media?.id ? String(c.media.id) : job.mediaId || null;
    job.permalink = c.media?.permalink || job.permalink || null;
    if (c.timestamp) job.time = Date.parse(String(c.timestamp).replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) || job.time;
    job.verify = false;
  }
  return r;
}

async function lookUp(member, job, logBase, why) {
  if (!(await budgetOk())) return 'stop';
  const r = await fetchComment(job);
  if (r.ok) return null;
  if (r.error.kind === 'fail') {
    await finish(member, true);
    await addLog({ ...logBase, result: 'skipped', note: why, error: r.error.message });
    return 'next';
  }
  return retryLater(member, job, r.error, 'looking up the comment', logBase);
}

async function processComment(member, job, ctx) {
  const { account, rules, startedAt } = ctx;
  let logBase = { type: 'comment', user: at(job.username), text: job.text ?? '' };

  // 1. Unsigned webhooks are never trusted: look the comment up on Instagram first.
  if (job.verify || job.text == null) {
    const stop = await lookUp(member, job, logBase, 'Could not look up this comment (deleted, or not on your posts)');
    if (stop) return stop;
    logBase = { type: 'comment', user: at(job.username), text: job.text };
  }

  // 2. Never answer myself, and never anything from before the first run.
  if (isMine(account, job.fromId, job.username)) return finish(member, true);
  if (!job.time || job.time < startedAt) return finish(member, true);

  // 3. Which automation? Only look the post up if a matching automation is limited to chosen reels.
  const hits = matchRules(rules, job.text, 'comments');
  if (!hits.length) return finish(member, true);
  if (!job.mediaId && hits.some((h) => h.rule.postIds.length)) {
    const stop = await lookUp(member, job, logBase, 'Could not find which post this comment is on');
    if (stop) return stop;
  }
  const hit = hits.find((h) => appliesToPost(h.rule, job.mediaId));
  if (!hit) return finish(member, true);

  const { rule, keyword } = hit;
  const vars = { username: job.username || '', keyword };
  logBase = { ...logBase, rule: rule.name, ruleId: rule.id, post: job.permalink || undefined, media: job.mediaId || undefined };

  // 4. Claim it BEFORE sending, so nothing is ever sent twice.
  const claimKey = handledKey(member);
  if (!(await redis.set(claimKey, 1, { nx: true, ex: HANDLED_TTL }))) return finish(member, false);
  ctx.held = [claimKey];
  const who = job.fromId || String(job.username || '').toLowerCase() || member;
  const cooldownKey = `cooldown:comment:${rule.id}:${who}`;
  if (!(await redis.set(cooldownKey, 1, { nx: true, ex: COMMENT_COOLDOWN }))) {
    await addLog({ ...logBase, result: 'skipped', note: 'Cooldown: they already got this automation in the last 24 hours' });
    return finish(member, false);
  }
  ctx.held = [claimKey, cooldownKey];
  const release = () => redis.del(claimKey, cooldownKey);
  if (!job.counted) {
    job.counted = true;
    await recordStat(rule.id, 'triggered');
  }

  // 5. Too old for a DM? Go straight to the public fallback reply.
  if (Date.now() - job.time > COMMENT_WINDOW) {
    const reply = await publicReply(job.id, pick(rule.fallback_replies), vars, logBase);
    await addLog({ ...logBase, result: dry('fallback reply'), note: `Comment is over 7 days old, so Instagram no longer allows a DM. ${describeReply(reply)}` });
    await recordStat(rule.id, 'fallback');
    await finish(member, false);
    return reply.stop ? 'stop' : 'next';
  }

  if (!(await budgetOk())) {
    await release();
    return 'stop';
  }

  // 6. The private reply: ONE message, so message + follow-up go together, with the button.
  const text = [fill(rule.message, vars), fill(rule.follow_up, vars)].filter((s) => s.trim()).join('\n\n');
  const res = await sendMessage(account, { comment_id: job.id }, text, rule.buttons);

  if (res.ok) {
    const reply = await publicReply(job.id, pick(rule.success_replies), vars, logBase);
    await addLog({ ...logBase, result: dry('DM sent'), note: [res.note, describeReply(reply)].filter(Boolean).join('. ') });
    await recordStat(rule.id, 'sent');
    await finish(member, false);
    return reply.stop ? 'stop' : 'next';
  }

  if (res.error.kind === 'fail') {
    // Instagram says we can't DM this person: ask them publicly to DM us instead.
    const reply = await publicReply(job.id, pick(rule.fallback_replies), vars, logBase);
    await addLog({ ...logBase, result: dry('fallback reply'), error: `DM not allowed: ${res.error.message}`, note: describeReply(reply) });
    await recordStat(rule.id, 'fallback');
    await finish(member, false);
    return reply.stop ? 'stop' : 'next';
  }

  await release();
  return retryLater(member, job, res.error, 'sending the DM', logBase);
}

// ---------------------------------------------------------------- DMs
async function processDM(member, job, ctx) {
  const { account, rules, startedAt } = ctx;
  const logBase = { type: 'dm', user: job.username ? at(job.username) : `id ${job.senderId}`, text: job.text };

  if (isMine(account, job.senderId, job.username)) return finish(member, true);
  if (!job.time || job.time < startedAt) return finish(member, true);

  const hit = matchRules(rules, job.text, 'dms')[0];
  if (!hit) return finish(member, true);
  const { rule, keyword } = hit;
  const base = { ...logBase, rule: rule.name, ruleId: rule.id };

  if (Date.now() - job.time > DM_WINDOW) {
    await addLog({ ...base, result: 'skipped', note: 'Message is over 24 hours old, so Instagram no longer allows a reply' });
    return finish(member, true);
  }

  const claimKey = handledKey(member);
  if (!(await redis.set(claimKey, 1, { nx: true, ex: HANDLED_TTL }))) return finish(member, false);
  ctx.held = [claimKey];
  const cooldownKey = `cooldown:dm:${rule.id}:${job.senderId}`;
  if (!(await redis.set(cooldownKey, 1, { nx: true, ex: DM_COOLDOWN }))) {
    await addLog({ ...base, result: 'skipped', note: 'Cooldown: they already got this automation in the last 10 minutes' });
    return finish(member, false);
  }
  ctx.held = [claimKey, cooldownKey];

  if (!(await budgetOk())) {
    await redis.del(claimKey, cooldownKey);
    return 'stop';
  }
  if (!job.counted) {
    job.counted = true;
    await recordStat(rule.id, 'triggered');
  }

  // DM notifications don't include the username. Look it up only if the message uses {username}.
  const template = rule.dm_message || rule.message;
  if (!job.username && /\{username\}/.test(template + rule.follow_up) && (await budgetOk())) {
    const who = await ig.get(`/${job.senderId}`, { fields: 'username,name' });
    if (who.ok) job.username = who.data?.username || who.data?.name || '';
  }
  const vars = { username: job.username || '', keyword };
  const res = await sendMessage(account, { id: job.senderId }, fill(template, vars), rule.buttons);

  if (res.ok) {
    let note = res.note || '';
    let stop = false;
    const followUp = fill(rule.follow_up, vars).trim();
    if (followUp) {
      // Separate second message. If it can't go now, it is queued, never dropped.
      if (await budgetOk()) {
        const r2 = await sendMessage(account, { id: job.senderId }, followUp, []);
        if (!r2.ok && r2.error.kind !== 'fail') {
          await queueOut('dm', job.senderId, followUp, base);
          if (r2.error.kind === 'rate') {
            await startPause(RATE_LIMIT_PAUSE, `Instagram said "too many requests" while sending a follow-up (code ${r2.error.code})`);
            stop = true;
          }
          note = [note, 'Follow-up queued'].filter(Boolean).join('. ');
        } else if (!r2.ok) {
          note = [note, `Follow-up failed: ${r2.error.message}`].filter(Boolean).join('. ');
        }
      } else {
        await queueOut('dm', job.senderId, followUp, base);
        note = [note, 'Follow-up queued until the budget allows'].filter(Boolean).join('. ');
        stop = true;
      }
    }
    await addLog({ ...base, result: dry('DM reply sent'), note });
    await recordStat(rule.id, 'dm');
    await finish(member, false);
    return stop ? 'stop' : 'next';
  }

  if (res.error.kind === 'fail') {
    await addLog({ ...base, result: 'failed', error: res.error.message });
    await recordStat(rule.id, 'failed');
    return finish(member, false);
  }

  await redis.del(claimKey, cooldownKey);
  return retryLater(member, job, res.error, 'replying to the DM', base);
}

// ---------------------------------------------------------------- delayed sends
async function processOut(member, job, ctx) {
  const base = job.log || { type: 'system' };
  if (!(await budgetOk())) return 'stop';
  const r =
    job.action === 'reply'
      ? await replyToComment(job.target, job.text)
      : await sendMessage(ctx.account, { id: job.target }, job.text, []);
  if (r.ok) {
    await addLog({ ...base, result: dry(job.action === 'reply' ? 'delayed reply sent' : 'delayed follow-up sent'), note: `"${job.text}"` });
    return finish(member, false);
  }
  if (r.error.kind === 'fail') {
    await addLog({ ...base, result: 'delayed send failed', error: r.error.message });
    return finish(member, false);
  }
  return retryLater(member, job, r.error, job.action === 'reply' ? 'sending a delayed public reply' : 'sending a delayed follow-up', base);
}

// ---------------------------------------------------------------- the sending loop
async function processJob(member, ctx) {
  const job = parse(await redis.hget(K.qdata, member));
  if (!job || typeof job !== 'object') {
    await redis.zrem(queueOf(member), member);
    return 'next';
  }
  ctx.held = [];
  try {
    if (job.kind === 'comment') return await processComment(member, job, ctx);
    if (job.kind === 'dm') return await processDM(member, job, ctx);
    if (job.kind === 'out') return await processOut(member, job, ctx);
    return await finish(member, false);
  } catch (e) {
    // Something unexpected (e.g. a database hiccup). Undo the claim and try again later.
    if (ctx.held.length) await redis.del(...ctx.held).catch(() => {});
    return retryLater(member, job, { kind: 'temp', message: `Unexpected error: ${e.message}` }, 'handling it', {
      type: job.kind || 'system',
      user: job.username ? at(job.username) : '',
      text: job.text || '',
    });
  }
}

async function nextBatch(seen) {
  const now = Date.now();
  for (const queue of [K.qdm, K.qcomment]) {
    const ids = (await redis.zrange(queue, 0, now, { byScore: true, offset: 0, count: 10 })).map(String);
    const fresh = ids.filter((m) => !seen.has(m));
    if (fresh.length) return fresh;
  }
  return [];
}

// Works through the queue until it is empty, the budget runs out, or the deadline passes.
export async function drain(deadline) {
  // Cheapest possible exit when nothing is waiting (this runs every minute).
  if (!(await nextBatch(new Set())).length) return { processed: 0 };

  const settings = await getSettings();
  if (settings.paused) return { skipped: 'automations are paused on the dashboard' };
  runtime.dryRun = settings.dryRun;

  const lockMs = Math.max(5000, deadline - Date.now() + 15000);
  const gotLock = await redis.set(K.lock, '1', { nx: true, px: lockMs });
  if (!gotLock) return { skipped: 'another run is already sending' };

  let processed = 0;
  let stopped = null;
  try {
    const st = await getState();
    const ctx = { rules: await activeRules(), startedAt: Number(st.started_at) || Date.now(), account: null, held: [] };
    const seen = new Set();

    outer: while (Date.now() < deadline) {
      if (!(await budgetOk())) {
        stopped = 'waiting on the API budget';
        break;
      }
      const batch = await nextBatch(seen);
      if (!batch.length) break;
      if (!ctx.account) {
        ctx.account = await getAccount();
        if (!ctx.account) {
          stopped = 'could not find your Instagram account';
          break;
        }
      }
      for (const member of batch) {
        if (Date.now() >= deadline) break outer;
        seen.add(member);
        const result = await processJob(member, ctx);
        processed++;
        if (result === 'stop') {
          stopped = 'rate limited or out of budget';
          break outer;
        }
      }
    }
  } finally {
    await redis.del(K.lock);
  }
  return { processed, stopped };
}

// ---------------------------------------------------------------- webhook payloads
// Turns a webhook body into queue jobs.
// Signed (genuine) payload → trusted as is, so a comment costs one call (the DM), not two.
// Unsigned → nothing in it is trusted: comment ids are queued to be looked up on Instagram,
// DMs are ignored (the backup check will find real ones).
// accountId (if known) makes sure we only act for YOUR Instagram account.
export function webhookJobs(body, signed, rules, accountId = null) {
  const jobs = [];
  let ignoredDms = 0;
  let unsignedComments = 0;
  const toMs = (t) => {
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) return Date.now();
    return n < 1e12 ? n * 1000 : n; // seconds for comments, milliseconds for messages
  };

  const addMessage = (m, owner, entryTime) => {
    const msg = m?.message;
    if (!msg || msg.is_echo || msg.is_self || msg.is_deleted || !msg.mid) return;
    if (!signed) {
      ignoredDms++;
      return;
    }
    const sender = m.sender?.id ? String(m.sender.id) : null;
    if (!sender || sender === owner) return;
    if (!msg.text || !matchRules(rules, msg.text, 'dms').length) return;
    jobs.push({
      member: `d:${msg.mid}`,
      kind: 'dm',
      id: String(msg.mid),
      text: msg.text,
      senderId: sender,
      username: null,
      time: m.timestamp ? toMs(m.timestamp) : entryTime,
      source: 'webhook',
    });
  };

  if (body?.object && body.object !== 'instagram') return { jobs, ignoredDms };

  for (const entry of body?.entry || []) {
    const owner = entry?.id ? String(entry.id) : null;
    if (accountId && owner && owner !== String(accountId)) continue; // not your account
    const entryTime = toMs(entry?.time);

    for (const change of entry?.changes || []) {
      if (change?.field === 'messages' && change.value?.message) {
        addMessage(change.value, owner, entryTime);
        continue;
      }
      if (change?.field !== 'comments') continue;
      const v = change.value || {};
      const id = v.comment_id || v.id;
      if (!id) continue;
      if (signed) {
        const fromId = v.from?.id ? String(v.from.id) : null;
        if (owner && fromId === owner) continue; // my own comment or reply
        if (typeof v.text === 'string' && !matchRules(rules, v.text, 'comments').length) continue;
        jobs.push({
          member: `c:${id}`,
          kind: 'comment',
          id: String(id),
          text: typeof v.text === 'string' ? v.text : null,
          username: v.from?.username || null,
          fromId,
          mediaId: v.media?.id ? String(v.media.id) : null,
          time: entryTime,
          source: 'webhook',
        });
      } else if (unsignedComments < 25) {
        unsignedComments++;
        jobs.push({ member: `c:${id}`, kind: 'comment', id: String(id), verify: true, time: entryTime, source: 'unsigned webhook' });
      }
    }

    for (const m of entry?.messaging || []) addMessage(m, owner, entryTime);
  }
  return { jobs, ignoredDms };
}

export async function queueSizes() {
  const [dms, comments] = await Promise.all([redis.zcard(K.qdm), redis.zcard(K.qcomment)]);
  return { dms: Number(dms) || 0, comments: Number(comments) || 0 };
}
