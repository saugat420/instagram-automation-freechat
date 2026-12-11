// LOCAL PREVIEW: run the dashboard on your own computer with `npm run dev`.
//
// Safety: real sending is impossible here.
//  1. Dry run is forced on (DRY_RUN=true).
//  2. Every request that would CHANGE something on Instagram (any POST/DELETE to graph.facebook.com:
//     DMs, comment replies, webhook subscriptions) is blocked before it leaves your computer.
// Reading (your account, reels, comments) still works, so the dashboard shows your real data.
//
// Your settings are read from ~/.freechat/local.env (outside this folder, so they can never be uploaded).
// The local database is kept in ~/.freechat/local-data.json.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalRedis } from './local-redis.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME_DIR = path.join(os.homedir(), '.freechat');
const ENV_FILE = process.env.FREECHAT_ENV_FILE || path.join(HOME_DIR, 'local.env');
const DATA_FILE = process.env.FREECHAT_DATA_FILE || path.join(HOME_DIR, 'local-data.json');
const PORT = Number(process.env.PORT) || 3000;

// ---------------------------------------------------------------- settings
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return false;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (value && process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
  return true;
}

if (!loadEnvFile(ENV_FILE)) {
  console.warn(`\n⚠️  No settings file at ${ENV_FILE}. Copy the names from .env.example into it and fill them in.\n`);
}
process.env.DRY_RUN = 'true'; // always, locally
// The cloud database settings are ignored locally; the file-based one is used instead.
for (const k of ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) delete process.env[k];
globalThis.__freechatLocalRedis = createLocalRedis(DATA_FILE);

// ---------------------------------------------------------------- block all writes to Instagram
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const method = String(init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (/(^|\.)facebook\.com$|(^|\.)instagram\.com$/.test(url.hostname) && method !== 'GET') {
    console.log(`[blocked] ${method} ${url.pathname} (local preview never sends anything to Instagram)`);
    return new Response(
      JSON.stringify({ error: { code: 0, message: 'Blocked in the local preview: nothing is sent to Instagram from your computer' } }),
      { status: 403, headers: { 'Content-Type': 'application/json' } },
    );
  }
  return realFetch(input, init);
};

// Import the app only after the database and the fetch guard are in place.
const handlers = {
  '/api/admin': await import('../api/admin.js'),
  '/api/webhook': await import('../api/webhook.js'),
  '/api/poll': await import('../api/poll.js'),
  '/api/privacy': await import('../api/privacy.js'),
};

// Same security headers as vercel.json (minus HTTPS-only ones, since this is plain http://localhost).
const vercelConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
const securityHeaders = Object.fromEntries(
  (vercelConfig.headers?.[0]?.headers || []).filter((h) => h.key !== 'Strict-Transport-Security').map((h) => [h.key, h.value]),
);

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.ico': 'image/x-icon', '.png': 'image/png', '.svg': 'image/svg+xml' };
const PUBLIC = path.join(ROOT, 'public');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  let pathname = url.pathname;
  if (pathname === '/privacy') pathname = '/api/privacy';

  try {
    const handler = handlers[pathname];
    if (handler) {
      const fn = handler[req.method];
      if (!fn) {
        res.writeHead(405, securityHeaders).end('Method not allowed');
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      const request = new Request(url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
      const response = await fn(request);
      const out = { ...securityHeaders };
      response.headers.forEach((v, k) => {
        // Browsers only keep "Secure" cookies on https; drop that flag for http://localhost.
        out[k] = k === 'set-cookie' ? v.replace(/;\s*Secure/i, '') : v;
      });
      res.writeHead(response.status, out).end(Buffer.from(await response.arrayBuffer()));
      return;
    }

    // Static files from /public
    const file = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
    if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { ...securityHeaders, 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, { ...securityHeaders, 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error('Error:', e);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(`Server error: ${e.message}`);
  }
});

// ---------------------------------------------------------------- the built-in checker
// Online, Instagram's webhooks and cron-job.org wake the app up. Neither can reach your computer, so locally
// this does cron-job.org's job: every minute it runs the same backup check (reads your real reels and DMs,
// finds new keyword comments, and answers them in dry run, written to the Activity tab).
// Turn it off with LOCAL_CHECK=off in ~/.freechat/local.env.
const CHECK_EVERY = 60 * 1000;
let checking = false;
async function localCheck() {
  if (checking || !process.env.CRON_SECRET) return;
  checking = true;
  try {
    const url = `http://localhost:${PORT}/api/poll?key=${encodeURIComponent(process.env.CRON_SECRET)}`;
    const res = await handlers['/api/poll'].GET(new Request(url));
    const r = await res.json().catch(() => ({}));
    const found = r.scan && typeof r.scan === 'object' && !r.scan.skipped ? r.scan : null;
    if (!r.ok) console.log(`[check] problem: ${r.error}`);
    else if (found) {
      console.log(
        `[check] ${new Date().toLocaleTimeString()} looked at ${found.posts ?? 0} posts (${found.postsChecked ?? 0} had new comments) ` +
          `and ${found.conversationsChecked ?? 0} DM chats: ${found.newComments ?? 0} new keyword comment(s), ${found.newDms ?? 0} new keyword DM(s). See the Activity tab.`,
      );
    } else if (r.scan?.skipped && !/next backup check/.test(r.scan.skipped)) console.log(`[check] skipped: ${r.scan.skipped}`);
  } catch (e) {
    console.log(`[check] problem: ${e.message}`);
  } finally {
    checking = false;
  }
}

server.listen(PORT, () => {
  console.log(`\nFreechat local preview: http://localhost:${PORT}`);
  console.log(`Settings: ${ENV_FILE}`);
  console.log(`Local database: ${DATA_FILE}`);
  console.log('Dry run is forced on, and nothing is ever sent to Instagram from here.');
  if (String(process.env.LOCAL_CHECK).toLowerCase() === 'off') {
    console.log('Built-in checker: off (LOCAL_CHECK=off).\n');
  } else {
    console.log('Built-in checker: looks at your Instagram every minute (full check every 5 minutes).\n');
    setTimeout(localCheck, 3000);
    setInterval(localCheck, CHECK_EVERY);
  }
});
