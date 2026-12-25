// Automations: saved in the database, edited from the dashboard. Also the keyword matching.
import crypto from 'node:crypto';
import { redis, K, parse } from './db.js';

// ---------------------------------------------------------------- matching
// Lowercase, remove accents, @mentions, emojis and punctuation, squeeze spaces.
// "Héllo @friend, AI-SEO!! 🔥" → "hello ai seo"
export function normalize(input) {
  return String(input ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/@[\p{L}\p{N}._]+/gu, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

// Spaces inside the keyword do not matter: "AI SEO" matches "aiseo" and "ai seo", and vice versa.
// "contains" needs whole words: "guide" matches "send the guide" but not "guidebook".
function keywordMatches(tokens, compactKeyword, mode) {
  if (!compactKeyword || !tokens.length) return false;
  if (mode === 'exact') return tokens.join('') === compactKeyword;
  for (let i = 0; i < tokens.length; i++) {
    let joined = '';
    for (let j = i; j < tokens.length; j++) {
      joined += tokens[j];
      if (joined === compactKeyword) return true;
      if (joined.length >= compactKeyword.length) break;
    }
  }
  return false;
}

export const PLATFORMS = ['instagram', 'facebook'];

// Every active automation that matches, in order. channel is "comments" or "dms".
// platform is "instagram" or "facebook": automations only fire on the platforms they are switched on for.
// match "any" fires on every comment/DM (with text) on its posts.
export function matchRules(rules, text, channel, platform = 'instagram') {
  const norm = normalize(text);
  const tokens = norm ? norm.split(' ') : [];
  const hits = [];
  for (const rule of rules) {
    if (!rule[channel]) continue;
    if (!(rule.platforms || ['instagram']).includes(platform)) continue;
    if (rule.match === 'any') {
      if (String(text ?? '').trim()) hits.push({ rule, keyword: rule.pairs[0]?.keyword || '' });
      continue;
    }
    const pair = rule.pairs.find((p) => keywordMatches(tokens, p.compact, rule.match));
    if (pair) hits.push({ rule, keyword: pair.keyword });
  }
  return hits;
}

// A post's lookup key. Facebook names the same post "<page id>_<post id>" or just "<post id>",
// so only the part after the last "_" is compared.
export const postKey = (platform, id) => (platform === 'facebook' ? `fb:${String(id ?? '').split('_').pop()}` : `ig:${id}`);

// Does this automation apply to this post? (No posts chosen = every post on its platforms.)
export function appliesToPost(rule, mediaId, platform = 'instagram') {
  if (!rule.postIds.length) return true;
  return Boolean(mediaId) && rule.postKeys.includes(postKey(platform, mediaId));
}

export function fill(template, vars) {
  let text = String(template ?? '');
  if (vars.username) text = text.replace(/\{username\}/g, vars.username);
  else {
    // No name (Facebook hides it for people without a role on the app): leave it out cleanly,
    // so "@{username} thanks!" becomes "Thanks!" and "Hey {username}, here" becomes "Hey, here".
    const lines = text.split('\n').map((line) => {
      if (!/\{username\}/.test(line)) return line;
      line = line.replace(/[ \t]*@?\{username\}[ \t]*/g, ' ').replace(/ +([,.!?:;])/g, '$1').replace(/ {2,}/g, ' ').trim();
      line = line.replace(/^[,.:;]\s*/, '');
      return line.charAt(0).toUpperCase() + line.slice(1);
    });
    text = lines.join('\n');
  }
  return text.replace(/\{keyword\}/g, vars.keyword || '');
}

export const pick = (list) => (list && list.length ? list[Math.floor(Math.random() * list.length)] : null);

// Webhook times come in seconds (comments) or milliseconds (messages); the API uses
// strings like "2025-01-31T12:00:00+0000". Always return milliseconds.
export function toMs(t) {
  if (t === null || t === undefined || t === '') return 0;
  if (typeof t === 'number' || /^\d+$/.test(String(t))) {
    const n = Number(t);
    return n < 1e12 ? n * 1000 : n;
  }
  const ms = Date.parse(String(t).replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(ms) ? ms : 0;
}

// ---------------------------------------------------------------- validation
const LIMITS = { name: 60, keyword: 50, keywords: 30, message: 900, followUp: 300, reply: 300, replies: 10, buttonTitle: 20, buttons: 3, posts: 200 };

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v)).trim();
const strList = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split('\n') : []).map(str).filter(Boolean);

function cleanButtons(a) {
  // Older automations stored a single button_title / button_url.
  const raw = Array.isArray(a.buttons) ? a.buttons : a.button_url ? [{ title: a.button_title, url: a.button_url }] : [];
  const buttons = raw
    .map((b) => ({ title: str(b?.title), url: str(b?.url) }))
    .filter((b) => b.title || b.url);
  if (buttons.length > LIMITS.buttons) throw new Error(`At most ${LIMITS.buttons} buttons (an Instagram limit).`);
  buttons.forEach((b, i) => {
    const n = buttons.length > 1 ? ` ${i + 1}` : '';
    if (!b.url) throw new Error(`Button${n} needs a link.`);
    let u;
    try {
      u = new URL(b.url);
    } catch {
      throw new Error(`The link of button${n} is not a valid web address. It should start with https://`);
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`The link of button${n} must start with https://`);
    if (!b.title) throw new Error(`Button${n} needs a text (what it says on the button).`);
    if (b.title.length > LIMITS.buttonTitle) throw new Error(`Button${n} text can be at most ${LIMITS.buttonTitle} characters.`);
  });
  return buttons;
}

// Turns whatever the dashboard sent into a clean automation, or throws an Error with a plain message.
export function cleanAutomation(input, existing = null) {
  const a = input || {};
  const name = str(a.name);
  if (!name) throw new Error('Give the automation a name.');
  if (name.length > LIMITS.name) throw new Error(`The name can be at most ${LIMITS.name} characters.`);

  const match = a.match === 'exact' ? 'exact' : a.match === 'any' ? 'any' : 'contains';
  const keywords = [...new Set(strList(a.keywords))];
  if (match !== 'any' && !keywords.length) throw new Error('Add at least one keyword (or choose "Any comment").');
  if (keywords.length > LIMITS.keywords) throw new Error(`At most ${LIMITS.keywords} keywords per automation.`);
  for (const k of keywords) {
    if (k.length > LIMITS.keyword) throw new Error(`The keyword "${k.slice(0, 20)}…" is too long (max ${LIMITS.keyword} characters).`);
    if (!normalize(k)) throw new Error(`The keyword "${k}" has no letters or numbers, so it can't be matched.`);
  }

  const comments = a.comments !== false;
  const dms = a.dms === true && !comments; // see commentsOnly below
  if (!comments && !dms) throw new Error('Choose what starts it: comments or DMs.');

  // Older automations have no platform list: they are Instagram only.
  const platforms = Array.isArray(a.platforms) ? PLATFORMS.filter((p) => a.platforms.includes(p)) : ['instagram'];
  if (!platforms.length) throw new Error('Choose where it runs: Instagram, Facebook, or both.');

  const posts = (Array.isArray(a.posts) ? a.posts : [])
    .map((p) => ({ ...p, platform: p?.platform === 'facebook' ? 'facebook' : 'instagram' }))
    .filter((p) => platforms.includes(p.platform))
    .filter((p) => (p.platform === 'facebook' ? /^\d+(_\d+)?$/ : /^\d+$/).test(String(p.id)))
    .slice(0, LIMITS.posts)
    .map((p) => ({
      id: String(p.id),
      platform: p.platform,
      ...(p.platform === 'facebook' && /^\d+$/.test(String(p.alt || '')) ? { alt: String(p.alt) } : {}),
      permalink: /^https:\/\/(www\.|m\.|web\.)?(instagram|facebook)\.com\//.test(str(p.permalink)) ? str(p.permalink) : '',
      caption: str(p.caption).slice(0, 120),
      type: str(p.type).slice(0, 20),
    }));
  if (match === 'any' && comments && !posts.length) {
    throw new Error('"Any comment" must be limited to chosen posts or reels, otherwise every comment on your account would get a DM.');
  }

  const message = str(a.message);
  if (!message) throw new Error('Write the DM message.');
  if (message.length > LIMITS.message) throw new Error(`The DM message can be at most ${LIMITS.message} characters.`);
  const dmMessage = str(a.dm_message);
  if (dmMessage.length > LIMITS.message) throw new Error(`The DM-trigger message can be at most ${LIMITS.message} characters.`);
  const followUp = str(a.follow_up);
  if (followUp.length > LIMITS.followUp) throw new Error(`The follow-up can be at most ${LIMITS.followUp} characters.`);

  const replies = (v, label) => {
    const list = strList(v);
    if (list.length > LIMITS.replies) throw new Error(`At most ${LIMITS.replies} ${label}.`);
    for (const r of list) if (r.length > LIMITS.reply) throw new Error(`Each of the ${label} can be at most ${LIMITS.reply} characters.`);
    return list;
  };
  const publicReply = a.public_reply !== false;
  const successReplies = replies(a.success_replies, 'public replies');

  const now = Date.now();
  return {
    id: existing?.id || str(a.id) || crypto.randomUUID(),
    name,
    active: a.active === undefined ? existing?.active ?? false : Boolean(a.active),
    keywords,
    match,
    comments,
    dms,
    platforms,
    posts,
    message,
    buttons: cleanButtons(a),
    follow_up: followUp,
    dm_message: dmMessage,
    public_reply: publicReply,
    success_replies: successReplies,
    fallback_replies: replies(a.fallback_replies, 'fallback replies'),
    created_at: existing?.created_at || now,
    updated_at: now,
  };
}

// The fast version used by the sending engine.
export function prepare(a) {
  const buttons = Array.isArray(a.buttons) ? a.buttons : a.button_url ? [{ title: a.button_title, url: a.button_url }] : [];
  return {
    id: a.id,
    name: a.name,
    active: Boolean(a.active),
    pairs: (a.keywords || []).map((k) => ({ keyword: k, compact: normalize(k).replace(/ /g, '') })).filter((p) => p.compact),
    match: a.match === 'exact' || a.match === 'any' ? a.match : 'contains',
    comments: a.comments !== false,
    dms: Boolean(a.dms) && a.comments === false,
    platforms: Array.isArray(a.platforms) && a.platforms.length ? a.platforms : ['instagram'],
    postIds: (a.posts || []).map((p) => String(p.id)),
    // A Facebook reel can be named by its post id or its video id: both are accepted.
    postKeys: (a.posts || []).flatMap((p) =>
      p.platform === 'facebook' ? [postKey('facebook', p.id), ...(p.alt ? [postKey('facebook', p.alt)] : [])] : [postKey('instagram', p.id)],
    ),
    message: a.message,
    dm_message: a.dm_message || '',
    follow_up: a.follow_up || '',
    buttons: buttons.filter((b) => b && b.url && b.title).map((b) => ({ title: String(b.title).slice(0, 20), url: b.url })).slice(0, 3),
    success_replies: a.public_reply === false ? [] : a.success_replies || [],
    fallback_replies: a.fallback_replies || [],
  };
}

// ---------------------------------------------------------------- storage
// An automation is for comments OR for DMs, never both: people who simply message you must not get
// the reply meant for a post. Older automations saved with both switched on count as comments only.
const commentsOnly = (a) => (a.comments !== false && a.dms ? { ...a, dms: false } : a);

export async function listAutomations() {
  const all = (await redis.hgetall(K.automations)) || {};
  return Object.values(all)
    .map(parse)
    .filter((a) => a && typeof a === 'object' && a.id)
    .map(commentsOnly)
    .sort((x, y) => (x.created_at || 0) - (y.created_at || 0));
}

export async function activeRules() {
  return (await listAutomations()).filter((a) => a.active).map(prepare);
}

export async function saveAutomation(input) {
  const existing = input?.id ? parse(await redis.hget(K.automations, String(input.id))) : null;
  const clean = cleanAutomation(input, existing && typeof existing === 'object' ? existing : null);
  await redis.hset(K.automations, { [clean.id]: JSON.stringify(clean) });
  return clean;
}

export async function setActive(id, active) {
  const a = parse(await redis.hget(K.automations, String(id)));
  if (!a || typeof a !== 'object') throw new Error('That automation no longer exists.');
  a.active = Boolean(active);
  a.updated_at = Date.now();
  await redis.hset(K.automations, { [a.id]: JSON.stringify(a) });
  return a;
}

export async function deleteAutomation(id) {
  await redis.hdel(K.automations, String(id));
}

// ---------------------------------------------------------------- stats
// One hash "stats" with fields "<automation id>:<metric>". Metrics: triggered, sent, fallback, dm, failed, last.
export async function recordStat(id, metric) {
  if (!id) return;
  try {
    const p = redis.pipeline();
    p.hincrby(K.stats, `${id}:${metric}`, 1);
    if (metric === 'triggered') p.hset(K.stats, { [`${id}:last`]: Date.now() });
    await p.exec();
  } catch (e) {
    console.error('Could not record a stat:', e.message);
  }
}

export async function allStats() {
  const raw = (await redis.hgetall(K.stats)) || {};
  const out = {};
  for (const [field, value] of Object.entries(raw)) {
    const i = field.lastIndexOf(':');
    const id = field.slice(0, i);
    (out[id] ||= {})[field.slice(i + 1)] = Number(value) || 0;
  }
  return out;
}

// ---------------------------------------------------------------- the Test tool
// Works out what WOULD happen for a pretend comment or DM. Never calls Instagram, never sends.
export async function simulate({ text, channel = 'comments', mediaId = '', username = 'testuser', platform = 'instagram' }) {
  const all = (await listAutomations()).map(prepare);
  const ch = channel === 'dms' ? 'dms' : 'comments';
  const pf = platform === 'facebook' ? 'facebook' : 'instagram';
  const hits = matchRules(all, text, ch, pf).filter((h) => ch === 'dms' || appliesToPost(h.rule, mediaId, pf));
  const active = hits.find((h) => h.rule.active);
  const inactive = hits.filter((h) => !h.rule.active).map((h) => h.rule.name);
  if (!active) {
    return {
      matched: null,
      inactiveMatches: inactive,
      reason: !String(text ?? '').trim()
        ? 'Type a comment or message to test.'
        : inactive.length
          ? 'It matches an automation that is switched off.'
          : ch === 'comments' && matchRules(all, text, ch, pf).length
            ? 'It matches an automation, but that automation is limited to other posts.'
            : matchRules(all, text, ch, pf === 'facebook' ? 'instagram' : 'facebook').length
              ? `It matches an automation, but that automation is not switched on for ${pf === 'facebook' ? 'Facebook' : 'Instagram'}.`
              : ch === 'dms' && matchRules(all, text, 'comments', pf).length
                ? 'Nothing is sent: it matches an automation for comments, and those never answer separate messages.'
                : 'No automation matches this text.',
    };
  }
  const { rule, keyword } = active;
  const vars = { username: String(username || 'testuser').replace(/^@/, ''), keyword };
  if (ch === 'comments') {
    const dm = [fill(rule.message, vars), fill(rule.follow_up, vars)].filter((s) => s.trim()).join('\n\n');
    return {
      matched: { id: rule.id, name: rule.name, keyword },
      inactiveMatches: inactive,
      comment: {
        dm,
        buttons: rule.buttons,
        publicReplies: rule.success_replies.map((r) => fill(r, vars)),
        fallbackReplies: rule.fallback_replies.map((r) => fill(r, vars)),
      },
    };
  }
  return {
    matched: { id: rule.id, name: rule.name, keyword },
    inactiveMatches: inactive,
    dm: {
      message: fill(rule.dm_message || rule.message, vars),
      buttons: rule.buttons,
      followUp: fill(rule.follow_up, vars),
    },
  };
}
