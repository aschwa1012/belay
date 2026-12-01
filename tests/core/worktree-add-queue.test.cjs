'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// worktree-add-queue.test.cjs — `git worktree add` in one repository runs one at a time inside this process, and git's one
// failure that another process's half-written worktree causes ("failed to read .git/worktrees/<name>/commondir") is tried
// again, three attempts in all. The git calls are observed and, where a case needs a failure no single process can make, replaced
// at the one seam every git call passes (git.cjs `run`): an attempt's start and end are events, a held attempt is a promise the
// test releases, and a collision is git's own message after the branch it had already made. Everything else runs real git.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup } = require('./helpers.cjs');
const { makeRepo, git, guarded, rejectsCode } = require('./worktree-helpers.cjs');

const G = core('git.cjs');
const H = core('git-hooks.cjs');
const Q = core('worktree-queue.cjs');
const gtest = guarded(test);

const MESSAGE = (name) => `Preparing worktree (new branch 'x')\nfatal: failed to read .git/worktrees/${name}/commondir: No error`;
const isAdd = (args) => args[0] === 'worktree' && args[1] === 'add';
const branchOf = (args) => (args.includes('-b') ? args[args.indexOf('-b') + 1] : args[args.length - 2]);
const hasBranch = (repo, b) => git(repo, 'branch', '--list', b) !== '';
const until = (pred, what) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const tick = () => { if (pred()) resolve(); else if (Date.now() - t0 > 20000) reject(new Error(`gave up waiting for ${what}`)); else setTimeout(tick, 5); };
  tick();
});
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

let dir, realRun, events, onAdd;
// The undo of a failed add finds its tree in `git worktree list` by comparing paths as text, and git prints the long,
// link-resolved spelling: a temp folder reached by an 8.3 short name or a junction must be spelled the way git spells it.
before(() => { dir = fs.realpathSync.native(sandbox()).replace(/\\/g, '/'); });
after(() => { cleanup(dir); });

// Every `worktree add` goes to onAdd(real, cwd, args, opts, n) with n the count of adds so far; the rest goes through.
function intercept() {
  realRun = G.run;
  events = [];
  let n = 0;
  G.run = (cwd, args, opts) => (isAdd(args) ? onAdd(() => realRun(cwd, args, opts), cwd, args, opts, ++n) : realRun(cwd, args, opts));
}
const restore = () => { G.run = realRun; };
const failed = (cwd, args, text) => ({ ok: false, exit_code: 128, timed_out: false, stdout: '', stderr: text, stderr_tail: text, argv: ['git', ...args], cwd });

// A repository and a linked tree of it: two paths to one repository.
function twoPaths() {
  const repo = makeRepo(dir);
  const linked = `${dir}/linked${path.basename(repo)}`;
  git(repo, 'worktree', 'add', '--detach', linked, 'HEAD');
  const sha = git(repo, 'rev-parse', 'HEAD');
  return { repo, linked, sha, tree: (name) => `${dir}/t-${path.basename(repo)}-${name}`, add: (cwd, name, sha2 = sha) => H.mustAdd(cwd, ['worktree', 'add', '-b', name, '--', `${dir}/t-${path.basename(repo)}-${name.replace(/\//g, '-')}`, sha2], `the tree ${name} could not be added`) };
}

gtest('two adds in one repository run one after the other, whichever path to the repository they use', async () => {
  const r = twoPaths();
  await Q.keyOf(r.repo); await Q.keyOf(r.linked);
  assert.strictEqual(await Q.keyOf(r.repo), await Q.keyOf(r.linked), 'the main tree and a linked tree are one repository');
  intercept();
  let second;
  onAdd = async (real, cwd, args, opts, n) => {
    const b = branchOf(args);
    events.push(`enter ${b}`);
    if (n === 1) { second = r.add(r.linked, 'q/two'); await flush(); } // the second is asked for while the first is held in git
    try { return await real(); } finally { events.push(`exit ${b}`); }
  };
  try {
    await r.add(r.repo, 'q/one');
    await second;
  } finally { restore(); }
  assert.deepStrictEqual(events, ['enter q/one', 'exit q/one', 'enter q/two', 'exit q/two']);
});

gtest('adds in different repositories overlap', async () => {
  const a = twoPaths(), b = twoPaths();
  await Q.keyOf(a.repo); await Q.keyOf(b.repo);
  assert.notStrictEqual(await Q.keyOf(a.repo), await Q.keyOf(b.repo));
  intercept();
  let release; const held = new Promise((r) => { release = r; });
  let other;
  onAdd = async (real, cwd, args, opts, n) => {
    const name = branchOf(args);
    events.push(`enter ${name}`);
    if (n === 1) { other = b.add(b.repo, 'q/b'); await held; } // the first stays inside git until the other repository's add has started
    try { return await real(); } finally { events.push(`exit ${name}`); }
  };
  try {
    const first = a.add(a.repo, 'q/a');
    await until(() => events.includes('enter q/b'), 'the add in the other repository to start while the first is held');
    release();
    await first; await other;
  } finally { restore(); }
  assert.deepStrictEqual(events.slice(0, 2), ['enter q/a', 'enter q/b']);
});

gtest('an add that fails releases the queue and is not tried again', async () => {
  const r = twoPaths();
  await Q.keyOf(r.repo); await Q.keyOf(r.linked);
  intercept();
  let second;
  onAdd = async (real, cwd, args, opts, n) => {
    events.push(`enter ${branchOf(args)}`);
    if (n === 1) { second = r.add(r.linked, 'q/after'); await flush(); return failed(cwd, args, 'fatal: not a thing git does'); }
    return real();
  };
  try {
    const e = await rejectsCode(r.add(r.repo, 'q/bad'), 'E_GIT');
    assert.match(e.message, /could not be added/);
    await second;
    await r.add(r.repo, 'q/alone');
  } finally { restore(); }
  assert.deepStrictEqual(events, ['enter q/bad', 'enter q/after', 'enter q/alone'], 'no retry of a failure that is not git reading half-written files');
  assert.ok(hasBranch(r.repo, 'q/after') && hasBranch(r.repo, 'q/alone'));
});

gtest('the rollback of a failed add runs inside its turn, before the next add in the repository starts', async () => {
  const r = twoPaths();
  fs.mkdirSync(path.join(r.repo, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(r.repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); // a hook that exists: the failure may be its doing, so the undo runs
  await Q.keyOf(r.repo); await Q.keyOf(r.linked);
  intercept();
  let second;
  onAdd = async (real, cwd, args, opts, n) => {
    events.push(`enter ${branchOf(args)}`);
    if (n === 1) { second = r.add(r.linked, 'q/next'); return failed(cwd, args, 'fatal: a hook said no'); }
    return real();
  };
  try {
    const undo = async () => { events.push('undo start'); await flush(); events.push('undo end'); return { undone: true }; };
    const first = H.mustAdd(r.repo, ['worktree', 'add', '-b', 'q/hooked', '--', r.tree('hooked'), r.sha], 'the hooked tree could not be added', undo);
    const e = await rejectsCode(first, 'E_GIT');
    assert.deepStrictEqual(e.detail.rollback, { undone: true });
    await second;
  } finally { restore(); }
  assert.deepStrictEqual(events, ['enter q/hooked', 'undo start', 'undo end', 'enter q/next']);
});

// The collision git reports, as it happens: the branch is made, then the other worktree's file is read empty.
const collide = (r, cwd, args, name = 'other') => { git(r.repo, 'branch', branchOf(args), r.sha); return failed(cwd, args, MESSAGE(name)); };

gtest('git reading another tree half written is tried again: the failed attempt\'s branch is gone first, and the add succeeds', async () => {
  const r = twoPaths();
  intercept();
  const seen = [];
  onAdd = async (real, cwd, args, opts, n) => {
    seen.push({ n, t: Date.now(), branch_there: hasBranch(r.repo, 'q/retry') });
    return n === 1 ? collide(r, cwd, args) : real();
  };
  try { await r.add(r.repo, 'q/retry'); } finally { restore(); }
  assert.strictEqual(seen.length, 2);
  assert.strictEqual(seen[1].branch_there, false, 'the branch the failed attempt made was deleted before the next attempt');
  assert.ok(seen[1].t - seen[0].t >= 40, `the second attempt waited (${seen[1].t - seen[0].t} ms)`);
  assert.ok(hasBranch(r.repo, 'q/retry') && fs.existsSync(r.tree('q-retry')), 'the second attempt made the tree');
});

gtest('real git over another tree\'s empty commondir: the failed attempt\'s branch is deleted though git cannot list worktrees, and the retry proceeds', async () => {
  const r = twoPaths();
  const ghost = path.join(r.repo, '.git', 'worktrees', 'ghost');
  fs.mkdirSync(ghost, { recursive: true });
  fs.writeFileSync(path.join(ghost, 'locked'), 'initializing\n');
  fs.writeFileSync(path.join(ghost, 'gitdir'), `${dir}/ghost-tree/.git\n`);
  fs.writeFileSync(path.join(ghost, 'HEAD'), `${'0'.repeat(40)}\n`);
  fs.writeFileSync(path.join(ghost, 'commondir'), ''); // created, not yet written: what a half-made tree looks like
  intercept();
  const seen = [];
  onAdd = async (real, cwd, args, opts, n) => {
    if (n === 2) fs.rmSync(ghost, { recursive: true, force: true }); // the other process has finished by the second attempt
    const out = await real();
    seen.push({ n, ok: out.ok, stderr: out.stderr_tail });
    return out;
  };
  try { await r.add(r.repo, 'q/ghost'); } finally { restore(); }
  assert.strictEqual(seen[0].ok, false);
  assert.match(seen[0].stderr, /failed to read .*worktrees\/ghost\/commondir/);
  assert.strictEqual(seen.length, 2, 'one retry');
  assert.strictEqual(seen[1].ok, true, 'the add found no branch of the failed attempt in its way');
  assert.ok(fs.existsSync(r.tree('q-ghost')));
});

gtest('a hook that rejects the add with git\'s collision text on its stderr is a hook rejection: undone, never tried again, its branch not deleted behind it', async () => {
  const r = twoPaths();
  const hooks = path.join(r.repo, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\necho "fatal: failed to read .git/worktrees/other/commondir: No error" >&2\nexit 1\n', { mode: 0o755 });
  const wtPath = r.tree('q-hookmsg');
  intercept();
  let adds = 0;
  onAdd = (real) => { adds++; return real(); };
  let e;
  try {
    e = await rejectsCode(H.mustAdd(r.repo, ['worktree', 'add', '-b', 'q/hookmsg', '--', wtPath, r.sha], 'the hooked tree could not be added',
      () => core('methods-worktree.cjs').undoAdd(r.repo, { path: wtPath, branch: 'q/hookmsg' }, r.sha)), 'E_GIT');
  } finally { restore(); }
  assert.strictEqual(adds, 1, 'one attempt');
  assert.match(e.message, /your post-checkout hook rejected the hooked tree/);
  assert.strictEqual(e.detail.attempts, undefined);
  // A failure prints what the undo said and what git lists (a path the undo cannot match with git's listing is `kept`).
  const seenBy = `undo: ${JSON.stringify(e.detail.rollback)}; ${git(r.repo, '--version')}; worktrees: ${git(r.repo, 'worktree', 'list', '--porcelain').replace(/\n/g, ' | ')}`;
  assert.strictEqual(e.detail.rollback && e.detail.rollback.worktree_removed, true, `the existing undo removed the tree (${seenBy})`);
  assert.strictEqual(fs.existsSync(wtPath), false, `no folder left (${seenBy})`);
  assert.strictEqual(hasBranch(r.repo, 'q/hookmsg'), false, `no branch left (${seenBy})`);
  const admin = path.join(r.repo, '.git', 'worktrees');
  assert.deepStrictEqual(fs.readdirSync(admin).filter((n) => n.startsWith('t-')), [], `no admin directory left (${seenBy})`);
});

gtest('the queue is not held while a retry waits: an add already in line goes first', async () => {
  const r = twoPaths();
  await Q.keyOf(r.repo); await Q.keyOf(r.linked);
  intercept();
  let other;
  onAdd = async (real, cwd, args, opts, n) => {
    const b = branchOf(args);
    events.push(`enter ${b}`);
    if (n === 1) { other = r.add(r.linked, 'q/other'); await flush(); return collide(r, cwd, args); }
    try { return await real(); } finally { events.push(`exit ${b}`); }
  };
  try { await r.add(r.repo, 'q/waits'); await other; } finally { restore(); }
  assert.deepStrictEqual(events, ['enter q/waits', 'enter q/other', 'exit q/other', 'enter q/waits', 'exit q/waits']);
});

gtest('a branch that existed before the add is never deleted, and its collision is not tried again', async () => {
  const r = twoPaths();
  git(r.repo, 'branch', 'q/keep', r.sha);
  intercept();
  let calls = 0;
  onAdd = async (real, cwd, args) => { calls++; return failed(cwd, args, MESSAGE('other')); };
  try { await rejectsCode(r.add(r.repo, 'q/keep'), 'E_GIT'); } finally { restore(); }
  assert.strictEqual(calls, 1);
  assert.ok(hasBranch(r.repo, 'q/keep'));
});

gtest('a collision that never clears fails E_GIT after three attempts, names them, and leaves no branch, folder or row of it', async () => {
  const r = twoPaths();
  intercept();
  let calls = 0;
  onAdd = async (real, cwd, args) => { calls++; return collide(r, cwd, args); };
  let e;
  try { e = await rejectsCode(r.add(r.repo, 'q/never'), 'E_GIT'); } finally { restore(); }
  assert.strictEqual(calls, 3);
  assert.match(e.message, /the tree q\/never could not be added/);
  assert.match(e.message, /tried 3 times/);
  assert.deepStrictEqual(e.detail.attempts.map((a) => [a.attempt, a.branch_deleted]), [[1, true], [2, true], [3, true]]);
  assert.strictEqual(hasBranch(r.repo, 'q/never'), false);
  assert.strictEqual(fs.existsSync(r.tree('q-never')), false);
  assert.strictEqual(git(r.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 2, 'only the repository and its linked tree');
});

gtest('a detached add (no branch of its own) is tried again the same way', async () => {
  const r = twoPaths();
  intercept();
  let calls = 0;
  onAdd = async (real, cwd, args) => { calls++; return calls === 1 ? failed(cwd, args, MESSAGE('gone')) : real(); };
  try { await H.mustAdd(r.repo, ['worktree', 'add', '--detach', '--', r.tree('detached'), r.sha], 'the temporary tree could not be added'); } finally { restore(); }
  assert.strictEqual(calls, 2);
  assert.ok(fs.existsSync(r.tree('detached')));
});
