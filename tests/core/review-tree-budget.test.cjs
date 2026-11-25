'use strict';
// review-tree-budget.test.cjs -- the hashing of one snapshot has one budget. A batch hash that TIMED OUT is not retried file by file (that was up to 15 s per file),
// a batch that merely FAILED is retried only while the budget lasts, and what is left is unread (an author). The git calls are counted through a seam (the
// engine's safeGit wrapped before review-tree.cjs loads) and the clock is a fake one the wrapper advances, so nothing here sleeps.
require('../helpers/git-env.cjs');
const gs = require('../../src/core/git-safe.cjs');
const real = gs.safeGit;
let mode = null; // null | 'timeout' | 'fail'
let calls = [];
let clock = 0;
gs.safeGit = async (args, cwd, bound, ...rest) => {
  if (mode && args[0] === 'hash-object') {
    calls.push({ files: args.length - 2, bound });
    clock += bound; // the call used up its whole bound
    return mode === 'timeout' ? { executable: true, exit_code: null, timed_out: true, stdout: '', stderr: '' } : { executable: true, exit_code: 128, timed_out: false, stdout: '', stderr: 'injected' };
  }
  if (args[0] === 'hash-object') calls.push({ files: args.length - 2, bound }); // a real call is counted too
  return real(args, cwd, bound, ...rest);
};
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const RT = require('../../src/core/review-tree.cjs');

const mk = (n) => {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/belay-budget-`).split('\\').join('/');
  const paths = [];
  for (let i = 0; i < n; i++) { fs.writeFileSync(`${dir}/f${i}.txt`, `${i}\n`); paths.push(`f${i}.txt`); }
  return { dir, paths };
};
const run = async (m, n) => {
  const { dir, paths } = mk(n);
  mode = m; calls = []; clock = 0;
  try { return { out: await RT.blobsOf(dir, paths, null, { now: () => clock }), paths }; } finally { mode = null; fs.rmSync(dir, { recursive: true, force: true }); }
};

test('a batch hash that timed out is one call, every path unread, and no per-file retry', async () => {
  const r = await run('timeout', 50);
  assert.strictEqual(calls.length, 1, `${calls.length} hash calls`);
  assert.ok(clock <= 15000, `waited ${clock} ms`);
  assert.deepStrictEqual(Object.values(r.out), r.paths.map(() => null));
});

test('a batch that failed is retried file by file only while the one budget lasts; the rest are unread', async () => {
  const r = await run('fail', 50);
  assert.ok(calls.length < 10, `${calls.length} hash calls for 50 files`);
  assert.ok(clock <= 45000, `waited ${clock} ms`);
  assert.ok(calls.slice(1).every((c) => c.bound <= 15000));
  assert.deepStrictEqual(Object.values(r.out), r.paths.map(() => null), 'every path is unread, none is guessed');
});

for (const n of [5, 60, 100]) {
  test(`a batch of ${n} files that works is exactly one hash call`, async () => {
    const { dir, paths } = mk(n);
    calls = [];
    try {
      const out = await RT.blobsOf(dir, paths, null);
      assert.ok(Object.values(out).every((v) => /^[0-9a-f]{40,64}$/.test(v)));
      assert.strictEqual(Object.keys(out).length, n);
      assert.deepStrictEqual(calls.map((c) => c.files), [n], `${calls.length} hash calls for ${n} files`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
