'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// review-tree-reverted.test.cjs -- a reviewer is an author of the work on a branch only when content it wrote is, or cannot be ruled out to be, in a head that
// is judged (review-cover.cjs, review-tree.cjs classify, review-left.cjs). `tree_changed` stays the flag it was; the authorship is its own fact, decided by
// content: a path back to its committed state (working file and index) at the hand-back is not left; a left path is an author, and a commit that took it is named. Real core, real git
// in temp dirs. Every case asks the core (task.assign) and the run manager's rows-only pre-check (treeAuthored over the rows task.list returns): they agree.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { treeAuthored, treeWhy } = require('../../src/core/review-cover.cjs');
const { tookBy, decide } = require('../../src/core/review-left.cjs');
const { safeGit, prepare } = require('../../src/core/git-safe.cjs');

const { openCore } = core('index.cjs');

let dir, orch, projectRepo;
const cores = new Map();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const HOLD = { verdict: 'holds', summary: 'judged' };

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (wt, rel, text) => fs.writeFileSync(path.join(wt, rel), text);
const commitAll = (wt, msg) => { git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', msg); return git(wt, 'rev-parse', 'HEAD'); };
function repo(label) {
  const wt = path.join(dir, `repo-${label}`).split('\\').join('/');
  fs.mkdirSync(wt);
  git(wt, 'init', '-q');
  put(wt, 'a.txt', 'one\n');
  git(wt, 'add', 'a.txt');
  git(wt, 'commit', '-q', '-m', 'base');
  return wt;
}

before(async () => {
  dir = sandbox();
  orch = await openCore({ dataDir: dir, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: (projectRepo = repo('project')), max_fix_rounds: 9, fix_hard_cap: 20, fix_hard_cap_source: 'run spec' });
});
after(async () => {
  for (const c of cores.values()) await c.close();
  try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); }
});

async function worker(id, wt) {
  if (!cores.has(id)) {
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${id}`, last_event_at: Date.now(), worktree: wt });
    cores.set(id, await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: id }), embed: false }));
  }
  return cores.get(id);
}
const verdictOf = (row) => row.results.checks.find((c) => c.kind === 'verdict');

// X is built and done in `wt`; `leftover` runs before the review is granted (what the builder left uncommitted); `act` is what the reviewer does in the tree
// while it holds the review; the reviewer hands back HOLD. -> { wt, x, rev (the reviewer's id), first (its evaluated row) }
async function scene(label, { leftover, act, branch = false, wt = repo(label) }) {
  const x = await orch.task.create({ spec: `${label} work`, acceptance: PASS });
  if (branch) wt = (await orch.task.worktreeCreate({ task_id: x.id, repo: projectRepo })).worktree.path.replace(/\\/g, '/'); // a belay branch of its own: an unreadable snapshot matters there
  const coder = await worker(`coder-${label}`, wt);
  const a0 = await orch.task.assign({ task_id: x.id, worker_id: `coder-${label}` });
  await coder.lease.release({ lease_id: a0.new_lease.id, reason: 'done', result: { summary: 'built' } });
  assert.strictEqual((await orch.task.evaluate({ task_id: x.id, worktree: wt })).state, 'done');
  if (leftover) leftover(wt);
  const r1 = await orch.task.create({ spec: `review ${x.id}`, depends_on: [x.id], acceptance: { verdict: true } });
  const rev = `rev-${label}`;
  const rc = await worker(rev, wt);
  const a = await orch.task.assign({ task_id: r1.id, worker_id: rev });
  if (act) await act(wt);
  await rc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: HOLD });
  const first = await orch.task.evaluate({ task_id: r1.id, worktree: wt });
  return { wt, x, rev, r1, first };
}

// A fix of X by a builder who works in the tree (`edit`), hands back, and may have its commit recorded by belay (`belay`). -> the fix task.
async function fixBy(s, label, edit, { belay = false } = {}) {
  const f = await orch.task.create({ spec: `fix ${label}`, acceptance: PASS, repairs: s.x.id });
  const b = await worker(`fixer-${label}`, s.wt);
  const a = await orch.task.assign({ task_id: f.id, worker_id: `fixer-${label}` });
  const made = edit ? await edit(s.wt) : null;
  await b.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { summary: 'fixed' } });
  if (belay) await orch.task.recordCommit({ task_id: f.id, worker_id: `fixer-${label}`, lease_id: a.new_lease.id, commit: { made: true, head: made, branch: 'main', files: 1, paths: ['a.txt'], message: 'fix' } });
  assert.strictEqual((await orch.task.evaluate({ task_id: f.id, worktree: s.wt })).state, 'done', 'a review waits for the fix to be done');
  return f;
}

// The core's answer to "may the reviewer judge the fix?" and the run manager's pre-check over the rows task.list returns: both, and they must agree.
async function mayReview(s, fix) {
  const r2 = await orch.task.create({ spec: `re-review ${fix.id}`, depends_on: [fix.id], acceptance: { verdict: true } });
  const core = await orch.task.assign({ task_id: r2.id, worker_id: s.rev, check_only: true }).then(() => null, (e) => e);
  const rows = ((await orch.task.list({})) || {}).tasks || [];
  const pre = treeAuthored(rows, s.rev, [fix.id]);
  assert.strictEqual(!!pre, !!core, `the pre-check and the core disagree: ${JSON.stringify(pre)} vs ${core && core.message}`);
  if (core) { assert.strictEqual(core.code, 'E_SELF_REVIEW'); assert.ok(pre.tree); assert.ok(core.message.includes(treeWhy(pre, s.rev)), 'the same words'); }
  return core;
}

test('changed, then restored: nothing left at the hand-back, so the reviewer may re-review the fix (tree_changed still flags the difference)', async () => {
  const s = await scene('restored', { leftover: (wt) => put(wt, 'junk.txt', 'the builder left this\n'), act: (wt) => fs.unlinkSync(path.join(wt, 'junk.txt')) });
  const v = verdictOf(s.first);
  assert.strictEqual(v.detail.tree_changed, true, 'the tree differed while it judged: still only a flag');
  assert.strictEqual(v.executable, true);
  assert.strictEqual(v.detail.tree.author, 'none');
  assert.deepStrictEqual(v.detail.tree.restored_paths, ['junk.txt']);
  assert.strictEqual(v.detail.tree.head_moved, false);
  const f = await fixBy(s, 'restored', (wt) => { put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'fix'); });
  assert.strictEqual(await mayReview(s, f), null);
});

test('an edit made and undone inside the lease leaves the tree as it was: not changed, not an author', async () => {
  const s = await scene('undone', { act: (wt) => { put(wt, 'a.txt', 'two\n'); put(wt, 'a.txt', 'one\n'); } });
  assert.strictEqual(verdictOf(s.first).detail.tree_changed, false);
  assert.strictEqual(verdictOf(s.first).detail.tree.author, 'none');
  assert.strictEqual(await mayReview(s, await fixBy(s, 'undone', (wt) => { put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'fix'); })), null);
});

test('mtime noise with identical content: the path differs by its signature but is not left, so no author', async () => {
  const s = await scene('noise', {
    leftover: (wt) => put(wt, 'a.txt', 'two\n'), // the builder's uncommitted edit
    act: (wt) => { put(wt, 'a.txt', 'two\n'); const t = new Date(Date.now() + 60000); fs.utimesSync(path.join(wt, 'a.txt'), t, t); }, // rewritten with the same content, a new mtime
  });
  const v = verdictOf(s.first).detail;
  assert.strictEqual(v.tree_changed, true, 'the signature changed');
  assert.deepStrictEqual(v.tree.changed_paths, ['a.txt']);
  assert.strictEqual(v.tree.author, 'none');
  assert.ok(!v.tree.left, 'nothing was left');
  assert.strictEqual(await mayReview(s, await fixBy(s, 'noise', (wt) => { put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'fix'); })), null);
});

test('left, then committed by the builder\'s hand-back that belay makes: refused, naming the path and the commit', async () => {
  const s = await scene('took-belay', { act: (wt) => put(wt, 'a.txt', 'two\n') });
  const v = verdictOf(s.first).detail;
  assert.strictEqual(v.tree.author, 'left');
  assert.deepStrictEqual(v.tree.left.map((i) => i.path), ['a.txt']);
  assert.match(v.tree.left[0].blob, /^[0-9a-f]{40,64}$/, 'the content of what was left');
  let sha;
  const f = await fixBy(s, 'took-belay', (wt) => { put(wt, 'b.txt', 'builder\n'); sha = commitAll(wt, 'belay commits the hand-back'); return sha; }, { belay: true });
  const err = await mayReview(s, f);
  assert.ok(err, 'refused');
  assert.strictEqual(err.code, 'E_SELF_REVIEW');
  // The release's own naming pass has one wall-clock deadline: on a slow host it can run out, and the refusal then says no commit is known. Either wording
  // refuses; a commit that is named must be the builder's. The naming itself is checked below without a deadline.
  const m = /left a\.txt in the tree of .*, and (?:commit ([0-9a-f]{12}) took it|no commit is known to have taken it)/.exec(err.message);
  assert.ok(m, `the refusal names the left path: ${err.message}`);
  if (m[1]) assert.strictEqual(m[1], sha.slice(0, 12), 'the commit named is the builder\'s');
  const row = await orch.task.get({ task_id: s.r1.id });
  if (row.handoff.tree.left_settled) assert.strictEqual(row.handoff.tree.left_settled.took[0].commit, sha);
  assert.deepStrictEqual(await decide(row.handoff.tree), [{ path: 'a.txt', commit: sha }], 'without a deadline the commit that took a.txt is named');
});

test('left, then taken by the builder\'s own commit on top of it: refused', async () => {
  const s = await scene('took-own', { act: (wt) => put(wt, 'a.txt', 'two\n') });
  let built;
  const f = await fixBy(s, 'took-own', (wt) => { put(wt, 'a.txt', 'two\nthree\n'); return (built = commitAll(wt, 'builds on it')); });
  const err = await mayReview(s, f);
  assert.ok(err);
  assert.strictEqual(err.code, 'E_SELF_REVIEW');
  const m = /left a\.txt in the tree of .*, and (?:commit ([0-9a-f]{12}) took it|no commit is known to have taken it)/.exec(err.message);
  assert.ok(m, `the refusal names the left path: ${err.message}`);
  if (m[1]) assert.strictEqual(m[1], built.slice(0, 12), 'the commit named is the builder\'s');
  const row = await orch.task.get({ task_id: s.r1.id });
  assert.deepStrictEqual(await decide(row.handoff.tree), [{ path: 'a.txt', commit: built }], 'without a deadline the builder\'s commit is named');
});

test('left, then overwritten by the builder before its commit: refused (only an exact restoration clears, whatever the rewrite)', async () => {
  const s = await scene('overwritten', { act: (wt) => put(wt, 'a.txt', 'two\n') });
  let built;
  const f = await fixBy(s, 'overwritten', (wt) => { put(wt, 'a.txt', 'the builder wrote this\n'); return (built = commitAll(wt, 'fix')); });
  const err = await mayReview(s, f);
  assert.ok(err);
  assert.strictEqual(err.code, 'E_SELF_REVIEW');
  const m = /left a\.txt in the tree of .*, and (?:commit ([0-9a-f]{12}) took it|no commit is known to have taken it)/.exec(err.message);
  assert.ok(m, `the refusal names the left path: ${err.message}`);
  if (m[1]) assert.strictEqual(m[1], built.slice(0, 12), 'the commit named is the builder\'s');
  const row = await orch.task.get({ task_id: s.r1.id });
  assert.deepStrictEqual(await decide(row.handoff.tree), [{ path: 'a.txt', commit: built }], 'without a deadline the builder\'s commit is named');
});

// Identity of one path does not show the reviewer's text is gone (it can be in the index, in another path, or committed later), so a left hand-back stays an
// author when the path holds the original again; no commit is named then, and the refusal says so.
test('left, then restored by the builder before its commit: still an author (nothing in one path shows the text is gone)', async () => {
  const s = await scene('restored-by-builder', { act: (wt) => put(wt, 'a.txt', 'two\n') });
  const f = await fixBy(s, 'restored-by-builder', (wt) => { git(wt, 'checkout', '--', 'a.txt'); put(wt, 'b.txt', 'other\n'); return commitAll(wt, 'fix'); });
  const err = await mayReview(s, f);
  assert.ok(err, 'refused');
  assert.match(err.message, /left a\.txt in the tree of .*, and no commit is known to have taken it/);
  assert.ok(!(await orch.task.get({ task_id: s.r1.id })).handoff.tree.left_settled, 'no commit took it, so nothing is written');
});

test('left and never committed: a new file the builder removed is still an author; one its add -A swept into the commit names the commit', async () => {
  const gone = await scene('never-gone', { act: (wt) => put(wt, 'r.txt', 'by the reviewer\n') });
  assert.strictEqual(verdictOf(gone.first).detail.tree.author, 'left');
  const goneErr = await mayReview(gone, await fixBy(gone, 'never-gone', (wt) => { fs.unlinkSync(path.join(wt, 'r.txt')); put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'fix'); }));
  assert.ok(goneErr, 'refused');
  assert.match(goneErr.message, /left r\.txt in the tree of .*, and no commit is known to have taken it/);
  const kept = await scene('never-kept', { act: (wt) => put(wt, 'r.txt', 'by the reviewer\n') });
  const err = await mayReview(kept, await fixBy(kept, 'never-kept', (wt) => { put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'the file stays untracked'); })); // r.txt is untracked, but add -A took it above
  assert.ok(err, 'the reviewer\'s file was swept into the builder\'s commit');
  assert.match(err.message, /left r\.txt in the tree of/);
});

test('left and still lying in the tree when the fix is handed back: an author', async () => {
  const s = await scene('lying', { act: (wt) => put(wt, 'r.txt', 'by the reviewer\n') });
  const f = await fixBy(s, 'lying', (wt) => { put(wt, 'a.txt', 'fixed\n'); git(wt, 'add', 'a.txt'); git(wt, 'commit', '-q', '-m', 'fix'); return git(wt, 'rev-parse', 'HEAD'); });
  const err = await mayReview(s, f);
  assert.ok(err);
  assert.match(err.message, /left r\.txt in the tree of .*, and no commit is known to have taken it/);
});

test('HEAD moved during the review (the reviewer committed): refused, as before', async () => {
  const s = await scene('head', { act: (wt) => { put(wt, 'r.txt', 'by the reviewer\n'); commitAll(wt, 'reviewer commit'); } });
  assert.strictEqual(verdictOf(s.first).detail.tree.author, 'head');
  const err = await mayReview(s, await fixBy(s, 'head', (wt) => { put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'fix'); }));
  assert.ok(err);
  assert.match(err.message, /committed on the branch of .*HEAD moved while it judged/);
});

test('a snapshot that could not be read (changed: null): refused, as before', async () => {
  let moved;
  const s = await scene('unread', { branch: true, act: (wt) => { moved = `${wt}.away`; fs.renameSync(wt, moved); } });
  fs.renameSync(moved, s.wt);
  assert.strictEqual(verdictOf(s.first).detail.tree.changed, null);
  assert.strictEqual(verdictOf(s.first).detail.tree.author, 'unread');
  const err = await mayReview(s, await fixBy(s, 'unread', (wt) => { put(wt, 'a.txt', 'fixed\n'); return commitAll(wt, 'fix'); }));
  assert.ok(err);
  assert.match(err.message, /unreadable, so a write cannot be ruled out/);
});

// The predicate over plain rows: an old hand-back has no `author`, and keeps the old rule.
const row = (tree) => ({ id: 'R1', depends_on: ['X'], acceptance: { verdict: true }, handoff: { by: 'R', lease_id: 'l-R1', tree } });
const base = [{ id: 'X', worktree: { repo: 'C:/r', branch: 'b1' } }];

test('an old hand-back row without the new fields is refused as before', () => {
  assert.deepStrictEqual(treeAuthored([...base, row({ changed: true })], 'R', ['X']), { task_id: 'R1', id: 'l-R1', reviewed_task_id: 'X', tree: 'changed' });
  assert.strictEqual(treeAuthored([...base, row({ changed: null })], 'R', ['X']).tree, 'unread');
  assert.strictEqual(treeAuthored([...base, row({ changed: false })], 'R', ['X']), null);
  assert.match(treeWhy({ tree: 'changed', reviewed_task_id: 'X', task_id: 'R1' }, 'R'), /wrote in the tree of X during review R1 \(its hand-back recorded the tree changed\)/);
});

test('every path through the predicate: which way each fact fails', () => {
  const at = (t) => treeAuthored([...base, row(t)], 'R', ['X']);
  const left = [{ path: 'a.txt', blob: 'a'.repeat(40) }];
  assert.strictEqual(at({ changed: true, author: 'none' }), null, 'none: not an author, whatever the flag');
  assert.strictEqual(at({ changed: false, author: 'none' }), null);
  assert.strictEqual(at({ changed: true, author: 'head' }).tree, 'head');
  assert.strictEqual(at({ changed: true, author: 'unread' }).tree, 'unread');
  assert.strictEqual(at({ changed: true, author: 'something new' }).tree, 'unread', 'an author value this code does not know fails toward author');
  assert.strictEqual(at({ changed: true, author: 'left', left }).tree, 'left', 'left and not settled: an author');
  assert.strictEqual(at({ changed: true, author: 'left' }).tree, 'left', 'left with no list: still an author');
  assert.strictEqual(at({ changed: true, author: 'left', left, left_settled: { took: [] } }).tree, 'left', 'an empty settlement (an older row) clears nothing');
  assert.deepStrictEqual(at({ changed: true, author: 'left', left, left_settled: { took: [{ path: 'a.txt', commit: 'c'.repeat(40) }] } }), { task_id: 'R1', id: 'l-R1', reviewed_task_id: 'X', tree: 'took', path: 'a.txt', commit: 'c'.repeat(40) });
  assert.strictEqual(at({ changed: true, author: 'left', left, left_settled: {} }).tree, 'left', 'a settlement that cannot be read is not a settlement');
  // several trees: an author in any one
  assert.strictEqual(at({ changed: true, trees: [{ changed: true, author: 'none' }, { changed: true, author: 'head' }] }).tree, 'head');
  assert.strictEqual(at({ changed: true, trees: [{ changed: true, author: 'none' }, { changed: false, author: 'none' }] }), null);
  // the later version of a hand-back (the one that names the commit) wins over the older
  const took = { path: 'a.txt', commit: 'c'.repeat(40) };
  assert.strictEqual(treeAuthored([...base, row({ changed: true, author: 'left', left, left_settled: { took: [took] } })], 'R', ['X'], undefined, [row({ changed: true, author: 'left', left })]).tree, 'took');
});

// The reviewers' counter-examples to a line comparison, and the cases it was built for: a reordering, a re-indent, one of two identical lines, trailing blanks.
// Content is compared by identity only, so a commit that leaves anything but the original there makes the reviewer an author.
const SUBTLE = [
  ['reorder', 'alpha\nbeta\ngamma\n', 'beta\nalpha\ngamma\n', (t) => t.replace('gamma', 'gamma2')],
  ['indent', 'a\n  b\nc\n', 'a\n    b\nc\n', (t) => t.replace('c', 'c2')],
  ['duplicate', 'x\nreturn;\ny\nreturn;\n', 'x\nreturn;\ny\n', (t) => t.replace('x', 'x2')],
  ['trailing', 'abc\n', 'abc \n', () => 'abc  \n'],
];
for (const [name, base, reviewed, build] of SUBTLE) {
  test(`a ${name} edit by the reviewer that the builder commits on top of is not cleared`, async () => {
    const wt = repo(`subtle-${name}`);
    put(wt, 'a.txt', base); commitAll(wt, 'base text');
    const s = await scene(`subtle-${name}`, { wt, act: (w) => put(w, 'a.txt', reviewed) });
    const f = await fixBy(s, `subtle-${name}`, (w) => { put(w, 'a.txt', build(reviewed)); return commitAll(w, 'builder edit'); });
    const err = await mayReview(s, f);
    assert.ok(err, `${name}: the reviewer's content may be in the commit`);
    assert.strictEqual(err.code, 'E_SELF_REVIEW');
  });
}

// The reviewers' three counter-examples: H, what the reviewer left (L), what the builder committed (V). None is the original byte for byte, so each is refused.
// The refusal is asserted end to end. Which commit took the path is decided by identity (review-left.cjs tookBy), asserted here without a deadline: the
// release's own pass has one wall-clock deadline (SETTLE_BUDGET_MS), and on a slow host it can run out before the commit is named, which the product
// allows (review-left-deadline.test.cjs) and which leaves the reviewer an author. When the refusal does name a commit, it must be the builder's.
for (const [name, h, l, v] of [['trailing space', 'abc\n', 'abc \n', 'abc  \n'], ['blank line, rewritten', 'foo\n', 'foo\n\n', 'bar\n'], ['blank line, no trailing newline', 'foo\n', 'foo\n\n', 'bar']]) {
  test(`committed as anything but the original is refused: ${name}`, async () => {
    const wt = repo(`exact-${name.replace(/\W+/g, '-')}`);
    put(wt, 'a.txt', h); const base = commitAll(wt, 'base text');
    const s = await scene(`exact-${name.replace(/\W+/g, '-')}`, { wt, act: (w) => put(w, 'a.txt', l) });
    let built;
    const err = await mayReview(s, await fixBy(s, `exact-${name.replace(/\W+/g, '-')}`, (w) => { put(w, 'a.txt', v); return (built = commitAll(w, 'builder rewrite')); }));
    assert.ok(err, 'refused');
    assert.strictEqual(err.code, 'E_SELF_REVIEW');
    const m = /left a\.txt in the tree of .*, and (?:commit ([0-9a-f]{12}) took it|no commit is known to have taken it)/.exec(err.message);
    assert.ok(m, `the refusal names the left path: ${err.message}`);
    if (m[1]) assert.strictEqual(m[1], built.slice(0, 12), 'the commit named is the builder\'s');
    assert.strictEqual((await orch.task.get({ task_id: s.r1.id })).handoff.tree.head_at_release, base, 'the hand-back judged the base text');
    const prepared = await prepare(wt, 15000, process.env, { lineEndings: true });
    assert.ok(!prepared.error, prepared.error);
    const g = (args) => safeGit(args, wt, 15000, { prepared });
    assert.strictEqual(await tookBy(g, base, built, 'a.txt'), built, 'by identity, the builder\'s commit took the path');
  });
}

test('committed as exactly the original again (byte for byte): no commit is named, and the reviewer is still an author', async () => {
  const wt = repo('exact-restored');
  put(wt, 'a.txt', 'foo\n'); commitAll(wt, 'base text');
  const s = await scene('exact-restored', { wt, act: (w) => put(w, 'a.txt', 'foo\n\n') });
  const f = await fixBy(s, 'exact-restored', (w) => { put(w, 'a.txt', 'foo\n'); put(w, 'b.txt', 'other\n'); return commitAll(w, 'restores a.txt, adds b.txt'); });
  const err = await mayReview(s, f);
  assert.ok(err, 'refused');
  assert.match(err.message, /left a\.txt in the tree of .*, and no commit is known to have taken it/);
  assert.ok(!(await orch.task.get({ task_id: s.r1.id })).handoff.tree.left_settled, 'nothing took it, so nothing is written');
});
