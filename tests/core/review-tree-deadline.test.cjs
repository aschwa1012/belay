'use strict';
// review-tree-deadline.test.cjs -- a review's hand-back snapshot has ONE deadline, well inside the 30 s the client waits for lease.release: the listing's
// hashing and the clean proof's hashing share it, so a stalled hash-object cannot cost two budgets. The stall is injected through the engine's safeGit (wrapped
// before review-tree.cjs loads) and advances a fake clock by the bound each stalled call was given, so nothing here sleeps.
require('../helpers/git-env.cjs');
const gs = require('../../src/core/git-safe.cjs');
const real = gs.safeGit;
let stall = false;
let calls = [];
let clock = 0;
gs.safeGit = async (args, cwd, bound, ...rest) => {
  if (stall && args[0] === 'hash-object') {
    calls.push({ files: args.length - 2, bound });
    clock += bound; // the call used up its whole bound, then timed out
    return { executable: true, exit_code: null, timed_out: true, stdout: '', stderr: '' };
  }
  return real(args, cwd, bound, ...rest);
};
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const RT = require('../../src/core/review-tree.cjs');
const { WRITE_TIMEOUT_MS } = require('../../src/core/call-limits.cjs');

const repo = () => {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/belay-deadline-`).split('\\').join('/');
  const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  g('init', '-q'); g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't'); g('config', 'core.autocrlf', 'false');
  fs.writeFileSync(`${dir}/a.txt`, 'committed\n');
  g('add', 'a.txt'); g('commit', '-q', '-m', 'base');
  return { dir, g };
};

test('the deadline is well inside the client\'s wait for lease.release and task.assign', () => {
  assert.ok(RT.SNAPSHOT_BUDGET_MS <= WRITE_TIMEOUT_MS - 5000, `${RT.SNAPSHOT_BUDGET_MS} against ${WRITE_TIMEOUT_MS}`);
});

test('a stalled hash in the listing and another in the clean proof together stay inside the one deadline, and the hand-back is unread', async () => {
  const { dir, g } = repo();
  try {
    fs.writeFileSync(`${dir}/a.txt`, 'the builder left this\n'); // the builder's leftover edit
    fs.writeFileSync(`${dir}/u.txt`, 'untracked\n');
    const grant = await RT.snapshot(dir, { blobs: true });
    assert.ok(grant.blobs && typeof grant.blobs['a.txt'] === 'string' && typeof grant.blobs['u.txt'] === 'string');
    g('checkout', '--', 'a.txt'); // the reviewer tests the committed head: a.txt drops out of the listing and needs the clean proof
    stall = true; calls = []; clock = 0;
    const now = await RT.handBackSnapshot(grant, { now: () => clock });
    stall = false;
    assert.ok(calls.length >= 1, 'the hash was reached');
    assert.ok(clock <= RT.SNAPSHOT_BUDGET_MS, `the snapshot took ${clock} ms of the clock, past its ${RT.SNAPSHOT_BUDGET_MS} ms deadline (${JSON.stringify(calls)})`);
    assert.ok(clock < WRITE_TIMEOUT_MS, 'inside the client\'s wait');
    assert.ok(calls.every((c) => c.bound > 0 && c.bound <= 15000));
    const cmp = RT.compare(grant, now);
    assert.strictEqual(cmp.author, 'unread', 'what was not read in time is unread, an author');
  } finally { stall = false; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the clean proof reads the commit the snapshot read as HEAD, not a HEAD that moved after it', async () => {
  const { dir, g } = repo();
  try {
    const first = String(g('rev-parse', 'HEAD')).trim();
    const before = await RT.headOf(dir, ['a.txt'], null, null, first);
    fs.writeFileSync(`${dir}/a.txt`, 'a later commit\n');
    g('commit', '-q', '-am', 'later'); // HEAD moves between the snapshot's read of it and the proof
    const proof = await RT.cleanProof(dir, ['a.txt'], null, null, first);
    assert.strictEqual(proof['a.txt'].head, before['a.txt'], 'the entry of the commit the snapshot read');
    assert.notStrictEqual((await RT.headOf(dir, ['a.txt'], null))['a.txt'], before['a.txt'], 'HEAD itself now holds another blob');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('once the deadline has passed no further git call is made and the snapshot says so', async () => {
  const { dir } = repo();
  try {
    let t = 0;
    const deadline = { at: 100, now: () => t };
    t = 200; // already past
    stall = true; calls = [];
    const now = await RT.snapshot(dir, { blobs: true, deadline });
    stall = false;
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(now.head, null);
    assert.match(String(now.error), /deadline/);
  } finally { stall = false; fs.rmSync(dir, { recursive: true, force: true }); }
});
