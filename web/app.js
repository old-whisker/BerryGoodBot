'use strict';

// Bump on every change to the web files. The PC reports the version it has on disk, and the app
// offers a reload when this phone is running an older one.
const APP_VERSION = '2026-12-31';

/* ---------- helpers ---------- */

const $ = (id) => document.getElementById(id);
// Two players take turns: the next song starts on the idle one just before the current one
// ends, so the audio never stops. When it stops, even briefly, iOS mutes a backgrounded
// web app until it's reopened.
const players = [$('audio'), $('audio2')];
let audio = players[0];
const spareOf = () => (audio === players[0] ? players[1] : players[0]);
const HANDOFF_SECONDS = 0.5;

const ICONS = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M6 6l8.5 6L6 18zM16 6h2v12h-2z"/></svg>',
  prev: '<svg viewBox="0 0 24 24"><path d="M18 6l-8.5 6 8.5 6zM6 6h2v12H6z"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24"><path d="M10.6 9.2 5.4 4 4 5.4l5.2 5.2zM14.5 4l2 2L4 18.6 5.4 20 18 7.5l2 2V4zm.3 9.4-1.4 1.4 3.1 3.1-2 2H20v-5.5l-2 2z"/></svg>',
  repeat: '<svg viewBox="0 0 24 24"><path d="M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"/></svg>',
  repeatOne: '<svg viewBox="0 0 24 24"><path d="M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"/><path d="M11.2 10.5h1.6v5h-1.4v-3.4l-.9.3v-1.1z"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
  local: '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-1.5 14.5-4-4 1.4-1.4 2.6 2.6 5.6-5.6 1.4 1.4z"/></svg>',
  cloud: '<svg viewBox="0 0 24 24"><path d="M19.4 10A7.5 7.5 0 0 0 5.4 8 6 6 0 0 0 6 20h13a5 5 0 0 0 .4-10z"/></svg>',
  saving: '<svg viewBox="0 0 24 24"><path d="M11 3h2v10.2l3.6-3.6 1.4 1.4-6 6-6-6 1.4-1.4 3.6 3.6zM5 19h14v2H5z"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M18.3 7.1 16.9 5.7 12 10.6 7.1 5.7 5.7 7.1l4.9 4.9-4.9 4.9 1.4 1.4 4.9-4.9 4.9 4.9 1.4-1.4-4.9-4.9z"/></svg>',
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function fmtBytes(n) {
  if (!n) return '0 MB';
  return n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(0.1, n / 1e6).toFixed(1)} MB`;
}

const extractUrl = (text) => (String(text || '').match(/https?:\/\/[^\s<>"']+/) || [null])[0];

const extractUrls = (text) => [...new Set(String(text || '').match(/https?:\/\/[^\s<>"']+/g) || [])];

// A mouse and keyboard, i.e. a computer rather than a phone or tablet.
const onDesktop = matchMedia('(hover: hover) and (pointer: fine)').matches;

const prefs = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem('bt:' + key);
      return v === null ? fallback : JSON.parse(v);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('bt:' + key, JSON.stringify(value)); } catch { /* storage unavailable */ }
  },
};

let toastTimer;
function toast(msg, action) {
  const el = $('toast');
  el.textContent = msg;
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => { el.hidden = true; action.run(); });
    el.append(btn);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, action ? 5000 : 3500);
}

/* ---------- playback log (Settings → Playback log) ---------- */

// A short on-device history of playback events, for diagnosing background audio on the phone.
const playLog = prefs.get('playlog', []);
function logPlay(msg) {
  const t = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  playLog.push(`${t} ${document.hidden ? 'bg' : 'fg'}  ${msg}`);
  if (playLog.length > 120) playLog.splice(0, playLog.length - 120);
  prefs.set('playlog', playLog);
}

/* ---------- IndexedDB: saved songs live here ---------- */

const db = (() => {
  let opening;
  const open = () => opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('berrytunes', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('tracks', { keyPath: 'id' }); // metadata of songs saved on this device
      req.result.createObjectStore('files');                     // "<id>:audio" / "<id>:cover" -> Blob
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  async function run(store, mode, fn) {
    const conn = await open();
    return new Promise((resolve, reject) => {
      const tx = conn.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  return {
    all: (store) => run(store, 'readonly', (s) => s.getAll()),
    get: (store, key) => run(store, 'readonly', (s) => s.get(key)),
    put: (store, value, key) => run(store, 'readwrite', (s) => s.put(value, key)),
    del: (store, key) => run(store, 'readwrite', (s) => s.delete(key)),
  };
})();

/* ---------- state ---------- */

const state = {
  online: null,
  ytdlp: null,
  server: new Map(),   // id -> track on the PC
  local: new Map(),    // id -> track saved on this device
  saving: new Set(),
  jobs: [],
  baseQueue: [],
  queueKey: null,      // the list the queue came from (for shuffle rounds)
  queue: [],
  qi: -1,
  current: null,
  filter: '',
  playlists: prefs.get('playlists', []), // cached so they still show with the PC off
  view: prefs.get('view', 'all'),        // 'all' or a playlist id
  section: prefs.get('section', 'music'), // music | podcasts
  fresh: null,                            // the PC's Fresh mix status
  shows: prefs.get('shows', []),          // podcast subscriptions (cached for offline)
  showResults: null,                      // podcast search results
  showEpisodes: {},                       // show id -> episode list from its feed
  shuffle: prefs.get('shuffle', false),
  repeat: prefs.get('repeat', 'off'), // off | all | one
  autosave: prefs.get('autosave', !onDesktop), // a computer at home can just stream from the PC
  // Links added while the PC was off: { url, section }. (Older versions stored bare URLs.)
  pendingAdds: prefs.get('pendingAdds', []).map((p) => (typeof p === 'string' ? { url: p, section: null } : p)),
  pendingDeletes: prefs.get('pendingDeletes', []),
  pendingKeeps: prefs.get('pendingKeeps', []), // Fresh songs kept while the PC was off
  dismissed: new Set(prefs.get('dismissedJobs', [])),
};

const coverUrls = new Map(); // id -> blob: URL for locally saved covers
let audioUrl = null;

const trackById = (id) => state.server.get(id) || state.local.get(id);

const SECTION_NAMES = { music: 'Music', podcasts: 'Podcasts' };
const sectionOf = (item) => item?.section || 'music';

// Songs in the section being viewed (Music or Podcasts), newest first. Songs from a Fresh mix
// show only in the Fresh tab until you keep them.
function allTracks({ fresh = false } = {}) {
  const merged = new Map(state.local);
  for (const [id, t] of state.server) merged.set(id, t);
  // Episodes go by release date, so an old episode downloaded today doesn't jump to the top.
  const when = (t) => t.published_at || t.added_at;
  return [...merged.values()].filter((t) => sectionOf(t) === state.section && !!t.fresh === fresh)
    .sort((a, b) => when(b) - when(a));
}

// Views that aren't playlists: all, ✨ fresh, 🎙 shows, and one show (show:<id>).
const isBuiltInView = (v) => ['all', 'fresh', 'shows'].includes(v) || v.startsWith('show:');
const currentShowId = () => (state.section === 'podcasts' && state.view.startsWith('show:') ? state.view.slice(5) : null);

const sectionPlaylists = () => state.playlists.filter((pl) => sectionOf(pl) === state.section);
const currentPlaylist = () => sectionPlaylists().find((pl) => pl.id === state.view) || null;

function visibleTracks() {
  const q = state.filter.trim().toLowerCase();
  const pl = currentPlaylist();
  const showId = currentShowId();
  const list = pl ? pl.track_ids.map(trackById).filter(Boolean)
    : state.view === 'fresh' && state.section === 'music' ? allTracks({ fresh: true })
    : state.view === 'shows' && state.section === 'podcasts' ? []
    : showId ? allTracks().filter((t) => t.podcast_id === showId)
    : allTracks().filter((t) => t.in_all !== false); // some songs live only in their playlists
  const shown = list.filter((t) => !removing.has(t.id));
  return q ? shown.filter((t) => `${t.title} ${t.artist}`.toLowerCase().includes(q)) : shown;
}

const isPlayable = (id) => state.local.has(id) || (state.online && state.server.has(id));

function coverUrl(t) {
  if (coverUrls.has(t.id)) return coverUrls.get(t.id);
  if (state.online && t.has_cover && state.server.has(t.id)) return `/api/tracks/${t.id}/cover`;
  return '';
}

/* ---------- server API ---------- */

class ApiError extends Error {}

async function api(path, opts = {}, timeout = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch('/api' + path, { ...opts, signal: ctl.signal, cache: 'no-store' });
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = (await res.json()).detail || msg; } catch { /* not JSON */ }
      throw new ApiError(msg);
    }
    return res;
  } catch (e) {
    if (!(e instanceof ApiError)) setOnline(false);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function setOnline(online) {
  if (state.online === online) return;
  state.online = online;
  const el = $('status');
  el.classList.toggle('online', online);
  el.classList.toggle('offline', !online);
  $('status-text').textContent = online ? 'PC online' : 'PC offline';
  renderTracks();
}

async function checkHealth() {
  try {
    const info = await (await api('/health', {}, 4000)).json();
    state.ytdlp = info.yt_dlp;
    state.jsRuntime = info.js_runtime;
    state.webVersion = info.web_version;
    state.audiofix = info.audiofix;
    setOnline(true);
    return true;
  } catch {
    return false;
  }
}

async function refreshTracks() {
  const tracks = await (await api('/tracks')).json();
  for (const t of tracks) if (state.pendingKeeps.includes(t.id)) t.fresh = false; // PC not told yet
  state.server = new Map(tracks.map((t) => [t.id, t]));
  const gone = Object.keys(heard).filter((id) => !state.server.has(id) && !state.local.has(id));
  if (gone.length) { gone.forEach((id) => delete heard[id]); prefs.set('heard', heard); }
  for (const t of tracks) {
    const saved = state.local.get(t.id);
    if (saved && (sectionOf(saved) !== sectionOf(t) || !!saved.fresh !== !!t.fresh || saved.in_all !== t.in_all)) {
      const meta = { ...saved, section: t.section, fresh: t.fresh, in_all: t.in_all };
      state.local.set(t.id, meta);
      db.put('tracks', meta).catch(() => {});
    }
  }
  // Un-kept songs from an old Fresh mix were cleared on the PC; drop this device's copies too.
  for (const [id, t] of [...state.local]) {
    if (t.fresh && !state.server.has(id)) await removeLocal(id);
  }
  renderViews(); // tab counts (e.g. ✨ Fresh) change as songs arrive
  renderTracks();
}

async function refreshFresh() {
  try {
    state.fresh = await (await api('/fresh')).json();
  } catch { /* PC offline */ }
  renderJobs();
  renderLearned();
}

// What Fresh has to go on, under "Fetch a new mix now".
function renderLearned() {
  const { kept = 0, removed = 0 } = state.fresh || {};
  $('fresh-learned').innerHTML = !state.fresh ? ''
    : kept + removed ? `Learning from ${kept} kept and ${removed} removed. <button type="button" id="fresh-forget">Start over</button>`
    : 'Tap Keep or ✕ on these songs and the next mixes will lean toward what you like.';
}
$('fresh-learned').addEventListener('click', async (e) => {
  if (e.target.id !== 'fresh-forget') return;
  if (!confirm('Forget what Fresh has learned about your taste? Your songs aren’t touched, and songs you removed still won’t come back.')) return;
  try {
    state.fresh = await (await api('/fresh/forget', { method: 'POST' })).json();
    renderLearned();
  } catch { toast('Couldn’t reach your PC.'); }
});

async function startFresh() {
  if (!state.online) { toast('Your PC needs to be on to fetch a Fresh mix.'); return; }
  try {
    await api('/fresh/start', { method: 'POST' });
    if (state.fresh) state.fresh.pending = false;
    toast('Fetching today’s Fresh mix…');
    pollJobs();
  } catch (e) {
    toast(e instanceof ApiError ? e.message : 'Couldn’t reach your PC.');
  }
  renderJobs();
}

async function skipFresh() {
  try { await api('/fresh/skip', { method: 'POST' }); } catch { /* offline */ }
  if (state.fresh) state.fresh.pending = false;
  renderJobs();
}

async function refreshPlaylists() {
  setPlaylists(await (await api('/playlists')).json());
}

function setPlaylists(list) {
  state.playlists = list;
  prefs.set('playlists', list);
  if (!isBuiltInView(state.view) && !currentPlaylist()) setView('all');
  renderViews();
  renderTracks();
}

/* ---------- adding songs ---------- */

// Links added in the app go to the section being viewed.
async function addUrl(raw, section = state.section) {
  const url = extractUrl(raw);
  if (!url) { toast("That doesn't look like a link."); return false; }
  try {
    await api('/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, section }) });
    pollJobs();
  } catch (e) {
    if (e instanceof ApiError) { toast(e.message); return false; }
    state.pendingAdds.push({ url, section });
    prefs.set('pendingAdds', state.pendingAdds);
    toast('PC is offline. The link will be sent when it’s back.');
  }
  renderJobs();
  return true;
}

// Several links at once: pasted or dropped together.
async function addUrls(urls) {
  if (urls.length > 10 && !confirm(`Add ${urls.length} links?`)) return;
  let ok = true;
  for (const url of urls) ok = await addUrl(url) && ok;
  if (ok && state.online) toast(urls.length === 1 ? 'Link added.' : `${urls.length} links added.`);
}

async function flushPending() {
  while (state.pendingKeeps.length) {
    try {
      await api(`/tracks/${state.pendingKeeps[0]}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keep: true }) });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e; // offline again: try next time. (ApiError: it's gone from the PC.)
    }
    state.pendingKeeps.shift();
    prefs.set('pendingKeeps', state.pendingKeeps);
  }
  while (state.pendingDeletes.length) {
    await api(`/tracks/${state.pendingDeletes[0]}`, { method: 'DELETE' });
    state.pendingDeletes.shift();
    prefs.set('pendingDeletes', state.pendingDeletes);
  }
  while (state.pendingAdds.length) {
    await api('/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state.pendingAdds[0]) });
    state.pendingAdds.shift();
    prefs.set('pendingAdds', state.pendingAdds);
  }
}

let pollTimer = null;
async function pollJobs() {
  clearTimeout(pollTimer);
  try {
    state.jobs = await (await api('/jobs')).json();
  } catch {
    return;
  }
  if (state.jobs.some((j) => j.status === 'done' && j.track_id && !state.server.has(j.track_id))) {
    await refreshTracks().catch(() => {});
    saveMissing();
  }
  renderJobs();
  if (state.jobs.some((j) => ['queued', 'downloading', 'processing'].includes(j.status))) {
    pollTimer = setTimeout(pollJobs, 1500);
  }
}

function dismissJob(id) {
  state.dismissed.add(id);
  prefs.set('dismissedJobs', [...state.dismissed].slice(-100));
  renderJobs();
}

function renderJobs() {
  const now = Date.now() / 1000;
  // Playlist summaries stay up a little longer so there's time to read them.
  const showDone = (j) => j.finished_at >= now - (j.kind === 'playlist' ? 20 : 8);
  const items = state.pendingAdds.map(({ url }) => `
    <li class="job"><div class="label"><strong>${esc(url)}</strong><small>Waiting for your PC to come online</small></div></li>`);
  if (state.online && state.fresh?.pending) {
    items.unshift(`<li class="job offer"><div class="label"><strong>🍓 Today’s Fresh mix is ready</strong>
      <small>About ${state.fresh.size} new songs related to your music</small></div>
      <button type="button" class="text-btn" data-fresh-start>Start</button>
      <button type="button" class="text-btn muted" data-fresh-skip>Not today</button></li>`);
  }
  if (state.online && state.webVersion && state.webVersion !== APP_VERSION) {
    items.unshift(`<li class="job offer"><div class="label"><strong>A new version of the app is ready</strong>
      <small>Reload to get it. Playback stops for a moment.</small></div>
      <button type="button" class="text-btn" data-reload>Reload</button></li>`);
  }
  const dismiss = (j) => `<button type="button" data-dismiss="${j.id}" aria-label="Dismiss">${ICONS.close}</button>`;
  const row = (j, label, extra = '') => `<li class="job${j.status === 'error' ? ' error' : ''}">
    <div class="label"><strong>${esc(j.title || j.url)}</strong><small>${esc(label)}</small></div>${extra}</li>`;

  // Oldest first, so the song downloading now sits above the ones waiting behind it.
  const jobs = state.jobs.filter((j) => !state.dismissed.has(j.id)).reverse();
  for (const j of jobs) {
    if (j.status === 'downloading' || j.status === 'processing') {
      const label = j.kind === 'fresh' ? 'Picking new songs…' : j.kind === 'playlist' ? 'Reading playlist…'
        : j.status === 'processing' ? 'Converting…' : `Downloading… ${Math.round(j.progress * 100)}%`;
      items.push(row(j, label, `<span class="bar" style="width:${Math.round(j.progress * 100)}%"></span>`));
    }
  }
  const queued = jobs.filter((j) => j.status === 'queued');
  if (queued.length === 1) {
    items.push(row(queued[0], queued[0].attempt > 1 ? queued[0].error : 'Queued'));
  } else if (queued.length > 1) {
    items.push(`<li class="job"><div class="label"><strong>${queued.length} songs waiting</strong>
      <small>Next: ${esc(queued[0].title || queued[0].url)}</small></div>
      <button type="button" class="text-btn" data-cancel-queued>Cancel</button></li>`);
  }
  const failed = jobs.filter((j) => j.status === 'error');
  if (failed.length > 1) {
    const more = failed.length > 3 ? ` (showing 3)` : '';
    items.push(`<li class="job error"><div class="label"><strong>${failed.length} downloads failed${more}</strong>
      <small>Often temporary. Retrying later usually works.</small></div>
      <button type="button" class="text-btn" data-retry-all>Retry all</button>
      <button type="button" data-dismiss-all aria-label="Dismiss all">${ICONS.close}</button></li>`);
  }
  let shownFailed = 0;
  for (const j of jobs) {
    if (j.status === 'error' && ++shownFailed > 3) continue;
    if (j.status === 'error') {
      const retry = j.kind === 'video' ? `<button type="button" class="text-btn" data-retry="${j.id}">Retry</button>` : '';
      items.push(row(j, j.error, retry + dismiss(j)));
    } else if (j.status === 'done' && showDone(j)) {
      const where = j.fresh && !j.duplicate ? '✨ Fresh' : SECTION_NAMES[sectionOf(j)];
      let label = j.duplicate ? `Already in ${where}` : `Added to ${where}`;
      if (j.kind === 'fresh') label = `${j.fresh_count} new songs on the way. They’ll appear in ✨ Fresh.`;
      if (j.playlist) {
        const { added, already } = j.playlist;
        label = `Playlist: ${added} song${added === 1 ? '' : 's'} queued` + (already ? ` · ${already} already in your library` : '');
      }
      items.push(row(j, label, dismiss(j)));
    }
  }
  $('jobs').innerHTML = items.join('');
  clearTimeout(renderJobs.timer);
  if (state.jobs.some((j) => j.status === 'done' && showDone(j))) renderJobs.timer = setTimeout(renderJobs, 2000);
}

async function retryJobs(ids) {
  try {
    await api('/jobs/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
  } catch {
    toast('Couldn’t reach your PC.');
    return;
  }
  pollJobs();
}

async function cancelQueued() {
  const count = state.jobs.filter((j) => j.status === 'queued').length;
  if (!confirm(`Cancel ${count} waiting songs? The one downloading now will finish.`)) return;
  try {
    await api('/jobs/queued', { method: 'DELETE' });
  } catch {
    toast('Couldn’t reach your PC.');
  }
  pollJobs();
}

/* ---------- saving songs to this device ---------- */

async function loadLocal() {
  for (const t of await db.all('tracks')) {
    state.local.set(t.id, t);
    if (t.has_cover) {
      const blob = await db.get('files', `${t.id}:cover`);
      if (blob) coverUrls.set(t.id, URL.createObjectURL(blob));
    }
  }
}

// The PC evened out a song's volume (or cut talking from it) since this phone saved it.
const isStale = (id) => state.local.has(id) && state.server.has(id)
  && (state.local.get(id).audio_rev || 0) !== (state.server.get(id).audio_rev || 0);

// replace: swap this phone's copy for the PC's newer one.
async function saveTrack(id, replace = false) {
  const t = state.server.get(id);
  if (!t || (state.local.has(id) && !replace) || state.saving.has(id)) return;
  state.saving.add(id);
  renderTracks();
  try {
    const audioBlob = await (await api(`/tracks/${id}/audio`, {}, 10 * 60 * 1000)).blob();
    let coverBlob = null;
    if (t.has_cover) coverBlob = await (await api(`/tracks/${id}/cover`)).blob().catch(() => null);
    await db.put('files', audioBlob, `${id}:audio`);
    if (coverBlob) {
      await db.put('files', coverBlob, `${id}:cover`);
      coverUrls.set(id, URL.createObjectURL(coverBlob));
    }
    const meta = { ...t, has_cover: !!coverBlob };
    await db.put('tracks', meta);
    state.local.set(id, meta);
    navigator.storage?.persist?.().catch(() => {});
  } catch (e) {
    if (e?.name === 'QuotaExceededError') toast('This device is out of space for more songs.');
  } finally {
    state.saving.delete(id);
    renderTracks();
  }
}

let savingAll = false;
// Updates saved songs the PC has since fixed, and (with all) saves every song not on the phone yet.
async function saveMissing({ all = state.autosave } = {}) {
  if (savingAll) return;
  savingAll = true;
  try {
    for (const id of state.server.keys()) {
      if (!state.online) break;
      if (isStale(id)) await saveTrack(id, true);
      else if (all) await saveTrack(id);
    }
  } finally {
    savingAll = false;
  }
}

async function removeLocal(id) {
  await db.del('tracks', id);
  await db.del('files', `${id}:audio`);
  await db.del('files', `${id}:cover`);
  state.local.delete(id);
  if (coverUrls.has(id)) {
    URL.revokeObjectURL(coverUrls.get(id));
    coverUrls.delete(id);
  }
}

/* ---------- podcast subscriptions (🎙 Shows) ---------- */

async function refreshShows() {
  try {
    state.shows = await (await api('/podcasts')).json();
    prefs.set('shows', state.shows);
    if (currentShowId() && !state.shows.some((s) => s.id === currentShowId())) setView('shows');
  } catch { /* PC offline: keep the cached list */ }
  renderViews();
  renderTracks();
}

const showImage = (id) => (state.online ? `/api/podcasts/${id}/image` : '');
const fmtDate = (ts) => (ts ? new Date(ts * 1000).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '');

function renderPodcastPanel() {
  const panel = $('podcast-panel');
  const more = $('more-episodes');
  const inPodcasts = state.section === 'podcasts';
  panel.hidden = !inPodcasts || !(state.view === 'shows' || currentShowId());
  more.hidden = !inPodcasts || !currentShowId();
  if (panel.hidden) return;

  const art = (id) => `<span class="cover show-art"><img alt="" ${showImage(id) ? `src="${showImage(id)}"` : ''} onerror="this.removeAttribute('src')"></span>`;
  const showId = currentShowId();
  if (showId) {
    const show = state.shows.find((s) => s.id === showId);
    if (!show) return;
    panel.innerHTML = `<div class="show-head">${art(show.id)}
        <div class="show-meta"><strong>${esc(show.title)}</strong><small>${esc(show.author || '')}</small></div></div>
      <div class="show-actions"><button type="button" data-back-shows>‹ All shows</button>
        <button type="button" class="danger" data-unsubscribe="${show.id}">Unfollow</button></div>`;
    const episodes = state.showEpisodes[showId];
    const notYet = (episodes || []).filter((e) => !e.track_id);
    more.innerHTML = !state.online ? ''
      : !episodes ? '<p class="empty-note">Loading episodes…</p>'
      : !notYet.length ? ''
      : `<h4>More episodes</h4>` + notYet.map((e) => `<li class="episode">
          <div class="label"><strong>${esc(e.title)}</strong><small>${[fmtDate(e.published_at), fmtTime(e.duration)].filter(Boolean).join(' · ')}</small></div>
          <button type="button" class="text-btn" data-episode="${esc(e.guid)}" ${e.queued ? 'disabled' : ''}>${e.queued ? 'Queued' : 'Download'}</button></li>`).join('');
    return;
  }

  const results = state.showResults;
  const subscribed = new Set(state.shows.map((s) => s.feed_url));
  panel.innerHTML = `<form class="add show-search" data-show-search>
      <input type="search" name="q" placeholder="Search podcasts, or paste a feed link" autocomplete="off" required>
      <button type="submit">Find</button></form>`
    + (results ? `<h4>Results</h4>` + (results.length ? results.map((r, i) => `<li class="show-row">
        <span class="cover show-art"><img alt="" src="${esc(r.image_url || '')}" onerror="this.removeAttribute('src')"></span>
        <div class="show-meta"><strong>${esc(r.title)}</strong><small>${esc(r.author || '')}</small></div>
        ${subscribed.has(r.feed_url) ? '<span class="tag">Following</span>'
          : `<button type="button" class="keep-btn" data-subscribe="${i}">Follow</button>`}</li>`).join('')
        : '<p class="empty-note">No shows found.</p>') : '')
    + `<h4>Your shows ${state.shows.length ? `<button type="button" class="text-btn" data-check-shows>Check for new episodes</button>` : ''}</h4>`
    + (state.shows.length ? state.shows.map((s) => `<li class="show-row" data-open-show="${s.id}">${art(s.id)}
        <div class="show-meta"><strong>${esc(s.title)}</strong><small>${esc(s.author || '')}</small></div>
        <span class="chev">›</span></li>`).join('')
      : '<p class="empty-note">Follow a show and its newest episodes download automatically, plus new ones as they come out (while your PC is on).</p>');
}

async function loadEpisodes(showId) {
  try {
    state.showEpisodes[showId] = await (await api(`/podcasts/${showId}/episodes`, {}, 30000)).json();
  } catch (e) {
    toast(e instanceof ApiError ? e.message : 'Couldn’t reach your PC.');
  }
  renderPodcastPanel();
}

async function podcastPost(path, body, timeout = 30000) {
  if (!state.online) { toast('Your PC needs to be on for this.'); return null; }
  try {
    return await (await api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }, timeout)).json();
  } catch (e) {
    toast(e instanceof ApiError ? e.message : 'Couldn’t reach your PC.');
    return null;
  }
}

async function followShow(link) {
  toast('Following… fetching the latest episodes.');
  const show = await podcastPost('/podcasts', { link }, 60000);
  if (!show) return;
  await refreshShows();
  pollJobs();
  toast(`Following ${show.title}. Its latest episodes are downloading.`);
}

$('podcast-panel').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = e.target.q.value.trim();
  if (!q) return;
  if (/^https?:\/\//.test(q)) { e.target.q.value = ''; followShow(q); return; }
  if (!state.online) { toast('Your PC needs to be on to search.'); return; }
  try {
    state.showResults = await (await api(`/podcasts/search?q=${encodeURIComponent(q)}`, {}, 20000)).json();
  } catch (err) {
    toast(err instanceof ApiError ? err.message : 'Couldn’t reach your PC.');
  }
  renderPodcastPanel();
});

$('podcast-panel').addEventListener('click', async (e) => {
  const t = e.target;
  if (t.closest('[data-subscribe]')) { followShow(state.showResults[t.closest('[data-subscribe]').dataset.subscribe].feed_url); return; }
  if (t.closest('[data-back-shows]')) { setView('shows'); renderViews(); renderTracks(); return; }
  if (t.closest('[data-check-shows]')) {
    toast('Checking your shows…');
    const res = await podcastPost('/podcasts/check', {}, 120000);
    if (res) { toast(res.new ? `${res.new} new episode${res.new === 1 ? '' : 's'} downloading.` : 'No new episodes.'); pollJobs(); }
    return;
  }
  const unsub = t.closest('[data-unsubscribe]');
  if (unsub) {
    const show = state.shows.find((s) => s.id === unsub.dataset.unsubscribe);
    if (!confirm(`Unfollow ${show.title}? Episodes you’ve downloaded stay in Podcasts.`)) return;
    try { await api(`/podcasts/${show.id}`, { method: 'DELETE' }); } catch { toast('Couldn’t reach your PC.'); return; }
    setView('shows');
    await refreshShows();
    return;
  }
  const open = t.closest('[data-open-show]');
  if (open) {
    setView(`show:${open.dataset.openShow}`);
    renderViews();
    renderTracks();
    window.scrollTo({ top: 0 });
    if (state.online) loadEpisodes(open.dataset.openShow);
  }
});

$('more-episodes').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-episode]');
  if (!btn) return;
  const showId = currentShowId();
  const ep = state.showEpisodes[showId]?.find((x) => x.guid === btn.dataset.episode);
  if (await podcastPost(`/podcasts/${showId}/episodes`, { guid: btn.dataset.episode })) {
    if (ep) ep.queued = true;
    renderPodcastPanel();
    pollJobs();
  }
});

/* ---------- Fresh mix: keep or drop a song in one tap ---------- */

const removing = new Map(); // id -> timer, songs hidden while their Undo is on offer

// Works with the PC off too: the song moves to Music on this phone at once, and the PC is told
// on the next sync.
async function keepFresh(id) {
  const t = trackById(id);
  if (!t) return;
  markKept(id);
  renderTracks();
  renderViews();
  renderNowPlaying();
  try {
    await api(`/tracks/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keep: true }) });
    toast(`Added “${t.title}” to your music.`);
  } catch (e) {
    if (e instanceof ApiError) return; // already gone from the PC; this phone's copy stays
    if (!state.pendingKeeps.includes(id)) state.pendingKeeps.push(id);
    prefs.set('pendingKeeps', state.pendingKeeps);
    toast(`Added “${t.title}” to your music. Your PC will catch up when it’s on.`);
  }
}

function markKept(id) {
  for (const map of [state.server, state.local]) {
    const t = map.get(id);
    if (t?.fresh) map.set(id, { ...t, fresh: false });
  }
  if (state.local.has(id)) db.put('tracks', state.local.get(id)).catch(() => {});
}

// Deletes on the PC, or queues it if the PC can't be reached. Called even when this phone hasn't
// heard from the PC yet (opened with the PC asleep), or the song would come back on the next sync.
async function deleteOnPc(id) {
  try {
    await api(`/tracks/${id}`, { method: 'DELETE' });
  } catch {
    if (!state.pendingDeletes.includes(id)) state.pendingDeletes.push(id);
    prefs.set('pendingDeletes', state.pendingDeletes);
  }
  state.server.delete(id);
}

function dropFresh(id) {
  const t = trackById(id);
  if (!t) return;
  if (state.current === id) step(1); // move on rather than stop
  removing.set(id, setTimeout(() => finishDrop(id), 5000));
  renderTracks();
  renderViews();
  toast(`Removed “${t.title}”.`, { label: 'Undo', run: () => {
    clearTimeout(removing.get(id));
    removing.delete(id);
    renderTracks();
    renderViews();
  } });
}

async function finishDrop(id) {
  removing.delete(id);
  if (state.current === id) {
    emptyPlayer(audio);
    state.current = null;
    renderNowPlaying();
  }
  await deleteOnPc(id);
  await removeLocal(id);
  renderTracks();
  renderViews();
}

async function deleteTrack(id) {
  const t = trackById(id);
  if (!t || !confirm(`Delete “${t.title}” from your library?`)) return;
  if (state.current === id) {
    emptyPlayer(audio);
    state.current = null;
    renderNowPlaying();
  }
  await deleteOnPc(id);
  await removeLocal(id);
  renderTracks();
}

/* ---------- Music / Podcasts ---------- */

const otherSection = (section) => (section === 'music' ? 'podcasts' : 'music');

function renderSection() {
  for (const btn of document.querySelectorAll('[data-section]')) {
    const on = btn.dataset.section === state.section;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-selected', on);
  }
  const music = state.section === 'music';
  $('add-url').placeholder = music ? 'Paste a video link' : 'Paste a podcast or video link';
  $('search').placeholder = music ? 'Search your music' : 'Search your podcasts';
}

function switchSection(section) {
  if (section === state.section) return;
  state.section = section;
  prefs.set('section', state.section);
  setView('all');
  renderSection();
  renderViews();
  renderTracks();
  window.scrollTo({ top: 0 });
}

$('sections').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-section]');
  if (btn) switchSection(btn.dataset.section);
});

/* ---------- playlists ---------- */

function setView(view) {
  state.view = view;
  prefs.set('view', view);
}

function renderViews() {
  const count = (pl) => pl.track_ids.filter((id) => trackById(id)).length;
  const chip = (view, label, extra = '') =>
    `<button type="button" class="chip${state.view === view ? ' on' : ''}" data-view="${view.startsWith('show:') ? 'shows' : view}">${label}${extra}</button>`;
  const freshCount = state.section === 'music' ? allTracks({ fresh: true }).length : 0;
  $('views').innerHTML = chip('all', `All ${SECTION_NAMES[state.section].toLowerCase()}`)
    + (state.section === 'music' ? chip('fresh', '✨ Fresh', freshCount ? ` <small>${freshCount}</small>` : '') : '')
    + (state.section === 'podcasts' ? chip(state.view.startsWith('show:') ? state.view : 'shows', '🎙 Shows',
      state.shows.length ? ` <small>${state.shows.length}</small>` : '') : '')
    + sectionPlaylists().map((pl) => chip(pl.id, esc(pl.name), state.view === pl.id
      ? ` <span class="chip-more" aria-label="Playlist options">${ICONS.more}</span>` : ` <small>${count(pl)}</small>`)).join('')
    + `<button type="button" class="chip new" data-new-playlist>+ New</button>`;
}

async function playlistCall(path, method, body) {
  if (!state.online) { toast('Connect to your PC to change playlists.'); return null; }
  try {
    const res = await api(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return await res.json();
  } catch (e) {
    toast(e instanceof ApiError ? e.message : 'Couldn’t reach your PC.');
    return null;
  }
}

async function newPlaylist() {
  const name = prompt('Playlist name', '')?.trim();
  if (!name) return null;
  const pl = await playlistCall('/playlists', 'POST', { name, section: state.section });
  if (pl) await refreshPlaylists().catch(() => {});
  return pl;
}

$('views').addEventListener('click', async (e) => {
  if (e.target.closest('[data-new-playlist]')) {
    const pl = await newPlaylist();
    if (pl) { setView(pl.id); renderViews(); renderTracks(); }
    return;
  }
  const btn = e.target.closest('[data-view]');
  if (!btn) return;
  if (btn.dataset.view === state.view && !isBuiltInView(state.view)) { openPlaylistSheet(); return; }
  setView(btn.dataset.view);
  renderViews();
  renderTracks();
  btn.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' });
});

function openPlaylistSheet() {
  const pl = currentPlaylist();
  if (!pl) return;
  $('pl-sheet-title').textContent = pl.name;
  $('pl-sheet-sub').textContent = `${pl.track_ids.length} song${pl.track_ids.length === 1 ? '' : 's'}`;
  openSheet($('playlist-sheet'));
}

$('pl-rename').addEventListener('click', async () => {
  const pl = currentPlaylist();
  closeSheets();
  const name = prompt('Rename playlist', pl.name)?.trim();
  if (!name || name === pl.name) return;
  if (await playlistCall(`/playlists/${pl.id}`, 'PATCH', { name })) await refreshPlaylists().catch(() => {});
});

$('pl-delete').addEventListener('click', async () => {
  const pl = currentPlaylist();
  closeSheets();
  const onlyHere = pl.track_ids.filter((id) => trackById(id)?.in_all === false).length;
  const note = onlyHere ? ` ${onlyHere} song${onlyHere === 1 ? '' : 's'} shown only in playlists will go back to All if this was their only one.` : '';
  if (!confirm(`Delete the playlist “${pl.name}”? The songs stay in your library.${note}`)) return;
  if (await playlistCall(`/playlists/${pl.id}`, 'DELETE')) {
    await refreshPlaylists().catch(() => {});
    await refreshTracks().catch(() => {});
  }
});

// "Add to playlist" picker: tap a playlist to add or remove the song.
function openPickSheet(trackId) {
  sheetTrack = trackId;
  $('pick-title').textContent = `Where “${trackById(trackId)?.title}” appears`;
  renderPickList();
  openSheet($('pick-sheet'));
}

function renderPickList() {
  const t = trackById(sheetTrack);
  const section = sectionOf(t);
  const row = (id, name, on, cls = '') => `<button type="button" class="pick${on ? ' on' : ''}${cls}" data-pick="${id}">
      <span>${esc(name)}</span><span class="check">${on ? ICONS.local : ''}</span></button>`;
  // Untick All to keep a song only in its playlists (e.g. study music out of your everyday mix).
  const all = t?.fresh ? '' : row(ALL_ROW, `All ${SECTION_NAMES[section].toLowerCase()}`, t?.in_all !== false, ' all-row');
  $('pick-list').innerHTML = all + (state.playlists.filter((pl) => sectionOf(pl) === section)
    .map((pl) => row(pl.id, pl.name, pl.track_ids.includes(sheetTrack))).join('')
    || '<p class="empty-note">No playlists yet.</p>');
}
const ALL_ROW = '__all';

async function setInAll(id, inAll) {
  const t = trackById(id);
  if (!inAll && !state.playlists.some((pl) => pl.track_ids.includes(id))) {
    toast('Add it to a playlist first, so it still has somewhere to live.');
    return;
  }
  const updated = await playlistCall(`/tracks/${id}`, 'PATCH', { in_all: inAll });
  if (!updated) return;
  await refreshTracks().catch(() => {});
  toast(inAll ? `“${t.title}” is back in All ${SECTION_NAMES[sectionOf(t)].toLowerCase()}.`
    : `“${t.title}” now shows only in its playlists.`);
}

// After a song leaves a playlist: if it was playlist-only and now has no playlist, the PC put it back in All.
async function afterLeavingPlaylist(id) {
  const t = trackById(id);
  if (t?.in_all !== false || state.playlists.some((pl) => pl.track_ids.includes(id))) return;
  await refreshTracks().catch(() => {});
  toast(`“${t.title}” is in no playlists now, so it’s back in All ${SECTION_NAMES[sectionOf(t)].toLowerCase()}.`);
}

$('pick-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-pick]');
  if (!btn) return;
  if (btn.dataset.pick === ALL_ROW) {
    await setInAll(sheetTrack, trackById(sheetTrack)?.in_all === false);
    renderPickList();
    return;
  }
  const pl = state.playlists.find((p) => p.id === btn.dataset.pick);
  const on = pl.track_ids.includes(sheetTrack);
  const updated = on
    ? await playlistCall(`/playlists/${pl.id}/tracks/${sheetTrack}`, 'DELETE')
    : await playlistCall(`/playlists/${pl.id}/tracks`, 'POST', { track_id: sheetTrack });
  if (!updated) return;
  if (!on) markKept(sheetTrack); // the PC keeps a Fresh song once it's in a playlist
  setPlaylists(state.playlists.map((p) => (p.id === updated.id ? updated : p)));
  if (on) await afterLeavingPlaylist(sheetTrack);
  renderPickList();
});

$('pick-new').addEventListener('click', async () => {
  const pl = await newPlaylist();
  if (!pl) return;
  const updated = await playlistCall(`/playlists/${pl.id}/tracks`, 'POST', { track_id: sheetTrack });
  if (updated) {
    markKept(sheetTrack);
    setPlaylists(state.playlists.map((p) => (p.id === updated.id ? updated : p)));
  }
  renderPickList();
});

/* ---------- track list ---------- */

function renderTracks() {
  const list = visibleTracks();
  const pl = currentPlaylist();
  renderPodcastPanel();
  const inShows = state.section === 'podcasts' && (state.view === 'shows' || !!currentShowId());
  $('empty').hidden = inShows || (pl ? list.length > 0 : allTracks().length > 0);
  $('fresh-actions').hidden = !(state.view === 'fresh' && state.section === 'music');
  $('empty').textContent = state.view === 'fresh' && state.section === 'music'
    ? `No Fresh mix right now. Each evening your PC offers about ${state.fresh?.size || 30} new songs related to your music. Or fetch some now.`
    : pl ? `This playlist is empty. Use ${state.section === 'music' ? 'a song’s' : 'an episode’s'} ⋯ menu to add it here.`
    : state.section === 'music' ? 'No music yet. Paste a link above to add some.'
    : 'No podcasts yet. Paste a link above while on this tab, or move something here from Music with its ⋯ menu.';
  $('list-actions').hidden = list.length === 0 || state.view === 'shows';
  $('tracks').innerHTML = list.map((t) => {
    const cover = coverUrl(t);
    const [cls, icon, label] = state.local.has(t.id) ? ['local', ICONS.local, 'Saved on this device']
      : state.saving.has(t.id) ? ['saving', ICONS.saving, 'Saving to this device']
      : ['', ICONS.cloud, 'On your PC only'];
    const info = progressInfo(t);
    const sub = [t.artist, info ? info.text : fmtTime(t.duration)].filter(Boolean).join(' · ');
    const bar = info?.frac != null && !info.played ? `<span class="resume-bar"><span style="width:${Math.round(info.frac * 100)}%"></span></span>` : '';
    return `<li class="track${t.id === state.current ? ' playing' : ''}${isPlayable(t.id) ? '' : ' unavailable'}" data-id="${t.id}">
      <button class="main" type="button">
        <span class="cover"><img alt="" ${cover ? `src="${esc(cover)}"` : ''} onerror="this.removeAttribute('src')"></span>
        <span class="meta${info?.played ? ' played' : ''}"><strong>${esc(t.title)}</strong><small>${esc(sub)}</small>${bar}</span>
      </button>
      ${t.fresh ? `<button class="keep-btn" type="button" data-keep>Keep</button>
      <button class="icon-btn drop-btn" type="button" data-drop aria-label="Not for me">${ICONS.close}</button>`
    : `<span class="state ${cls}" title="${label}" aria-label="${label}">${icon}</span>`}
      <button class="icon-btn more" type="button" aria-label="More">${ICONS.more}</button>
    </li>`;
  }).join('');
}

$('tracks').addEventListener('click', (e) => {
  const li = e.target.closest('.track');
  if (!li) return;
  const id = li.dataset.id;
  if (e.target.closest('.more')) { openTrackSheet(id); return; }
  if (e.target.closest('[data-keep]')) { keepFresh(id); return; }
  if (e.target.closest('[data-drop]')) { dropFresh(id); return; }
  if (!isPlayable(id)) { toast('This song isn’t saved here and your PC is offline.'); return; }
  playFromList(id);
});

$('jobs').addEventListener('click', (e) => {
  if (e.target.closest('[data-cancel-queued]')) { cancelQueued(); return; }
  if (e.target.closest('[data-fresh-start]')) { startFresh(); return; }
  if (e.target.closest('[data-fresh-skip]')) { skipFresh(); return; }
  if (e.target.closest('[data-reload]')) { reloadApp(); return; }
  const retry = e.target.closest('[data-retry]');
  if (retry) { retryJobs([retry.dataset.retry]); return; }
  const failedIds = () => state.jobs.filter((j) => j.status === 'error' && !state.dismissed.has(j.id)).map((j) => j.id);
  if (e.target.closest('[data-retry-all]')) { retryJobs(failedIds()); return; }
  if (e.target.closest('[data-dismiss-all]')) { failedIds().forEach(dismissJob); return; }
  const btn = e.target.closest('[data-dismiss]');
  if (btn) dismissJob(btn.dataset.dismiss);
});

$('search').addEventListener('input', (e) => { state.filter = e.target.value; renderTracks(); });

$('add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('add-url');
  const btn = e.submitter || e.target.querySelector('button');
  btn.disabled = true;
  await addUrl(input.value);
  btn.disabled = false;
  input.value = '';
  input.blur();
});

/* ---------- resume where you left off (podcasts and long items) ---------- */

const RESUME_MIN_SECONDS = 20 * 60; // music this long (e.g. a mix) resumes too
// Stopping in the last 30 s (or last 10% of a short item) counts as played.
const finishedWithin = (duration) => Math.min(30, duration * 0.1);
const REWIND_ON_RESUME = 5;         // pick up a few seconds early for context

const progress = prefs.get('progress', {}); // track id -> { pos, played, at }
const isResumable = (t, duration) => !!t
  && (sectionOf(t) === 'podcasts' || (t.duration || duration || 0) >= RESUME_MIN_SECONDS);

let lastPush = 0;
function persistProgress(urgent) {
  prefs.set('progress', progress);
  if (urgent || Date.now() - lastPush > 15000) pushProgress();
}

// Send this device's positions to the PC and take any newer ones from other devices.
async function pushProgress() {
  if (!state.online) return;
  lastPush = Date.now();
  try {
    const res = await api('/progress', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries: progress }),
    });
    let changed = false;
    for (const [id, entry] of Object.entries(await res.json())) {
      if (!progress[id] || entry.at > progress[id].at) { progress[id] = entry; changed = true; }
    }
    if (changed) { prefs.set('progress', progress); renderTracks(); }
  } catch { /* offline; the next sync sends it */ }
}

// Save where a player is in a resumable item. Only once the saved spot has been applied to
// that player, so the 0:00 it sits at while loading never overwrites real progress.
function recordProgress(id, el, urgent = false) {
  const t = trackById(id);
  if (!id || el.dataset.resumeFor !== id || !isResumable(t, el.duration)) return;
  if (!Number.isFinite(el.duration) || !el.duration) return;
  const played = el.ended || el.duration - el.currentTime < finishedWithin(el.duration);
  const before = progressInfo(t)?.text;
  progress[id] = { pos: played ? 0 : Math.floor(el.currentTime), played, at: Date.now() };
  persistProgress(urgent);
  if (urgent || progressInfo(t)?.text !== before) renderTracks();
}

// Once a player has loaded an item, jump to where it was left off (if it's resumable and unfinished).
function applyResume(el, id) {
  delete el.dataset.resumeFor;
  const url = el.src;
  const go = () => {
    if (el.src !== url) return; // the player moved on to something else meanwhile
    const p = progress[id];
    const d = el.duration;
    if (p && !p.played && p.pos > 10 && isResumable(trackById(id), d) && p.pos < d - finishedWithin(d)) {
      el.currentTime = Math.max(0, p.pos - REWIND_ON_RESUME);
      logPlay(`resume ${trackById(id)?.title} at ${fmtTime(el.currentTime)}`);
    }
    el.dataset.resumeFor = id;
  };
  if (el.readyState >= 1) go(); else el.addEventListener('loadedmetadata', go, { once: true });
}

function progressInfo(t) {
  const p = progress[t.id];
  if (!p || !isResumable(t)) return null;
  if (p.played) return { text: 'Played', frac: 1, played: true };
  if (p.pos <= 10) return null;
  if (!t.duration) return { text: `Stopped at ${fmtTime(p.pos)}`, frac: null };
  return { text: `${Math.max(1, Math.round((t.duration - p.pos) / 60))} min left`, frac: p.pos / t.duration };
}

let lastRecord = 0;
function recordWhilePlaying() {
  if (Date.now() - lastRecord < 5000) return;
  lastRecord = Date.now();
  recordProgress(state.current, audio);
}

/* ---------- playback ---------- */

/* Even shuffle: every song in a list gets a turn before any comes round again, even when the
   app is closed and reopened between drives. Each list (All music, a playlist, ✨ Fresh...) has a
   round. Shuffle plays the songs you haven't heard this round first, in random order, then the
   rest, longest-ago first. Once a list has no unheard songs left, a new round starts. */
const heard = prefs.get('heard', {});   // song id -> when it was last heard on this phone (ms)
const rounds = prefs.get('rounds', {}); // list -> when its current round started (ms)
const HEARD_AFTER_SECONDS = 30;         // a song counts as heard after this much, or if you skip it
const listKey = () => `${state.section}:${state.view}`;

function randomOrder(ids) {
  const out = ids.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const unheardIn = (key) => (id) => !heard[id] || heard[id] < (rounds[key] || 0);

// Starts a new round for a list once every song in it that can play has had its turn.
function maybeNewRound(key, ids) {
  const unheard = unheardIn(key);
  if (ids.some((id) => unheard(id) && isPlayable(id))) return;
  rounds[key] = Date.now() + 1; // songs heard from now on count toward the new round
  prefs.set('rounds', rounds);
}

function shuffled(ids, firstId, key = listKey()) {
  maybeNewRound(key, ids);
  const unheard = unheardIn(key);
  const rest = ids.filter((id) => id !== firstId);
  // The songs heard most recently go to the back, so a new round doesn't open with a song you just heard.
  const recent = new Set(rest.filter((id) => heard[id]).sort((a, b) => heard[b] - heard[a]).slice(0, Math.floor(rest.length / 3)));
  const backToBack = (a, b) => recent.has(a) - recent.has(b);
  const fresh = randomOrder(rest.filter(unheard)).sort(backToBack);
  const again = randomOrder(rest.filter((id) => !unheard(id))).sort(backToBack); // if the drive runs past this round
  return [...(firstId ? [firstId] : []), ...fresh, ...again];
}

// Swap with the PC what each device has played, so songs heard on one count on the others too.
async function syncShuffle() {
  const since = prefs.get('shuffleSent', 0);
  const now = Date.now();
  const news = Object.fromEntries(Object.entries(heard).filter(([, at]) => at >= since));
  const all = await (await api('/shuffle', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ heard: news, rounds }),
  })).json();
  prefs.set('shuffleSent', now);
  for (const [mine, theirs] of [[heard, all.heard], [rounds, all.rounds]]) {
    for (const [key, at] of Object.entries(theirs)) if (at > (mine[key] || 0)) mine[key] = at;
  }
  prefs.set('heard', heard);
  prefs.set('rounds', rounds);
}

let heardMarked = null; // the song already counted as heard in this play
function markHeard(id) {
  if (!id || heardMarked === id) return;
  heardMarked = id;
  heard[id] = Date.now();
  prefs.set('heard', heard);
  if (state.shuffle) maybeNewRound(state.queueKey, state.baseQueue); // so a drive that runs past the round's end starts the next one
}

function playFromList(id) {
  state.baseQueue = visibleTracks().map((t) => t.id);
  state.queueKey = listKey();
  state.queue = state.shuffle ? shuffled(state.baseQueue, id) : state.baseQueue.slice();
  state.qi = state.queue.indexOf(id);
  return playCurrent();
}

// Where the queue goes next from state.qi, or -1 at the end. Skips songs that can't play right now.
function nextIndex(dir, auto) {
  const n = state.queue.length;
  let i = state.qi;
  for (let tries = 0; tries < n; tries++) {
    i += dir;
    if (i >= n) {
      if (auto && state.repeat === 'off') return -1;
      i = 0;
    }
    if (i < 0) i = n - 1;
    if (isPlayable(state.queue[i])) return i;
  }
  return -1;
}

// Resolve a playable URL for a song: the saved copy on this device, else the PC.
async function resolveSrc(id) {
  if (state.local.has(id)) {
    const blob = await db.get('files', `${id}:audio`);
    if (blob) return URL.createObjectURL(blob);
    await removeLocal(id); // iOS evicted it; fall back to the PC copy
  }
  return state.online && state.server.has(id) ? `/api/tracks/${id}/audio?v=${state.server.get(id).audio_rev || 0}` : null;
}

const releaseSrc = (url) => { if (url?.startsWith('blob:')) URL.revokeObjectURL(url); };

// The next song, preloaded on the spare player.
let prepared = null; // { qi, id, url, el }
let finishing = null; // the previous player, still playing its last half-second

// Stop a player and empty it. Removing src alone leaves the song loaded and playable; load() drops it.
function emptyPlayer(el) {
  el.pause();
  el.removeAttribute('src');
  el.load();
}

// Only the current player may sound, plus the last one while it finishes its final half-second.
// iOS remembers players it interrupted (switching apps, Bluetooth connecting or dropping) and can
// start them again by itself when the app is reopened, which would put a second song on top.
function stopStrays() {
  for (const el of players) {
    if (el === audio || el === finishing || el.paused || !el.getAttribute('src') || el.src === SILENT) continue;
    logPlay(`stopped a second song${prepared?.el === el ? ` (${trackById(prepared.id)?.title})` : ''}`);
    if (prepared?.el === el) discardPrepared(); // it may have moved on from its start: load it afresh
    else emptyPlayer(el);
    prepareNext();
  }
}

function discardPrepared() {
  if (!prepared) return;
  if (prepared.el !== audio) emptyPlayer(prepared.el);
  releaseSrc(prepared.url);
  prepared = null;
}

async function prepareNext() {
  if (finishing) return; // the spare is still finishing the last song; retried once it's done
  const i = nextIndex(1, true);
  const id = i >= 0 ? state.queue[i] : null;
  if (prepared?.id === id && prepared?.qi === i) return;
  discardPrepared();
  if (!id || state.repeat === 'one') return;
  const url = await resolveSrc(id);
  // The queue may have changed, or a handoff happened, while we were loading.
  if (!url || prepared || finishing || state.queue[i] !== id || nextIndex(1, true) !== i) { releaseSrc(url); return; }
  const el = spareOf();
  el.loop = false;
  el.src = url;
  el.load();
  applyResume(el, id);
  prepared = { qi: i, id, url, el };
}

let resumeWhenVisible = false;

function watchPlay(el, label) {
  el.play().then(() => {
    resumeWhenVisible = false;
    logPlay(`${label}: playing`);
  }).catch((e) => {
    if (e.name === 'AbortError') return;
    logPlay(`${label}: play() refused (${e.name})`);
    resumeWhenVisible = document.hidden; // iOS blocked it in the background
    renderPlayState();
  });
}

function afterTrackChange() {
  if (heardMarked !== state.current) heardMarked = null;
  audio.loop = state.repeat === 'one';
  updatePositionState(); // a preloaded song already knows its length; otherwise this clears the old one
  renderProgress();
  renderNowPlaying();
  renderTracks();
  updateMediaSession(trackById(state.current));
  prepareNext();
}

// Start a song on the active player (user picked it, or nothing was preloaded).
function startTrack(id, url) {
  recordProgress(state.current, audio, true);
  discardPrepared();
  releaseSrc(audioUrl);
  audioUrl = url;
  audio.src = url;
  applyResume(audio, id);
  state.current = id;
  watchPlay(audio, `start ${trackById(id)?.title}`);
  afterTrackChange();
}

// Switch to the preloaded song on the spare player. With overlap, the old player is left to
// finish its last half-second so the audio never goes silent.
function handoff(overlap) {
  const p = prepared;
  prepared = null;
  const old = audio;
  recordProgress(state.current, old, true);
  const oldUrl = audioUrl;
  audio = p.el;
  audioUrl = p.url;
  state.qi = p.qi;
  state.current = p.id;
  watchPlay(audio, `handoff${overlap ? '' : ' (no overlap)'} → ${trackById(p.id)?.title}`);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    emptyPlayer(old);
    releaseSrc(oldUrl);
    if (finishing === old) finishing = null;
    prepareNext();
  };
  if (overlap && !old.paused && !old.ended) {
    finishing = old;
    old.addEventListener('ended', cleanup, { once: true });
    setTimeout(cleanup, (HANDOFF_SECONDS + 1.5) * 1000); // in case 'ended' never comes
  } else {
    cleanup();
  }
  afterTrackChange();
}

const canHandoff = () => prepared && !trimEdit && state.repeat !== 'one'
  && prepared.qi === nextIndex(1, true) && state.queue[prepared.qi] === prepared.id;

let playRequest = 0;
async function playCurrent() {
  const request = ++playRequest;
  const id = state.queue[state.qi];
  if (!trackById(id)) return;
  if (prepared?.id === id && prepared.qi === state.qi) { handoff(false); return; }
  const url = await resolveSrc(id);
  if (request !== playRequest) { releaseSrc(url); return; } // another song was picked meanwhile
  if (!url) { toast('That song isn’t available offline.'); return; }
  startTrack(id, url);
}

function step(dir, auto = false) {
  if (!state.queue.length) return;
  if (dir < 0 && audio.currentTime > 3) {
    audio.currentTime = 0;
    return;
  }
  if (dir > 0 && !auto) markHeard(state.current); // skipped: it had its turn
  const i = nextIndex(dir, auto);
  if (i < 0) { renderPlayState(); return; }
  state.qi = i;
  playCurrent();
}

// Normal path: start the next song a moment before this one ends.
function onTimeUpdate() {
  renderProgress();
  if (audio.currentTime >= Math.min(HEARD_AFTER_SECONDS, (audio.duration || Infinity) - 1)) markHeard(state.current);
  if (Date.now() - lastPositionReport > 10000) updatePositionState(); // correct any drift
  recordWhilePlaying();
  const left = audio.duration - audio.currentTime;
  if (!audio.paused && left < HANDOFF_SECONDS && canHandoff()) handoff(true);
}

// Fallback if the early handoff was missed (timeupdate can be sparse in the background).
function onEnded() {
  markHeard(state.current);
  recordProgress(state.current, audio, true);
  logPlay(`ended: ${trackById(state.current)?.title}`);
  if (trimEdit) { renderPlayState(); return; } // stay on the song being trimmed
  if (canHandoff()) { handoff(false); return; }
  step(1, true);
}

function togglePlay() {
  if (!state.current) {
    const first = visibleTracks().find((t) => isPlayable(t.id));
    if (first) playFromList(first.id);
    return;
  }
  audio.paused ? audio.play() : pauseByUser();
}

function pauseByUser() {
  resumeWhenVisible = false; // don't start again by itself when the app is next opened
  audio.pause();
}

function renderPlayState() {
  const icon = audio.paused ? ICONS.play : ICONS.pause;
  $('mini-play').innerHTML = icon;
  $('play').innerHTML = icon;
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
}

function renderModes() {
  $('shuffle').classList.toggle('on', state.shuffle);
  $('repeat').classList.toggle('on', state.repeat !== 'off');
  $('repeat').innerHTML = state.repeat === 'one' ? ICONS.repeatOne : ICONS.repeat;
}

function renderNowPlaying() {
  const t = state.current && trackById(state.current);
  $('mini').hidden = !t;
  document.body.classList.toggle('has-song', !!t); // on a wide screen the player is always open
  if (!t) { $('player').hidden = true; return; }
  const cover = coverUrl(t);
  for (const img of [$('mini-cover'), $('player-cover')]) {
    if (cover) img.src = cover; else img.removeAttribute('src');
  }
  $('mini-title').textContent = $('player-title').textContent = t.title;
  $('mini-artist').textContent = $('player-artist').textContent = t.artist || '';
  if (renderNowPlaying.shown !== t.id) { // a new song starts with its title collapsed
    renderNowPlaying.shown = t.id;
    $('player-titles').classList.remove('expanded');
  }
  $('player-fresh').hidden = !t.fresh;
  if (trimEdit && trimEdit.id !== t.id) trimEdit = null; // moved on to another song
  renderTrim();
  renderPlayState();
}

let seeking = false;
function renderProgress() {
  const d = audio.duration, c = audio.currentTime;
  const frac = d ? c / d : 0;
  $('mini-bar').style.width = `${frac * 100}%`;
  if (!seeking) {
    $('seek').value = Math.round(frac * 1000);
    $('t-cur').textContent = fmtTime(c) || '0:00';
  }
  $('t-dur').textContent = fmtTime(d) || '0:00';
}

async function updateMediaSession(t) {
  if (!('mediaSession' in navigator)) return;
  const artwork = [];
  if (t.has_cover) {
    // Lock screen can't read blob: URLs reliably, so hand it a data: URL.
    const blob = state.local.has(t.id)
      ? await db.get('files', `${t.id}:cover`)
      : await api(`/tracks/${t.id}/cover`).then((r) => r.blob()).catch(() => null);
    if (blob) {
      const dataUrl = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
      if (dataUrl) artwork.push({ src: dataUrl, sizes: '512x512', type: blob.type || 'image/jpeg' });
    }
  }
  if (state.current !== t.id) return;
  navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist || '', album: 'BerryGoodTunes', artwork });
}

// Tells iOS where playback is, for the lock screen, Control Center and car displays. iOS keeps
// counting from the last report on its own, so this must be re-sent whenever the song changes,
// or it carries on with the previous song's clock.
let lastPositionReport = 0;
function updatePositionState() {
  if (!navigator.mediaSession?.setPositionState) return;
  lastPositionReport = Date.now();
  try {
    if (!Number.isFinite(audio.duration) || !audio.duration) {
      navigator.mediaSession.setPositionState(); // length not known yet: clear the old song's clock
      return;
    }
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      position: Math.min(audio.currentTime, audio.duration),
      playbackRate: audio.playbackRate || 1,
    });
  } catch { /* ignore invalid states mid-load */ }
}

// Buttons on the lock screen, in Control Center, on headphones and in the car. iOS ignores these if
// they're set before anything is playing and shows its own 10-second jumps instead, so this runs each
// time a song starts sounding. It also can't show both kinds: the jumps have to be off for next/previous.
function setMediaButtons() {
  if (!('mediaSession' in navigator)) return;
  const handlers = {
    seekbackward: null,
    seekforward: null,
    play: () => { if (state.current) audio.play().catch(() => {}); },
    pause: pauseByUser,
    previoustrack: () => step(-1),
    nexttrack: () => step(1),
    seekto: (d) => { audio.currentTime = d.seekTime; updatePositionState(); },
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* unsupported action */ }
  }
}

// Both players share the handlers; events from the one that isn't active are ignored
// (except errors on a preloaded song, which just drop the preload).
const onActive = (fn) => (e) => { if (e.target === audio && e.target.src !== SILENT) fn(e); };
for (const el of players) {
  for (const type of ['play', 'playing', 'timeupdate']) el.addEventListener(type, stopStrays);
  el.addEventListener('play', onActive(renderPlayState));
  el.addEventListener('playing', onActive(() => { resumeWhenVisible = false; setMediaButtons(); updatePositionState(); }));
  el.addEventListener('durationchange', onActive(updatePositionState));
  el.addEventListener('pause', onActive(() => { renderPlayState(); updatePositionState(); recordProgress(state.current, audio, true); }));
  el.addEventListener('timeupdate', onActive(onTimeUpdate));
  el.addEventListener('loadedmetadata', onActive(() => { renderProgress(); updatePositionState(); }));
  el.addEventListener('seeked', onActive(() => { updatePositionState(); recordProgress(state.current, audio, true); }));
  el.addEventListener('ended', onActive(onEnded));
  for (const type of ['stalled', 'waiting']) el.addEventListener(type, onActive(() => logPlay(type)));
  el.addEventListener('error', (e) => {
    if (!el.getAttribute('src') || el.src === SILENT) return;
    if (e.target !== audio) { logPlay('preload failed'); discardPrepared(); return; }
    logPlay(`error ${el.error?.code}`);
    toast('Couldn’t play that song.');
    renderPlayState();
  });
}

// iOS only lets a player start without a tap once it has been played from a tap. Play a
// moment of silence on both on the first touch so either can take over in the background.
const SILENT = 'data:audio/wav;base64,UklGRmQGAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YUAGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const unlocked = new WeakSet();
document.addEventListener('click', () => {
  for (const el of players) {
    if (unlocked.has(el)) continue;
    unlocked.add(el);
    if (el.getAttribute('src')) continue;
    el.src = SILENT;
    el.play().then(() => { if (el.src === SILENT) emptyPlayer(el); }).catch(() => {});
  }
}, { capture: true });

$('mini-play').addEventListener('click', togglePlay);
$('play').addEventListener('click', togglePlay);
$('mini-next').addEventListener('click', () => step(1));
$('next').addEventListener('click', () => step(1));
$('prev').addEventListener('click', () => step(-1));
$('mini-open').addEventListener('click', () => { $('player').hidden = false; });
$('player-titles').addEventListener('click', () => $('player-titles').classList.toggle('expanded'));
$('pf-keep').addEventListener('click', () => keepFresh(state.current));
$('pf-drop').addEventListener('click', () => dropFresh(state.current));
$('player-close').addEventListener('click', () => { $('player').hidden = true; closeTrim(); });

/* ---------- trimming an intro or outro ---------- */
// Times are on the full song's clock. The phone plays the trimmed copy, so "here" in it is
// its own position plus how much was already cut from the start.
let trimEdit = null; // { id, start, end } while the trim panel is open

const trimOffset = (t) => t?.trim?.start || 0;
const fullLength = (t) => t?.original_duration || t?.duration || 0;

function openTrim() {
  const t = trackById(state.current);
  if (!t) return;
  if (!state.online || !state.server.has(t.id)) { toast('Connect to your PC to trim songs.'); return; }
  trimEdit = { id: t.id, start: t.trim?.start || 0, end: t.trim?.end ?? null };
  $('player').hidden = false;
  renderTrim();
}

function closeTrim() {
  cancelAnimationFrame(previewing);
  trimEdit = null;
  renderTrim();
}

function renderTrim() {
  const t = trimEdit && trackById(trimEdit.id);
  $('trim').hidden = !t;
  $('trim-open').hidden = !!t || !state.current || sectionOf(trackById(state.current)) !== 'music';
  if (!t) return;
  const full = fullLength(t);
  $('trim-start-t').textContent = trimEdit.start ? `from ${fmtTenths(trimEdit.start)}` : 'from the beginning';
  $('trim-end-t').textContent = trimEdit.end != null ? `to ${fmtTenths(trimEdit.end)}` : `to the end (${fmtTime(full)})`;
  for (const btn of document.querySelectorAll('.trim-nudge button')) {
    btn.disabled = nudged(btn.parentElement.dataset.point, Number(btn.dataset.by)) === undefined;
  }
  $('trim-start-x').hidden = !trimEdit.start;
  $('trim-end-x').hidden = trimEdit.end == null;
  const unchanged = trimEdit.start === (t.trim?.start || 0) && trimEdit.end === (t.trim?.end ?? null);
  $('trim-save').disabled = unchanged;
  $('trim-undo').hidden = !t.trim;
}

const tenths = (sec) => Math.round(sec * 10) / 10;
const fmtTenths = (sec) => `${fmtTime(Math.floor(tenths(sec))) || '0:00'}.${Math.round(tenths(sec) * 10) % 10}`;

// A trim point moved by some seconds: null for the song's own end, undefined if it can't go there.
function nudged(point, by) {
  const full = fullLength(trackById(trimEdit.id));
  const end = trimEdit.end ?? full;
  if (point === 'start') {
    const to = Math.max(0, tenths(trimEdit.start + by));
    return to === trimEdit.start || (by > 0 && to > end - 10) ? undefined : to;
  }
  const to = tenths(end + by);
  if (by > 0) return trimEdit.end == null ? undefined : to >= full ? null : to;
  return to < trimEdit.start + 10 ? undefined : to;
}

let previewing = 0; // frame watching for the end point while a nudged end plays
function previewTrim(point) {
  cancelAnimationFrame(previewing);
  if (state.current !== trimEdit.id) return;
  const offset = trimOffset(trackById(trimEdit.id));
  const length = audio.duration || 0;
  const at = (point === 'start' ? trimEdit.start : trimEdit.end ?? offset + length) - offset;
  if (at < 0 || at > length + 0.5) { toast('That part is cut from this copy, so you’ll hear it after saving.'); return; }
  audio.currentTime = point === 'start' ? at : Math.max(0, at - 3);
  audio.play().catch(() => {});
  if (point === 'start') return;
  const watch = () => { // stop right at the new end
    if (!trimEdit || state.current !== trimEdit.id || audio.currentTime < at - 4) return; // jumped elsewhere
    if (audio.currentTime >= at) { audio.pause(); return; }
    previewing = requestAnimationFrame(watch);
  };
  previewing = requestAnimationFrame(watch);
}

for (const group of document.querySelectorAll('.trim-nudge')) {
  group.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-by]');
    if (!btn || !trimEdit) return;
    const { point } = group.dataset;
    const to = nudged(point, Number(btn.dataset.by));
    if (to === undefined) return;
    trimEdit[point] = to;
    renderTrim();
    previewTrim(point);
  });
}

// Where playback is, on the full song's clock.
const hereOnFullClock = () => Math.round((trimOffset(trackById(trimEdit.id)) + audio.currentTime) * 10) / 10;

$('trim-open').addEventListener('click', openTrim);
$('trim-cancel').addEventListener('click', closeTrim);
$('trim-start').addEventListener('click', () => {
  if (state.current !== trimEdit.id) return;
  const here = hereOnFullClock();
  if (trimEdit.end != null && here >= trimEdit.end - 10) { toast('The start has to be at least 10 seconds before the end.'); return; }
  trimEdit.start = here;
  renderTrim();
});
$('trim-end').addEventListener('click', () => {
  if (state.current !== trimEdit.id) return;
  const here = hereOnFullClock();
  if (here <= trimEdit.start + 10) { toast('The end has to be at least 10 seconds after the start.'); return; }
  trimEdit.end = here;
  renderTrim();
});
$('trim-start-x').addEventListener('click', () => { trimEdit.start = 0; renderTrim(); });
$('trim-end-x').addEventListener('click', () => { trimEdit.end = null; renderTrim(); });
$('trim-save').addEventListener('click', () => saveTrim(trimEdit.start, trimEdit.end));
$('trim-undo').addEventListener('click', () => {
  if (confirm('Put back the full song, intro and outro included?')) saveTrim(0, null);
});

async function saveTrim(start, end) {
  const id = trimEdit.id;
  const before = trimOffset(trackById(id));
  $('trim-save').disabled = true;
  const updated = await playlistCall(`/tracks/${id}/trim`, 'POST', { start, end }); // shows any error
  if (!updated) { renderTrim(); return; }
  closeTrim();
  toast(updated.trim ? 'Trimmed.' : 'Full song restored.');
  await refreshTracks().catch(() => {});
  if (state.local.has(id)) await saveTrack(id, true); // swap this phone's copy for the trimmed one
  if (state.current !== id) return;
  // Carry on from the same moment in the new copy (or its new start, if that moment was cut).
  const at = Math.max(0, audio.currentTime + before - trimOffset(trackById(id)));
  const wasPlaying = !audio.paused;
  const url = await resolveSrc(id);
  if (!url) return;
  startTrack(id, url);
  audio.addEventListener('loadedmetadata', () => {
    audio.currentTime = Math.min(at, Math.max(0, audio.duration - 1));
    if (!wasPlaying) audio.pause();
  }, { once: true });
}

$('shuffle').addEventListener('click', () => {
  state.shuffle = !state.shuffle;
  prefs.set('shuffle', state.shuffle);
  if (state.queue.length) {
    state.queue = state.shuffle ? shuffled(state.baseQueue, state.current, state.queueKey) : state.baseQueue.slice();
    state.qi = Math.max(0, state.queue.indexOf(state.current));
  }
  renderModes();
  prepareNext();
});

$('repeat').addEventListener('click', () => {
  state.repeat = { off: 'all', all: 'one', one: 'off' }[state.repeat];
  prefs.set('repeat', state.repeat);
  audio.loop = state.repeat === 'one';
  renderModes();
  prepareNext();
});

// "Play" / "Shuffle" above the list: play everything currently shown (respects the search box).
function playAll(shuffle) {
  state.shuffle = shuffle;
  prefs.set('shuffle', shuffle);
  renderModes();
  const playable = visibleTracks().filter((t) => isPlayable(t.id));
  if (!playable.length) { toast('No songs available to play right now.'); return; }
  const first = shuffle ? shuffled(playable.map((t) => t.id))[0] : playable[0].id;
  playFromList(first);
}
$('play-all').addEventListener('click', () => playAll(false));
$('shuffle-all').addEventListener('click', () => playAll(true));

$('seek').addEventListener('input', (e) => {
  seeking = true;
  $('t-cur').textContent = fmtTime((e.target.value / 1000) * (audio.duration || 0)) || '0:00';
});
$('seek').addEventListener('change', (e) => {
  if (Number.isFinite(audio.duration)) audio.currentTime = (e.target.value / 1000) * audio.duration;
  seeking = false;
});

/* ---------- sheets ---------- */

let sheetTrack = null;

function openSheet(el) {
  $('sheet-backdrop').hidden = false;
  el.hidden = false;
}

function closeSheets() {
  $('sheet-backdrop').hidden = true;
  for (const el of document.querySelectorAll('.sheet')) el.hidden = true;
}

function openTrackSheet(id) {
  const t = trackById(id);
  if (!t) return;
  sheetTrack = id;
  $('sheet-title').textContent = t.title;
  const where = state.local.has(id) ? 'Saved on this device' : 'On your PC only';
  const volume = sectionOf(t) !== 'music' ? '' : isStale(id) ? 'Newer copy on its way from your PC'
    : state.server.has(id) && t.levelled === false ? 'Volume not evened out yet' : '';
  $('sheet-sub').textContent = [t.artist, where, t.size && fmtBytes(t.size), volume].filter(Boolean).join(' · ');
  $('sheet-save').hidden = state.local.has(id) || !state.online || !state.server.has(id);
  $('sheet-source').hidden = !t.source_url;
  $('sheet-add-pl').hidden = state.online && !state.server.has(id); // offline: shown, and says to connect
  const pl = currentPlaylist();
  $('sheet-remove-pl').hidden = !pl;
  if (pl) $('sheet-remove-pl').textContent = `Remove from “${pl.name}”`;
  $('sheet-move').hidden = !state.server.has(id) || !!t.fresh;
  $('sheet-keep').hidden = !t.fresh;
  $('sheet-trim').hidden = !state.server.has(id) || sectionOf(t) !== 'music';
  $('sheet-played').hidden = !isResumable(t);
  $('sheet-played').textContent = progress[id]?.played || progress[id]?.pos > 10 ? 'Mark as unplayed' : 'Mark as played';
  $('sheet-move').textContent = `Move to ${SECTION_NAMES[otherSection(sectionOf(t))]}`;
  openSheet($('track-sheet'));
}

$('sheet-save').addEventListener('click', () => { closeSheets(); saveTrack(sheetTrack); });
$('sheet-source').addEventListener('click', () => {
  const t = trackById(sheetTrack);
  closeSheets();
  if (t?.source_url) window.open(t.source_url, '_blank', 'noopener');
});
$('sheet-delete').addEventListener('click', () => { closeSheets(); deleteTrack(sheetTrack); });
$('sheet-add-pl').addEventListener('click', () => { closeSheets(); openPickSheet(sheetTrack); });
$('sheet-keep').addEventListener('click', () => { closeSheets(); keepFresh(sheetTrack); });
$('fresh-now').addEventListener('click', () => {
  const n = allTracks({ fresh: true }).length;
  if (n && !confirm(`Fetch a new mix? The ${n} Fresh songs you haven’t kept will be replaced.`)) return;
  startFresh();
});
$('sheet-played').addEventListener('click', () => {
  closeSheets();
  const p = progress[sheetTrack];
  const played = !(p?.played || p?.pos > 10); // "unplayed" also clears a half-way position
  progress[sheetTrack] = { pos: 0, played, at: Date.now() };
  persistProgress(true);
  renderTracks();
});
$('sheet-trim').addEventListener('click', async () => {
  closeSheets();
  const id = sheetTrack;
  if (!state.online || !state.server.has(id)) { toast('Connect to your PC to trim songs.'); return; }
  if (state.current !== id) await playFromList(id);
  if (state.current !== id) return; // couldn't play it
  $('player').hidden = false;
  openTrim();
});
$('sheet-move').addEventListener('click', async () => {
  closeSheets();
  const id = sheetTrack;
  const section = otherSection(sectionOf(trackById(id)));
  if (!state.online) { toast('Connect to your PC to move songs.'); return; }
  try {
    const updated = await (await api(`/tracks/${id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ section }),
    })).json();
    state.server.set(id, updated);
    await refreshTracks();      // also updates this device's saved copy
    await refreshPlaylists();   // it left the old section's playlists
    toast(`Moved to ${SECTION_NAMES[section]}.`);
  } catch {
    toast('Couldn’t reach your PC.');
  }
});
$('sheet-remove-pl').addEventListener('click', async () => {
  closeSheets();
  const pl = currentPlaylist();
  const updated = pl && await playlistCall(`/playlists/${pl.id}/tracks/${sheetTrack}`, 'DELETE');
  if (!updated) return;
  setPlaylists(state.playlists.map((p) => (p.id === updated.id ? updated : p)));
  await afterLeavingPlaylist(sheetTrack);
});

/* ---------- on a computer: volume, shortcuts, paste and drop ---------- */

function setVolume(percent) {
  for (const el of players) el.volume = percent / 100;
  $('volume').value = percent;
  prefs.set('volume', percent);
}
if (onDesktop) setVolume(prefs.get('volume', 100));
$('volume').addEventListener('input', (e) => setVolume(Number(e.target.value)));

const isTyping = (el) => el?.matches?.('textarea, input:not([type=range]):not([type=checkbox])');
const sheetOpen = () => !!document.querySelector('.sheet:not([hidden])');

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSheets(); if (isTyping(e.target)) e.target.blur(); return; }
  if (!onDesktop || isTyping(e.target) || sheetOpen() || e.ctrlKey || e.metaKey || e.altKey) return;
  const arrow = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (e.key === ' ') {
    if (document.activeElement?.matches('button:focus-visible')) return; // pressing the button you tabbed to
    if (!e.repeat) togglePlay();
  } else if (arrow && !state.current) return;
  else if (arrow && e.shiftKey) step(arrow);
  else if (arrow && !e.target.matches?.('input')) audio.currentTime = Math.max(0, Math.min((audio.duration || 0) - 1, audio.currentTime + 5 * arrow));
  else if (e.key === '/') $('search').focus();
  else return;
  e.preventDefault();
});

document.addEventListener('paste', (e) => {
  const inAddBox = e.target === $('add-url');
  if (sheetOpen() || (isTyping(e.target) && !inAddBox)) return;
  const urls = extractUrls(e.clipboardData?.getData('text'));
  if (!urls.length || (inAddBox && urls.length < 2)) return; // one link in the box: wait for Add
  e.preventDefault();
  addUrls(urls);
});

// Drag a link, a video thumbnail or the address bar's icon from another window onto the app.
let dragging = 0;
const hasLink = (e) => ['text/uri-list', 'text/plain'].some((t) => e.dataTransfer?.types.includes(t));
const endDrag = () => { dragging = 0; $('drop-hint').hidden = true; };
document.addEventListener('dragstart', (e) => e.preventDefault()); // covers and such inside the app
document.addEventListener('dragenter', (e) => { if (hasLink(e)) { dragging++; $('drop-hint').hidden = false; } });
document.addEventListener('dragleave', (e) => { if (hasLink(e) && --dragging <= 0) endDrag(); });
document.addEventListener('dragover', (e) => { if (hasLink(e)) e.preventDefault(); });
document.addEventListener('drop', (e) => {
  endDrag();
  if (!hasLink(e)) return;
  e.preventDefault();
  const urls = extractUrls(e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain'));
  if (urls.length) addUrls(urls); else toast('That doesn’t look like a link.');
});

if (onDesktop) {
  $('tracks').addEventListener('contextmenu', (e) => {
    const li = e.target.closest('.track');
    if (!li) return;
    e.preventDefault();
    openTrackSheet(li.dataset.id);
  });
}

/* ---------- library backup (made by the PC) ---------- */

let backup = null; // the PC's last answer
let backupTimer = null;

const ago = (at) => {
  const h = (Date.now() / 1000 - at) / 3600;
  return h < 1 ? 'just now' : h < 24 ? `${Math.floor(h)} h ago` : h < 48 ? 'yesterday' : `${Math.floor(h / 24)} days ago`;
};

async function loadBackup(path = '/backup', opts) {
  clearTimeout(backupTimer);
  try {
    backup = await (await api(path, opts, 20000)).json();
  } catch (e) {
    toast(e instanceof ApiError ? e.message : 'Couldn’t reach your PC.');
  }
  renderBackup();
  if (backup?.running && !$('backup-sheet').hidden) backupTimer = setTimeout(loadBackup, 1500);
}

function renderBackup() {
  const b = state.online ? backup : null;
  $('open-backup').hidden = !b;
  $('open-backup').textContent = b?.folder ? 'Change' : 'Set up';
  $('backup-note').textContent = !b ? 'Connect to your PC to see this.'
    : !b.folder ? 'Off. Your library is only on this one PC.'
    : b.error ? `Problem: ${b.error}`
    : b.running ? 'Backing up now…'
    : b.last ? `Last backup ${ago(b.last.at)}` : 'Waiting for the first backup';
  if (!b) return;
  const [done, total] = b.progress || [];
  $('backup-status').classList.toggle('warn', !!b.error && !b.running);
  $('backup-status').textContent = !b.folder ? 'Choose where on your PC to keep a copy. It’s updated once a day while the PC is on.'
    : b.running ? (total ? `Backing up: ${done} of ${total} files…` : 'Backing up…')
    : b.error ? b.error
    : b.last ? `Last backup ${ago(b.last.at)}: ${b.last.songs} songs, ${b.last.playlists} playlists${b.last.with_songs ? '' : ' (lists only)'}.`
      + (b.same_disk ? ' This folder is on the same disk as your library, so it won’t help if that disk fails.' : '')
    : 'The first backup is about to start.';
  const custom = b.folder && !b.places.some((p) => p.path === b.folder) ? [{ name: 'Your folder', path: b.folder, kind: 'drive' }] : [];
  $('backup-places').innerHTML = [...custom, ...b.places].map((p) => {
    const on = p.path === b.folder;
    return `<button type="button" class="pick${on ? ' on' : ''}" data-place="${esc(p.path)}" data-kind="${p.kind}">
      <span>${esc(p.name)}<small>${esc(p.path)}</small></span><span class="check">${on ? ICONS.local : ''}</span></button>`;
  }).join('');
  $('backup-songs').checked = b.songs;
  $('backup-songs').disabled = !b.folder;
  $('backup-size').textContent = `${fmtBytes(b.songs_size)}. Without them, songs are downloaded again if you ever restore.`;
  $('backup-now').hidden = $('backup-off').hidden = !b.folder;
  $('backup-now').disabled = b.running;
}

const saveBackup = (folder, songs) => loadBackup('/backup', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folder, songs }),
});

$('open-backup').addEventListener('click', () => {
  closeSheets();
  openSheet($('backup-sheet'));
  loadBackup();
});
$('backup-places').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-place]');
  if (!btn || btn.dataset.place === backup.folder) return;
  // Free cloud plans are small, so start with just the lists there.
  saveBackup(btn.dataset.place, btn.dataset.kind !== 'cloud');
});
$('backup-custom').addEventListener('click', () => {
  const folder = prompt('Which folder on your PC? It has to exist already.', backup?.folder || 'E:\\Backups');
  if (folder?.trim()) saveBackup(folder.trim(), backup.folder ? backup.songs : true);
});
$('backup-songs').addEventListener('change', (e) => saveBackup(backup.folder, e.target.checked));
$('backup-now').addEventListener('click', () => loadBackup('/backup/run', { method: 'POST' }));
$('backup-off').addEventListener('click', () => {
  if (confirm('Stop backing up? The backups you already have stay where they are.')) saveBackup(null, backup.songs);
});

async function openSettings() {
  renderBackup();
  if (state.online) loadBackup();
  $('autosave').checked = state.autosave;
  $('ytdlp').textContent = state.ytdlp || '–';
  const fix = state.audiofix;
  const behind = [...state.local.keys()].filter(isStale).length;
  $('audiofix').textContent = (!fix ? '–' : fix.done >= fix.total ? 'All songs ✓' : `${fix.done} of ${fix.total} songs`)
    + (behind ? ` · ${behind} still updating on this phone` : '');
  $('appver').textContent = APP_VERSION + (state.webVersion && state.webVersion !== APP_VERSION ? ` (PC has ${state.webVersion})` : '');
  renderPushRow();
  $('jsruntime').textContent = !state.online ? '–' : state.jsRuntime ? `${state.jsRuntime} ✓` : 'Missing!';
  $('jsruntime-row').classList.toggle('warn', state.online && !state.jsRuntime);
  $('storage').textContent = '…';
  openSheet($('settings-sheet'));
  let used = 0;
  for (const t of state.local.values()) used += t.size || 0;
  $('storage').textContent = `${fmtBytes(used)} · ${state.local.size} songs`;
}

$('open-settings').addEventListener('click', openSettings);
$('autosave').addEventListener('change', (e) => {
  state.autosave = e.target.checked;
  prefs.set('autosave', state.autosave);
  if (state.autosave && state.online) saveMissing();
});
$('save-all').addEventListener('click', () => {
  closeSheets();
  if (!state.online) { toast('Your PC is offline.'); return; }
  saveMissing({ all: true });
});
$('open-log').addEventListener('click', () => {
  closeSheets();
  $('log-text').textContent = playLog.length ? playLog.slice().reverse().join('\n') : 'Nothing logged yet.';
  openSheet($('log-sheet'));
});
$('log-clear').addEventListener('click', () => {
  playLog.length = 0;
  prefs.set('playlog', playLog);
  $('log-text').textContent = 'Nothing logged yet.';
});
$('sheet-backdrop').addEventListener('click', closeSheets);
document.querySelectorAll('.sheet-cancel').forEach((b) => b.addEventListener('click', closeSheets));
$('status').addEventListener('click', () => {
  toast(state.online ? 'Connected to your PC.' : 'Can’t reach your PC. Check it’s on and Tailscale is connected.');
  sync();
});

/* ---------- notifications (evening Fresh mix prompt) ---------- */

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function currentPushSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

async function renderPushRow() {
  const time = state.fresh?.notify_at ? to12h(state.fresh.notify_at) : '5:30 PM';
  $('push-note').textContent = `A Fresh mix prompt around ${time} when your PC is on.`;
  const btn = $('push-toggle');
  if (!pushSupported()) {
    btn.hidden = true;
    $('push-note').textContent = 'Needs the Home Screen app on iOS 16.4 or newer.';
    return;
  }
  const sub = await currentPushSubscription().catch(() => null);
  btn.hidden = false;
  btn.textContent = sub ? 'Send test' : Notification.permission === 'denied' ? 'Blocked' : 'Turn on';
  btn.disabled = !sub && Notification.permission === 'denied';
  if (btn.disabled) $('push-note').textContent = (onDesktop ? 'Turned off in this browser’s settings for this site.' : 'Turned off for this app in iPhone Settings → Notifications.');
}

const to12h = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

function base64UrlToBytes(b64) {
  const s = atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

async function sendSubscription(sub) {
  await api('/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub.toJSON()) });
}

$('push-toggle').addEventListener('click', async () => {
  if (!state.online) { toast('Your PC needs to be on to set up notifications.'); return; }
  try {
    const existing = await currentPushSubscription();
    if (existing) {
      await sendSubscription(existing);
      const { sent } = await (await api('/push/test', { method: 'POST' })).json();
      toast(sent ? 'Test sent. It should arrive in a few seconds.' : 'Couldn’t send. Check the server log.');
      return;
    }
    if (await Notification.requestPermission() !== 'granted') { renderPushRow(); return; } // asked from the tap, as iOS requires
    const { key } = await (await api('/push/key')).json();
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(key) });
    await sendSubscription(sub);
    toast('Notifications are on.');
  } catch (e) {
    toast(`Couldn’t turn on notifications (${e.name || 'error'}).`);
  }
  renderPushRow();
});

// Links that open the app with an action, from a notification tap: /?fresh=start
function handleLaunchParams(params) {
  if (params.get('fresh') === 'start') startFresh();
  if (params.get('section') === 'podcasts') switchSection('podcasts');
}
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type === 'open-url') handleLaunchParams(new URL(e.data.url).searchParams);
});

// Fetch the PC's current files into this phone's copy, then reload. The old copy is only replaced once
// all the new files have arrived: without a complete copy the app couldn't open while the PC is off.
async function reloadApp() {
  recordProgress(state.current, audio, true);
  try {
    for (const key of await caches.keys()) {
      const cache = await caches.open(key);
      const files = await Promise.all((await cache.keys()).map(async (req) => {
        const res = await fetch(req.url, { cache: 'reload', signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`${req.url}: ${res.status}`);
        return [req, res];
      }));
      for (const [req, res] of files) await cache.put(req, res);
    }
  } catch {
    toast('Your PC isn’t answering yet. Try again in a minute.');
    return;
  }
  location.reload();
}

/* ---------- sync loop ---------- */

let syncing = false;
async function sync() {
  if (syncing) return;
  syncing = true;
  try {
    if (!(await checkHealth())) return;
    await flushPending();
    await refreshTracks();
    await refreshPlaylists();
    await pushProgress();
    await syncShuffle();
    await refreshFresh();
    await refreshShows();
    // Re-send this device's notification subscription in case the PC's copy was lost.
    if (!sync.pushSent) { const sub = await currentPushSubscription().catch(() => null); if (sub) await sendSubscription(sub); sync.pushSent = true; }
    await pollJobs();
    saveMissing();
  } catch {
    /* went offline mid-sync; next tick retries */
  } finally {
    syncing = false;
    renderJobs();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { logPlay('app hidden'); recordProgress(state.current, audio, true); return; }
  logPlay(`app opened (player ${audio.paused ? 'paused' : 'playing'})`);
  stopStrays();
  for (const ms of [300, 1000, 3000]) setTimeout(stopStrays, ms); // iOS may take a moment to start one
  if (resumeWhenVisible && state.current && audio.paused) {
    resumeWhenVisible = false;
    logPlay('resuming after background block');
    audio.play().catch(() => {});
  }
  sync();
});
window.addEventListener('online', sync);
setInterval(() => { if (!document.hidden) sync(); }, 30000);

/* ---------- boot ---------- */

async function boot() {
  $('prev').innerHTML = ICONS.prev;
  $('next').innerHTML = ICONS.next;
  $('mini-next').innerHTML = ICONS.next;
  $('shuffle').innerHTML = ICONS.shuffle;
  $('play-all').insertAdjacentHTML('afterbegin', ICONS.play);
  $('shuffle-all').insertAdjacentHTML('afterbegin', ICONS.shuffle);
  renderModes();
  renderPlayState();

  try { await loadLocal(); } catch { toast('Couldn’t open saved songs on this device.'); }
  renderSection();
  renderViews();
  renderTracks();
  renderJobs();

  // Links arriving from the iOS Shortcut: /?add=<url>
  const params = new URLSearchParams(location.search);
  const shared = params.get('add') || params.get('url') || params.get('text');
  if (shared) {
    history.replaceState(null, '', location.pathname);
    await sync();
    await addUrl(shared);
  } else if (params.has('fresh') || params.has('section')) { // opened by tapping a notification
    history.replaceState(null, '', location.pathname);
    await sync();
    handleLaunchParams(params);
  } else {
    sync();
  }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot();
