'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// copy-read-remove-retry.test.cjs — a read's temp copy is removed with a bounded retry of belay's own: EPERM, EBUSY, EACCES and ENOTEMPTY
// are waited out (three more tries, after 20, 40 and 60 ms), any other error is not retried, and a copy held past the retries is left for
// the sweep without throwing. The last case holds a real file open without delete sharing (Windows only); the others make fs.rmSync
// fail, with the wait injected, so nothing sleeps and nothing depends on timing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { withCopy, removeCopy } = require('../../src/core/copy-read.cjs');

function scratch() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-copy-rm-')).split('\\').join('/');
  return { base, close() { fs.rmSync(base, { recursive: true, force: true }); } };
}

// Make fs.rmSync of a path matching `re` throw `code` for the first `n` calls (Infinity: always), then do the real removal.
function failing(re, n, code) {
  const real = fs.rmSync;
  const st = { calls: 0, restore() { fs.rmSync = real; } };
  fs.rmSync = function (p, ...rest) {
    if (!re.test(String(p).split('\\').join('/'))) return real.call(this, p, ...rest);
    st.calls += 1;
    if (st.calls <= n) { const e = new Error(`${code}: injected, rmdir '${p}'`); e.code = code; throw e; }
    return real.call(this, p, ...rest);
  };
  return st;
}

const COPY = /belay-ro\/\d+-[A-Za-z0-9]+$/;

function copyDir(base) {
  const dir = `${base}/belay-ro/1234-abcdef`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/memory.db`, 'x');
  fs.writeFileSync(`${dir}/memory.db-wal`, 'y');
  return dir;
}

const waits = () => { const w = []; return { w, wait: async (ms) => { w.push(ms); } }; };

test('a copy held for one to three attempts is removed, after waits of 20, 40 and 60 ms', async () => {
  for (const n of [1, 2, 3]) {
    const s = scratch();
    const dir = copyDir(s.base);
    const f = failing(COPY, n, 'EPERM');
    const { w, wait } = waits();
    try {
      await removeCopy(dir, wait);
      assert.strictEqual(fs.existsSync(dir), false, `held for ${n} attempts: the copy is gone`);
      assert.strictEqual(f.calls, n + 1);
      assert.deepStrictEqual(w, [20, 40, 60].slice(0, n));
    } finally { f.restore(); s.close(); }
  }
});

test('every retryable code is retried', async () => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']) {
    const s = scratch();
    const dir = copyDir(s.base);
    const f = failing(COPY, 1, code);
    try {
      await removeCopy(dir, waits().wait);
      assert.strictEqual(fs.existsSync(dir), false, code);
      assert.strictEqual(f.calls, 2, code);
    } finally { f.restore(); s.close(); }
  }
});

test('a copy held for every attempt: four tries, the waits total 120 ms, nothing is thrown, the copy is left', async () => {
  const s = scratch();
  const dir = copyDir(s.base);
  const f = failing(COPY, Infinity, 'EPERM');
  const { w, wait } = waits();
  try {
    await removeCopy(dir, wait);
    assert.strictEqual(f.calls, 4);
    assert.deepStrictEqual(w, [20, 40, 60]);
    assert.strictEqual(fs.existsSync(dir), true);
  } finally { f.restore(); s.close(); }
});

test('another error is not retried and not thrown', async () => {
  const s = scratch();
  const dir = copyDir(s.base);
  const f = failing(COPY, Infinity, 'EIO');
  const { w, wait } = waits();
  try {
    await removeCopy(dir, wait);
    assert.strictEqual(f.calls, 1);
    assert.deepStrictEqual(w, []);
    assert.strictEqual(fs.existsSync(dir), true);
  } finally { f.restore(); s.close(); }
});

test('withCopy: a copy held for two attempts is gone after the read, and the read answers', async () => {
  const s = scratch();
  const dir = `${s.base}/store`, root = `${s.base}/tmp`;
  fs.mkdirSync(dir); fs.mkdirSync(root);
  const db = new DatabaseSync(`${dir}/memory.db`);
  db.exec('CREATE TABLE t(a); INSERT INTO t VALUES (1), (2);');
  db.close();
  const saved = process.env.BELAY_RO_TMP_ROOT;
  process.env.BELAY_RO_TMP_ROOT = root;
  const f = failing(COPY, 2, 'EPERM');
  try {
    const rows = await withCopy(dir, async (copy) => { const d = new DatabaseSync(copy); try { return d.prepare('SELECT a FROM t ORDER BY a').all().map((r) => r.a); } finally { d.close(); } });
    assert.deepStrictEqual(rows, [1, 2]);
    assert.strictEqual(f.calls, 3);
    assert.deepStrictEqual(fs.readdirSync(`${root}/belay-ro`), []);
  } finally {
    f.restore();
    if (saved === undefined) delete process.env.BELAY_RO_TMP_ROOT; else process.env.BELAY_RO_TMP_ROOT = saved;
    s.close();
  }
});

// A real hold: another process opens a file of the copy without delete sharing, so deleting it fails. The test controls the release: the
// first wait of the removal tells the holder to let go and returns once the holder has said "released". Windows only (elsewhere a held
// file can be deleted). Every wait on the holder has a 90 s guard.
test('a real hold without delete sharing is waited out', { skip: process.platform !== 'win32' }, async () => {
  const s = scratch();
  const dir = copyDir(s.base);
  const script = `${s.base}/hold.ps1`;
  fs.writeFileSync(script, [
    'param([string]$File)',
    '$f = [System.IO.File]::Open($File, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)',
    "[Console]::Out.WriteLine('held'); [Console]::Out.Flush()",
    '[void][Console]::In.ReadLine()',
    '$f.Close()',
    "[Console]::Out.WriteLine('released'); [Console]::Out.Flush()",
  ].join('\r\n'));
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, `${dir}/memory.db`], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  let seen = '';
  const waiting = [];
  child.stdout.on('data', (b) => { seen += b.toString(); for (const x of waiting.slice()) x.check(); });
  const line = (l) => new Promise((resolve, reject) => {
    const x = { check() { if (seen.split(/\r?\n/).includes(l)) { clearTimeout(guard); waiting.splice(waiting.indexOf(x), 1); resolve(); } } };
    const guard = setTimeout(() => reject(new Error(`no "${l}" line from the holder; saw: ${JSON.stringify(seen)}`)), 90000);
    waiting.push(x); x.check();
  });
  const exited = new Promise((r) => child.on('close', r));
  try {
    await line('held');
    let waited = 0;
    await removeCopy(dir, async () => {
      waited += 1;
      if (waited === 1) { child.stdin.write('go\r\n'); await line('released'); }
    });
    assert.ok(waited >= 1, 'the first removal failed on the hold');
    assert.strictEqual(fs.existsSync(dir), false, 'the copy is gone once the holder let go');
  } finally {
    try { child.stdin.end(); } catch { /* closed */ }
    const guard = setTimeout(() => child.kill(), 30000);
    await exited; clearTimeout(guard);
    s.close();
  }
});
