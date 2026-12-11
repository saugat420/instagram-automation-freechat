// Freechat dashboard. Plain JavaScript, no build step.
// Everything shown from Instagram (usernames, comments, captions) is inserted as text, never as HTML.
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Build an element safely: h('div', {class: 'x', onclick: fn}, 'text', child)
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// Replace an element's contents, skipping empty pieces (null, false, nested lists).
const put = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));

const safeUrl = (u) => (/^https:\/\//i.test(String(u || '')) ? String(u) : null);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ============================================================ API
async function api(action, { method = 'GET', body, params = {} } = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const res = await fetch(`/api/admin?${qs}`, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (res.status === 401 && action !== 'login') {
    showLogin();
    throw new Error('Please sign in again.');
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(message, bad = false) {
  const t = $('#toast');
  t.textContent = message;
  t.className = bad ? 'toast bad' : 'toast';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 6000 : 2800);
}

const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString() : 'never');
function ago(ms) {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 0) return `in ${Math.round(-s / 60)} min`;
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

// ============================================================ shared state
const state = { status: null, automations: [], logs: [] };

// Your posts/reels, loaded page by page and shared by every screen.
const media = {
  items: [],
  byId: new Map(),
  next: '',
  started: false,
  loading: null,
  async loadMore() {
    if (this.loading) return this.loading;
    if (this.started && !this.next) return;
    this.loading = (async () => {
      const page = await api('media', { params: this.next ? { after: this.next } : {} });
      this.started = true;
      for (const m of page.items) {
        if (this.byId.has(m.id)) continue;
        this.items.push(m);
        this.byId.set(m.id, m);
      }
      this.next = page.next;
    })();
    try {
      await this.loading;
    } finally {
      this.loading = null;
    }
    document.dispatchEvent(new Event('media-updated'));
  },
  get hasMore() {
    return !this.started || Boolean(this.next);
  },
};

const thumbOf = (post) => safeUrl(post?.thumb) || safeUrl(media.byId.get(post?.id)?.thumb);
function thumbImg(post, cls = '') {
  const src = thumbOf(post);
  return src ? h('img', { src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer', class: cls }) : h('div', { class: `noimg ${cls}` });
}

// Automations that apply to a post: chosen for it, or set to all posts.
const automationsFor = (mediaId) => state.automations.filter((a) => a.comments && (!a.posts.length || a.posts.some((p) => p.id === mediaId)));

// ============================================================ login
function showLogin(message) {
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
  const err = $('#login-error');
  err.hidden = !message;
  err.textContent = message || '';
  $('#password').focus();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.submitter;
  btn.disabled = true;
  try {
    await api('login', { method: 'POST', body: { password: $('#password').value } });
    $('#password').value = '';
    await startApp();
  } catch (err) {
    showLogin(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('#logout').addEventListener('click', async () => {
  await api('logout', { method: 'POST', body: {} }).catch(() => {});
  showLogin();
});

// ============================================================ tabs
function showTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.tab-panel').forEach((p) => (p.hidden = p.id !== `tab-${name}`));
  if (name === 'activity') loadLogs();
  if (name === 'setup') loadStatus();
  if (name === 'reels') {
    renderReels();
    if (!media.started) loadMoreReels();
  }
  if (name === 'test') fillTestPosts();
}
for (const tab of $$('.tab')) tab.addEventListener('click', () => showTab(tab.dataset.tab));

// Generic segmented control: returns a getter, calls onChange(value).
function segmented(root, key, onChange) {
  for (const b of $$('.seg-btn', root)) {
    b.addEventListener('click', () => {
      $$('.seg-btn', root).forEach((x) => x.classList.toggle('active', x === b));
      onChange?.(b.dataset[key]);
    });
  }
  return {
    get: () => $('.seg-btn.active', root)?.dataset[key],
    set: (v) => $$('.seg-btn', root).forEach((x) => x.classList.toggle('active', x.dataset[key] === v)),
  };
}

// ============================================================ status, header, toggles
async function loadStatus(refresh = false) {
  try {
    state.status = await api('status', { params: refresh ? { refresh: '1' } : {} });
    renderHeader();
    renderHealth();
    renderSummary();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderHeader() {
  const s = state.status;
  if (!s) return;
  const name = s.account ? s.account.username : '';
  $('#account-chip').textContent = s.account ? `@${name}` : 'Account not found';
  $('#pv-account-1').textContent = name || 'you';
  $('#dry-toggle').checked = s.settings.dryRun;
  $('#dry-toggle').disabled = s.settings.dryRunForced;
  $('#run-toggle').checked = !s.settings.paused;

  const banner = $('#banner');
  const problems = [];
  if (!s.account) problems.push(`Instagram account: ${s.accountError}`);
  if (s.token && s.token.ok && !s.token.valid) problems.push('Your access token is no longer valid.');
  if (s.token && !s.token.ok) problems.push(`Token check: ${s.token.error}`);
  const missing = Object.entries(s.config).filter(([, ok]) => !ok).map(([k]) => k);
  if (missing.length) problems.push(`Missing settings: ${missing.join(', ')}`);

  if (problems.length) {
    banner.className = 'banner bad';
    banner.textContent = problems.join(' · ');
  } else if (s.settings.paused) {
    banner.className = 'banner warn';
    banner.textContent = 'All automations are switched off. Nothing will be answered until you switch them back on (top right).';
  } else if (s.settings.dryRun) {
    banner.className = 'banner warn';
    banner.textContent = s.settings.dryRunForced
      ? 'Dry run is forced on by the DRY_RUN setting (always on in the local preview). Nothing is really sent.'
      : 'Dry run is on: replies are only written to the Activity tab, nothing is really sent. Switch it off (top right) when you are happy.';
  }
  banner.hidden = !(problems.length || s.settings.paused || s.settings.dryRun);
}

$('#dry-toggle').addEventListener('change', async (e) => {
  const on = e.target.checked;
  if (!on && !confirm('Switch dry run OFF? From now on, real DMs and replies will be sent.')) {
    e.target.checked = true;
    return;
  }
  try {
    await api('settings', { method: 'POST', body: { dry_run: on } });
    toast(on ? 'Dry run on: nothing will be sent' : 'Live: replies will really be sent');
    loadStatus();
  } catch (err) {
    e.target.checked = !on;
    toast(err.message, true);
  }
});

$('#run-toggle').addEventListener('change', async (e) => {
  const running = e.target.checked;
  try {
    await api('settings', { method: 'POST', body: { paused: !running } });
    toast(running ? 'Automations switched on' : 'All automations paused');
    loadStatus();
  } catch (err) {
    e.target.checked = !running;
    toast(err.message, true);
  }
});

// ============================================================ automations list
async function loadAutomations() {
  try {
    state.automations = (await api('automations')).automations;
    renderAutomations();
    renderSummary();
    if (!$('#tab-reels').hidden) renderReels();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderSummary() {
  const box = $('#summary');
  const total = (k) => state.automations.reduce((n, a) => n + (a.stats?.[k] || 0), 0);
  const active = state.automations.filter((a) => a.active).length;
  const q = state.status?.queue;
  put(box, 
    h('div', { class: 'stat' }, h('b', { text: `${active}/${state.automations.length}` }), h('span', { text: 'automations on' })),
    h('div', { class: 'stat' }, h('b', { text: total('sent') + total('dm') }), h('span', { text: 'DMs sent' })),
    h('div', { class: 'stat' }, h('b', { text: total('fallback') }), h('span', { text: 'public fallback replies' })),
    h('div', { class: 'stat' }, h('b', { text: total('failed') }), h('span', { text: 'failed' })),
    h('div', { class: 'stat' }, h('b', { text: q ? q.dms + q.comments : '–' }), h('span', { text: 'waiting in the queue' })),
  );
}

function renderAutomations() {
  const list = $('#automation-list');
  put(list);
  const term = $('#auto-search').value.trim().toLowerCase();
  const items = state.automations.filter(
    (a) => !term || a.name.toLowerCase().includes(term) || a.keywords.some((k) => k.toLowerCase().includes(term)),
  );

  if (!state.automations.length) {
    list.append(
      h('div', { class: 'empty' },
        h('h3', { text: 'No automations yet' }),
        h('p', { text: 'Create your first one: pick the reels, the keyword, the public reply and the DM.' }),
        h('button', { class: 'btn primary', onclick: () => openEditor() }, '+ New automation'),
      ),
    );
    return;
  }
  if (!items.length) {
    list.append(h('div', { class: 'empty' }, h('p', { text: 'No automation matches your search.' })));
    return;
  }

  for (const a of items) {
    const toggle = h('input', { type: 'checkbox', class: 'switch', title: 'On / off' });
    toggle.checked = a.active;
    toggle.addEventListener('change', async () => {
      try {
        await api('toggle', { method: 'POST', body: { id: a.id, active: toggle.checked } });
        a.active = toggle.checked;
        toast(a.active ? `"${a.name}" is on` : `"${a.name}" is off`);
        renderAutomations();
        renderSummary();
      } catch (e) {
        toggle.checked = !toggle.checked;
        toast(e.message, true);
      }
    });

    const where = [a.comments && 'Comments', a.dms && 'DMs'].filter(Boolean).join(' + ');
    const trigger = a.match === 'any' ? 'Any comment' : a.match === 'exact' ? 'Exact keyword' : 'Contains keyword';
    const st = a.stats || {};
    const thumbs = a.posts.length
      ? h('div', { class: 'card-thumbs' },
          a.posts.slice(0, 5).map((p) => thumbImg(p)),
          a.posts.length > 5 ? h('div', { class: 'more', text: `+${a.posts.length - 5}` }) : null)
      : null;

    list.append(
      h('article', { class: `card${a.active ? '' : ' inactive'}` },
        h('div', { class: 'card-head' },
          h('div', {}, h('h3', { text: a.name }), h('span', { class: `badge ${a.active ? 'good' : 'off'}`, text: a.active ? 'ON' : 'OFF' })),
          toggle,
        ),
        a.match === 'any'
          ? h('div', { class: 'kw' }, h('span', { text: 'Any comment' }))
          : h('div', { class: 'kw' }, a.keywords.map((k) => h('span', { text: k }))),
        h('div', { class: 'meta', text: `${where} · ${trigger} · ${a.posts.length ? plural(a.posts.length, 'chosen post') : 'All posts & reels'}` }),
        thumbs,
        h('div', { class: 'msg-preview', text: a.message }),
        a.buttons?.length ? h('div', { class: 'btn-chips' }, a.buttons.map((b) => h('span', { text: b.title }))) : null,
        h('div', { class: 'card-stats' },
          h('div', {}, h('b', { text: st.triggered || 0 }), h('span', { text: 'triggered' })),
          h('div', {}, h('b', { text: (st.sent || 0) + (st.dm || 0) }), h('span', { text: 'DMs sent' })),
          h('div', {}, h('b', { text: st.fallback || 0 }), h('span', { text: 'fallbacks' })),
          h('div', {}, h('b', { text: st.failed || 0 }), h('span', { text: 'failed' })),
        ),
        h('div', { class: 'meta', text: `Last triggered: ${ago(st.last)}` }),
        h('div', { class: 'card-actions' },
          h('button', { class: 'btn small', onclick: () => openEditor(a) }, 'Edit'),
          h('button', { class: 'btn small', onclick: () => openEditor({ ...a, id: undefined, name: `${a.name} (copy)`.slice(0, 60), active: false }, true) }, 'Duplicate'),
          h('button', { class: 'btn small', onclick: () => testAutomation(a) }, 'Test'),
          h('div', { class: 'spacer' }),
          h('button', { class: 'btn small ghost danger', onclick: () => removeAutomation(a) }, 'Delete'),
        ),
      ),
    );
  }
}
$('#auto-search').addEventListener('input', renderAutomations);

async function removeAutomation(a) {
  if (!confirm(`Delete "${a.name}"? This can't be undone.`)) return;
  try {
    await api('delete', { method: 'POST', body: { id: a.id } });
    toast('Deleted');
    loadAutomations();
  } catch (e) {
    toast(e.message, true);
  }
}

$('#new-automation').addEventListener('click', () => openEditor());

// ============================================================ builder
const editor = $('#editor');
const DEFAULTS = {
  name: '',
  keywords: [],
  match: 'contains',
  comments: true,
  dms: false,
  posts: [],
  message: "Hey {username}! Here's what you asked for 👇",
  buttons: [{ title: '', url: '' }],
  follow_up: '',
  dm_message: '',
  public_reply: true,
  success_replies: ['Sent 📩', 'Check your DMs 📩', 'Just sent it over! 🙌'],
  fallback_replies: ["@{username} I couldn't DM you 😅 Send me a message and I'll send it straight over!"],
  active: true,
};
const ed = { id: null, keywords: [], posts: [], scope: null, match: null, pvMode: null };

// A list of text inputs with remove buttons and "+ Add".
function listEditor(root, values, { placeholder, max = 10, addLabel = '+ Add another', onChange }) {
  put(root);
  const rows = h('div');
  const add = h('button', { type: 'button', class: 'btn small add' }, addLabel);
  const addRow = (v = '') => {
    const input = h('input', { value: v, maxlength: '300', placeholder });
    input.addEventListener('input', () => onChange?.());
    const row = h('div', { class: 'item' }, input,
      h('button', { type: 'button', class: 'icon-btn', title: 'Remove', onclick: () => {
        row.remove();
        add.hidden = rows.children.length >= max;
        onChange?.();
      } }, '×'));
    rows.append(row);
    add.hidden = rows.children.length >= max;
  };
  add.addEventListener('click', () => {
    addRow('');
    rows.lastChild.querySelector('input').focus();
    onChange?.();
  });
  (values.length ? values : ['']).forEach((v) => addRow(v));
  root.append(rows, add);
  return () => $$('input', rows).map((i) => i.value.trim()).filter(Boolean);
}

let getSuccess = () => [];
let getFallback = () => [];

function renderButtonsEditor(buttons) {
  const box = $('#f-buttons');
  put(box);
  for (const b of buttons) addButtonRow(b);
  if (!buttons.length) addButtonRow({ title: '', url: '' });
}
function addButtonRow(b = { title: '', url: '' }) {
  const box = $('#f-buttons');
  const title = h('input', { value: b.title || '', maxlength: '20', placeholder: 'Button text (max 20)' });
  const url = h('input', { value: b.url || '', type: 'url', placeholder: 'https://your-link.com' });
  const row = h('div', { class: 'item' }, title, url,
    h('button', { type: 'button', class: 'icon-btn', title: 'Remove button', onclick: () => {
      row.remove();
      $('#add-button').hidden = $$('.item', box).length >= 3;
      updatePreview();
    } }, '×'));
  title.addEventListener('input', updatePreview);
  url.addEventListener('input', updatePreview);
  box.append(row);
  $('#add-button').hidden = $$('.item', box).length >= 3;
}
$('#add-button').addEventListener('click', () => {
  addButtonRow();
  $('#f-buttons .item:last-child input').focus();
});
const getButtons = () =>
  $$('#f-buttons .item').map((row) => {
    const [t, u] = $$('input', row);
    return { title: t.value.trim(), url: u.value.trim() };
  }).filter((b) => b.title || b.url);

const scopeSeg = segmented($('#f-scope'), 'scope', () => renderChosen());
const matchSeg = segmented($('#f-match'), 'match', () => updateMatchUi());
const pvSeg = segmented($('#pv-mode'), 'mode', () => updatePreview());

function updateMatchUi() {
  const any = matchSeg.get() === 'any';
  $('#kw-wrap').hidden = any;
  $('#any-hint').hidden = !any;
  if (any && scopeSeg.get() !== 'some') {
    scopeSeg.set('some');
    renderChosen();
  }
  updatePreview();
}

function updateStepVisibility() {
  const comments = $('#f-comments').checked;
  const dms = $('#f-dms').checked;
  $('#posts-block').hidden = !comments;
  $('#step-public').hidden = !comments;
  $('#step-fallback').hidden = !comments;
  $('#step-dm').hidden = !dms;
  $('#public-wrap').hidden = !$('#f-public').checked;
  $('#dm-custom').hidden = $('#f-same-dm').checked;
  $('[data-match="any"]').textContent = comments ? 'Any comment' : 'Any message';
  // Keep the preview on a flow that exists.
  if (!comments && pvSeg.get() === 'comment') pvSeg.set('dm');
  if (!dms && pvSeg.get() === 'dm') pvSeg.set('comment');
  updatePreview();
}
for (const id of ['#f-comments', '#f-dms', '#f-public', '#f-same-dm']) $(id).addEventListener('change', updateStepVisibility);

function openEditor(a = null, isCopy = false) {
  const data = { ...DEFAULTS, ...(a || {}) };
  if (!Array.isArray(data.buttons)) data.buttons = data.button_url ? [{ title: data.button_title, url: data.button_url }] : [];
  ed.id = a && !isCopy ? a.id : null;
  $('#editor-title').textContent = ed.id ? `Edit "${a.name}"` : 'New automation';
  $('#f-name').value = data.name;
  $('#f-active').checked = a ? Boolean(data.active) : true;
  $('#f-comments').checked = data.comments;
  $('#f-dms').checked = data.dms;
  ed.keywords = [...data.keywords];
  renderKeywords();
  matchSeg.set(data.match || 'contains');
  ed.posts = (data.posts || []).map((p) => ({ ...p }));
  scopeSeg.set(ed.posts.length ? 'some' : 'all');
  renderChosen();
  $('#f-public').checked = data.public_reply !== false;
  getSuccess = listEditor($('#f-success'), data.success_replies || [], { placeholder: 'Sent 📩', onChange: updatePreview });
  getFallback = listEditor($('#f-fallback'), data.fallback_replies || [], { placeholder: '@{username} I couldn\'t DM you, message me {keyword}!' });
  $('#f-message').value = data.message;
  renderButtonsEditor(data.buttons);
  $('#f-follow-up').value = data.follow_up || '';
  $('#f-same-dm').checked = !data.dm_message;
  $('#f-dm-message').value = data.dm_message || '';
  $('#editor-error').hidden = true;
  pvSeg.set(data.comments ? 'comment' : 'dm');
  $('#kw-wrap').hidden = data.match === 'any';
  $('#any-hint').hidden = data.match !== 'any';
  updateStepVisibility();
  editor.showModal();
  $('.sheet-body', editor).scrollTop = 0;
  $('#f-name').focus();
}

// Opens the builder already pointed at one reel.
function openEditorForPost(m) {
  openEditor({ ...DEFAULTS, posts: [{ id: m.id, permalink: m.permalink, caption: (m.caption || '').slice(0, 120), type: m.type, thumb: m.thumb }] });
}

for (const btn of $$('[data-close]')) btn.addEventListener('click', () => btn.closest('dialog').close());

// insert {username}/{keyword}
for (const b of $$('[data-insert]')) {
  b.addEventListener('click', () => {
    const t = $(`#${b.dataset.target}`);
    const s = t.selectionStart ?? t.value.length;
    t.value = t.value.slice(0, s) + b.dataset.insert + t.value.slice(t.selectionEnd ?? s);
    t.focus();
    t.selectionStart = t.selectionEnd = s + b.dataset.insert.length;
    updatePreview();
  });
}

// keyword chips
function renderKeywords() {
  const box = $('#kw-box');
  $$('.tag', box).forEach((t) => t.remove());
  for (const k of ed.keywords) {
    box.insertBefore(
      h('span', { class: 'tag' }, k, h('button', { type: 'button', title: 'Remove', onclick: () => {
        ed.keywords = ed.keywords.filter((x) => x !== k);
        renderKeywords();
        updatePreview();
      } }, '×')),
      $('#f-keyword'),
    );
  }
}
function addKeywordFromInput() {
  const input = $('#f-keyword');
  for (const p of input.value.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!ed.keywords.some((k) => k.toLowerCase() === p.toLowerCase())) ed.keywords.push(p.slice(0, 50));
  }
  input.value = '';
  renderKeywords();
  updatePreview();
}
$('#f-keyword').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault();
    addKeywordFromInput();
  } else if (e.key === 'Backspace' && !e.target.value && ed.keywords.length) {
    ed.keywords.pop();
    renderKeywords();
    updatePreview();
  }
});
$('#f-keyword').addEventListener('blur', addKeywordFromInput);
$('#kw-box').addEventListener('click', () => $('#f-keyword').focus());

// chosen posts
function renderChosen() {
  const some = scopeSeg.get() === 'some';
  $('#chosen-wrap').hidden = !some;
  const box = $('#chosen-posts');
  put(box);
  if (!ed.posts.length) box.append(h('span', { class: 'muted small', text: 'No posts chosen yet.' }));
  for (const p of ed.posts) {
    box.append(
      h('div', { class: 'chosen-item' },
        thumbImg(p),
        h('span', { title: p.caption || '', text: `${p.type || 'Post'}: ${p.caption || p.id}` }),
        h('button', { type: 'button', title: 'Remove', onclick: () => {
          ed.posts = ed.posts.filter((x) => x.id !== p.id);
          renderChosen();
        } }, '×'),
      ),
    );
  }
  updatePreview();
}

// ---------------------------------------------------------------- live preview
function chatBubble(text, buttons = []) {
  const bubble = h('div', { class: 'bubble me', text });
  if (!buttons.length) return bubble;
  return h('div', { class: 'pv-card' }, bubble, buttons.map((b) => h('a', { text: b.title || 'Button' })));
}

function updatePreview() {
  const name = 'alex';
  const kw = matchSeg.get() === 'any' ? 'Love this! 🔥' : ed.keywords[0] || 'GUIDE';
  const keywordVar = matchSeg.get() === 'any' ? ed.keywords[0] || '' : ed.keywords[0] || 'GUIDE';
  const fill = (s) => String(s || '').replaceAll('{username}', name).replaceAll('{keyword}', keywordVar);
  const buttons = getButtons().filter((b) => b.title || b.url);
  const msg = fill($('#f-message').value);
  const follow = fill($('#f-follow-up').value.trim());
  $('#msg-count').textContent = `${$('#f-message').value.length}/900`;

  const mode = pvSeg.get();
  $('#pv-comment-flow').hidden = mode !== 'comment';
  $('#pv-dm-flow').hidden = mode !== 'dm';

  // comment flow
  const first = ed.posts[0];
  const src = scopeSeg.get() === 'some' && first ? thumbOf(first) : null;
  $('#pv-thumb').hidden = !src;
  $('#pv-thumb-empty').hidden = Boolean(src);
  if (src) $('#pv-thumb').src = src;
  $('#pv-comment-text').textContent = matchSeg.get() === 'any' ? kw : `${kw} 🔥`;
  const publicOn = $('#f-public').checked;
  const replies = getSuccess();
  $('#pv-public-row').hidden = !publicOn || !replies.length;
  $('#pv-public-text').textContent = fill(replies[0] || '');
  put($('#pv-chat-comment'), chatBubble([msg, follow].filter((x) => x.trim()).join('\n\n') || '…', buttons));

  // DM flow
  const dmMsg = $('#f-same-dm').checked ? msg : fill($('#f-dm-message').value) || msg;
  put($('#pv-chat-dm'), 
    h('div', { class: 'bubble them', text: kw }),
    chatBubble(dmMsg || '…', buttons),
    follow ? h('div', { class: 'bubble me', text: follow }) : null,
  );
}
for (const id of ['#f-message', '#f-follow-up', '#f-dm-message']) $(id).addEventListener('input', updatePreview);

// ---------------------------------------------------------------- save
$('#editor-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  addKeywordFromInput();
  const err = $('#editor-error');
  const some = scopeSeg.get() === 'some';
  if ($('#f-comments').checked && some && !ed.posts.length) {
    err.textContent = 'You chose "Only specific ones" but picked no posts. Choose some, or switch to all posts.';
    err.hidden = false;
    return;
  }
  const automation = {
    id: ed.id || undefined,
    name: $('#f-name').value,
    active: $('#f-active').checked,
    comments: $('#f-comments').checked,
    dms: $('#f-dms').checked,
    match: matchSeg.get(),
    keywords: ed.keywords,
    posts: $('#f-comments').checked && some ? ed.posts.map(({ id, permalink, caption, type }) => ({ id, permalink, caption, type })) : [],
    public_reply: $('#f-public').checked,
    success_replies: getSuccess(),
    message: $('#f-message').value,
    buttons: getButtons(),
    follow_up: $('#f-follow-up').value,
    fallback_replies: getFallback(),
    dm_message: $('#f-same-dm').checked ? '' : $('#f-dm-message').value,
  };
  const btn = $('#save-automation');
  btn.disabled = true;
  try {
    await api('save', { method: 'POST', body: { automation } });
    editor.close();
    toast('Automation saved');
    loadAutomations();
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
    err.scrollIntoView({ block: 'nearest' });
  } finally {
    btn.disabled = false;
  }
});

// ============================================================ post picker
const picker = $('#picker');
const pick = { selected: new Map() };
const pickerFilter = segmented($('#picker-filter'), 'filter', () => renderPicker());

$('#choose-posts').addEventListener('click', async () => {
  pick.selected = new Map(ed.posts.map((p) => [p.id, p]));
  picker.showModal();
  renderPicker();
  if (!media.started) await loadPickerMore();
});

async function loadPickerMore() {
  $('#picker-msg').textContent = 'Loading your posts…';
  try {
    await media.loadMore();
    $('#picker-msg').textContent = '';
  } catch (e) {
    $('#picker-msg').textContent = e.message;
  }
  renderPicker();
}

function renderPicker() {
  const term = $('#picker-search').value.trim().toLowerCase();
  const filter = pickerFilter.get();
  const items = media.items.filter((m) => (filter === 'all' || m.type === filter) && (!term || (m.caption || '').toLowerCase().includes(term)));
  const grid = $('#picker-grid');
  put(grid);
  for (const m of items) {
    const tile = h('button', { type: 'button', class: `tile${pick.selected.has(m.id) ? ' selected' : ''}`, title: m.caption || '' },
      thumbImg(m),
      h('span', { class: 'type', text: m.type }),
      h('span', { class: 'check', text: '✓' }),
      h('div', { class: 'cap', text: m.caption || '(no caption)' }),
    );
    tile.addEventListener('click', () => {
      if (pick.selected.has(m.id)) pick.selected.delete(m.id);
      else pick.selected.set(m.id, { id: m.id, permalink: m.permalink, caption: (m.caption || '').slice(0, 120), type: m.type, thumb: m.thumb });
      tile.classList.toggle('selected');
      $('#picker-count').textContent = `${pick.selected.size} selected`;
    });
    grid.append(tile);
  }
  $('#picker-count').textContent = `${pick.selected.size} selected`;
  $('#picker-more').hidden = !media.hasMore || media.loading;
  if (media.started && !items.length) $('#picker-msg').textContent = media.next ? 'Nothing here yet. Load more below.' : 'No posts found.';
}
$('#picker-more').addEventListener('click', loadPickerMore);
$('#picker-search').addEventListener('input', renderPicker);
$('#picker-done').addEventListener('click', () => {
  ed.posts = [...pick.selected.values()];
  picker.close();
  renderChosen();
});

// ============================================================ reels tab
const reelFilter = segmented($('#reel-filter'), 'filter', () => renderReels());

async function loadMoreReels() {
  $('#reel-msg').textContent = 'Loading your posts…';
  try {
    await media.loadMore();
    $('#reel-msg').textContent = '';
  } catch (e) {
    $('#reel-msg').textContent = e.message;
  }
  renderReels();
}

function renderReels() {
  const term = $('#reel-search').value.trim().toLowerCase();
  const filter = reelFilter.get();
  const grid = $('#reel-grid');
  put(grid);
  const items = media.items.filter((m) => {
    if (term && !(m.caption || '').toLowerCase().includes(term)) return false;
    if (filter === 'REEL') return m.type === 'REEL';
    if (filter === 'auto') return state.automations.some((a) => a.comments && a.posts.some((p) => p.id === m.id));
    return true;
  });
  for (const m of items) {
    const autos = automationsFor(m.id);
    const tile = h('button', { type: 'button', class: 'tile', title: m.caption || '' },
      thumbImg(m),
      h('span', { class: 'type', text: m.type }),
      h('span', { class: 'count', text: `💬 ${m.comments}` }),
      h('div', { class: 'cap', text: m.caption || '(no caption)' }),
      h('div', { class: 'chips' },
        autos.length
          ? autos.slice(0, 2).map((a) => h('span', { text: `${a.active ? '●' : '○'} ${a.name}` }))
          : h('span', { class: 'none', text: 'No automation' }),
        autos.length > 2 ? h('span', { text: `+${autos.length - 2}` }) : null,
      ),
    );
    tile.addEventListener('click', () => openReelPanel(m));
    grid.append(tile);
  }
  $('#reel-more').hidden = !media.hasMore || Boolean(media.loading);
  if (media.started && !items.length) $('#reel-msg').textContent = media.next ? 'Nothing matches on the loaded pages. Load more below.' : 'Nothing matches.';
  else if (media.started) $('#reel-msg').textContent = '';
}
$('#reel-more').addEventListener('click', loadMoreReels);
$('#reel-search').addEventListener('input', renderReels);

function openReelPanel(m) {
  const body = $('#reel-panel-body');
  const specific = state.automations.filter((a) => a.comments && a.posts.some((p) => p.id === m.id));
  const general = state.automations.filter((a) => a.comments && !a.posts.length);
  const link = safeUrl(m.permalink);
  const mini = (a, note) =>
    h('div', { class: 'mini' },
      h('div', {}, h('b', { text: a.name }), h('small', { text: `${a.active ? 'On' : 'Off'} · ${a.match === 'any' ? 'any comment' : a.keywords.join(', ')}${note ? ` · ${note}` : ''}` })),
      h('button', { type: 'button', class: 'btn small', onclick: () => {
        $('#reel-panel').close();
        openEditor(a);
      } }, 'Edit'),
    );
  put(body, 
    h('div', { class: 'reel-head' },
      thumbImg(m),
      h('div', {},
        h('span', { class: 'badge off', text: m.type }),
        h('p', { class: 'top-gap', text: m.caption || '(no caption)' }),
        h('p', { class: 'muted small', text: `${m.comments} comments · ${m.timestamp ? new Date(m.timestamp).toLocaleDateString() : ''}` }),
        link ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, 'Open on Instagram ↗') : null,
      ),
    ),
    h('h3', { text: 'Automations just for this reel' }),
    specific.length ? h('div', { class: 'mini-list' }, specific.map((a) => mini(a))) : h('p', { class: 'muted', text: 'None yet.' }),
    general.length ? h('div', {}, h('h3', { text: 'Automations on all posts (also apply here)' }), h('div', { class: 'mini-list' }, general.map((a) => mini(a, 'all posts')))) : null,
    h('button', { type: 'button', class: 'btn primary wide top-gap', onclick: () => {
      $('#reel-panel').close();
      openEditorForPost(m);
    } }, '+ New automation for this reel'),
  );
  $('#reel-panel').showModal();
}

// ============================================================ test tool
const testChannel = segmented($('#test-channel'), 'channel', (v) => ($('#test-post-wrap').hidden = v === 'dms'));

function fillTestPosts() {
  const sel = $('#test-post');
  const current = sel.value;
  put(sel, h('option', { value: '' }, 'Any post (no specific reel)'));
  for (const m of media.items) sel.append(h('option', { value: m.id }, `${m.type}: ${(m.caption || '(no caption)').slice(0, 60)}`));
  sel.value = current;
  if (!media.started) media.loadMore().then(fillTestPosts).catch(() => {});
}

function testAutomation(a) {
  showTab('test');
  testChannel.set(a.comments ? 'comments' : 'dms');
  $('#test-post-wrap').hidden = !a.comments;
  if (a.posts[0]) {
    if (!media.byId.has(a.posts[0].id)) $('#test-post').append(h('option', { value: a.posts[0].id }, `${a.posts[0].type || 'POST'}: ${a.posts[0].caption || a.posts[0].id}`));
    $('#test-post').value = a.posts[0].id;
  }
  $('#test-text').value = a.match === 'any' ? 'Love this!' : a.keywords[0] || '';
  runTest();
}

async function runTest() {
  const box = $('#test-result');
  const body = {
    channel: testChannel.get(),
    text: $('#test-text').value,
    username: $('#test-user').value,
    mediaId: testChannel.get() === 'comments' ? $('#test-post').value : '',
  };
  try {
    const { result: r } = await api('test', { method: 'POST', body });
    if (!r.matched) {
      put(box, 
        h('div', { class: 'result-no' }, h('h3', { text: 'Nothing would happen' }), h('p', { text: r.reason })),
        r.inactiveMatches?.length ? h('p', { class: 'muted', text: `Switched-off automations that match: ${r.inactiveMatches.join(', ')}` }) : null,
      );
      return;
    }
    const block = (title, ...content) => h('div', { class: 'result-block' }, h('h4', { text: title }), ...content);
    const dmCard = (text, buttons) => h('div', { class: 'pv-chat' }, chatBubble(text, buttons));
    if (r.comment) {
      put(box, 
        h('div', { class: 'result-ok' }, h('h3', { text: `"${r.matched.name}" would fire` }), h('p', { class: 'muted', text: r.matched.keyword ? `Matched keyword: ${r.matched.keyword}` : 'Matches any comment' })),
        block('1. Private DM sent to them', dmCard(r.comment.dm, r.comment.buttons)),
        block('2. Public reply under their comment (one at random)', r.comment.publicReplies.length ? h('ul', {}, r.comment.publicReplies.map((x) => h('li', { text: x }))) : h('p', { class: 'muted', text: 'Public replies are switched off.' })),
        block('If the DM can\'t be sent, this is replied instead', r.comment.fallbackReplies.length ? h('ul', {}, r.comment.fallbackReplies.map((x) => h('li', { text: x }))) : h('p', { class: 'muted', text: 'No fallback reply set.' })),
      );
    } else {
      put(box, 
        h('div', { class: 'result-ok' }, h('h3', { text: `"${r.matched.name}" would fire` })),
        block('DM reply', dmCard(r.dm.message, r.dm.buttons)),
        r.dm.followUp ? block('Then a second message', h('div', { class: 'pv-chat' }, h('div', { class: 'bubble me', text: r.dm.followUp }))) : null,
      );
    }
  } catch (e) {
    put(box, h('p', { class: 'error', text: e.message }));
  }
}
$('#test-form').addEventListener('submit', (e) => {
  e.preventDefault();
  runTest();
});

// ============================================================ activity log
async function loadLogs() {
  try {
    state.logs = (await api('logs', { params: { limit: '200' } })).entries;
    renderLogs();
  } catch (e) {
    toast(e.message, true);
  }
}

const PROBLEM = /fail|error|gave up|problem|warning/i;
function resultBadge(result) {
  const r = String(result || '');
  let cls = 'off';
  if (PROBLEM.test(r)) cls = 'bad';
  else if (/fallback|skipped|retry|waiting|queued|dry run/i.test(r)) cls = 'warn';
  else if (/sent|replied|resumed|started/i.test(r)) cls = 'good';
  return h('span', { class: `badge ${cls}`, text: r || '—' });
}

function renderLogs() {
  const filter = $('#log-filter').value;
  const body = $('#log-body');
  put(body);
  const rows = state.logs.filter((e) => {
    if (!filter) return true;
    if (filter === 'problems') return PROBLEM.test(e.result || '') || Boolean(e.error);
    if (filter === 'system') return e.type === 'system' || e.type === 'budget';
    return e.type === filter;
  });
  if (!rows.length) {
    body.append(h('tr', {}, h('td', { colspan: '5', class: 'muted', text: 'Nothing here yet. Use the Test tab, or comment a keyword from another account.' })));
    return;
  }
  for (const e of rows) {
    const post = safeUrl(e.post);
    body.append(
      h('tr', {},
        h('td', { class: 'time', title: fmtTime(e.t), text: ago(e.t) }),
        h('td', { text: e.user || (e.type === 'system' || e.type === 'budget' ? 'system' : '') }),
        h('td', { class: 'said' }, e.text || '', post ? h('div', {}, h('a', { href: post, target: '_blank', rel: 'noopener noreferrer' }, 'view post')) : null),
        h('td', { text: e.rule || '' }),
        h('td', {}, resultBadge(e.result), e.note ? h('div', { class: 'note', text: e.note }) : null, e.error ? h('div', { class: 'err', text: e.error }) : null),
      ),
    );
  }
}
$('#log-filter').addEventListener('change', renderLogs);
$('#refresh-logs').addEventListener('click', loadLogs);

// ============================================================ setup & health
function copyBox(value) {
  const input = h('input', { readonly: true, value });
  return h('div', { class: 'copy' }, input,
    h('button', { type: 'button', class: 'btn small', onclick: async () => {
      try {
        await navigator.clipboard.writeText(value);
        toast('Copied');
      } catch {
        input.select();
      }
    } }, 'Copy'));
}
const hcard = (title, badge, ...content) => h('div', { class: 'hcard' }, h('h3', {}, title, badge), ...content);
const okB = (t = 'OK') => h('span', { class: 'badge good', text: t });
const warnB = (t) => h('span', { class: 'badge warn', text: t });
const badB = (t) => h('span', { class: 'badge bad', text: t });

function renderHealth() {
  const s = state.status;
  const box = $('#health');
  put(box);
  if (!s) return;

  const missing = Object.entries(s.config).filter(([, v]) => !v).map(([k]) => k);
  box.append(hcard('Settings', missing.length ? badB(`${missing.length} missing`) : okB('All set'),
    h('ul', {}, Object.entries(s.config).map(([k, v]) => h('li', {}, `${v ? '✅' : '❌'} `, h('code', { text: k }), k === 'DASHBOARD_PASSWORD' && !v ? ' (at least 10 characters)' : ''))),
    missing.length ? h('p', { class: 'muted', text: 'On Vercel: Settings → Environment Variables, then redeploy.' }) : null,
  ));

  box.append(hcard('Instagram account', s.account ? okB('Connected') : badB('Not found'),
    s.account
      ? h('dl', { class: 'kv' }, h('dt', { text: 'Username' }), h('dd', { text: `@${s.account.username}` }), h('dt', { text: 'Account ID' }), h('dd', { text: s.account.id }), h('dt', { text: 'API' }), h('dd', { text: `graph.facebook.com ${s.graphVersion}` }))
      : h('p', { class: 'err', text: s.accountError }),
  ));

  const t = s.token || {};
  const tokenBadge = !t.ok ? badB('Check failed') : !t.valid ? badB('Invalid') : t.missingScopes?.length ? warnB('Missing permissions') : okB('Healthy');
  box.append(hcard('Access token', tokenBadge,
    t.ok
      ? h('dl', { class: 'kv' },
          h('dt', { text: 'Type' }), h('dd', { text: t.type === 'SYSTEM_USER' ? 'System user (Unified Login)' : t.type }),
          h('dt', { text: 'Expires' }), h('dd', { text: t.expiresAt ? fmtTime(t.expiresAt) : 'Never' }),
          h('dt', { text: 'Data access' }), h('dd', { text: t.dataAccessExpiresAt ? `until ${fmtTime(t.dataAccessExpiresAt)}` : 'No expiry' }),
          h('dt', { text: 'Right app' }), h('dd', { text: t.appMatches ? 'Yes' : 'No: the token is for a different app than META_APP_ID' }),
          h('dt', { text: 'Permissions' }), h('dd', { text: (t.scopes || []).join(', ') || '—' }),
        )
      : h('p', { class: 'err', text: t.error || 'Not checked yet' }),
    t.missingScopes?.length ? h('p', { class: 'err', text: `Missing: ${t.missingScopes.join(', ')}. Generate a new token with these permissions.` }) : null,
  ));

  const sub = s.webhook.subscription;
  const subBadge = !sub ? warnB('Unknown') : !sub.ok ? badB('Check failed') : sub.subscribed ? okB('Subscribed') : badB('Not subscribed');
  const subscribeBtn = h('button', { type: 'button', class: 'btn primary small', onclick: async () => {
    subscribeBtn.disabled = true;
    try {
      await api('subscribe', { method: 'POST', body: {} });
      toast('Webhooks subscribed for your account');
      loadStatus(true);
    } catch (e) {
      toast(e.message, true);
    } finally {
      subscribeBtn.disabled = false;
    }
  } }, sub && sub.subscribed ? 'Subscribe again' : 'Subscribe my account');
  const isLocal = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  box.append(hcard('Webhooks (instant replies)', subBadge,
    isLocal ? h('p', { class: 'warn-text', text: 'Local preview: Instagram can\'t reach your computer, so webhooks only work once deployed to Vercel.' }) : null,
    h('p', {}, 'Step 1. In the Meta app (API setup with Unified login → Webhooks), use this Callback URL and your ', h('code', { text: 'WEBHOOK_VERIFY_TOKEN' }), ':'),
    copyBox(s.webhook.callbackUrl),
    h('p', {}, 'and subscribe the fields ', h('b', { text: s.webhook.fields.join(', ') }), '.'),
    h('p', {}, 'Step 2. Subscribe your Instagram account:'),
    subscribeBtn,
    sub && sub.ok ? h('p', { class: 'muted small', text: `Subscribed fields: ${sub.fields.join(', ') || 'none'}` }) : null,
    sub && !sub.ok ? h('p', { class: 'err', text: sub.error }) : null,
    sub && sub.otherApps?.length ? h('p', { class: 'err', text: `Other apps connected to this account: ${sub.otherApps.join(', ')}. Disconnect tools like ManyChat, or DMs may fail with "not the thread owner".` }) : null,
    h('dl', { class: 'kv' },
      h('dt', { text: 'Last webhook' }), h('dd', { text: ago(s.webhook.lastWebhook) }),
      s.webhook.lastBadSignature ? [h('dt', { text: 'Bad signature' }), h('dd', { class: 'err', text: `${ago(s.webhook.lastBadSignature)}: check META_APP_SECRET` })] : null,
    ),
  ));

  const pollOk = s.lastPoll && Date.now() - s.lastPoll < 5 * 60 * 1000;
  box.append(hcard('Backup check (cron-job.org)', pollOk ? okB('Running') : badB('Not running'),
    h('p', {}, 'In cron-job.org, call this address every 1 minute (put your real ', h('code', { text: 'CRON_SECRET' }), ' at the end):'),
    copyBox(`${location.origin}/api/poll?key=YOUR_CRON_SECRET`),
    h('dl', { class: 'kv' },
      h('dt', { text: 'Last call' }), h('dd', { text: ago(s.lastPoll) }),
      h('dt', { text: 'Last full scan' }), h('dd', { text: ago(s.lastScan) }),
      h('dt', { text: 'Switched on' }), h('dd', { text: fmtTime(s.startedAt) }),
    ),
    h('p', { class: 'muted small', text: 'Anything from before "Switched on" is never answered.' }),
  ));

  const b = s.budget;
  const paused = b.pauseUntil > Date.now();
  const pct = b.usage ?? 0;
  const fillBar = h('i', { class: pct >= b.stopAt ? 'bad' : pct >= 70 ? 'warn' : '' });
  fillBar.style.width = `${Math.min(100, pct)}%`;
  box.append(hcard('API budget & queue', paused ? badB('Paused') : okB('Sending'),
    h('p', {}, b.usage === null ? 'No reading yet.' : `${pct}% of Meta's limit used (seen ${ago(b.usageAt)}). Sending pauses by itself at ${b.stopAt}%.`),
    h('div', { class: 'bar' }, fillBar),
    paused ? h('p', { class: 'err', text: `Paused until ${fmtTime(b.pauseUntil)}: ${b.pauseReason}` }) : null,
    h('p', {}, `Waiting in the queue: ${s.queue.dms} DM(s), ${s.queue.comments} comment(s).`),
  ));
}
$('#refresh-status').addEventListener('click', () => loadStatus(true));

// ============================================================ start
document.addEventListener('media-updated', () => {
  renderAutomations();
  if (!$('#tab-reels').hidden) renderReels();
  if (!$('#tab-test').hidden) fillTestPosts();
  if (editor.open) renderChosen();
});

async function startApp() {
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  await Promise.all([loadStatus(), loadAutomations()]);
  media.loadMore().catch(() => {}); // thumbnails for the cards
}

(async function init() {
  try {
    const s = await api('session');
    if (!s.passwordConfigured) return showLogin('DASHBOARD_PASSWORD is not set yet (at least 10 characters). Add it and restart.');
    if (s.loggedIn) await startApp();
    else showLogin();
  } catch (e) {
    showLogin(e.message);
  }
})();

setInterval(() => {
  if ($('#app-view').hidden || document.hidden) return;
  if (!$('#tab-activity').hidden) loadLogs();
  if (!$('#tab-setup').hidden) loadStatus();
}, 30000);
