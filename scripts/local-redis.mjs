// LOCAL PREVIEW ONLY. A tiny stand-in for Upstash Redis that keeps its data in a JSON file,
// so you can run the dashboard on your computer without a cloud database. Never used on Vercel.
import fs from 'node:fs';
import path from 'node:path';

export function createLocalRedis(file) {
  // key → {t: 'str'|'hash'|'list'|'zset', v, exp}
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    data = {};
  }

  let saveTimer = null;
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    }, 50);
  };

  const live = (k) => {
    const e = data[k];
    if (e && e.exp && e.exp < Date.now()) {
      delete data[k];
      return undefined;
    }
    return e;
  };
  const of = (k, t, init) => {
    let e = live(k);
    if (!e || e.t !== t) {
      e = { t, v: init() };
      data[k] = e;
    }
    return e;
  };
  // Like Upstash: values go in as strings and come back parsed when they are JSON.
  const ser = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  const des = (v) => {
    if (v === undefined || v === null) return null;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
  const write = (r) => {
    save();
    return r;
  };

  const redis = {
    async get(k) {
      const e = live(k);
      return e && e.t === 'str' ? des(e.v) : null;
    },
    async set(k, v, o = {}) {
      if (o.nx && live(k)) return null;
      data[k] = { t: 'str', v: ser(v) };
      if (o.ex) data[k].exp = Date.now() + o.ex * 1000;
      if (o.px) data[k].exp = Date.now() + o.px;
      return write('OK');
    },
    async del(...keys) {
      let n = 0;
      for (const k of keys) if (live(k)) {
        delete data[k];
        n++;
      }
      return write(n);
    },
    async exists(...keys) {
      return keys.filter((k) => live(k)).length;
    },
    async incr(k) {
      const e = live(k);
      const n = (Number(e?.v) || 0) + 1;
      data[k] = { t: 'str', v: String(n), exp: e?.exp };
      return write(n);
    },
    async expire(k, s) {
      const e = live(k);
      if (!e) return 0;
      e.exp = Date.now() + s * 1000;
      return write(1);
    },
    async hget(k, f) {
      const e = live(k);
      return e && e.t === 'hash' ? des(e.v[f]) : null;
    },
    async hgetall(k) {
      const e = live(k);
      if (!e || e.t !== 'hash' || !Object.keys(e.v).length) return null;
      return Object.fromEntries(Object.entries(e.v).map(([f, v]) => [f, des(v)]));
    },
    async hset(k, obj) {
      const h = of(k, 'hash', () => ({})).v;
      let n = 0;
      for (const [f, v] of Object.entries(obj)) {
        if (!(f in h)) n++;
        h[f] = ser(v);
      }
      return write(n);
    },
    async hincrby(k, f, by) {
      const h = of(k, 'hash', () => ({})).v;
      const n = (Number(h[f]) || 0) + Number(by);
      h[f] = String(n);
      return write(n);
    },
    async hsetnx(k, f, v) {
      const h = of(k, 'hash', () => ({})).v;
      if (f in h) return 0;
      h[f] = ser(v);
      return write(1);
    },
    async hdel(k, ...fields) {
      const e = live(k);
      if (!e || e.t !== 'hash') return 0;
      let n = 0;
      for (const f of fields) if (f in e.v) {
        delete e.v[f];
        n++;
      }
      return write(n);
    },
    async lpush(k, ...vals) {
      const l = of(k, 'list', () => []).v;
      for (const v of vals) l.unshift(ser(v));
      return write(l.length);
    },
    async ltrim(k, start, stop) {
      const e = live(k);
      if (e && e.t === 'list') e.v = e.v.slice(start, stop + 1);
      return write('OK');
    },
    async lrange(k, start, stop) {
      const e = live(k);
      return e && e.t === 'list' ? e.v.slice(start, stop + 1).map(des) : [];
    },
    async zadd(k, opts, member) {
      if (!member) {
        member = opts;
        opts = {};
      }
      const z = of(k, 'zset', () => ({})).v;
      if (opts.nx && member.member in z) return 0;
      const isNew = !(member.member in z);
      z[member.member] = member.score;
      return write(isNew ? 1 : 0);
    },
    async zrange(k, min, max, opts = {}) {
      const e = live(k);
      if (!e || e.t !== 'zset') return [];
      const offset = opts.offset || 0;
      const count = opts.count ?? Infinity;
      return Object.entries(e.v)
        .filter(([, s]) => s >= Number(min) && s <= Number(max))
        .sort((a, b) => a[1] - b[1])
        .slice(offset, offset + count)
        .map(([m]) => m);
    },
    async zrem(k, ...members) {
      const e = live(k);
      if (!e || e.t !== 'zset') return 0;
      let n = 0;
      for (const m of members) if (m in e.v) {
        delete e.v[m];
        n++;
      }
      return write(n);
    },
    async zcard(k) {
      const e = live(k);
      return e && e.t === 'zset' ? Object.keys(e.v).length : 0;
    },
    pipeline() {
      const ops = [];
      const p = new Proxy(
        {},
        {
          get: (_, name) =>
            name === 'exec'
              ? async () => {
                  const out = [];
                  for (const [n, args] of ops) out.push(await redis[n](...args));
                  return out;
                }
              : (...args) => {
                  ops.push([name, args]);
                  return p;
                },
        },
      );
      return p;
    },
  };
  return redis;
}
