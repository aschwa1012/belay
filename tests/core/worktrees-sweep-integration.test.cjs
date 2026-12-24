'use strict';
// worktrees-sweep-integration.test.cjs — the run's close removes the integration tree belay made for it, and a done task's tree only
// once its work is merged. Real git in throwaway repositories; the engine runs in this process, merges are real integration.merge calls.
// Each test names the facts it relies on: the branch and its head survive, and what stays is kept with a reason.

const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, write, commit, guarded } = require('./worktree-helpers.cjs');
const test = guarded(nodeTest); // a longer hang guard than the runner's 60 s; see guarded

const { Engine } = core('engine.cjs');
const { Store } = core('store.cjs');
const rows = core('rows.cjs');
const G = core('git.cjs');

const OK = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
let dir, store, E, repo;
const orch = (run_id = 'test-run') => ({ ...callerFor('orchestrator'), run_id });
const op = () => ({ role: 'operator', run_id: 'cli', pid: process.pid });
const call = (method, args, caller = orch()) => E.handle(method, { caller, ...args });
const sweep = (extra = {}, run_id = 'test-run') => call('task.worktreeSweep', { run_id, ...extra }, op());

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  store = new Store(`${dir}/memory.db`);
  E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
  await call('run.attach', { adapter_pid: process.pid, project_dir: repo });
});
after(() => { store.close(); cleanup(dir); });

let n = 0;
// A task with its tree and one commit of its own, evaluated done (its checks pass) unless `evaluate` is false.
async function doneTask({ run_id = 'test-run', evaluate = true } = {}) {
  const t = await call('task.create', { spec: `work ${++n}`, files_owned: [`i${n}.txt`], acceptance: OK }, orch(run_id));
  const w = (await call('task.worktreeCreate', { task_id: t.id, repo }, op())).worktree;
  write(w.path, `i${n}.txt`, `${n}\n`);
  commit(w.path, `work ${n}`);
  if (evaluate) assert.strictEqual((await call('task.evaluate', { task_id: t.id }, orch(run_id))).state, 'done');
  return { id: t.id, w };
}
const merge = (ids, run_id = 'test-run', extra = {}) => call('integration.merge', { task_ids: ids, evaluate: false, ...extra }, orch(run_id));
const integOf = (id) => rows.current(store, 'integration', id);
const entry = (list, id) => list.find((x) => x.id === id || (x.task_ids && x.task_ids.includes(id)));
const branchHead = (b) => git(repo, 'rev-parse', `refs/heads/${b}`).trim();

test('a clean idle integration tree is removed at the close; its branch and head stay, and a later integrate re-makes the tree', async () => {
  const a = await doneTask();
  const m = await merge([a.id]);
  assert.strictEqual(m.created_worktree, true, JSON.stringify(m));
  const head = branchHead(m.into_branch);
  const tree = m.worktree;
  assert.ok(fs.existsSync(tree));
  const dry = await sweep({ dry_run: true });
  assert.ok(entry(dry.integration_would_remove, m.id), JSON.stringify(dry));
  assert.ok(entry(dry.would_remove, a.id), 'the merged done task tree is judged removable by the same sweep');
  assert.ok(fs.existsSync(tree), 'a dry run removes nothing');
  const out = await sweep();
  const r = entry(out.integration_removed, m.id);
  assert.ok(r, JSON.stringify(out));
  assert.deepStrictEqual([r.path_gone, r.branch_head_after, r.head], [true, head, head]);
  assert.ok(r.kept_by, 'the head is pinned');
  assert.ok(entry(out.removed, a.id), 'the merged task tree is removed too');
  assert.ok(!fs.existsSync(tree));
  assert.strictEqual(branchHead(m.into_branch), head, 'the branch stays at its head');
  assert.ok(integOf(m.id).removed_at, 'the row records the removal');
  assert.deepStrictEqual(out.integration_kept.filter((k) => k.id === m.id), []);
  // A later integrate into the same branch makes a new tree, and the branch carries on from its head.
  const b = await doneTask();
  const m2 = await merge([b.id]);
  assert.strictEqual(m2.created_worktree, true, JSON.stringify(m2));
  assert.ok(fs.existsSync(m2.worktree), 'the tree was made again');
  assert.strictEqual(git(m2.worktree, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), m.into_branch);
  assert.ok(fs.existsSync(`${m2.worktree}/i${n - 1}.txt`) && fs.existsSync(`${m2.worktree}/i${n}.txt`), 'both tasks\' work is on the branch');
  assert.ok(entry((await sweep()).integration_removed, m2.id), 'and the next close removes it again');
});

test('a merge into a branch whose tree removal was cut is refused naming the removal that finishes it; the next clean-up finishes it', async () => {
  const a = await doneTask(), m = await merge([a.id]), b = await doneTask();
  const at = await core('tree-aside.cjs').park({ repo, path: m.worktree }, 'a tree', false);
  await assert.rejects(merge([b.id]), (e) => e.code === 'E_PRECONDITION' && e.message.includes(`--integration ${m.id}`));
  assert.ok(entry((await sweep()).integration_removed, m.id));
  assert.ok(!fs.existsSync(at) && !fs.existsSync(m.worktree));
  assert.strictEqual((await merge([b.id])).created_worktree, true);
  assert.ok(entry((await sweep()).removed, b.id), 'nothing is left for the next test');
});

test('an integration tree with uncommitted work, or with HEAD off its branch, is kept with the reason', async () => {
  const a = await doneTask();
  const m = await merge([a.id]);
  write(m.worktree, 'scratch.txt', 'x\n');
  const dry = await sweep({ dry_run: true });
  const kd = entry(dry.integration_kept, m.id);
  assert.deepStrictEqual([kd.reason, kd.paths], ['dirty', ['scratch.txt']]);
  const out = await sweep();
  const k = entry(out.integration_kept, m.id);
  assert.deepStrictEqual([k.reason, k.paths], ['dirty', ['scratch.txt']]);
  assert.ok(fs.existsSync(m.worktree) && fs.existsSync(`${m.worktree}/scratch.txt`), 'the work is untouched');
  fs.rmSync(`${m.worktree}/scratch.txt`);
  git(m.worktree, 'checkout', '-q', '--detach');
  assert.strictEqual(entry((await sweep()).integration_kept, m.id).reason, 'head_off_branch');
  git(m.worktree, 'checkout', '-q', m.into_branch);
  assert.ok(entry((await sweep()).integration_removed, m.id), 'removed once clean and on its branch');
});

test('an integration tree a merge is in flight in is kept, by its row and by its branch lock', async () => {
  const a = await doneTask();
  const m = await merge([a.id]);
  rows.append(store, 'integration', { ...integOf(m.id), id: 'int-merging', state: 'merging', created_worktree: false, owner_pid: process.pid, task_ids: [] }, 'test', Date.now());
  const keptMerging = entry((await sweep()).integration_kept, m.id);
  assert.strictEqual(keptMerging.reason, 'merging');
  assert.ok(keptMerging.detail.includes(`belay worktree remove --integration ${m.id}`), 'the kept entry names the remedy');
  rows.append(store, 'integration', { ...integOf('int-merging'), state: 'abandoned' }, 'test', Date.now());
  const W = core('methods-worktree.cjs');
  const MUG = core('merge-user-gate.cjs');
  const fold = await MUG.folder(m.repo);
  let seen;
  await W.exclusive(`integrate:${m.repo}:${fold(m.into_branch)}`, 'a test merge', async () => { seen = entry((await sweep({ dry_run: true })).integration_kept, m.id); });
  assert.strictEqual(seen.reason, 'merge_in_flight');
  assert.ok(fs.existsSync(m.worktree));
  assert.ok(entry((await sweep()).integration_removed, m.id), 'removed when no merge holds the branch');
rows.append(store, 'integration', { ...integOf('int-merging'), removed_at: Date.now() }, 'test', Date.now()); // the stand-in row goes with its test
});

test('a live worker in the integration tree keeps it; a parked one too', async () => {
  const a = await doneTask();
  const m = await merge([a.id]);
  await call('worker.write', { id: 'int-w1', substrate: 'claude-code', pid: process.pid, state: 'running', worktree: m.worktree, run_id: 'test-run' });
  assert.strictEqual(entry((await sweep()).integration_kept, m.id).reason, 'live_worker');
  await call('worker.write', { id: 'int-w1', substrate: 'claude-code', pid: null, state: 'stopped', worktree: m.worktree });
  assert.ok(entry((await sweep()).integration_removed, m.id));
});

test('another run\'s integration tree is never removed by this run\'s close, and a tree a live run also records is kept', async () => {
  await call('run.attach', { adapter_pid: process.pid, project_dir: repo }, orch('other-run'));
  const b = await doneTask({ run_id: 'other-run' });
  const mo = await merge([b.id], 'other-run');
  const out = await sweep();
  assert.ok(!out.integration_removed.some((x) => x.id === mo.id) && !out.integration_kept.some((x) => x.id === mo.id), 'not this run\'s: not even listed');
  assert.ok(fs.existsSync(mo.worktree), 'the other run\'s tree stands');
  // This run's own integration whose recorded tree is the live other run's.
  const a = await doneTask();
  const m = await merge([a.id]);
  rows.append(store, 'integration', { ...integOf(mo.id), id: 'int-shared', run_id: 'test-run', created_worktree: true }, 'test', Date.now());
  const shared = (await sweep({ dry_run: true })).integration_kept.find((k) => k.id === 'int-shared');
  assert.strictEqual(shared.reason, 'shared_with_live_run', JSON.stringify(shared));
  assert.ok(entry((await sweep()).integration_removed, m.id));
  assert.ok(fs.existsSync(mo.worktree));
  rows.append(store, 'integration', { ...integOf('int-shared'), removed_at: Date.now() }, 'test', Date.now());
});

test('a tree belay did not make is kept: the merge landed in a checkout that already had the branch', async () => {
  const a = await doneTask();
  const m = await merge([a.id]);
  fs.mkdirSync(`${dir}/user-checkout`);
  rows.append(store, 'integration', { ...integOf(m.id), id: 'int-user', created_worktree: false, worktree: `${dir}/user-checkout` }, 'test', Date.now());
  const out = await sweep();
  assert.strictEqual(out.integration_kept.find((x) => x.id === 'int-user').reason, 'not_made_by_belay');
  assert.ok(entry(out.integration_removed, m.id), 'the tree belay made is removed beside it');
  assert.deepStrictEqual(fs.readdirSync(`${dir}/user-checkout`), [], 'nothing was made or removed at the other path');
  rows.append(store, 'integration', { ...integOf('int-user'), removed_at: Date.now() }, 'test', Date.now());
});

test('a done task whose work is not merged keeps its tree as not_merged; merged and cancelled trees are removed', async () => {
  const lone = await doneTask();
  const merged = await doneTask();
  const cancelled = await call('task.create', { spec: 'dropped', files_owned: ['c.txt'] });
  const cw = (await call('task.worktreeCreate', { task_id: cancelled.id, repo }, op())).worktree;
  await call('task.cancel', { task_id: cancelled.id, reason: 'not needed' });
  const m = await merge([merged.id]);
  const dry = await sweep({ dry_run: true });
  const k = entry(dry.kept, lone.id);
  assert.strictEqual(k.reason, 'not_merged', JSON.stringify(dry.kept));
  assert.match(k.detail, new RegExp(lone.id));
  assert.ok(entry(dry.would_remove, merged.id) && entry(dry.would_remove, cancelled.id), 'the dry run judges them the same way');
  const out = await sweep();
  assert.strictEqual(entry(out.kept, lone.id).reason, 'not_merged');
  assert.ok(fs.existsSync(lone.w.path), 'the unmerged done task\'s tree stays');
  assert.ok(entry(out.removed, merged.id) && entry(out.removed, cancelled.id));
  assert.ok(!fs.existsSync(merged.w.path) && !fs.existsSync(cw.path));
  assert.ok(entry(out.integration_removed, m.id));
  // Merging it makes the next close remove it.
  await merge([lone.id]);
  assert.ok(entry((await sweep()).removed, lone.id));
});

test('a done task merged on the run\'s integration branch by git alone (no integration row names it) counts as merged', async () => {
  const t = await doneTask();
  const first = await doneTask();
  const m = await merge([first.id]);
  git(m.worktree, 'merge', '-q', '--no-edit', t.w.branch);
  const out = await sweep({ dry_run: true });
  assert.ok(entry(out.would_remove, t.id), JSON.stringify(out.kept));
  await sweep(); // the integration tree is not this test's subject: cleared so the next test makes its own
});

test('the integration tree is judged after the gates: a sweep with no time left keeps it, with the reason', async () => {
  const a = await doneTask();
  const m = await merge([a.id]);
  const out = await sweep({ deadline_ms: 0 });
  assert.strictEqual(out.skipped, 'deadline');
  assert.strictEqual(entry(out.integration_kept, m.id).reason, "deadline");
  assert.ok(fs.existsSync(m.worktree));
  assert.ok(entry((await sweep()).integration_removed, m.id));
  assert.ok(G.samePath(m.repo, repo));
});

test('two merges into one tree: the close removes it and marks both rows, so a later sweep does not list the gone tree', async () => {
  const a = await doneTask();
  const b = await doneTask();
  const m1 = await merge([a.id]);
  const m2 = await merge([b.id]);
  assert.deepStrictEqual([m1.created_worktree, m2.created_worktree, m2.worktree === m1.worktree], [true, false, true]);
  const out = await sweep();
  assert.ok(entry(out.integration_removed, m1.id), JSON.stringify(out.integration_kept));
  assert.ok(integOf(m1.id).removed_at && integOf(m2.id).removed_at, 'both rows record the removal');
  const again = await sweep();
  assert.deepStrictEqual([again.integration_kept.length, again.integration_removed.length], [0, 0], JSON.stringify(again.integration_kept));
});

test('work that landed on a ref the user names (squash, squash after the ref moved, cherry-pick, squash then edited) is removed with landed_on; unlanded work stays; a dry run writes no object', async () => {
  const run = 'landed-run';
  await call('run.attach', { adapter_pid: process.pid, project_dir: repo }, orch(run));
  git(repo, 'branch', 'landing', 'main');
  const land = `${dir}/landing-wt`;
  git(repo, 'worktree', 'add', '-q', land, 'landing');
  const squash = (t, msg) => { git(land, 'merge', '--squash', t.w.branch); commit(land, msg); };
  const a = await doneTask({ run_id: run });
  write(a.w.path, 'extra-a.txt', 'more\n'); commit(a.w.path, 'second commit'); // a squash of two commits: git cherry misses it
  const b = await doneTask({ run_id: run });
  const c = await doneTask({ run_id: run });
  const e = await doneTask({ run_id: run });
  const d = await doneTask({ run_id: run }); // never landed
  squash(a, 'squash a');
  write(land, 'other.txt', 'someone else\n'); commit(land, 'the ref moves');
  squash(b, 'squash b');
  git(land, 'cherry-pick', git(c.w.path, 'rev-parse', 'HEAD'));
  squash(e, 'squash e');
  write(land, `i${n - 1}.txt`, 'edited later\n'); commit(land, 'a later edit of e');
  const objects = () => git(repo, 'count-objects', '-v').split('\n').filter((l) => /^(count|in-pack):/.test(l)).join(',');
  const plain = await sweep({ dry_run: true }, run);
  assert.ok([a, b, c, e, d].every((t) => entry(plain.kept, t.id).reason === 'not_merged'), 'with no landed_on, nothing is read as landed');
  const before = objects();
  const dry = await sweep({ dry_run: true, landed_on: 'landing' }, run);
  assert.strictEqual(objects(), before, 'a dry run writes no object into the repository');
  assert.deepStrictEqual(dry.would_remove.map((x) => x.task_ids[0]).sort(), [a, b, c, e].map((t) => t.id).sort(), JSON.stringify(dry.kept));
  assert.match(entry(dry.kept, d.id).detail, /not landed on landing/);
  const bad = await sweep({ dry_run: true, landed_on: 'no-such-ref' }, run);
  assert.match(bad.landed_note, /does not name a commit.*nothing was treated as landed/, 'an unknown ref is said once, not read as not landed');
  assert.strictEqual(bad.would_remove.length, 0);
  // The ref changed the same thing in a different way: none of these may read as landed (a binary file, a space in a literal, an indent).
  const rival = async (files, task, other) => {
    const r = makeRepo(dir);
    for (const [f, t] of Object.entries(files)) write(r, f, t);
    commit(r, 'base');
    git(r, 'checkout', '-q', '-b', 'task');
    for (const [f, t] of Object.entries(task)) write(r, f, t);
    commit(r, 'task');
    const head = git(r, 'rev-parse', 'HEAD');
    git(r, 'checkout', '-q', 'main');
    for (const [f, t] of Object.entries(other)) write(r, f, t);
    commit(r, 'rival');
    return (await core('landed.cjs').landed(r, 'main', head)).landed;
  };
  const cases = [
    ['binary file changed to other bytes', { 'logo.bin': Buffer.from([0, 1, 2, 0, 9]) }, { 'logo.bin': Buffer.from([0, 1, 2, 0, 7, 7]) }, { 'logo.bin': Buffer.from([0, 5, 5, 0, 8]) }],
    ['binary file added with other bytes', { 'a.txt': 'a\n' }, { 'img.bin': Buffer.from([0, 1, 1]) }, { 'img.bin': Buffer.from([0, 2, 2, 2]) }],
    ['a space inside a literal', { 'm.js': 'const a = 1;\nconst msg = "x";\nconst b = 2;\n' }, { 'm.js': 'const a = 1;\nconst msg = "hello world";\nconst b = 2;\n' }, { 'm.js': 'const a = 1;\nconst msg = "helloworld";\nconst b = 2;\n' }],
    ['an indent of another width', { 'p.py': 'if x:\n    a()\nb()\nend()\n' }, { 'p.py': 'if x:\n    a()\n    b()\nend()\n' }, { 'p.py': 'if x:\n    a()\n  b()\nend()\n' }],
  ];
  for (const [name, base, task, other] of cases) assert.strictEqual(await rival(base, task, other), false, `${name} reads as not landed`);
  const how = async (t) => (await core('landed.cjs').landed(repo, 'landing', git(repo, 'rev-parse', `refs/heads/${t.w.branch}`))).how;
  assert.deepStrictEqual([await how(a), await how(c), await how(e), await how(d)], ['tree', 'tree', 'patch', undefined]);
  const out = await sweep({ landed_on: 'landing' }, run);
  assert.ok([a, b, c, e].every((t) => entry(out.removed, t.id) && !fs.existsSync(t.w.path)), JSON.stringify(out.kept));
  assert.ok(fs.existsSync(d.w.path) && entry(out.kept, d.id).reason === 'not_merged');
  git(repo, 'worktree', 'remove', '--force', land);
});
