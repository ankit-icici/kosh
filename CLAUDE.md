# Working on Kosh

Read this before changing anything. Everything below was learned by breaking it
or nearly breaking it. The code is small and readable; these are the things the
code alone will not tell you.

## What this is

A PWA whose entire database is the owner's personal Google Sheet. There is no
other store. Correctness here means **someone's real financial records**, so the
bias is: refuse loudly rather than write something plausible.

- Frontend: plain JS, no build step, no dependencies. `app.js` is the whole app.
- Backend: `apps-script/Code.gs`, deployed as a Google Apps Script web app.
- Hosting: GitHub Pages off `main`.

---

## The invariants

### 1. Planned ≠ spent. Never conflate them.

| Column | Meaning |
|---|---|
| **B** | planned for the year |
| **C** | planned per month (variable + fixed sections) |
| **D…O** | **actual** amounts, April → March |

The sheet's own `Total expenses` row is **planned**, not spent — it is
`Total known expenses` + `Total unknown expenses`, both of which are plans.
Labelling it "spent" was a real bug. Actual spend must be summed from D…O.

Helpers in `app.js` keep the two apart: `M.varPlanned()` / `M.varSpent()`,
`M.largePlanned()` / `M.largeSpent()`. Use them.

### 1a. The owner extends the month formulas by hand — the app must not wait for them.

`Total known expenses` (`=SUM(X18:X29)`) and `Savings from monthly expenses`
(`=$C$30-X30`) exist only for months the owner has "opened"; in FY27 they
stopped at Aug while Sep was fully entered, so Sep's total and saving were
blank everywhere. Therefore:

- **Monthly derives** month totals, savings, spent/saved so far and "months
  entered" from the category cells (`M.monthSpend`, `M.monthSaved`, …) using
  those same definitions. A month counts once any category cell is non-blank.
- **Home reads** the sheet's summary rows, and says so when an entered month
  isn't totalled yet (`M.sheetBehind()`, `behindNote()`), offering *Add to sheet*.
- **The script fills the gap** (`fillMonthFormulas`, Code.gs 1.4.0): after a
  variable write, and on the `fillFormulas` action, it copies the nearest earlier
  month's formula into an entered month's **empty** total/savings cell, then
  checks the result against the cells (total = Σ categories, savings = C − total)
  and **removes it again if it disagrees**. It never writes to an occupied cell.
- **"Entered" means a non-zero amount**, in the app and the script alike. Plan − 0
  is not a saving: a formula left on an empty month counts its whole budget as
  saved and inflates Home. On 2026-10-01 a ₹1 Oct entry, set back to 0, left
  Oct's formulas behind and added ₹1,14,000 of phantom savings. So the script
  also **removes** total/savings formulas from months with no entries — only
  ones `_AppLog` says it filled, and only while they still match the previous
  month's R1C1 pattern. The owner's own formulas are never removed.
- A failure in that step must never turn a completed amount write into an error.

### 1b. Month cells can hold text.

The owner sometimes types notes straight into a month cell (FY27 Investments:
`Stocks=-66k`, `MF=75k`). They read as 0. `writeMonthCell` refuses to write to
such a cell — `Number(text) || 0` would otherwise replace the text — and the
model passes it through as `cell.text` so the app shows it and doesn't offer Save.

The sheet's `Remaining` was `=B47-B45+B46`, counting savings twice (B47 already
includes B46). The owner corrected FY27 to `=B47-B45` on 2026-10-01; FY28 still
had the old formula at that time.

### 2. Sections are found by label, never by row number.

`sections()` in `Code.gs` scans column A for the anchor labels. Row numbers
drift whenever anyone edits the sheet. Never hard-code a row. The scan covers
the whole tab (`scanRows()`); a fixed 80-row cap used to cut the summary off
once enough categories were added.

### 3. Every write carries the category name, and `resolveRow` checks it.

Because this is two-way — the owner edits the sheet directly too — a cached
model can point at the wrong row. Every write sends `label`; `resolveRow()`
verifies column A matches, finds the row by name within the section if it
doesn't, and **throws if the name is gone**.

Without this, adding to "Grocery" with a stale row silently landed in
"Food & Drinks". Do not remove it, and add it to any new write action.

### 4. Writes must never be retried automatically.

Apps Script answers a POST with a 302; the browser re-issues that hop as a GET,
which sometimes lands on `doGet` and returns the **ping payload instead of the
answer — even though the write already ran**. Observed twice in live testing.

`app.js` therefore splits actions: `READ_ACTIONS` (`ping`, `fys`, `get`, `log`)
retry up to 3×; everything else throws `err.lost`, and the caller **re-reads the
sheet** instead of re-sending. Retrying a write double-counts someone's money.

A timeout, dropped connection or unparseable reply on a write is the same case:
the script can hold its lock for 20 s and cold-start on top, so the client can
give up *after* the cell was written. The offline outbox therefore holds only
writes made while `navigator.onLine` was false — they never left the phone.
Anything sent but not cleanly confirmed is reported ("Couldn't confirm …") and
the sheet re-read; it is never re-sent, including during a flush.

**Every online write is noted before it goes out** (`startNote()`), and the note goes on a clean
answer (`endNote()`). Up to and including build 2026-12-28.1 it was only made once the reply was
known to be lost: close Kosh mid-save and the amount could be in the sheet with nobody told. Any
new write action must do the same: `startNote()`, then `api()`, then `endNote()` or
`unconfirmed()` on every path (it also counts in `S.inflight`, so a forgotten one blocks updates).
- A note is a key of its own, `kh.note.<id>`, holding only the words of the warning: nothing can
  send it. Never move notes into `kh.outbox`. That list is read, changed and written back, so two
  windows doing it at once can undo each other, and an undone `sent` mark is a double count.
- While the write is on its way its window holds the browser lock `kh.note.<id>`, taken *before*
  the note is saved. `tellUnsure()` skips a note whose lock is held, so no window calls a save
  unconfirmed while it may still succeed; the browser frees the lock when the window closes. It
  is a lock per save, not `kh.outbox`: a save never waits for a sync.
- `tellUnsure()` looks, checks the locks, waits 300 ms and looks again: saved data and locks reach
  the other window by different routes, so a finished save's note can seem to outlive its lock.
- With an amount and its note text, the one note first names the amount, then only the text.
- Phone storage full: the save still goes out, without a note. Refusing would be worse.

**The other half: an entry that never left the phone must never be dropped.** Up to
and including build 2026-12-27.2 a lock in the middle of a flush threw the unsent rest away as
"Couldn't confirm … (Locked)". `sendOutbox()` now works through the outbox one
entry at a time, and each line of it is there for a reason:
- `canSend()` is checked before every entry, so a lock or a lost signal leaves the rest
  in the outbox; `catchUp()` sends them after the next unlock. It also refuses while
  `PIN.busy`: `S.pin` is then an unchecked PIN, and each send would use up a wrong try.
- `item.sent` is saved **before** the entry goes out, and stays until the entry is
  confirmed or the owner has been shown the warning (unlocked, page visible). If Kosh is
  closed at any point, the next open warns, with or without a signal, instead of sending it
  again (it used to be counted twice). `waiting()` is what has never left the phone.
- A reply with `e.code` is a refused PIN. `checkAccess()` runs before anything touches the
  sheet, so that entry was certainly not written: the only sent entry that may be kept.
- After a lost reply the sheet must answer a read before the next entry goes out, and
  every flush starts with a read (`catchUp()`): `navigator.onLine` can be true with no
  working signal, and every entry sent into that is lost.
- `pinUnchecked()`: a PIN being checked sits in `S.pin` but must not open a screen, be
  remembered by `keepPin()` or read the sheet. All three used to happen.
- **Two Kosh windows can be open at once** (a browser tab beside the home-screen app). Up to
  and including build 2026-12-27.3 each kept its own copy of the outbox, so both sent it (every
  entry counted twice) and one could wipe an entry added in the other. Now `S.outbox` is
  read from storage every time (never cache it, or an item of it; change it only through
  `editOutbox()`), and `alone()` holds a browser lock, `kh.outbox`, for the whole flush. Only its
  holder may send, or call a `sent` entry unconfirmed: without the lock, that entry may just be
  on its way from the other window. A window that had to wait reads the sheet again first, and
  gives up after 30 s (the other may be frozen); never `steal` the lock.
- **`sent` is saved twice**: in the outbox, and by `logSent()` in IndexedDB (`kh.sent`: ids, times and
  sent/confirmed, nothing else). Browsers write localStorage to disk late, so when the whole browser crashed, an outbox from
  before a sync came back looking unsent and was sent again (reproduced 2026-12-28 by killing Chrome
  5 to 30 s after a sync; up to and including build 2026-12-28.1). `checkSentLog()` runs before every
  flush: confirmed entries that came back are dropped, the others are warned about. The log is
  awaited before an entry goes out, so `canSend()` and the entry itself are checked again after it.
  A refused PIN must take the entry out of the log too, or it would never be sent. If IndexedDB fails or
  hangs (3 s), entries are sent without it.
- An entry whose `sent` mark can't be saved is not sent. Marking one also drops its `at`, so the
  text gets shorter and this works even when the storage shared by all the apps is full.
- Item ids are text (`time-random`). As one number, two items made in the same millisecond (an
  amount and its note) shared an id about once in 4,000, and confirming one dropped the other.
- `canWarn()`: a "Couldn't confirm" shown with the screen off or on the lock screen is shown to
  nobody, so it stays saved (in the outbox or as a note) until it can be read. `toast(…, keep = true)` then gives it its
  full time; later messages wait. A second warning waits there too, not in memory: it
  leaves only when it is really shown (or when Sign out is tapped, which would erase it). Use both for any new warning about money.
- Signing out erases the outbox, so `signOutSheet()` says how many are waiting and offers
  to send them first. It signs out only if every one was confirmed and the panel is still open.

**Known, left on purpose** (as of kosh-v23, December 28, 2026). Only the first can count an
entry twice:
- If the browser crashes soon after a sync *and* IndexedDB then fails or takes over 3 s to answer, the old
  outbox can still be sent again: an unreadable log is treated as an empty one.
- After such a crash, Kosh opened with no signal still shows the entries that came back as waiting, and
  sign-out calls them "not in your sheet yet", until there is a signal (`checkSentLog()` runs only in a flush).
- If the whole browser crashes or is killed (not just Kosh closed), what localStorage saved in the last
  minute or so can be lost: an online save on its way is then not named at the next open, a finished one may be
  named by mistake, and an entry added offline just before may be gone. Don't "restore" entries from the
  log to fix this: an entry restored by mistake is a double count.
- Two warnings within 4 s, then Sign out tapped and cancelled, then Kosh locks: the second warning is
  lost (test scenario `qSignoutQueued`, the only one expected to fail).
- Very old browsers without `navigator.locks`, two windows open: one may call the other's save unconfirmed
  while it is still on its way.
- A window that is already open names a save cut off in another one only at its next return to the
  screen or signal, not at once.
- A warning on screen when the screen goes off is not repeated.
- Never tested on a real phone, in Safari or Firefox, or against the live script.

Same trap from the shell — `-X POST` forces the method across the redirect and
returns a misleading 405:

```bash
# right
curl -sL "$URL" -H 'Content-Type: text/plain' --data-raw '{"token":"…","action":"get",…}'
# wrong: -X POST
```

### 5. Adding a row inserts *inside* the block, never after it.

`addRow()` calls `insertRowBefore(lastRow)`, copies the old last row up into the
gap, then repurposes the trailing row. This is deliberate: inserting inside an
existing block makes Google Sheets expand every `SUM` range itself, including
the cross-section totals. **No formula of the owner's is ever rewritten.**

Deleting relies on Sheets' own range-shrinking. Deleting the last row of a
section is refused — it would leave those ranges pointing at nothing.

New rows keep column B only if it holds a formula; otherwise it is cleared.

### 6. A financial year may be a file *or* a tab.

Discovery matches `FY27`, `FY28`… in either a spreadsheet's name or a tab's
name. `fyId` is the file id and `tab` is the optional sheet name; both flow
through every call. The file-level fallback pins the first tab **by name**, so
adding a tab later can't silently repoint an existing year at other data.

The current owner keeps one workbook with tabs `FY27`, `FY28`.

### 7. Backend edits are not live until redeployed.

Editing `Code.gs` changes nothing. Deploy → Manage deployments → ✏️ → Version:
**New version** → Deploy. The URL never changes.

The editor exposes `monaco.editor.getModels()[0]`, and the page *can* fetch
`raw.githubusercontent.com`, so an update can be pulled straight from this repo.
When doing that, **preserve the existing `var SHARED_TOKEN = …` line** by
splicing it out of the current editor contents — never type the secret.

### 8. Bump the caches on every deploy.

`VERSION` in `sw.js` and `BUILD` in `app.js`. The service worker is
**network-first** for same-origin requests (cache is the offline fallback only)
— it used to be cache-first, which meant new code appeared only on the *second*
open and looked like features hadn't shipped. Settings shows the app build, the
deployed script version and the active FY tab; check there first when something
looks missing.

Network-first alone wasn't enough. GitHub Pages sends `max-age=600`, so the
worker's `fetch()` was answered from the HTTP cache for up to 10 minutes; it now
uses `cache: 'no-cache'` (a cheap revalidation) and installs with `cache: 'reload'`.
And a home-screen app is *resumed*, not reopened, so it never re-checked: the app
now calls `reg.update()` on `visibilitychange → visible`, and on `controllerchange`
reloads into the new build — deferred while a sheet is open or `S.inflight > 0`,
so an update can't eat a half-typed amount or a write's reply. (The old
once-per-session `sessionStorage` guard meant a second deploy never arrived; the
owner sat on build .4 through two releases.)

**Delete only our own old caches.** Every app at `ankit-icici.github.io` shares one
cache store. Until `kosh-v18` each update deleted every cache but its own, wiping the
other apps' offline copies. `activate` now touches only `kosh-v*` and the old
`kharcha-v*` (fixed 2026-12-27). Keep it that way.

**The same goes for saved data: never call `localStorage.clear()` or
`sessionStorage.clear()`.** Both are shared by every app on the address. Up to and including build
2026-12-27.1, "Sign out of this device" cleared them, erasing the other apps' data too,
and for Kids Attendance with sharing off the phone holds the only copy. `signOut()` now
removes only keys starting with `kh.`, the prefix of every key Kosh has ever used
(`cfg`, `fys`, `logs`, `outbox`, `note.*`, `model.*`, `pinv`; in `sessionStorage` `pin` and the
old `reloaded`). Any new key must start with `kh.` too. The one
thing it leaves is the IndexedDB `kh.sent` (rule 4): ids and times, no amounts or names. Keep
both lines at its top: the page lives on until the reload lands. Without `S.pin = null`,
`keepPin()` saves the PIN again as the page hides (the old sign-out reopened unlocked);
without `S.signedOut`, a late reply puts the figures, or a just-changed PIN, back.

### 9. Never commit the token. The app uses a 4-digit PIN instead.

`Code.gs` in the repo carries the `CHANGE_ME_to_a_long_random_secret`
placeholder. The real value lives only in the deployed script; it is now used
only for shell testing (the owner lost it once, which is why the PIN exists).

Since build 2026-11-24.1 / script 1.6.0 the app has **no setup screen**: the
script URL is `SCRIPT_URL` in `app.js`, and the app asks for a 4-digit PIN on
every open and after a minute in the background (owner's choice, Nov 24, 2026).
- `checkAccess()` in `Code.gs` checks the PIN against `PIN_HASH`/`PIN_SALT` in
  Script Properties. Every 5 wrong tries in a row → 15-minute wait; 10 → locked
  until `resetPinLock()` is run in the editor. That cap is the only thing making
  a 4-digit PIN safe with a public URL: **never loosen it.**
- No PIN set → the app asks the owner to choose one (`setPin` is the only
  action allowed). Forgot the PIN → run `resetPin()` in the editor.
- The PIN lives in memory, and for a minute in `sessionStorage` so an update
  reload doesn't re-ask. `localStorage.pinv` is a salted hash of the last PIN
  that worked, so the app opens **offline**; offline entries go to the outbox.
- The service worker falls back to the saved app files after 3 s, so a weak
  signal never stalls opening.

---

## Testing against the real sheet

Use the **FY28 tab**, never FY27. The pattern that has worked:

1. `get` a baseline.
2. Do the operation.
3. Assert the specific effect *and* that everything else is untouched.
4. Undo it.
5. `get` again and deep-compare against the baseline, ignoring `fetchedAt`.
   It must be **byte-identical**.

Worth re-running after any change to `Code.gs`: add a category, write to it,
write using a deliberately wrong row number with the correct label (the drift
guard), rename, delete — for both the `variable` and `large` sections.

## Smaller traps

- **Didot has no `₹` glyph.** It silently renders `.notdef` (an empty box).
  Cochin, Baskerville, Georgia and STIX Two Text carry it. See `tools/make-icons.py`.
- Dark mode: buttons take their text colour from `--on-acc`. Don't reintroduce a
  `html[data-theme="dark"] .btn { color: … }` rule — it outranks `.btn.ghost`
  and `.btn.danger` and renders them dark-on-dark.
- Bottom sheets push a history entry so the back button closes them. Keep
  `openSheet`/`closeSheet` symmetric or back navigation breaks.
- `₹` amounts use `Intl.NumberFormat('en-IN')` — lakh/crore grouping, not thousands.
- The FY month index is `(month + 9) % 12`, i.e. April = 0.

## House style

Match the existing code: no framework, no build step, no dependencies. Comments
explain *why*, not what. Keep the UI minimal and calm — this is a tool someone
opens for thirty seconds a day.
