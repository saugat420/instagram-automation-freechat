// Talking to your Facebook Page (same Meta app and same System User token as Instagram).
//
// How it works:
// - The System User token finds the Page with /me/accounts, which also returns a Page access token.
//   Page actions (Messenger DMs, comment replies, reading comments) need that Page token.
// - The Page token is kept in memory only. It is never written to the database or a log.
// - Which Page: FB_PAGE_ID if set, otherwise the Page linked to your Instagram account,
//   otherwise the only Page the token can use.
// - Facebook comment ids look like "<post id>_<comment id>", so the post is known from the id.
import { redis, K, parse, addLog, budgetOk } from './db.js';
import { request, extraSecrets, sendWithButtons, runtime } from './instagram.js';

const DAY = 24 * 60 * 60 * 1000;
export const FB_WEBHOOK_FIELDS = ['feed', 'messages'];
export const FB_REQUIRED_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_read_user_content',
  'pages_manage_metadata',
  'pages_manage_engagement',
  'pages_messaging',
];

// The part after the last "_" ("123_456" → "456"). Facebook uses both forms for the same post.
export const tail = (id) => String(id ?? '').split('_').pop();

// ---------------------------------------------------------------- the Page and its token
let pageCache = null; // {id, name, token}
let pageCachedAt = 0;

const NO_PAGE =
  'Facebook is not connected yet. Give the Freechat System User access to your Page and add the pages_* permissions to its token (README, "Facebook").';

// Returns {id, name} plus an in-memory token, or null (the reason goes to state.page_error).
export async function getPage({ force = false, igAccountId = null } = {}) {
  if (!force && pageCache && Date.now() - pageCachedAt < 6 * 3600 * 1000) return pageCache;
  if (!(await budgetOk())) return pageCache;

  const r = await request('GET', '/me/accounts', { query: { fields: 'id,name,access_token,instagram_business_account', limit: 100 } });
  if (!r.ok) {
    const missingPermission = r.error.code === 100 || r.error.code === 200 || r.error.code === 10;
    return pageProblem(missingPermission ? NO_PAGE : `Could not find your Facebook Page: ${r.error.message}`);
  }
  const pages = (r.data?.data || []).filter((p) => p?.id && p.access_token);
  const wanted = (process.env.FB_PAGE_ID || '').trim();
  let page = null;
  if (wanted) page = pages.find((p) => String(p.id) === wanted);
  else if (igAccountId) page = pages.find((p) => String(p.instagram_business_account?.id || '') === String(igAccountId));
  if (!page && !wanted && pages.length === 1) page = pages[0];

  if (!page) {
    const list = pages.map((p) => `${p.name} = ${p.id}`).join(', ');
    return pageProblem(
      !pages.length
        ? NO_PAGE
        : wanted
          ? `FB_PAGE_ID ${wanted} is not one of the Pages this token can use (${list}).`
          : `This token can use ${pages.length} Pages. Set FB_PAGE_ID in Vercel to one of: ${list}.`,
    );
  }

  extraSecrets.add(page.access_token);
  pageCache = { id: String(page.id), name: page.name || '', token: page.access_token };
  pageCachedAt = Date.now();
  await redis.hset(K.state, { page: JSON.stringify({ id: pageCache.id, name: pageCache.name }), page_at: Date.now(), page_error: '' });
  return pageCache;
}

async function pageProblem(error) {
  const before = await redis.hget(K.state, 'page_error');
  await redis.hset(K.state, { page_error: error });
  if (before !== error) await addLog({ type: 'system', platform: 'facebook', result: 'error', error });
  pageCache = null;
  return null;
}

// Page details for showing on the dashboard (no token).
export async function savedPage() {
  return parse(await redis.hget(K.state, 'page'));
}

const fb = (page) => ({
  get: (path, query) => request('GET', path, { query, token: page.token }),
  post: (path, body, query) => request('POST', path, { body, query, token: page.token }),
});

export function isMyPage(page, id) {
  return Boolean(page && id && String(id) === page.id);
}

// ---------------------------------------------------------------- sending
// Messenger: a private reply to a comment ({comment_id}) or a reply to a message ({id} = the person's PSID).
export async function fbSendMessage(page, recipient, text, buttons = []) {
  const extra = recipient.comment_id ? {} : { messaging_type: 'RESPONSE' };
  return sendWithButtons((body) => fb(page).post(`/${page.id}/messages`, body), recipient, text, buttons, extra);
}

export async function fbReplyToComment(page, commentId, text) {
  if (runtime.dryRun) return { ok: true, dry: true };
  return fb(page).post(`/${commentId}/comments`, { message: String(text) });
}

// Fills in a comment job from Facebook (used for unsigned webhooks and missing details).
export async function fbFetchComment(page, job) {
  const r = await fb(page).get(`/${job.id}`, { fields: 'id,message,from{id,name},created_time,permalink_url' });
  if (r.ok) {
    const c = r.data || {};
    job.text = c.message ?? '';
    job.username = c.from?.name || job.username || null;
    job.fromId = c.from?.id ? String(c.from.id) : job.fromId || null;
    job.mediaId = job.mediaId || (String(job.id).includes('_') ? String(job.id).split('_')[0] : null);
    job.permalink = c.permalink_url || job.permalink || null;
    if (c.created_time) job.time = Date.parse(String(c.created_time).replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) || job.time;
    job.verify = false;
  }
  return r;
}

// First name of someone who messaged the Page (Messenger doesn't include it in the notification).
export async function fbName(page, psid) {
  const r = await fb(page).get(`/${psid}`, { fields: 'first_name,name' });
  return r.ok ? r.data?.first_name || r.data?.name || '' : '';
}

// ---------------------------------------------------------------- webhooks for the Page
export async function fbSubscribe(page) {
  return fb(page).post(`/${page.id}/subscribed_apps`, null, { subscribed_fields: FB_WEBHOOK_FIELDS.join(',') });
}

export async function fbSubscriptions(page) {
  const r = await fb(page).get(`/${page.id}/subscribed_apps`);
  if (!r.ok) return { ok: false, error: r.error.message };
  const appId = String(process.env.META_APP_ID || '');
  const apps = r.data?.data || [];
  const mine = apps.find((a) => String(a.id ?? a.app_id) === appId) || (appId ? null : apps[0]) || null;
  const fields = (mine?.subscribed_fields || []).map(String);
  return {
    ok: true,
    subscribed: Boolean(mine) && FB_WEBHOOK_FIELDS.every((f) => fields.includes(f)),
    fields,
    otherApps: apps.filter((a) => a !== mine).map((a) => a.name || a.id || a.app_id).filter(Boolean),
  };
}

// ---------------------------------------------------------------- your posts and reels
const isoMs = (t) => Date.parse(String(t || '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) || 0;

function typeOf(p) {
  const link = String(p.permalink_url || '');
  const media = p.attachments?.data?.[0];
  if (/\/reel\//.test(link) || /reel/.test(String(media?.type || ''))) return 'REEL';
  if (/video/.test(String(media?.media_type || media?.type || p.status_type || ''))) return 'VIDEO';
  return 'POST';
}

// One page of your Page's published posts (reels and videos included), newest first.
// Each item: {id, alt (the video id, if any), platform, caption, type, permalink, thumb, timestamp, comments}.
export async function fbMediaPage(page, after = '') {
  const r = await fb(page).get(`/${page.id}/published_posts`, {
    fields:
      'id,message,created_time,permalink_url,full_picture,status_type,' +
      'attachments{media_type,type,target{id},media{image{src}}},comments.summary(true).limit(0)',
    limit: 24,
    ...(after ? { after } : {}),
  });
  if (!r.ok) return { ok: false, error: r.error.message };
  const items = (r.data?.data || []).map((p) => {
    const media = p.attachments?.data?.[0];
    const target = media?.target?.id ? String(media.target.id) : '';
    return {
      id: String(p.id),
      alt: target && target !== tail(p.id) ? target : '',
      platform: 'facebook',
      caption: String(p.message || '').slice(0, 300),
      type: typeOf(p),
      permalink: p.permalink_url || '',
      thumb: p.full_picture || media?.media?.image?.src || '',
      timestamp: isoMs(p.created_time) ? new Date(isoMs(p.created_time)).toISOString() : '',
      comments: Number(p.comments?.summary?.total_count) || 0,
    };
  });
  return { ok: true, items, next: r.data?.paging?.next ? r.data?.paging?.cursors?.after || '' : '' };
}

// For the backup check: recent posts with their comment counts.
export async function fbRecentPosts(page, limit = 100) {
  return fb(page).get(`/${page.id}/published_posts`, {
    fields: 'id,created_time,permalink_url,attachments{target{id}},comments.summary(true).limit(0)',
    limit,
  });
}

export async function fbComments(page, postId, after = '') {
  return fb(page).get(`/${postId}/comments`, {
    fields: 'id,message,from{id,name},created_time',
    order: 'reverse_chronological',
    filter: 'stream',
    limit: 50,
    ...(after ? { after } : {}),
  });
}

export async function fbConversations(page) {
  return fb(page).get(`/${page.id}/conversations`, { fields: 'id,updated_time', limit: 20 });
}

export async function fbConversation(page, id) {
  return fb(page).get(`/${id}`, { fields: 'messages.limit(10){id,message,from,created_time}' });
}

