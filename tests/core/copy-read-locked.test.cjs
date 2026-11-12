'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// copy-read-locked.test.cjs — a database or -wal that another program holds past the copy's retries is the coded error E_BUSY with reason
// 'locked' (db, file, code), not a raw EBUSY; busy then free succeeds; a -shm that stays busy is left behind and the read answers. The refusal is
// injected into fs.openSync (how the copy opens its source), deterministically: no load, no second process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { withCopy } = require('../../src/core/copy-read.cjs');

function liveStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-copy-locked-')).split('\\').join('/');
  const db = new DatabaseSync(`${dir}/memory.db`);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(a); INSERT INTO t VALUES (1), (2);'); // left open: the -wal is live and holds the rows
  return { dir, close() { try { db.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); } };
}

// (Only the copy's own open is refused: the stamp reads the -wal header through the same call, and that read must not count.)
// Refuse opens of a store file ending `suffix` for reading with `code`: the first `n`, or all. Returns { count(), restore() }.
// With `dest`, it is the copy's open of its TEMP DESTINATION (a file ending `suffix` outside `dir`, opened for writing) that is refused. The error carries `path`, as fs errors do.
function refuse(dir, suffix, { n = Infinity, code = 'EBUSY', dest = false } = {}) {
  const open = fs.openSync;
  let count = 0;
  fs.openSync = function (p, ...rest) {
    const s = String(p).split('\\').join('/');
    const hit = dest ? rest[0] === 'w' && !s.startsWith(dir) && s.endsWith(suffix) : rest[0] === 'r' && s.startsWith(dir) && s.endsWith(suffix);
    if (hit && count < n && new Error().stack.includes('copyShared')) { count += 1; const e = new Error(`${code}: operation not permitted, open '${p}'`); e.code = code; e.path = p; throw e; }
    return open.call(this, p, ...rest);
  };
  return { count: () => count, restore() { fs.openSync = open; } };
}

const read = (dir) => withCopy(dir, async (copy) => { const d = new DatabaseSync(copy); try { return d.prepare('SELECT a FROM t ORDER BY a').all().map((r) => r.a); } finally { d.close(); } });

test('the database busy past the retries: E_BUSY locked, naming the file, the code and what to do', async () => {
  const s = liveStore();
  const r = refuse(s.dir, 'memory.db');
  try {
    await assert.rejects(read(s.dir), (e) => {
      assert.strictEqual(e.code, 'E_BUSY');
      assert.strictEqual(e.detail.reason, 'locked');
      assert.ok(String(e.detail.file).endsWith('memory.db'));
      assert.strictEqual(e.detail.code, 'EBUSY');
      assert.match(e.message, /held by another program/);
      assert.match(e.message, /try again/);
      assert.match(e.message.slice(0, 100), /^the store's database is held by another program \(EBUSY\)/, 'the cause is in the first 100 characters: ' + e.message.slice(0, 100));
      return true;
    });
    assert.strictEqual(r.count(), 4, 'the retries are unchanged: four attempts');
  } finally { r.restore(); s.close(); }
});

test('the -wal busy past the retries: the same coded error (a copy without its frames would be stale, so it is not skipped)', async () => {
  const s = liveStore();
  assert.ok(fs.existsSync(`${s.dir}/memory.db-wal`));
  const r = refuse(s.dir, '-wal');
  try {
    await assert.rejects(read(s.dir), (e) => e.code === 'E_BUSY' && e.detail.reason === 'locked' && String(e.detail.file).endsWith('-wal') && /^the store's -wal is held by another program \(EBUSY\)/.test(e.message.slice(0, 100)));
    assert.strictEqual(r.count(), 4);
  } finally { r.restore(); s.close(); }
});

test('EPERM and EACCES on the source: reason denied, side source, both possibilities named, the cause in the first 100 characters', async () => {
  const s = liveStore();
  for (const code of ['EPERM', 'EACCES']) {
    const r = refuse(s.dir, 'memory.db', { code });
    try {
      await assert.rejects(read(s.dir), (e) => {
        assert.strictEqual(e.code, 'E_BUSY');
        assert.deepStrictEqual([e.detail.reason, e.detail.side, e.detail.code], ['denied', 'source', code]);
        assert.match(e.message.slice(0, 100), new RegExp("^the store's database cannot be opened \\(" + code + "\\): another program may hold it"), e.message.slice(0, 100));
        assert.match(e.message, /no permission to read it/);
        assert.match(e.message, /Check the permissions of the store's file/);
        assert.doesNotMatch(e.message, /virus scanner.*try again in a moment$/, 'not the EBUSY text');
        return true;
      });
      assert.strictEqual(r.count(), 4, 'the retries are the same');
    } finally { r.restore(); }
  }
  s.close();
});

test('EPERM on the temp destination: it is said to be the destination, not the store held by another program', async () => {
  const s = liveStore();
  const r = refuse(s.dir, 'memory.db', { code: 'EPERM', dest: true });
  try {
    await assert.rejects(read(s.dir), (e) => {
      assert.strictEqual(e.code, 'E_BUSY');
      assert.deepStrictEqual([e.detail.reason, e.detail.side], ['denied', 'destination']);
      assert.match(e.message.slice(0, 100), /^the temp copy of the store's database cannot be written \(EPERM\)/, e.message.slice(0, 100));
      assert.match(e.message, /cannot write the temp folder/);
      assert.match(e.message, /Check the permissions of the temp folder/);
      return true;
    });
  } finally { r.restore(); s.close(); }
});

test('the -wal denied reads as the -wal; an error without a path says it could be either side; another error is raised as it is', async () => {
  const s = liveStore();
  let r = refuse(s.dir, '-wal', { code: 'EACCES' });
  try { await assert.rejects(read(s.dir), (e) => /^the store's -wal cannot be opened \(EACCES\)/.test(e.message.slice(0, 100)) && e.detail.reason === 'denied'); } finally { r.restore(); }
  const open = fs.openSync;
  fs.openSync = function (p, ...rest) { const x = String(p).split('\\').join('/'); if (rest[0] === 'r' && x.startsWith(s.dir) && x.endsWith('memory.db') && new Error().stack.includes('copyShared')) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; } return open.call(this, p, ...rest); };
  try { await assert.rejects(read(s.dir), (e) => e.detail.side === 'unknown' && /cannot read it or cannot write the temp copy/.test(e.message)); } finally { fs.openSync = open; }
  r = refuse(s.dir, 'memory.db', { code: 'ENOSPC' });
  try { await assert.rejects(read(s.dir), (e) => e.code === 'ENOSPC'); } finally { r.restore(); s.close(); }
});

test('busy then free: the read succeeds with the rows in the -wal, and the first refusals were retried', async () => {
  const s = liveStore();
  const rd = refuse(s.dir, 'memory.db', { n: 2 }), rw = refuse(s.dir, '-wal', { n: 1 });
  try {
    assert.deepStrictEqual(await read(s.dir), [1, 2]);
    assert.deepStrictEqual([rd.count(), rw.count()], [2, 1]);
  } finally { rd.restore(); rw.restore(); s.close(); }
});

test('a -shm that stays busy is left behind and the read still answers', async () => {
  const s = liveStore();
  const r = refuse(s.dir, '-shm');
  try {
    assert.deepStrictEqual(await read(s.dir), [1, 2]);
    assert.ok(r.count() === 0 || r.count() === 4, 'refused every try, or the store had no -shm to copy');
  } finally { r.restore(); s.close(); }
});
