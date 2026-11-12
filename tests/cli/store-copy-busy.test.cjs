'use strict';
require('../helpers/tmp.cjs');
// store-copy-busy.test.cjs — a test helper's copy of a live store survives a busy sidecar the way the product's read does (src/core/copy-read.cjs):
// the first attempt to open `-shm` (or the database) is refused EBUSY, deterministically, and the helper still returns the rows. A -shm that
// stays busy is left behind; a database that stays busy is raised, as in the product. The refusal is injected into fs.openSync and
// fs.copyFileSync (the two ways a copy can open its source), so no load and no second process is needed.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { copyStore } = require('../helpers/store-copy.cjs');
const { readStoreCopy } = require('./stop-helpers.cjs');

function liveStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-store-copy-busy-')).split('\\').join('/');
  const db = new DatabaseSync(`${dir}/memory.db`);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(a); INSERT INTO t VALUES (1), (2), (3);'); // left open: the -wal and -shm are live
  return { dir, db, close() { try { db.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); } };
}

// Refuse the first `n` opens (or copies) of a path ending `suffix` with EBUSY; `always` refuses every one. Returns { refused(), restore() }.
function refuse(suffix, { n = 1, always = false } = {}) {
  const open = fs.openSync, copy = fs.copyFileSync;
  let count = 0;
  const hit = (p) => String(p).endsWith(suffix) && (suffix !== '' ? true : String(p).endsWith('memory.db')) && (always || count < n);
  const busy = (p) => { count += 1; const e = new Error(`EBUSY: resource busy or locked, open '${p}'`); e.code = 'EBUSY'; return e; };
  fs.openSync = function (p, ...rest) { if (rest[0] === 'r' && hit(p)) throw busy(p); return open.call(this, p, ...rest); };
  fs.copyFileSync = function (src, ...rest) { if (hit(src)) throw busy(src); return copy.call(this, src, ...rest); };
  return { refused: () => count, restore() { fs.openSync = open; fs.copyFileSync = copy; } };
}

const rowsOf = (file) => { const d = new DatabaseSync(file); try { return d.prepare('SELECT a FROM t ORDER BY a').all().map((r) => r.a); } finally { d.close(); } };

test('the first copy of -shm refused EBUSY is retried: the helper returns the rows', () => {
  const s = liveStore();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-store-copy-out-'));
  const r = refuse('-shm', { n: 1 });
  try {
    assert.strictEqual(copyStore(`${s.dir}/memory.db`, `${out}/memory.db`), true);
    assert.strictEqual(r.refused(), 1, 'the refusal was injected once and met');
    assert.deepStrictEqual(rowsOf(`${out}/memory.db`), [1, 2, 3]);
  } finally { r.restore(); fs.rmSync(out, { recursive: true, force: true }); s.close(); }
});

test('a -shm that stays busy is left behind and the copy still reads; the database that stays busy is raised', () => {
  const s = liveStore();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-store-copy-out-'));
  let r = refuse('-shm', { always: true });
  try {
    assert.strictEqual(copyStore(`${s.dir}/memory.db`, `${out}/memory.db`), true);
    assert.ok(!fs.existsSync(`${out}/memory.db-shm`), 'a busy -shm is not copied: SQLite rebuilds it from the -wal');
    assert.deepStrictEqual(rowsOf(`${out}/memory.db`), [1, 2, 3]);
  } finally { r.restore(); }
  r = refuse('', { always: true });
  try { assert.throws(() => copyStore(`${s.dir}/memory.db`, `${out}/again.db`), (e) => e.code === 'EBUSY'); } finally { r.restore(); fs.rmSync(out, { recursive: true, force: true }); s.close(); }
});

test('stop-helpers readStoreCopy (what the budget-pause test reads the run row with) survives the first -shm copy refused EBUSY', () => {
  const s = liveStore();
  const r = refuse('-shm', { n: 1 });
  try {
    const got = readStoreCopy(s.dir, (db) => db.prepare('SELECT a FROM t ORDER BY a').all().map((x) => x.a));
    assert.deepStrictEqual(got, [1, 2, 3]);
    assert.strictEqual(r.refused(), 1);
  } finally { r.restore(); s.close(); }
});

test('the invariant check copies the database and the -wal as required: a -wal that stays busy raises, a busy then free one is copied', () => {
  const { openCopy } = require('../helpers/store-invariants.cjs');
  const s = liveStore();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-inv-scratch-'));
  try {
    assert.ok(fs.existsSync(`${s.dir}/memory.db-wal`), 'the live store has its -wal');
    let r = refuse('-wal', { always: true });
    try { assert.throws(() => openCopy(`${s.dir}/memory.db`, scratch), (e) => e.code === 'EBUSY', 'reading a store without its uncommitted frames could pass on stale data'); } finally { r.restore(); }
    r = refuse('-wal', { n: 1 });
    try {
      const c = openCopy(`${s.dir}/memory.db`, scratch);
      try { assert.deepStrictEqual(c.db.prepare('SELECT a FROM t ORDER BY a').all().map((x) => x.a), [1, 2, 3], 'the frames in the -wal are in the copy'); } finally { c.close(); }
      assert.strictEqual(r.refused(), 1);
    } finally { r.restore(); }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); s.close(); }
});
