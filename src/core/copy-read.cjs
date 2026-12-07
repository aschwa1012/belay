'use strict';
// copy-read.cjs — the read fallback when no owner answers (api.md §1, ADR 0005 §3).
//
// A plain read-only open of the live WAL file creates `-wal` and `-shm` sidecars beside it: a
// filesystem side effect of a command whose whole contract is that it does not write (a hazard
// that must not return in a new code path). `immutable=1` avoids the sidecars and is silently wrong, reporting
// "no such table" for a table that exists while a writer holds uncheckpointed frames. Copying the
// database *with its sidecars* and reading the copy was the only strategy that measured correct.
//
// The copy lives in the OS temp dir and is deleted afterwards, so nothing lands in the data dir. The
// copy is opened by store-copy.cjs: read-only when this build stamped it (the read-only open still recovers the
// copied WAL), read-write otherwise, so an older store self-heals in the throwaway rather than throwing at prepare time.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sweep, PARENT } = require('./copy-sweep.cjs');
const { err } = require('./errors.cjs');

const SUFFIXES = ['', '-wal', '-shm'];
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);
const COPY_FILE_TRIES = 4, COPY_FILE_WAIT_MS = 120; // copyWithRetry's attempts, and the sleeps between them (20 + 40 + 60 ms)
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sleepSync = ms => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no SAB */ } };

// The copy reads the source through a plain Node open, never `copyFileSync`. On Windows CopyFileW opens
// its source without write sharing, so an owner elected while a reader copies the store could not open it
// for writing: SQLite fell back to read-only without saying so, and the owner's first write failed
// "attempt to write a readonly database". Node opens every file with read, write and delete sharing, so
// a reader copying this way never denies a writer. `onChunk` is a test seam, called after each chunk
// while the source is still open.
const CHUNK = 1 << 20;
// Test seam: tests that count store copies set `hooks.copy(src, dst)`, called once per file whose copy has
// opened its source. Product code never sets it.
const hooks = { copy: null, budgetMs: null };
function copyShared(src, dst, onChunk) {
  const fin = fs.openSync(src, 'r');
  if (hooks.copy) hooks.copy(src, dst);
  try {
    const fout = fs.openSync(dst, 'w');
    try {
      const buf = Buffer.allocUnsafe(CHUNK);
      for (let pos = 0; ;) {
        const n = fs.readSync(fin, buf, 0, CHUNK, pos);
        if (n === 0) break;
        for (let off = 0; off < n;) off += fs.writeSync(fout, buf, off, n - off);
        pos += n;
        if (onChunk) onChunk(pos);
      }
    } finally { fs.closeSync(fout); }
  } finally { fs.closeSync(fin); }
}

// A live owner holds `-shm` as a memory mapping, and on Windows a mapped file cannot always be copied:
// the copy fails EBUSY, intermittently, exactly when there is an owner worth reading around. That
// made a read of a busy store throw instead of answering, which is the one thing a read must never do.
//
// `-shm` is the WAL's shared index. SQLite states it holds no persistent content and rebuilds it from
// the `-wal` on open, so a copy without it is still current: what carries the uncommitted frames is the
// `-wal`, and that one is not mapped this way. So the two files that hold data are retried and then
// raised, and `-shm` is retried and then left behind. Returns whether the file was copied.
function copyWithRetry(src, dst, optional, onChunk) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try { copyShared(src, dst, onChunk); return true; }
    catch (e) {
      if (e.code === 'ENOENT') return false;
      if (!BUSY.has(e.code)) throw e;
      if (attempt < 3) { sleepSync(20 * (attempt + 1)); continue; }
      if (optional) return false; // rebuilt from the -wal by whoever opens the copy
      throw e;
    }
  }
  return false;
}

// Another reader removes an empty parent between our mkdir and mkdtemp. On Windows a directory just
// removed is "delete pending", so mkdir/mkdtemp fail EPERM (or EACCES) rather than ENOENT; all three
// are retried with a short backoff (nominally 5, 10, 20 ... ms, jittered, 300 ms at most in all), then the real error is thrown.
const RETRY_CODES = new Set(['ENOENT', 'EPERM', 'EACCES']);
function makeTmpDir(parent, fsx = fs, sleep = sleepSync) {
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      fsx.mkdirSync(parent, { recursive: true });
      return fsx.mkdtempSync(path.join(parent, process.pid + '-'));
    } catch (e) {
      if (!RETRY_CODES.has(e.code) || attempt >= 8 || waited >= 300) throw e;
      const cap = Math.min(5 * 2 ** (attempt - 1), 300 - waited);
      // Jitter (half to full of the nominal delay) so racing readers do not retry in lockstep.
      const ms = Math.max(1, Math.floor(cap * (0.5 + Math.random() / 2)));
      sleep(ms); waited += ms;
    }
  }
}

// A copy is only a snapshot if nothing wrote to the store while it was taken. A writer that checkpoints
// (a TRUNCATE once the owner is idle, a last close that deletes the -wal) moves pages from the -wal into the
// database file between two chunks, and the copy then holds old pages of one and new pages of the other: it
// opens, queries run, and the answer matches neither state. So the size, mtime and identity of the three
// files are read before and after the copy, and a copy over a change is discarded and taken again. Any
// change retries, an appended -wal included: the exemption is not proven.
// Retries are bounded by time, not by a count: a live owner heartbeats every second and checkpoints on a timer,
// each of which changes the stamp, so a few tries a few ms apart can all land inside one slow stretch on a loaded
// host and fail together. The read keeps taking the copy again until RETRY_BUDGET_MS (1.5 heartbeats) have passed
// since its first attempt, with at least COPY_TRIES attempts. A quiet store is copied once and never waits; only
// a copy that changed retries. The worst case added to a read is the budget, plus up to about 160 ms of quietStamp's
// own window waits, plus one copy (whose busy-file retries add up to 120 ms per file), plus one backoff of at most
// 50 ms. The wait between attempts yields to the event loop (a caller's own pipe still answers a bounded request);
// each copy attempt, and quietStamp's short window waits, stay synchronous.
// `hooks.budgetMs` is a test seam.
const COPY_TRIES = 3;
const RETRY_BUDGET_MS = 1500;
const BACKOFF_CAP_MS = 50;
// A file's mtime has a granularity (about 1.5 ms on NTFS, up to 15.6 ms on power saver), so two writes inside one
// tick leave the same size and mtime. Two things cover that. The -wal header carries the checkpoint sequence and
// both salts (bytes 12 to 24), which every WAL restart changes, so a restart-and-rewrite that kept every size is
// seen. With no -wal at all the database file is written in place and there is no such header: the copy waits
// until the files' newest mtime is a full window behind the clock, so any write during the copy lands on a
// later tick and changes the stamp.
const TICK_WINDOW_MS = 20;
const stamp = p => { try { const st = fs.statSync(p, { bigint: true }); return `${st.size}:${st.mtimeNs}:${st.dev}:${st.ino}`; } catch { return 'absent'; } };
function walHeader(p) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(12);
    return b.toString('hex', 0, fs.readSync(fd, b, 0, 12, 12));
  } catch { return 'absent'; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* read-only handle */ } }
}
const stampAll = src => SUFFIXES.map(suf => stamp(src + suf)).join('|') + '|' + walHeader(src + '-wal');
// The stamp the copy is judged against. With no -wal its own mtimes must already be a full window behind the
// clock: a window checked before the stamp is not enough, since a write can land between the two and put the
// stamp's mtime in the current tick, hiding a second write of the same size during the copy. So the stamp is
// taken, and if it is too fresh the copy waits out the rest of the window and stamps again.
function quietStamp(src) {
  for (let i = 0; i < 4; i++) {
    const key = stampAll(src);
    if (key.endsWith('|absent') === false) return key; // a -wal exists: its header covers a same-tick restart
    let newest = 0;
    for (const suf of SUFFIXES) { try { newest = Math.max(newest, fs.statSync(src + suf).mtimeMs); } catch { /* absent */ } }
    const wait = Math.ceil(newest + TICK_WINDOW_MS - Date.now());
    if (wait <= 0) return key;
    sleepSync(Math.min(wait, 2 * TICK_WINDOW_MS));
  }
  return null; // never went quiet: a writer is active
}

// The copy as the read takes it. A database or -wal still refused after the retries is a coded error, not the raw fs error, so a read command
// answers with a message and a remedy as it does for a store that changed during the copy. The retries and their timings are copyWithRetry's,
// unchanged; -shm stays optional (copyWithRetry leaves it behind).
//   EBUSY            another program holds the file for a moment (a virus scanner, the search indexer, a backup tool): E_BUSY, reason 'locked'.
//   EPERM / EACCES   on Windows these are also a real permission refusal (an ACL deny on the file, or a temp folder this account cannot write), and
//                    copyShared opens the temp destination inside the same retry. The message says both possibilities and names which open failed
//                    (the fs error's `path` says: the source or the destination); E_BUSY with reason 'denied' and `side`.
// Any other fs error (disk full, a bad path) is raised as it is. The cause comes first in the message: a part's message is cut short by the panel.
function copyLocked(from, to, optional, db) {
  try { return copyWithRetry(from, to, optional); } catch (e) {
    if (!e || !BUSY.has(e.code)) throw e;
    const what = from.endsWith('-wal') ? "the store's -wal" : "the store's database";
    const tries = `${COPY_FILE_TRIES} tries over about ${COPY_FILE_WAIT_MS} ms`;
    if (e.code === 'EBUSY') {
      throw err('E_BUSY', `${what} is held by another program (EBUSY): ${from} could not be copied after ${tries}; nothing was read. A virus scanner, the search indexer or a backup tool may be reading it: try again in a moment`, { db, file: from, reason: 'locked', code: e.code });
    }
    const norm = (p) => String(p == null ? '' : p).split('\\').join('/').toLowerCase();
    const side = e.path == null ? 'unknown' : norm(e.path) === norm(to) ? 'destination' : 'source';
    const cause = side === 'destination' ? `the temp copy of ${what} cannot be written (${e.code}): another program may hold ${to}, or this account cannot write the temp folder`
      : side === 'source' ? `${what} cannot be opened (${e.code}): another program may hold it, or this account has no permission to read it`
        : `${what} could not be copied (${e.code}): another program may hold the file, or this account cannot read it or cannot write the temp copy`;
    const where = side === 'destination' ? `the temp copy ${to}` : `the file ${from}`;
    throw err('E_BUSY', `${cause}: ${where}, after ${tries}; nothing was read. Check the permissions of ${side === 'destination' ? 'the temp folder' : side === 'source' ? "the store's file" : "the store's file and of the temp folder"}, or try again in a moment if a scanner or backup tool is reading it`, { db, file: from, reason: 'denied', side, code: e.code });
  }
}

// The copy directories this process has made and not yet removed. A process can exit while one exists: the adapter's shutdown does not wait
// for a read in flight, an exit can land inside removeCopy's retry wait, and a command that abandons a slow part exits at once. A copy left
// that way holds the whole store, private notes included, and waits for a later read's sweep. So the first copy registers one `exit` handler
// that removes what is still listed here, once, synchronously, each in its own try: no retry, no wait, never throws. A directory removeCopy
// gave up on stays listed so the exit tries it once more. A killed process runs no handler: the sweep still covers that case.
// On Windows a file a database still has open cannot be deleted, and a read in flight nearly always has one open on its copy. So the code
// that opens a database on a copy also lists a function that closes it (`closeAtExit`), and the handler calls each, in its own try, before
// it removes the directory. The functions live with the copy's entry and go when the copy is removed, so nothing accumulates; closing a
// handle that is already closed fails inside its try and does nothing. Listing costs one Map lookup and one Set add, and no fs call.
const ownCopies = new Map(); // directory -> Set of functions that close a database open on it
let exitHandlerSet = false;
function removeOwnCopies() {
  for (const [dir, closers] of ownCopies) {
    for (const close of closers) { try { close(); } catch { /* already closed */ } }
    try { fs.rmSync(dir, { recursive: true, force: true }); ownCopies.delete(dir); } catch { /* held: left to the sweep */ }
  }
}
function trackCopy(dir) {
  ownCopies.set(dir, new Set());
  if (!exitHandlerSet) { exitHandlerSet = true; process.on('exit', removeOwnCopies); }
}
// Called by whatever opens a database on the copy at `dbPath` (the path withCopy handed it): `close` must close that handle synchronously.
function closeAtExit(dbPath, close) {
  const closers = ownCopies.get(path.dirname(dbPath));
  if (closers) closers.add(close);
}

async function withCopy(dataDir, fn) {
  const src = path.join(dataDir, 'memory.db');
  // BELAY_RO_TMP_ROOT is a test-only override of the temp root.
  const root = process.env.BELAY_RO_TMP_ROOT || os.tmpdir();
  sweep(root); // reclaim dead readers' leftovers (copy-sweep.cjs); never throws
  const parent = path.join(root, PARENT);
  const tmpDir = makeTmpDir(parent);
  trackCopy(tmpDir);
  const dst = path.join(tmpDir, 'memory.db');
  try {
    let present = false, settled = false, attempt = 0, copies = 0;
    const budget = hooks.budgetMs === null ? RETRY_BUDGET_MS : hooks.budgetMs, began = Date.now();
    while (!settled && (attempt < COPY_TRIES || Date.now() - began < budget)) {
      attempt++;
      const before = quietStamp(src);
      if (before === null) { await sleep(Math.min(5 * attempt, BACKOFF_CAP_MS)); continue; }
      copies++;
      present = false;
      for (const suf of SUFFIXES) {
        const copied = copyLocked(src + suf, dst + suf, suf === '-shm', src);
        if (copied && suf === '') present = true;
      }
      settled = stampAll(src) === before;
      if (!settled) {
        for (const suf of SUFFIXES) { try { fs.rmSync(dst + suf, { force: true }); } catch { /* removed with the dir */ } }
        await sleep(Math.min(5 * attempt, BACKOFF_CAP_MS));
      }
    }
    if (!settled) throw err('E_BUSY', `the store ${src} changed during each of ${copies} copies over ${Date.now() - began} ms: a writer is checkpointing or committing; nothing was read, try again`, { db: src, reason: 'copy-changed', attempts: copies });
    return await fn(dst, present ? 'copy' : 'none');
  } finally {
    await removeCopy(tmpDir);
  }
}

// Remove a read's copy. A fresh copy can be held for a moment by a scanner or indexer, and on Windows that makes the removal fail with
// EPERM (or EBUSY, EACCES, ENOTEMPTY), an error fs.rmSync's own retry option never acts on. So: three more tries after the first, after
// waits of 20, 40 and 60 ms (120 ms at worst, awaited, so the event loop is not blocked). Then give up silently and leave the copy to
// the sweep; any other error gives up at once. Never throws. Costs nothing when the removal works.
const REMOVE_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
async function removeCopy(dir, wait = sleep) {
  for (let attempt = 0; ; attempt++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); ownCopies.delete(dir); return; } catch (e) {
      if (attempt >= 3 || !e || !REMOVE_RETRY_CODES.has(e.code)) return; // temp dir, a later read's sweep clears it
    }
    await wait(20 * (attempt + 1));
  }
}

module.exports = { withCopy, closeAtExit, makeTmpDir, copyWithRetry, copyShared, removeCopy, hooks, SUFFIXES };
