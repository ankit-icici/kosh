/* ═══════════════════════════════════════════════════════════════════════════
   Kosh — minimal personal expense tracker
   Backed by your own Google Sheet via an Apps Script web app.
   Plain JavaScript, no build step. See README.md for architecture.
   ═══════════════════════════════════════════════════════════════════════════ */
'use strict';

/* ─── tiny helpers ─────────────────────────────────────────────────────── */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const fmt = (n) => (n == null || n === '' || isNaN(n)) ? '—' : '₹' + inr.format(Math.round(n));
const fmtS = (n) => (n == null || isNaN(n)) ? '—' : inr.format(Math.round(n));

function timeAgo(iso) {
  const d = new Date(iso), s = (Date.now() - d) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  if (s < 86400 * 7) return Math.round(s / 86400) + 'd ago';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

/* FY months run April(0) … March(11) */
const fyMonthIdx = (d = new Date()) => (d.getMonth() + 9) % 12;
const fyLabelNow = (d = new Date()) => 'FY' + String((d.getFullYear() + (d.getMonth() >= 3 ? 1 : 0)) % 100);

/* ─── state ────────────────────────────────────────────────────────────── */
const store = {
  get(k, fb = null) { try { const v = localStorage.getItem('kh.' + k); return v ? JSON.parse(v) : fb; } catch { return fb; } },
  set(k, v) { if (S.signedOut) return; try { localStorage.setItem('kh.' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('kh.' + k); } catch {} },
};

const S = {
  cfg: store.get('cfg', { url: '', token: '', fyId: '', fyTab: null, fyLabel: '', theme: 'auto' }),
  model: null,          // current FY model from the sheet
  fys: store.get('fys', []),
  logs: store.get('logs', []),
  /* Never kept in memory: two Kosh windows can be open at once, and a window's own
     copy would send, or save over, what the other one has already dealt with. */
  get outbox() { return store.get('outbox', []); },
  loading: false,
  inflight: 0,          // requests on the wire; an update never reloads under one
  scriptVersion: null,
  signedOut: false,     // set by signOut(): from then on nothing more is saved
};

function saveCfg() { store.set('cfg', S.cfg); }

/* The Apps Script web app this app talks to. Built in, so a phone never has to
   be "set up": the 4-digit PIN (checked by the script, see checkAccess in
   Code.gs) is the only thing asked for. The URL is not a secret — the PIN is,
   and the script caps wrong guesses. */
const SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbyM9PqCP9efpXJwdsqqlOTroxz2BdhgOBIpuHsx0m1XhSQfn7BSOI1zpozT-5vDHxEQqA/exec';
S.cfg.url = SCRIPT_URL;
delete S.cfg.token;        // older builds stored the long token; the PIN replaces it
saveCfg();

/* ─── theme ────────────────────────────────────────────────────────────── */
function applyTheme() {
  const sys = matchMedia('(prefers-color-scheme: dark)').matches;
  const dark = S.cfg.theme === 'dark' || (S.cfg.theme === 'auto' && sys);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const mc = $('meta[name=theme-color]:not([media])') || (() => {
    const m = document.createElement('meta'); m.name = 'theme-color'; document.head.appendChild(m); return m;
  })();
  mc.content = dark ? '#0E0E12' : '#F6F5F2';
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

/* ─── API client ───────────────────────────────────────────────────────── */
/* Apps Script answers a POST with a 302 to googleusercontent, and the browser
   re-issues that hop as a GET. Occasionally the GET lands back on doGet, so we
   get the ping payload instead of our answer — even though the write itself
   already ran. Reads are simply retried; writes must NOT be (they would apply
   twice), so they raise a `lost` error and the caller re-reads the sheet. */
const READ_ACTIONS = new Set(['ping', 'fys', 'get', 'log']);

const lostError = () => {
  const err = new Error('Google dropped the reply — re-reading the sheet');
  err.lost = true;
  return err;
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(action, params = {}, { timeout = 30000 } = {}) {
  const isRead = READ_ACTIONS.has(action);
  const attempts = isRead ? 3 : 1;
  S.inflight++;
  try { return await send(action, params, timeout, isRead, attempts); }
  finally { S.inflight--; }
}
async function send(action, params, timeout, isRead, attempts) {
  for (let i = 0; i < attempts; i++) {
    // checked before every try: a retry after locking would go out with no PIN and count as a wrong one
    if (!S.pin && action !== 'setPin') throw new Error('Locked');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    let j;
    try {
      const res = await fetch(S.cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },  // simple request → no CORS preflight
        body: JSON.stringify({ pin: S.pin, action, ...params }),
        signal: ctrl.signal,
        redirect: 'follow',
      });
      j = await res.json();
    } catch (e) {
      // No usable reply. A write may still have run — the script can sit on its
      // lock for 20 s, and a cold start adds more, so our timeout can fire after
      // the cell is already written. That is a lost reply, not "offline".
      if (!isRead) throw lostError();
      if (e.name !== 'AbortError' && i < attempts - 1) { await pause(700); continue; }
      throw e;
    } finally { clearTimeout(t); }
    if (!j.ok) {
      const err = new Error(j.error || 'Request failed');
      if (j.code) {           // the PIN was refused: back to the lock screen
        Object.assign(err, { code: j.code, left: j.left, until: j.until });
        if (S.pin && !PIN.busy) lockApp(pinMessage(err));
      }
      throw err;
    }
    if (action !== 'ping' && j.data && j.data.pong) {           // reply went missing
      if (i < attempts - 1) { await pause(700); continue; }
      break;
    }
    return j.data;
  }
  throw lostError();
}

/* offline outbox. It holds only writes that never left the phone, so sending
   one later can't double-count. Anything that was sent but not confirmed is
   surfaced to the owner instead of being re-sent. */
const isOffline = () => navigator.onLine === false;
/* Every change starts from what is saved now. True only if it really was saved: the
   phone's storage is shared with other apps and can be full. */
function editOutbox(change) {
  const next = change(S.outbox);
  store.set('outbox', next);
  return JSON.stringify(S.outbox) === JSON.stringify(next);
}
// the id is text: as one number, two items made in the same millisecond could get the same id
const newItem = (item) => ({ id: `${Date.now()}-${Math.random()}`, at: new Date().toISOString(), ...item });
const addItems = (items) => editOutbox((list) => [...list, ...items]);
const patchItem = (id, patch) => editOutbox((list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));
const dropItems = (ids) => editOutbox((list) => list.filter((i) => !ids.includes(i.id)));

/* Which outbox entries have gone out, kept a second time where it is on the disk at once
   (IndexedDB). The browser writes localStorage to the disk only some time later, so if the whole
   browser crashes, an outbox from before a sync can come back, looking unsent. It was sent
   again: counted twice. 'sent' = on its way or never confirmed, 'in' = confirmed.
   Only ids and times, so signing out leaves it: that outbox could come back too. */
const SENT_LOG_MS = 24 * 3600 * 1000;
let sentDb;
const openSentDb = () => (sentDb ||= new Promise((ok, no) => {
  const r = indexedDB.open('kh.sent', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('ids');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
}));
/* If this storage fails or hangs, entries are still sent, as they were before it existed. */
async function sentLog(act) {
  const work = openSentDb().then((db) => new Promise((ok, no) => {
    const tx = db.transaction('ids', 'readwrite', { durability: 'strict' });
    act(tx.objectStore('ids'));
    tx.oncomplete = ok;
    tx.onabort = tx.onerror = () => no(tx.error);
  }));
  try { await Promise.race([work, pause(3000)]); } catch { sentDb = null; }   // opened afresh next time
}
const logSent = (id, state) => sentLog((ids) => { ids.put({ state, at: Date.now() }, id); });
const unlogSent = (id) => sentLog((ids) => { ids.delete(id); });
/* Before a flush: an entry that came back from before a crash is not sent again. Confirmed ones
   go; the rest are marked `sent`, so tellUnsure() names them. Also forgets old log lines. */
async function checkSentLog() {
  const log = new Map();
  await sentLog((ids) => {
    ids.openCursor().onsuccess = ({ target: { result: c } }) => {
      if (!c) return;
      log.set(c.key, c.value.state);
      if (Date.now() - c.value.at > SENT_LOG_MS && !S.outbox.some((i) => i.id === c.key)) c.delete();
      c.continue();
    };
  });
  if (!S.outbox.some((i) => log.get(i.id) === 'in' || (log.has(i.id) && !i.sent))) return;
  editOutbox((list) => list.filter((i) => log.get(i.id) !== 'in')
    .map((i) => (log.has(i.id) ? { ...i, sent: true, at: undefined } : i)));
}

/* Notes about online writes. Each is saved just before its write goes out and removed on a
   clean answer, so if Kosh is closed in between, the next open can name it. A note holds only
   what to say: nothing in it could ever be sent. Each has its own key, not a place in the
   outbox: two windows changing one list at the same moment could undo each other's change,
   and bring back an entry that was already sent.
   While its write is on its way, a note's browser lock is held. The browser frees it if the
   window closes, so a note without its lock is one nobody is waiting for any more. */
const saving = new Map();          // this window's writes on their way: note id → its lock's release
const NOTE = 'note.';
const setNote = (id, label, why = '') => store.set(NOTE + id, { label, why });
const notes = () => {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith('kh.' + NOTE)).sort()
      .map((k) => ({ id: k.slice(3 + NOTE.length), ...store.get(k.slice(3)) }));
  } catch { return []; }
};
const hold = (name) => new Promise((got) => {
  if (!navigator.locks) return got(() => {});
  navigator.locks.request(name, () => new Promise((free) => got(free))).catch(() => got(() => {}));
});
/* If the phone's storage is full there is no note, but the write still goes out.
   Counted as in flight from here on, so an update can't reload Kosh before the write leaves. */
async function startNote(label, why) {
  const { id } = newItem();
  S.inflight++;
  saving.set(id, await hold('kh.' + NOTE + id));   // the lock first: a note without one looks abandoned
  setNote(id, label, why);
  return id;
}
/* The answer is in, or won't come. `keep` leaves the note for tellUnsure(). */
function endNote(id, keep = false) {
  if (!keep) store.del(NOTE + id);
  if (!saving.has(id)) return;
  saving.get(id)();
  saving.delete(id);
  S.inflight--;
}
/* Notes whose write is still on its way, from this window or another. */
async function onTheWay() {
  const ids = new Set(saving.keys());
  try { for (const l of (await navigator.locks.query()).held) ids.add(l.name.replace('kh.' + NOTE, '')); } catch {}
  return ids;
}
const entries = (n) => `${n} entr${n > 1 ? 'ies' : 'y'}`;
/* `sent` marks an entry that has gone out without a clean answer. It stays in the
   outbox, never to be sent again, until the owner has been told to check it. */
const waiting = () => S.outbox.filter((i) => !i.sent);
/* While PIN.busy, S.pin is one nobody has checked yet (or one being replaced):
   anything sent under it could be refused and use up a wrong try. */
const canSend = () => !!S.pin && !PIN.busy && !isOffline();
/* A warning counts as given only if it can be read: unlocked, with the screen on. */
const canWarn = () => !!S.pin && !PIN.busy && document.visibilityState === 'visible';

/* Only one Kosh window at a time may send the outbox, or call a `sent` entry
   unconfirmed (it may just be on its way from the other window). The browser frees the
   lock when a window closes. `fn` is told whether it had to wait for another window. */
async function alone(fn, wait = true) {
  if (!navigator.locks) return fn(false);          // very old browser: as if there were one window
  let got = false;
  const res = await navigator.locks.request('kh.outbox', { ifAvailable: true },
    (lock) => { if (lock) { got = true; return fn(false); } });
  if (got || !wait) return got ? res : false;
  // another window is sending: queue behind it, but not for ever, it may be stuck
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  try {
    return await navigator.locks.request('kh.outbox', { signal: ctrl.signal },
      () => { got = true; clearTimeout(t); return fn(true); });
  } catch (e) { if (got) throw e; return 'busy'; }
}

let flushing = null;
/* Resolves true only when every entry is confirmed in the sheet; 'busy' or 'unread'
   when this window sent nothing (another one is sending, or the sheet doesn't answer). */
function flushOutbox() {
  if (flushing) return flushing;
  if (!S.outbox.length || !canSend()) return Promise.resolve(!S.outbox.length);
  return (flushing = alone(sendOutbox).finally(() => { flushing = null; }));
}
const stillWaiting = () => (waiting().length ? `. ${entries(waiting().length)} still waiting` : '');
const unsureItems = () => [...S.outbox.filter((i) => i.sent), ...notes()];
/* Names the entries to check, then forgets them. Only when the warning can be read:
   until then they stay marked, and the next chance warns; so does one that comes while
   another is on screen (toast() asks again), unless `now`. Call it through alone(). */
async function tellUnsure(lead = '', now = false) {
  const able = () => canWarn() && (!keeping || now);
  const before = unsureItems().map((i) => i.id);
  if (!before.length || !able()) return false;
  const busy = await onTheWay();
  if (before.every((id) => busy.has(id))) return false;
  // another window removes its note, then frees the lock: here the first can arrive a moment after the second
  await pause(300);
  const unsure = unsureItems().filter((i) => before.includes(i.id) && !busy.has(i.id));
  if (!unsure.length || !able()) return false;
  const ids = unsure.map((i) => i.id);
  if (S.outbox.some((i) => ids.includes(i.id))) dropItems(ids);
  ids.forEach((id) => store.del(NOTE + id));
  toast(lead + 'Couldn’t confirm: ' + unsure.map((i) => i.label + (i.why ? ` (${i.why})` : '')).join(', ') +
    ' — check the sheet before re-entering' + stillWaiting(), true, true);
  return true;
}
/* The same outside a flush (during one, a marked entry may just be on its way).
   Needs no signal: an entry that may be in the sheet must not look unsent. */
const warnUnsure = async (now) => !flushing && unsureItems().length > 0 && alone(() => tellUnsure('', now), false);
async function sendOutbox(waited) {
  // after waiting for another window, the sheet has to answer again before anything goes out
  if (waited && S.outbox.length && !(await refresh(true))) return 'unread';
  await checkSentLog();
  let synced = 0, item;
  // checked before every entry: once Kosh locks or goes offline, the rest stay in the outbox
  while ((item = waiting()[0]) && canSend()) {
    const { id } = item;
    S.inflight++;                       // an update must not reload Kosh between the log and the send
    try {
      // saved first, in both places: if Kosh is closed or crashes now, it isn't sent twice
      await logSent(id, 'sent');
      // Kosh may have locked meanwhile, or another window signed out. Not saved, not sent
      // (dropping `at` makes the text shorter, so this works even when the storage is full)
      if (!canSend() || !waiting().some((i) => i.id === id) || !patchItem(id, { sent: true, at: undefined })) {
        await unlogSent(id); break;
      }
      await api(item.action, item.params); synced++; dropItems([id]); logSent(id, 'in');
    } catch (e) {
      // refused for the PIN, which the script checks before touching the sheet: certainly not written
      if (e.code) { patchItem(id, { sent: undefined }); await unlogSent(id); break; }
      // sent, but no clean success: it may have applied, so it is never re-sent
      if (!e.lost) patchItem(id, { why: e.message });
      // no usable reply: make sure the sheet still answers before risking the next one
      else if (!(canSend() && await refresh(true))) break;
    } finally { S.inflight--; }
  }
  const ok = synced ? `Synced ${entries(synced)}` : '';
  const warned = await tellUnsure(ok && ok + '. ');
  if (!warned && ok) toast(ok + (stillWaiting() || ' ✓'));
  if (canSend()) refresh(true);
  renderIfCurrent();
  return !warned && !S.outbox.length;
}
/* Send what is waiting, but only once the sheet has answered: a phone can say it is
   online with no working signal, and an entry sent into that can't be sent again. */
async function catchUp(asked = false, silent = true) {
  const res = flushing ? await flushing : await refresh(silent) ? await flushOutbox() : 'unread';
  const warned = await warnUnsure();
  if (typeof res === 'boolean') return res && !warned;
  if (!warned && asked && S.pin) toast(res === 'busy'
    ? 'Another open Kosh window is still sending. Nothing was sent from this one.'
    : 'Can’t read your sheet right now. Nothing was sent.', true);
  return false;
}
// this window's own writes need nothing here: they deal with their answer themselves
const resume = () => {
  if ((S.outbox.length || notes().some((n) => !saving.has(n.id))) && S.pin && !PIN.busy) catchUp();
};
// another window sent or added entries: Home's "waiting to sync" card must not go on showing the old number
addEventListener('storage', (e) => {
  const count = (v) => JSON.parse(v || '[]').filter((i) => !i.sent).length;
  if (e.key === 'kh.outbox' && count(e.oldValue) !== count(e.newValue) && S.pin && /^(#\/?)?$/.test(location.hash)) renderIfCurrent();
});
addEventListener('online', resume);

/* ─── data loading ─────────────────────────────────────────────────────── */
const fyKey = () => S.cfg.fyId + (S.cfg.fyTab ? '#' + S.cfg.fyTab : '');
function cachedModel() { return store.get('model.' + fyKey()); }

async function refresh(silent = false) {
  if (!S.pin || pinUnchecked() || !S.cfg.fyId) return false;
  if (!silent) { S.loading = true; renderIfCurrent(); }
  let ok = false;
  try {
    const [model, log] = await Promise.all([
      api('get', { fyId: S.cfg.fyId, tab: S.cfg.fyTab }),
      api('log', { fyId: S.cfg.fyId, tab: S.cfg.fyTab, limit: 12 }).catch(() => ({ entries: S.logs })),
    ]);
    S.model = model; S.logs = log.entries || [];
    store.set('model.' + fyKey(), model);
    store.set('logs', S.logs);
    ok = true;
  } catch (e) {
    if (!silent) toast(e.name === 'AbortError' ? 'Timed out — check connection' : e.message, true);
  }
  S.loading = false;
  renderIfCurrent();
  return ok;
}

async function loadFYs() {
  try {
    const d = await api('fys');
    S.fys = d.fys || []; store.set('fys', S.fys);
    if (!S.cfg.fyId && S.fys.length) {
      const now = fyLabelNow();
      const pick = S.fys.find((f) => f.label === now) || S.fys[0];
      S.cfg.fyId = pick.id; S.cfg.fyTab = pick.tab || null; S.cfg.fyLabel = pick.label; saveCfg();
    }
  } catch (e) { /* non-fatal */ }
}

/* model-derived getters (all tolerate a missing model) */
const M = {
  months: () => S.model?.months?.length ? S.model.months : ['April','May','June','July','Aug','Sep','Oct','Nov','Dec','Jan','Feb','Mar'],
  varRows: () => S.model?.variable?.rows || [],
  largeRows: () => S.model?.large?.rows || [],
  /* Month totals and savings are worked out from the category cells, using
     the sheet's own definitions — "Total known expenses" = SUM of the month's
     column, "Savings" = monthly plan ($C$30) − that total — so a month is
     right the moment it's entered, even before the sheet has formulas for it.
     The owner adds those formulas month by month; see M.sheetBehind().
     A month counts once any category has a NON-ZERO amount: a month of blanks
     and zeros has no spending yet, and plan − 0 isn't a saving. */
  monthEntered: (i) => M.varRows().some((r) => !!r.cells[i]),
  monthSpend: (i) => M.varRows().reduce((a, r) => a + (r.cells[i] || 0), 0),
  budget: () => M.varRows().reduce((a, r) => a + (r.monthly || 0), 0),
  monthSaved: (i) => (M.monthEntered(i) ? M.budget() - M.monthSpend(i) : null),
  enteredMonths: () => M.months().map((_, i) => i).filter(M.monthEntered),
  /* where the sheet's own month formulas disagree with the entries:
     missing — entered, but the sheet isn't totalling it yet
     extra   — no entries, yet the sheet counts a saving for it (plan − 0)
     differ  — entered, but the sheet's total/saving doesn't match the cells */
  sheetBehind: () => {
    const v = S.model?.variable; if (!v) return { missing: [], extra: [], differ: [] };
    const missing = [], extra = [], differ = [];
    M.months().forEach((_, i) => {
      const t = v.totalCells?.[i], sv = v.savingsCells?.[i];
      if (!M.monthEntered(i)) { if (sv) extra.push(i); return; }
      if (t == null || (v.savingsCells && sv == null)) missing.push(i);
      else if (Math.abs(t - M.monthSpend(i)) > 0.5 || (sv != null && Math.abs(sv - M.monthSaved(i)) > 0.5)) differ.push(i);
    });
    return { missing, extra, differ };
  },
  summaryVal: (label) => S.model?.summary?.find((s) => s.label.toLowerCase() === label.toLowerCase())?.value,

  /* Column B of a category row is what you PLANNED for the year;
     columns D..O are what actually went out. Keep the two apart. */
  varPlanned: () => M.varRows().reduce((a, r) => a + (r.total || 0), 0),
  varSpent: () => M.enteredMonths().reduce((a, i) => a + M.monthSpend(i), 0),
  varSaved: () => M.enteredMonths().reduce((a, i) => a + M.monthSaved(i), 0),
  largePlanned: () => S.model?.large?.totalYear ?? M.largeRows().reduce((a, r) => a + (r.total || 0), 0),
  largeSpent: () => M.largeRows().reduce((a, r) => a + r.cells.reduce((b, c) => b + (c.v || 0), 0), 0),
  rowSpent: (r) => r.cells.reduce((a, c) => a + (c.v || 0), 0),
};

const BUILD = '2026-12-28.2';

/* ─── UI primitives: toast + bottom sheet ──────────────────────────────── */
/* `keep` is for the "Couldn't confirm" warnings, which are shown only once: they stay up
   for their full time. Then comes the next saved warning (it stays saved
   until it is really shown), then the latest ordinary message, if it still matters. */
let toastT, keeping = false, toastNext = null;
function toast(msg, err = false, keep = false) {
  if (keeping) {
    // "Saving…" and the like are out of date by the time their turn comes
    if (keep || !(toastNext?.[2] || msg.endsWith('…'))) toastNext = [msg, err, keep];
    return;
  }
  if (!keep) toastNext = null;
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  el.className = err ? 'err show' : 'show';
  keeping = keep;
  clearTimeout(toastT);
  const mine = toastT = setTimeout(async () => {
    keeping = false;
    if (keep && await warnUnsure()) return;
    if (mine !== toastT) return;               // something newer is up already
    if (toastNext) { const next = toastNext; toastNext = null; return toast(...next); }
    el.className = ''; toastT = setTimeout(() => (el.hidden = true), 350);
  }, err ? 3800 : 2000);
}

let sheetOpen = false, sheetCloseT, backPending = false;
function openSheet(html, onOpen) {
  const bd = $('#sheet-backdrop'), sh = $('#sheet');
  clearTimeout(sheetCloseT);            // a sheet closed a moment ago must not wipe this one
  sheetOpen = true;
  sh.innerHTML = '<div class="grab"></div>' + html;
  bd.hidden = sh.hidden = false;
  requestAnimationFrame(() => { bd.classList.add('show'); sh.classList.add('show'); });
  bd.onclick = () => closeSheet();
  if (!backPending) history.pushState({ sheet: true }, '');   // else popstate pushes it
  onOpen?.(sh);
}
function closeSheet(viaPop = false) {
  const bd = $('#sheet-backdrop'), sh = $('#sheet');
  if (!sheetOpen) return;               // already closing: a second timer would wipe the next sheet
  sheetOpen = false;
  bd.classList.remove('show'); sh.classList.remove('show');
  sheetCloseT = setTimeout(() => { bd.hidden = sh.hidden = true; sh.innerHTML = ''; }, 320);
  if (viaPop !== true && history.state?.sheet) { backPending = true; history.back(); }
}
/* closeSheet's history.back() is async. If the next sheet opens before it
   lands, that sheet's entry is pushed here, after the back, not before it. */
addEventListener('popstate', () => {
  if (backPending) {
    backPending = false;
    if (sheetOpen) history.pushState({ sheet: true }, '');
  } else closeSheet(true);
  route();
});

/* ─── router ───────────────────────────────────────────────────────────── */
const routes = {};
function route() {
  const hash = location.hash || '#/';
  const [path, arg] = hash.replace(/^#\//, '').split('/');
  const name = !S.pin || pinUnchecked() ? 'lock' : (path || 'home');
  const view = routes[name] || routes.home;
  if (name !== 'lock' && name !== 'changepin' && PIN.mode.startsWith('change') && !PIN.busy) PIN.mode = 'enter';
  document.body.classList.toggle('locked', name === 'lock' || name === 'changepin');
  const tab = { home: 'home', months: 'months', large: 'large', year: 'year' }[name];
  $('#tabbar').hidden = name === 'lock' || name === 'changepin';
  $$('#tabbar a').forEach((a) => a.classList.toggle('on', a.dataset.tab === tab));
  const el = $('#view');
  el.innerHTML = view(arg);
  el.classList.remove('fade'); void el.offsetWidth; el.classList.add('fade');
  bindView(name, arg);
  scrollTo(0, 0);
}
function renderIfCurrent() { route(); }
addEventListener('hashchange', route);

const backBtn = `<button class="back" onclick="history.back()">‹</button>`;

/* ─── shared view fragments ────────────────────────────────────────────── */
function fyPill() { return `<button class="pill acc" data-act="fy">${esc(S.cfg.fyLabel || 'FY')}</button>`; }
function themeBtn() {
  const ic = { auto: '◐', light: '☀', dark: '☾' }[S.cfg.theme] || '◐';
  return `<button class="iconbtn" data-act="theme" title="Theme">${ic}</button>`;
}
function loadingCard() { return `<div class="spin"></div>`; }
const spentMonths = () => M.enteredMonths().length;
function manageBtn(section, label = 'Manage categories') {
  return `<a class="btn ghost sm" href="#/manage/${section}">⚙&nbsp; ${label}</a>`;
}

/* ─── PIN lock ─────────────────────────────────────────────────────────── */
/* The app opens locked, and locks again after a minute in the background.
   The PIN lives only in memory (and, for a minute, in sessionStorage so an
   update reload doesn't ask again). The script checks it on every request; a
   salted hash of the last PIN that worked lets the app open offline. */
const RELOCK_MS = 60 * 1000;
const PIN = { mode: 'enter', first: '', digits: '', busy: false, msg: '', err: false };
/* S.pin holds what was just typed while the script checks it. Until then it must
   not open a screen, be remembered, or be used to read the sheet. */
const pinUnchecked = () => PIN.busy && PIN.mode === 'enter';

function pinMessage(e) {
  if (e.code === 'WRONG') return `Wrong PIN · ${e.left} ${e.left === 1 ? 'try' : 'tries'} left before a 15-minute wait`;
  if (e.code === 'WAIT') return 'Too many wrong tries. Try again after ' +
    new Date(e.until).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  if (e.code === 'LOCKED') return 'Locked for safety after 10 wrong tries. Ask Claude to unlock it.';
  if (e.code === 'NO_PIN') return '';
  return e.message;
}
function lockApp(msg = '') {
  S.pin = null;
  try { sessionStorage.removeItem('kh.pin'); } catch {}
  if (sheetOpen) closeSheet();
  Object.assign(PIN, { mode: 'enter', first: '', digits: '', busy: false, msg, err: !!msg });
  location.hash = '#/';
  route();
}
/* Sign out of this device. Every app at ankit-icici.github.io shares one storage,
   so remove only Kosh's own keys (all start with "kh.") — never clear() it. */
function signOut() {
  // The page lives on until the reload lands (seconds on a weak signal). Until then,
  // keepPin() or a late reply must not save the PIN or the figures again.
  S.signedOut = true;
  S.pin = null;
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      const box = window[name];
      Object.keys(box).filter((k) => k.startsWith('kh.')).forEach((k) => box.removeItem(k));
    } catch {}
  }
  location.hash = '#/';
  location.reload();
}
function keepPin() {              // remembered for RELOCK_MS only (update reloads)
  try { if (S.pin && !pinUnchecked() && !S.signedOut) sessionStorage.setItem('kh.pin', JSON.stringify({ pin: S.pin, at: Date.now() })); } catch {}
}
function restorePin() {
  try {
    const v = JSON.parse(sessionStorage.getItem('kh.pin') || 'null');
    if (v && Date.now() - v.at < RELOCK_MS) S.pin = v.pin;
  } catch {}
}
async function pinVerifier(pin, salt) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin));
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}
async function rememberPin(pin) {
  try {
    const salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
    store.set('pinv', { salt, hash: await pinVerifier(pin, salt) });
  } catch {}
}
async function pinMatchesLocal(pin) {
  const v = store.get('pinv');
  try { return !!v && (await pinVerifier(pin, v.salt)) === v.hash; } catch { return false; }
}

const pinTitle = () => ({
  enter: 'Enter your PIN',
  create: 'Choose a 4-digit PIN',
  confirm: 'Enter it once more',
  change: 'Choose a new PIN',
  'change-confirm': 'Enter the new PIN again',
}[PIN.mode]);

function pinPad(withBack) {
  const keys = ['1','2','3','4','5','6','7','8','9','','0','del'];
  return `
  <div class="lock">
  ${withBack ? `<div class="hdr">${backBtn}<h1>Change PIN</h1></div>` : `
  <img src="icons/icon-192.png" class="onboard-logo lock-logo" alt="">
  <h1 class="center lock-name">Kosh</h1>`}
  <p class="center lock-title">${esc(pinTitle())}</p>
  <div class="pin-dots ${PIN.busy ? 'busy' : ''}" aria-label="${PIN.digits.length} of 4 digits entered">
    ${[0,1,2,3].map((i) => `<i class="${i < PIN.digits.length ? 'on' : ''}"></i>`).join('')}</div>
  <p class="center small lock-msg ${PIN.err ? 'bad' : 'mut'}" role="status">${esc(PIN.msg) || '&nbsp;'}</p>
  <div class="keypad">
    ${keys.map((k) => k === '' ? '<span></span>'
      : k === 'del' ? `<button class="key fn" data-key="del" aria-label="Delete">⌫</button>`
      : `<button class="key" data-key="${k}">${k}</button>`).join('')}
  </div>
  <p class="center small mut lock-foot">${PIN.mode === 'create' ? 'You’ll enter this PIN each time you open Kosh.' : '&nbsp;'}</p>
  </div>`;
}
routes.lock = () => pinPad(false);
routes.changepin = () => {
  if (!['change', 'change-confirm'].includes(PIN.mode))
    Object.assign(PIN, { mode: 'change', first: '', digits: '', msg: '', err: false });
  return pinPad(true);
};

function renderPin() {
  if (!$('.keypad')) return;
  $('#view').innerHTML = pinPad(S.pin && location.hash === '#/changepin');
}
function pinKey(k) {
  if (PIN.busy) return;
  if (k === 'del') PIN.digits = PIN.digits.slice(0, -1);
  else if (/^\d$/.test(k) && PIN.digits.length < 4) PIN.digits += k;
  else return;
  if (PIN.digits.length === 1) { PIN.msg = ''; PIN.err = false; }
  renderPin();
  if (PIN.digits.length === 4) setTimeout(pinComplete, 120);   // let the 4th dot show
}
function pinFail(msg) {
  Object.assign(PIN, { digits: '', busy: false, msg, err: true });
  renderPin();
  $('.pin-dots')?.classList.add('shake');
  navigator.vibrate?.(120);
}
async function pinComplete() {
  const pin = PIN.digits;
  if (PIN.mode === 'create' || PIN.mode === 'change') {
    Object.assign(PIN, { first: pin, digits: '', mode: PIN.mode === 'create' ? 'confirm' : 'change-confirm', msg: '', err: false });
    return renderPin();
  }
  if (PIN.mode === 'confirm' || PIN.mode === 'change-confirm') {
    const changing = PIN.mode === 'change-confirm';
    if (pin !== PIN.first) {
      PIN.mode = changing ? 'change' : 'create';
      return pinFail('Those didn’t match — choose it again');
    }
    PIN.busy = true; renderPin();
    try {
      await api('setPin', { newPin: pin });
      await rememberPin(pin);
      if (changing) { S.pin = pin; keepPin(); Object.assign(PIN, { mode: 'enter', first: '', digits: '', busy: false }); toast('PIN changed ✓'); location.hash = '#/settings'; catchUp(); return; }
      return unlocked(pin, 'PIN set ✓');
    } catch (e) {
      PIN.mode = changing ? 'change' : 'create';
      return pinFail(e.code ? pinMessage(e) : 'Couldn’t save the PIN: ' + e.message);
    }
  }
  // enter
  PIN.busy = true; renderPin();
  // Offline: open straight away with the PIN that last worked on this phone.
  if (isOffline() && store.get('pinv')) {
    if (await pinMatchesLocal(pin)) return unlocked(pin, 'Offline — showing saved figures');
    return pinFail('Wrong PIN');
  }
  S.pin = pin;
  try {
    const d = await api('ping', {}, { timeout: 8000 });   // weak signal: fall back to this phone after 8 s
    S.scriptVersion = d.version;
    await rememberPin(pin);
    return unlocked(pin);
  } catch (e) {
    S.pin = null;
    if (e.code === 'NO_PIN') {
      Object.assign(PIN, { mode: 'create', digits: '', busy: false, msg: '', err: false });
      return renderPin();
    }
    if (e.code) return pinFail(pinMessage(e));
    // no reply from Google: open with the PIN that last worked on this phone
    if (await pinMatchesLocal(pin)) return unlocked(pin, 'Offline — showing saved figures');
    return pinFail(store.get('pinv') ? 'Wrong PIN' : 'No connection — connect once to unlock');
  }
}
function unlocked(pin, msg) {
  S.pin = pin; keepPin();
  Object.assign(PIN, { mode: 'enter', first: '', digits: '', busy: false, msg: '', err: false });
  if (msg) toast(msg);
  location.hash = '#/';
  route();
  startData();
}
/* Load the sheet once the PIN is in. */
let dataStarted = false;
function startData() {
  if (dataStarted) return catchUp();
  dataStarted = true;
  S.model = cachedModel();
  route();
  (S.fys.length && S.cfg.fyId ? Promise.resolve() : loadFYs())
    .then(() => catchUp(false, !!S.model));
  if (!S.scriptVersion) api('ping').then((d) => { S.scriptVersion = d.version; }).catch(() => {});
}

function bindPin() {
  $('#view').onclick = (e) => {
    const k = e.target.closest('[data-key]');
    if (k) pinKey(k.dataset.key);
  };
}
addEventListener('keydown', (e) => {
  const name = $('.keypad') ? 'pin' : '';
  if (!name || sheetOpen) return;
  if (/^\d$/.test(e.key)) pinKey(e.key);
  else if (e.key === 'Backspace') pinKey('del');
});
/* lock again after a minute away */
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); keepPin(); }
  else if (S.pin && hiddenAt && Date.now() - hiddenAt > RELOCK_MS) lockApp();
  else resume();
});
setInterval(() => { if (document.visibilityState === 'visible') keepPin(); }, 15000);

/* ─── view: home — the four year-end figures, nothing else ─────────────── */
routes.home = () => {
  const m = S.model;
  const sv = (l) => M.summaryVal(l);

  return `
  <div class="hdr">
    <h1>Kosh</h1>
    ${fyPill()} ${themeBtn()}
    <a class="iconbtn" href="#/settings" title="Settings">⚙</a>
  </div>

  ${waiting().length ? `<div class="card tight" style="border-color:var(--amber)"><div class="row">
      <div class="dot" style="background:var(--amber-soft);color:var(--amber)">↻</div>
      <div class="grow"><div class="t">${entries(waiting().length)} waiting to sync</div>
      <div class="s">Will send automatically when online</div></div>
      <button class="pill" data-act="sync">Retry</button></div></div>` : ''}

  ${!m ? loadingCard() : `
  <div class="stats">
    <div class="stat"><div class="l">Total income</div>
      <div class="v num">${fmt(sv('Total income'))}</div>
      <div class="c">funds + savings</div></div>
    <div class="stat"><div class="l">Total expenses</div>
      <div class="v num">${fmt(sv('Total expenses'))}</div>
      <div class="c">planned for the year</div></div>
    <div class="stat"><div class="l">Savings from monthly expenses</div>
      <div class="v num ${sv('Savings from monthly expenses') < 0 ? 'bad' : 'good'}">${fmt(sv('Savings from monthly expenses'))}</div>
      <div class="c">under budget so far</div></div>
    <div class="stat"><div class="l">Remaining</div>
      <div class="v num ${sv('Remaining') < 0 ? 'bad' : ''}">${fmt(sv('Remaining'))}</div>
      <div class="c">after the full-year plan</div></div>
  </div>
  ${behindNote('home')}
  <p class="center small mut" style="margin-top:16px">
    ${esc(S.cfg.fyLabel)} · ${S.loading ? 'refreshing…' : 'straight from your sheet'}</p>`}`;
};

/* The sheet totals months with formulas the owner extends by hand. When an
   entered month has none yet, the app's own figures (Monthly) are already
   right, but anything read from the sheet (Home) leaves that month out. */
function behindNote(where) {
  const { missing, extra, differ } = M.sheetBehind();
  const names = (ix) => ix.map((i) => M.months()[i]).join(', ');
  if (extra.length) {
    const amt = extra.reduce((a, i) => a + (S.model.variable.savingsCells[i] || 0), 0);
    return `<div class="card tight" style="border-color:var(--amber)"><div class="row">
      <div class="grow"><div class="t">Your sheet counts ${fmt(amt)} of savings for ${esc(names(extra))}</div>
      <div class="s">${extra.length > 1 ? 'Those months have' : 'That month has'} no entries yet, so this isn’t a real saving${
        where === 'home' ? ' — savings, income and remaining here include it' : ''}.</div></div>
      <button class="pill" data-act="fillformulas">Fix in sheet</button></div></div>`;
  }
  if (missing.length) return `<div class="card tight" style="border-color:var(--amber)"><div class="row">
      <div class="grow"><div class="t">${esc(names(missing))} ${missing.length > 1 ? 'aren’t' : 'isn’t'} totalled in your sheet yet</div>
      <div class="s">${where === 'home'
        ? 'Savings, income and remaining here leave ' + (missing.length > 1 ? 'them' : 'it') + ' out until the sheet has the formulas.'
        : 'The totals above are worked out from your entries. Add the Total and Savings formulas to the sheet so Home matches.'}</div></div>
      <button class="pill" data-act="fillformulas">Add to sheet</button></div></div>`;
  if (differ.length) return `<div class="card tight" style="border-color:var(--amber)"><div class="row"><div class="grow">
      <div class="t">Your sheet totals ${esc(names(differ))} differently</div>
      <div class="s">The sheet’s total or savings for ${differ.length > 1 ? 'those months' : 'that month'} doesn’t match the sum of its categories. Worth a look in the sheet.</div></div></div></div>`;
  return '';
}

/* ─── view: months (full matrix) ───────────────────────────────────────── */
routes.months = () => {
  const m = S.model, mi = fyMonthIdx(), months = M.months();
  if (!m) return `<div class="hdr"><h1>Monthly</h1>${fyPill()}</div>` + loadingCard();
  const rows = M.varRows();
  const strip = months.map((mm, i) => `
    <div class="mcard ${i === mi ? 'cur' : ''}">
      <div class="m">${esc(mm)}</div>
      <div class="v num">${fmtS(M.monthSpend(i))}</div>
    </div>`).join('');
  const head = `<tr><th class="rowhead">Category</th><th>Planned</th>${months.map((mm, i) =>
    `<th class="${i === mi ? 'cur' : ''}">${esc(mm)}</th>`).join('')}</tr>`;
  const body = rows.map((r) => `<tr>
      <td class="rowhead">${esc(r.label)}</td>
      <td class="num plancell" data-act="plan" data-section="variable" data-row="${r.row}" data-col="C"
          data-label="${esc(r.label)}" data-val="${r.monthly ?? ''}"
          data-fx="${r.monthlyLocked ? 1 : 0}">${fmtS(r.monthly)}</td>
      ${r.cells.map((v, i) => `<td class="num ${i === mi ? 'cur' : ''} ${!v ? 'zero' : ''}"
         data-cell="${r.row}:${i}">${fmtS(v || 0)}</td>`).join('')}
    </tr>`).join('');
  const totals = `<tr class="total"><td class="rowhead">Total</td>
    <td class="num">${fmtS(M.budget())}</td>
    ${months.map((_, i) => `<td class="num ${i === mi ? 'cur' : ''}">${fmtS(M.monthSpend(i))}</td>`).join('')}</tr>`;
  const savings = `<tr><td class="rowhead mut">Saved</td><td></td>
    ${months.map((_, i) => { const v = M.monthSaved(i);
      return `<td class="num ${v > 0 ? 'good' : v < 0 ? 'bad' : 'zero'}">${v == null ? '' : fmtS(v)}</td>`; }).join('')}</tr>`;

  const planned = M.varPlanned(), spent = M.varSpent(), saved = M.varSaved();

  return `
  <div class="hdr"><h1>Monthly</h1><span class="sub">tap a cell to edit</span>${fyPill()}</div>
  <div class="stats">
    <div class="stat"><div class="l">Planned for the year</div>
      <div class="v num">${fmt(planned)}</div><div class="c">sum of monthly budgets</div></div>
    <div class="stat"><div class="l">Spent so far</div>
      <div class="v num">${fmt(spent)}</div><div class="c">${spentMonths()} months entered</div></div>
    <div class="stat"><div class="l">Saved so far</div>
      <div class="v num ${saved >= 0 ? 'good' : 'bad'}">${fmt(saved)}</div>
      <div class="c">budget minus actual</div></div>
    <div class="stat"><div class="l">Left for the year</div>
      <div class="v num ${planned - spent < 0 ? 'bad' : ''}">${fmt(planned - spent)}</div>
      <div class="c">planned minus spent</div></div>
  </div>
  <p class="small mut" style="margin:-4px 0 14px">These four cover variable expenses only — fixed
    monthly costs live on the Fixed tab.</p>
  <div class="mstrip">${strip}</div>
  <div class="matrix-wrap"><table class="matrix">
    <thead>${head}</thead><tbody>${body}${totals}${savings}</tbody>
  </table></div>
  ${behindNote('months')}
  <div class="gap"></div>
  <button class="btn" data-act="add">＋&nbsp; Add expense</button>
  <div class="gap"></div>
  ${manageBtn('variable')}`;
};

/* ─── view: large expenses / investments ───────────────────────────────── */
routes.large = (arg) => {
  const m = S.model;
  if (!m) return `<div class="hdr"><h1>Large</h1>${fyPill()}</div>` + loadingCard();
  if (arg != null) return largeDetail(Number(arg));
  const rows = M.largeRows();
  return `
  <div class="hdr"><h1>Large & Investments</h1>${fyPill()}</div>
  <div class="stats">
    <div class="stat"><div class="l">Planned for the year</div>
      <div class="v num">${fmt(M.largePlanned())}</div><div class="c">sum of the plans below</div></div>
    <div class="stat"><div class="l">Spent so far</div>
      <div class="v num">${fmt(M.largeSpent())}</div><div class="c">actual, all categories</div></div>
    <div class="stat wide"><div class="l">Left for the year</div>
      <div class="v num ${M.largePlanned() - M.largeSpent() < 0 ? 'bad' : ''}">${fmt(M.largePlanned() - M.largeSpent())}</div>
      <div class="c">planned minus spent</div></div>
  </div>
  <div class="card tight">
    ${rows.map((r) => {
      const spent = M.rowSpent(r);
      const notes = r.cells.filter((c) => c.note).length;
      const planned = r.total;
      return `<a class="row" href="#/large/${r.row}">
        <div class="dot">${esc(r.label[0])}</div>
        <div class="grow"><div class="t">${esc(r.label)}</div>
          <div class="s">${notes ? notes + ' note' + (notes > 1 ? 's' : '') : '&nbsp;'}</div></div>
        <div class="rightcol">
          <div class="amt num">${fmtS(spent)}</div>
          <button class="plan num ${planned > 0 ? '' : 'none'}" data-act="plan" data-section="large" data-row="${r.row}"
            data-label="${esc(r.label)}" data-val="${planned ?? ''}" data-fx="${r.totalLocked ? 1 : 0}"
          >${planned > 0 ? 'plan ' + fmtS(planned) : 'set plan'}</button>
        </div><span class="chev">›</span>
      </a>`;
    }).join('') || '<div class="empty">No large-expense rows found in the sheet</div>'}
  </div>
  <button class="btn" data-act="addlarge">＋&nbsp; Add large expense</button>
  <div class="gap"></div>
  ${manageBtn('large')}`;
};

function largeDetail(row) {
  const r = M.largeRows().find((x) => x.row === row);
  if (!r) return `<div class="hdr">${backBtn}<h1>Not found</h1></div>`;
  const months = M.months(), mi = fyMonthIdx();
  const spent = r.cells.reduce((a, c) => a + (c.v || 0), 0);
  return `
  <div class="hdr">${backBtn}<h1 style="font-size:19px">${esc(r.label)}</h1>${fyPill()}</div>
  <div class="stats">
    <div class="stat"><div class="l">Spent so far</div><div class="v num">${fmt(spent)}</div></div>
    <div class="stat" data-act="plan" data-section="large" data-row="${r.row}" data-label="${esc(r.label)}"
         data-val="${r.total ?? ''}" data-fx="${r.totalLocked ? 1 : 0}" style="cursor:pointer">
      <div class="l">Planned <span style="color:var(--acc-ink)">· edit</span></div>
      <div class="v num">${r.total > 0 ? fmt(r.total) : '—'}</div>
      <div class="c">${r.total > 0
        ? (spent > r.total ? fmt(spent - r.total) + ' over' : fmt(r.total - spent) + ' left')
        : 'tap to set a plan'}</div></div>
  </div>
  <div class="card tight">
    ${r.cells.map((c, i) => (c.v || c.note || c.text) ? `
      <div class="row" style="align-items:flex-start;flex-wrap:wrap">
        <div class="grow"><div class="t">${esc(months[i])}${i === mi ? ' <span class="small" style="color:var(--acc-ink)">· now</span>' : ''}</div>
          ${c.note ? `<div class="note">${esc(c.note)}</div>` : ''}</div>
        <div class="amt num">${c.text ? `<span class="small mut">“${esc(c.text)}”</span>` : fmtS(c.v || 0)}</div>
        <button class="pill" data-act="editcell" data-row="${r.row}" data-month="${i}" data-large="1" style="padding:6px 11px;font-size:12px">edit</button>
      </div>` : '').join('') || '<div class="empty">Nothing yet this year</div>'}
  </div>
  <button class="btn" data-act="addlarge" data-row="${r.row}">＋&nbsp; Add to ${esc(r.label)}</button>`;
}

/* ─── view: year (funds + fixed, both editable) ────────────────────────── */
routes.year = () => {
  const m = S.model;
  if (!m) return `<div class="hdr"><h1>Fixed</h1>${fyPill()}</div>` + loadingCard();
  return `
  <div class="hdr"><h1>Fixed</h1><span class="sub">income & monthly costs</span>${fyPill()}</div>

  <div class="card tight">
    <div class="row"><div class="grow kicker" style="padding:4px 0">Funds / income</div>
      <div class="amt num mut">${fmt(m.funds?.total)}</div></div>
    ${(m.funds?.rows || []).map((r) => `
      <div class="row" data-act="fixed" data-section="funds" data-row="${r.row}" data-col="B"
           data-label="${esc(r.label)}" data-val="${r.value ?? ''}" data-fx="${r.locked ? 1 : 0}">
        <div class="grow"><div class="t">${esc(r.label)}</div>
          ${r.locked ? '<div class="s">calculated in the sheet</div>' : ''}</div>
        <div class="amt num">${fmtS(r.value)}</div><span class="chev">›</span>
      </div>`).join('')}
  </div>
  ${manageBtn('funds', 'Manage income rows')}
  <div class="gap"></div><div class="gap"></div>

  <div class="card tight">
    <div class="row"><div class="grow kicker" style="padding:4px 0">Fixed monthly expenses</div></div>
    ${(m.fixed || []).map((r) => `
      <div class="row" data-act="fixed" data-section="fixed" data-row="${r.row}" data-col="C"
           data-label="${esc(r.label)}" data-val="${r.monthly ?? ''}" data-fx="${r.monthlyLocked ? 1 : 0}">
        <div class="grow"><div class="t">${esc(r.label)}</div>
          <div class="s">${fmt(r.total)} / year</div></div>
        <div class="amt num">${fmtS(r.monthly)}<span class="small mut">/mo</span></div>
        <span class="chev">›</span>
      </div>`).join('')}
  </div>
  ${manageBtn('fixed', 'Manage fixed expenses')}
  <div class="gap"></div><div class="gap"></div>

  <div class="card tight">
    <a class="row" href="https://docs.google.com/spreadsheets/d/${esc(S.cfg.fyId)}" target="_blank" rel="noopener">
      <div class="dot" style="background:var(--good-soft);color:var(--good)">▤</div>
      <div class="grow"><div class="t">Open in Google Sheets</div>
        <div class="s">${esc(m.fy?.name || '')}</div></div><span class="chev">↗</span></a>
  </div>`;
};

/* ─── view: manage categories (shared by all four sections) ────────────── */
const SECTIONS = {
  variable: { title: 'Variable categories', noun: 'category',
              rows: () => M.varRows(), sub: 'Monthly Variable Expenses' },
  large:    { title: 'Large categories', noun: 'category',
              rows: () => M.largeRows(), sub: 'Large expenses / Investments' },
  funds:    { title: 'Income rows', noun: 'row',
              rows: () => S.model?.funds?.rows || [], sub: 'Funds' },
  fixed:    { title: 'Fixed expenses', noun: 'row',
              rows: () => S.model?.fixed || [], sub: 'Monthly Fixed Expenses' },
};

routes.manage = (section) => {
  const cfg = SECTIONS[section];
  if (!cfg) return `<div class="hdr">${backBtn}<h1>Unknown section</h1></div>`;
  if (!S.model) return `<div class="hdr">${backBtn}<h1>${cfg.title}</h1></div>` + loadingCard();
  const rows = cfg.rows();
  return `
  <div class="hdr">${backBtn}<h1 style="font-size:20px">${cfg.title}</h1></div>
  <p class="small mut" style="margin:-8px 0 16px">Edits go straight into the “${esc(cfg.sub)}” block of your sheet. Totals and formulas adjust themselves.</p>
  <div class="card tight">
    ${rows.map((r) => `
      <div class="row mrow">
        <div class="grow"><div class="t">${esc(r.label)}</div>
          <div class="s">row ${r.row}</div></div>
        <button class="pill" data-act="rename" data-section="${section}" data-row="${r.row}" data-label="${esc(r.label)}">Rename</button>
        <button class="pill" data-act="delrow" data-section="${section}" data-row="${r.row}" data-label="${esc(r.label)}"
          style="color:var(--bad)">Remove</button>
      </div>`).join('') || `<div class="empty">Nothing here yet</div>`}
  </div>
  <button class="btn" data-act="addrow" data-section="${section}">＋&nbsp; Add ${cfg.noun}</button>
  <div class="gap"></div>
  <p class="small mut center">Removing a ${cfg.noun} deletes its whole row — including every month’s amount and note. This can’t be undone from the app, but Google Sheets keeps version history.</p>`;
};

/* ─── view: settings ───────────────────────────────────────────────────── */
routes.settings = () => `
  <div class="hdr">${backBtn}<h1>Settings</h1></div>
  <div class="card">
    <h3>Security</h3>
    <a class="btn sm ghost" href="#/changepin">Change PIN</a>
    <div class="gap"></div>
    <button class="btn sm ghost" data-act="lock">Lock now</button>
    <p class="small mut" style="margin-top:12px">Kosh asks for your PIN each time you open it, and again after a minute away.</p>
  </div>
  <div class="card">
    <h3>Appearance</h3>
    <div class="seg" id="st-theme">
      ${['auto', 'light', 'dark'].map((t) => `<button data-theme="${t}" class="${S.cfg.theme === t ? 'on' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}
    </div>
  </div>
  <div class="card">
    <h3>Financial year</h3>
    <div class="chips">${S.fys.map((f) => `<button class="chip ${f.id === S.cfg.fyId && (f.tab || null) === S.cfg.fyTab ? 'on' : ''}" data-fyid="${esc(f.id)}" data-fylabel="${esc(f.label)}" data-fytab="${esc(f.tab || '')}">${esc(f.label)}</button>`).join('') || '<span class="small mut">Connect first</span>'}</div>
    <div class="gap"></div>
    <button class="btn sm ghost" data-act="refys">Re-scan Drive for FY sheets</button>
  </div>
  <div class="card">
    <h3>Data</h3>
    <button class="btn sm ghost" data-act="hardrefresh">Refresh from sheet</button>
    <div class="gap"></div>
    <button class="btn sm danger" data-act="reset">Sign out (clear this device)</button>
  </div>
  <div class="card">
    <h3>About</h3>
    <div class="row"><div class="grow"><div class="t">App build</div></div>
      <div class="amt num small">${BUILD}</div></div>
    <div class="row"><div class="grow"><div class="t">Sheet script</div></div>
      <div class="amt num small">${esc(S.scriptVersion || '—')}</div></div>
    <div class="row"><div class="grow"><div class="t">Financial year tab</div></div>
      <div class="amt num small">${esc(S.model?.fy?.tab || '—')}</div></div>
  </div>
  <p class="center small mut">Kosh · data lives in your Google Sheet<br>github.com/ankit-icici/kosh</p>`;

/* ─── bottom sheets: entry ─────────────────────────────────────────────── */
function addExpenseSheet(pre = {}) {
  const months = M.months(), mi = pre.month ?? fyMonthIdx();
  const cats = M.varRows();
  let sel = pre.row ?? cats[0]?.row;
  openSheet(`
    <h2>Add expense</h2><div class="sub">Adds into the month’s running total</div>
    <div class="amount-input"><span class="cur">₹</span>
      <input id="ax-amt" inputmode="decimal" pattern="[0-9]*" placeholder="0" autocomplete="off"></div>
    <div class="gap"></div><div class="gap"></div>
    <div class="field"><label>Category</label>
      <div class="chips" id="ax-cats">${cats.map((c) =>
        `<button class="chip ${c.row === sel ? 'on' : ''}" data-row="${c.row}">${esc(c.label)}</button>`).join('')}</div></div>
    <div class="field"><label>Month</label>
      <div class="chiprow" id="ax-months">${months.map((mm, i) =>
        `<button class="chip ${i === mi ? 'on' : ''}" data-i="${i}">${esc(mm)}</button>`).join('')}</div></div>
    <div class="field"><label>Note (optional — saved to the log)</label>
      <input id="ax-note" placeholder="what was it?"></div>
    <button class="btn" id="ax-go">Add</button>
  `, (sh) => {
    let month = mi;
    $('.chiprow .chip.on', sh)?.scrollIntoView({ inline: 'center', block: 'nearest' });
    $('#ax-amt', sh).focus();
    $('#ax-cats', sh).onclick = (e) => { const b = e.target.closest('.chip'); if (!b) return;
      sel = +b.dataset.row; $$('#ax-cats .chip', sh).forEach((c) => c.classList.toggle('on', c === b)); };
    $('#ax-months', sh).onclick = (e) => { const b = e.target.closest('.chip'); if (!b) return;
      month = +b.dataset.i; $$('#ax-months .chip', sh).forEach((c) => c.classList.toggle('on', c === b)); };
    $('#ax-go', sh).onclick = () => {
      const amount = parseFloat($('#ax-amt', sh).value);
      if (!amount) return toast('Enter an amount', true);
      const note = $('#ax-note', sh).value.trim();
      const cat = cats.find((c) => c.row === sel);
      submitWrite('addVariable', { fyId: S.cfg.fyId, tab: S.cfg.fyTab, row: sel, label: cat?.label, month, amount, mode: 'add', note },
        `${cat?.label} +${fmtS(amount)}`, () => {
          if (cat) cat.cells[month] = (cat.cells[month] || 0) + amount;
        });
    };
  });
}

function addLargeSheet(preRow) {
  const months = M.months(), mi = fyMonthIdx();
  const cats = M.largeRows();
  let sel = preRow ?? cats[0]?.row;
  openSheet(`
    <h2>Add large expense</h2><div class="sub">Amount adds to the month cell; note is attached to it</div>
    <div class="amount-input"><span class="cur">₹</span>
      <input id="al-amt" inputmode="decimal" placeholder="0"></div>
    <div class="gap"></div><div class="gap"></div>
    <div class="field"><label>Category</label>
      <div class="chips" id="al-cats">${cats.map((c) =>
        `<button class="chip ${c.row === sel ? 'on' : ''}" data-row="${c.row}">${esc(c.label)}</button>`).join('')}</div></div>
    <div class="field"><label>Month</label>
      <div class="chiprow" id="al-months">${months.map((mm, i) =>
        `<button class="chip ${i === mi ? 'on' : ''}" data-i="${i}">${esc(mm)}</button>`).join('')}</div></div>
    <div class="field"><label>Note — so future-you remembers what this was</label>
      <textarea id="al-note" placeholder="e.g. Diwali gold coin from Tanishq"></textarea></div>
    <button class="btn" id="al-go">Add</button>
  `, (sh) => {
    let month = mi;
    $('.chiprow .chip.on', sh)?.scrollIntoView({ inline: 'center', block: 'nearest' });
    $('#al-amt', sh).focus();
    $('#al-cats', sh).onclick = (e) => { const b = e.target.closest('.chip'); if (!b) return;
      sel = +b.dataset.row; $$('#al-cats .chip', sh).forEach((c) => c.classList.toggle('on', c === b)); };
    $('#al-months', sh).onclick = (e) => { const b = e.target.closest('.chip'); if (!b) return;
      month = +b.dataset.i; $$('#al-months .chip', sh).forEach((c) => c.classList.toggle('on', c === b)); };
    $('#al-go', sh).onclick = () => {
      const amount = parseFloat($('#al-amt', sh).value);
      if (!amount) return toast('Enter an amount', true);
      const note = $('#al-note', sh).value.trim();
      const cat = cats.find((c) => c.row === sel);
      submitWrite('addLarge', { fyId: S.cfg.fyId, tab: S.cfg.fyTab, row: sel, label: cat?.label, month, amount, mode: 'add', note },
        `${cat?.label} +${fmtS(amount)}`, () => {
          if (cat) {
            cat.cells[month].v = (cat.cells[month].v || 0) + amount;
            if (note) cat.cells[month].note = (cat.cells[month].note ? cat.cells[month].note + '\n' : '') + note;
          }
        });
    };
  });
}

function editCellSheet(row, month, isLarge) {
  const months = M.months();
  const r = (isLarge ? M.largeRows() : M.varRows()).find((x) => x.row === row);
  if (!r) return;
  const cur = isLarge ? (r.cells[month].v || 0) : (r.cells[month] || 0);
  const note = isLarge ? r.cells[month].note : '';
  const text = isLarge ? r.cells[month].text : null;
  // a note typed into the month cell itself: any write would replace it
  if (text) return openSheet(`
    <h2>${esc(r.label)}</h2><div class="sub">${esc(months[month])}</div>
    <div class="warn">This cell holds text in your sheet — “${esc(text)}” — so changing it here would lose that.
      Edit it in Google Sheets.</div>
    <div class="gap"></div>
    <button class="btn ghost" onclick="closeSheet()">OK</button>`);
  openSheet(`
    <h2>${esc(r.label)}</h2><div class="sub">${esc(months[month])} · currently ${fmt(cur)}</div>
    <div class="seg" id="ec-mode">
      <button class="on" data-m="add">Add amount</button>
      <button data-m="set">Set total</button>
    </div>
    <div class="gap"></div>
    <div class="amount-input"><span class="cur">₹</span>
      <input id="ec-amt" inputmode="decimal" placeholder="0"></div>
    ${isLarge ? `<div class="gap"></div><div class="field"><label>Note for this cell</label>
      <textarea id="ec-note">${esc(note)}</textarea></div>` : ''}
    <div class="gap"></div>
    <button class="btn" id="ec-go">Save</button>
  `, (sh) => {
    let mode = 'add';
    $('#ec-mode', sh).onclick = (e) => { const b = e.target.closest('button'); if (!b) return;
      mode = b.dataset.m; $$('#ec-mode button', sh).forEach((x) => x.classList.toggle('on', x === b));
      $('#ec-amt', sh).value = mode === 'set' ? cur : ''; };
    $('#ec-amt', sh).focus();
    $('#ec-go', sh).onclick = () => {
      const amount = parseFloat($('#ec-amt', sh).value);
      const noteNew = isLarge ? $('#ec-note', sh).value.trim() : '';
      const noteChanged = isLarge && noteNew !== (note || '');
      if (isNaN(amount) && !noteChanged) return toast('Enter an amount', true);
      const action = isLarge ? 'addLarge' : 'addVariable';
      const base = { fyId: S.cfg.fyId, tab: S.cfg.fyTab, row, label: r.label, month };
      const noteWrite = { action: 'setNote', params: { ...base, note: noteNew }, label: `note on ${r.label}` };
      // only the note changed: leave the amount cell alone rather than writing +0
      if (isNaN(amount)) return submitWrite(noteWrite.action, noteWrite.params, noteWrite.label,
        () => { r.cells[month].note = noteNew; });
      submitWrite(action, { ...base, amount, mode, note: '' },
        `${r.label} ${mode === 'set' ? '=' : '+'}${fmtS(amount)}`, () => {
          const next = mode === 'set' ? amount : cur + amount;
          if (isLarge) { r.cells[month].v = next; if (noteChanged) r.cells[month].note = noteNew; }
          else r.cells[month] = next;
        }, noteChanged ? [noteWrite] : []);
    };
  });
}

function fixedEditSheet(row, col, label, val, isFormula, kind, section) {
  const what = kind === 'plan'
    ? (col === 'C' ? 'Planned per month' : 'Planned for the year')
    : (col === 'C' ? 'Monthly amount' : 'Amount');
  openSheet(`
    <h2>${esc(label)}</h2><div class="sub">${what} · currently ${fmt(val)}</div>
    ${isFormula ? `<div class="warn">This cell is calculated by a formula in your sheet${
      kind === 'plan' && col === 'B' ? ' — it currently just adds up the months' : ''}.
      Saving a number here replaces that formula permanently.</div>` : ''}
    <div class="amount-input"><span class="cur">₹</span>
      <input id="fx-amt" inputmode="decimal" value="${val ?? ''}"></div>
    <div class="gap"></div>
    <button class="btn" id="fx-go">Save to sheet</button>
  `, (sh) => {
    $('#fx-amt', sh).focus(); $('#fx-amt', sh).select?.();
    $('#fx-go', sh).onclick = () => {
      const value = parseFloat($('#fx-amt', sh).value);
      if (isNaN(value)) return toast('Enter a number', true);
      submitWrite('setValue', { fyId: S.cfg.fyId, tab: S.cfg.fyTab, row, col, value, section, label },
        `${label} = ${fmtS(value)}`);
    };
  });
}

/* ─── bottom sheets: category management ───────────────────────────────── */
function nameSheet({ title, sub, value = '', cta, onSave }) {
  openSheet(`
    <h2>${esc(title)}</h2><div class="sub">${esc(sub)}</div>
    <div class="field"><label>Name</label>
      <input id="nm-val" value="${esc(value)}" placeholder="e.g. Gifts & donations" autocapitalize="sentences"></div>
    <button class="btn" id="nm-go">${esc(cta)}</button>
  `, (sh) => {
    const input = $('#nm-val', sh);
    input.focus(); input.select?.();
    const go = () => {
      const v = input.value.trim();
      if (!v) return toast('Name can’t be empty', true);
      closeSheet(); onSave(v);
    };
    $('#nm-go', sh).onclick = go;
    input.onkeydown = (e) => { if (e.key === 'Enter') go(); };
  });
}

function confirmSheet({ title, body, danger = 'Remove', onYes }) {
  openSheet(`
    <h2>${esc(title)}</h2><div class="sub">${esc(body)}</div>
    <button class="btn danger" id="cf-yes">${esc(danger)}</button>
    <div class="gap"></div>
    <button class="btn ghost" id="cf-no">Cancel</button>
  `, (sh) => {
    $('#cf-yes', sh).onclick = () => { closeSheet(); onYes(); };
    $('#cf-no', sh).onclick = () => closeSheet();
  });
}

/* Entries still waiting exist only on this phone, and signing out erases them:
   say how many, and offer to send them first. */
async function signOutSheet() {
  await warnUnsure(true);      // now: signing out erases it
  const n = S.outbox.length;
  // signing out erases its note too, so nobody would be told if that one goes wrong
  const busy = notes().length ? 'Something is still being saved to your sheet: wait for “Saved ✓” first, or check the sheet afterwards. ' : '';
  if (!n) return confirmSheet({
    title: 'Sign out of this device?',
    body: busy + 'Clears the saved figures and settings on this phone. Your Google Sheet and your PIN are untouched.',
    danger: 'Sign out',
    onYes: signOut,
  });
  const it = n > 1 ? 'them' : 'it', off = isOffline();
  openSheet(`
    <h2>${entries(n)} not in your sheet yet</h2>
    <div class="sub">${busy}You added ${it} while offline, and ${n > 1 ? 'they are' : 'it is'} saved only on this phone. If you sign out now, you lose ${it}.${
      off ? ` You’re offline, so ${n > 1 ? 'they' : 'it'} can’t be sent right now.` : ''}</div>
    ${off ? '' : '<button class="btn" id="so-send">Send, then sign out</button><div class="gap"></div>'}
    <button class="btn danger" id="so-lose">Sign out and lose ${it}</button>
    <div class="gap"></div>
    <button class="btn ghost" id="so-no">${off ? 'Stay signed in' : 'Cancel'}</button>
  `, (sh) => {
    const send = $('#so-send', sh);
    if (send) send.onclick = async () => {
      // sent while this panel was open: ask the usual question instead
      if (!S.outbox.length) { closeSheet(); return signOutSheet(); }
      send.disabled = true; send.textContent = 'Sending…';
      const allIn = await catchUp(true);
      if (!sheetOpen || !send.isConnected) return;   // closed, or Kosh locked: no longer signing out
      closeSheet();
      if (allIn && notes().length) return signOutSheet();   // an online save is still on its way: say so
      if (allIn) signOut();                          // else stay signed in, so the warning is read
    };
    $('#so-lose', sh).onclick = () => { closeSheet(); signOut(); };
    $('#so-no', sh).onclick = () => closeSheet();
  });
}

function switchFY(id, label, tab) {
  S.cfg.fyId = id; S.cfg.fyTab = tab || null; S.cfg.fyLabel = label; saveCfg();
  S.model = cachedModel(); S.logs = [];
  renderIfCurrent(); refresh(!!S.model);
}

function fyPickerSheet() {
  openSheet(`
    <h2>Financial year</h2><div class="sub">Each FY is its own Google Sheet</div>
    <div class="card tight" style="box-shadow:none">
    ${S.fys.map((f) => `<button class="row" style="width:100%;text-align:left" data-fyid="${esc(f.id)}" data-fylabel="${esc(f.label)}" data-fytab="${esc(f.tab || '')}">
      <div class="dot">${esc(f.label.slice(2))}</div>
      <div class="grow"><div class="t">${esc(f.label)}</div><div class="s">${esc(f.name)}</div></div>
      ${f.id === S.cfg.fyId && (f.tab || null) === S.cfg.fyTab ? '<span class="good">✓</span>' : ''}
    </button>`).join('') || '<div class="empty">No FY sheets found</div>'}
    </div>`, (sh) => {
    sh.onclick = (e) => {
      const b = e.target.closest('[data-fyid]'); if (!b) return;
      switchFY(b.dataset.fyid, b.dataset.fylabel, b.dataset.fytab || null); closeSheet();
    };
  });
}

/* ─── write helpers ────────────────────────────────────────────────────── */

/* A write was sent but not cleanly confirmed — it may or may not be in the
   sheet. Show the sheet's real state and tell the owner; never re-send.
   Its note stays saved until then: if the screen is off, Kosh is locked or gets
   closed, tellUnsure() warns later. */
async function unconfirmed(note, what, tail = '') {
  const saved = () => notes().some((n) => n.id === note);
  setNote(note, what, tail.trim());
  endNote(note, true);
  const noted = saved();
  toast('Checking the sheet…');
  const reread = await refresh(true);
  // can't be read now (tellUnsure() will say it), or already said
  if (noted && (!canWarn() || keeping || !saved())) return;
  endNote(note);
  toast((reread
    ? `Couldn’t confirm ${what} — showing the sheet now. Check it before re-entering.`
    : `Couldn’t confirm ${what} and can’t reach the sheet. Check it before re-entering.`) + tail, true, true);
}

/* amount writes: optimistic. Queued to the outbox only when the phone is
   offline before sending — once sent, a write is never sent again.
   `follow` are writes that belong with this one (a cell's note). They go into
   the outbox alongside it, and online are sent only once it is confirmed. */
async function submitWrite(action, params, label, optimistic, follow = []) {
  closeSheet();
  if (isOffline()) {
    if (!addItems([{ action, params, label }, ...follow].map(newItem)))
      return toast(`Couldn’t save “${label}”: this phone’s storage is full. Add it again once you’re online.`, true, true);
    optimistic?.();
    toast('Offline — queued, will sync later');
    return renderIfCurrent();
  }
  optimistic?.();
  renderIfCurrent();
  toast('Saving…');
  const tail = follow.length ? ' The note wasn’t saved.' : '';
  const note = await startNote(`“${label}”`, tail.trim());
  let res;
  try {
    res = await api(action, params);
  } catch (e) {
    if (e.lost) return unconfirmed(note, `“${label}”`, tail);
    // the script refused before touching the cell (if nobody can read that now, it is kept for later)
    if (canWarn() && /token|formula|holds text|Bad|Unknown|required|section|moved/i.test(String(e.message))) {
      endNote(note);
      toast(tail ? e.message.replace(/[.\s]*$/, '.') + tail : e.message, true); return refresh(true);
    }
    return unconfirmed(note, `“${label}” (${e.message})`, tail);
  }
  const failed = [];
  for (const f of follow) {
    setNote(note, `the ${f.label}`);      // the amount is in; from here only this can go wrong
    try { await api(f.action, f.params); } catch { failed.push(f.label); }
  }
  const later = failed.length > 0 && (!canWarn() || keeping);
  if (later) setNote(note, `the ${failed.join(', ')}`);
  endNote(note, later);
  const added = (res?.filled?.length ? ` · added ${res.filled.join(', ')} totals to your sheet` : '') +
                (res?.removed?.length ? ` · removed ${res.removed.join(', ')} formulas (no entries)` : '');
  if (!later) toast(failed.length
    ? `Saved “${label}”, but couldn’t confirm the ${failed.join(', ')} — open the cell and check it`
    : 'Saved ✓' + added, failed.length > 0, failed.length > 0);
  const warn = res?.warnings?.length ? res.warnings.join(' · ') : '';
  const reread = await refresh(true);
  if (!reread) toast('Saved — but couldn’t re-read the sheet, so other totals may be out of date', true);
  else if (warn) toast(warn, true);
}

/* "Add to sheet" / "Fix in sheet": copies the previous month's Total/Savings
   formulas into the empty cells of entered months, and removes ones Kosh added
   to months that have no entries again. Running it twice changes nothing, so a
   lost reply is safe to check by re-reading. */
async function fillFormulas() {
  if (isOffline()) return toast('You’re offline — nothing was changed', true);
  toast('Updating your sheet…');
  const note = await startNote('the new formulas');
  try {
    const r = await api('fillFormulas', { fyId: S.cfg.fyId, tab: S.cfg.fyTab });
    endNote(note);
    S.model = r.model; store.set('model.' + fyKey(), r.model);
    renderIfCurrent();
    const did = [r.filled?.length ? `added ${r.filled.join(', ')} totals` : '',
                 r.removed?.length ? `removed ${r.removed.join(', ')} formulas (no entries yet)` : ''].filter(Boolean).join(' and ');
    if (r.warnings?.length) toast(r.warnings.join(' · '), true);
    else if (did) toast(did[0].toUpperCase() + did.slice(1) + ' ✓');
    else if (M.sheetBehind().extra.length) toast(r.removed === undefined     // script older than 1.5.0
      ? 'Removing these needs the updated Apps Script (1.5.0) — Settings shows the version you have'
      : 'Those formulas weren’t added by Kosh, so they were left alone — remove them in the sheet', true);
    else toast('Nothing to change — the sheet is up to date');
  } catch (e) {
    if (e.lost) return unconfirmed(note, 'the new formulas');
    endNote(note);
    toast(/Unknown action/.test(e.message)
      ? 'This needs the updated Apps Script (1.4.0) — Settings shows the version you have' : e.message, true);
  }
}

/* structural writes: never queued — row numbers would go stale.
   The script returns the rebuilt model so the app re-syncs immediately. */
async function structuralWrite(action, params, okMsg) {
  if (isOffline()) return toast('You’re offline — nothing was changed', true);
  toast('Saving…');
  const what = `the change to “${params.was || params.label}”`;
  const note = await startNote(what);
  try {
    const model = await api(action, { fyId: S.cfg.fyId, tab: S.cfg.fyTab, ...params });
    endNote(note);
    S.model = model;
    store.set('model.' + fyKey(), model);
    toast(okMsg);
    renderIfCurrent();
  } catch (e) {
    if (e.lost) return unconfirmed(note, what);
    endNote(note);
    toast(e.message, true);
  }
}

/* ─── event binding per view ───────────────────────────────────────────── */
function bindView(name, arg) {
  if (name === 'lock' || name === 'changepin') return bindPin();

  $('#view').onclick = (e) => {
    const cell = e.target.closest('[data-cell]');
    if (cell) { const [row, mi] = cell.dataset.cell.split(':').map(Number); return editCellSheet(row, mi, false); }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    e.preventDefault();          // plan badges live inside the category link
    const a = act.dataset;
    switch (a.act) {
      case 'fy': return fyPickerSheet();
      case 'theme': {
        S.cfg.theme = { auto: 'light', light: 'dark', dark: 'auto' }[S.cfg.theme] || 'auto';
        saveCfg(); applyTheme(); renderIfCurrent();
        return toast('Theme: ' + S.cfg.theme);
      }
      case 'add': return addExpenseSheet();
      case 'fillformulas': return fillFormulas();
      case 'addlarge': return addLargeSheet(a.row ? +a.row : undefined);
      case 'editcell': return editCellSheet(+a.row, +a.month, a.large === '1');
      case 'fixed': return fixedEditSheet(+a.row, a.col, a.label, a.val === '' ? null : +a.val,
                                          a.fx === '1', null, a.section);
      case 'plan':  return fixedEditSheet(+a.row, a.col || 'B', a.label, a.val === '' ? null : +a.val,
                                          a.fx === '1', 'plan', a.section);

      /* category management */
      case 'addrow': {
        const cfg = SECTIONS[a.section];
        return nameSheet({
          title: `New ${cfg.noun}`, sub: `Added to the end of “${cfg.sub}” in your sheet`,
          value: '', cta: 'Add to sheet',
          onSave: (label) => structuralWrite('addRow', { section: a.section, label }, `Added “${label}”`),
        });
      }
      case 'rename': {
        const cfg = SECTIONS[a.section];
        return nameSheet({
          title: 'Rename', sub: `Currently “${a.label}”`, value: a.label, cta: 'Save name',
          onSave: (label) => structuralWrite('renameRow', { section: a.section, row: +a.row, was: a.label, label }, `Renamed to “${label}”`),
        });
      }
      case 'delrow': {
        const cfg = SECTIONS[a.section];
        return confirmSheet({
          title: `Remove “${a.label}”?`,
          body: `This deletes the whole row from your sheet, including every month’s amount${a.section === 'large' ? ' and note' : ''}. Totals will re-calculate.`,
          danger: `Remove ${cfg.noun}`,
          onYes: () => structuralWrite('deleteRow', { section: a.section, row: +a.row, was: a.label }, `Removed “${a.label}”`),
        });
      }

      case 'sync': toast('Sending…'); return catchUp(true);
      case 'hardrefresh': toast('Refreshing…'); return refresh();
      case 'refys': return loadFYs().then(() => { renderIfCurrent(); toast('FY list updated'); });
      case 'lock': return lockApp();
      case 'reset': return signOutSheet();
    }
  };

  if (name === 'settings') {
    $('#st-theme').onclick = (e) => {
      const b = e.target.closest('[data-theme]'); if (!b) return;
      S.cfg.theme = b.dataset.theme; saveCfg(); applyTheme(); renderIfCurrent();
    };
    $$('.chip[data-fyid]').forEach((c) => (c.onclick = () => switchFY(c.dataset.fyid, c.dataset.fylabel, c.dataset.fytab || null)));
  }

  if (name === 'months') {
    // park the matrix so the current month sits at the right edge, history to its left
    const wrap = $('.matrix-wrap'), cur = $('.matrix thead th.cur');
    if (wrap && cur) wrap.scrollLeft = Math.max(0, cur.offsetLeft + cur.offsetWidth - wrap.clientWidth + 24);
  }
}

/* ─── boot ─────────────────────────────────────────────────────────────── */
applyTheme();
/* Updates. A home-screen app is resumed, not reopened, so it only learns of a
   new build if it asks: check whenever it comes back to the foreground. When a
   new service worker takes over, reload into the new build — but never under an
   open form or a request on the wire, where a reload would lose input or a reply.
   (The old once-per-session sessionStorage guard meant the second deploy of a
   session never arrived.) */
if ('serviceWorker' in navigator) {
  let controlled = !!navigator.serviceWorker.controller;   // first install: nothing stale to replace
  let reloading = false;
  const reloadWhenIdle = () => {
    if (reloading) return;
    if (sheetOpen || S.inflight || keeping || toastNext) return setTimeout(reloadWhenIdle, 1500);
    reloading = true; location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (controlled) reloadWhenIdle();
    controlled = true;
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch(() => {});
}
restorePin();
if (!S.pin) location.hash = '#/';
route();
if (S.pin) startData();
