'use strict';
// worktrees-sweep-merged-names.test.cjs: a kept tree names only the done tasks no integration row names (as merged, or inside another task's merge), says in a few words the
// state of each (held, or why not), counts the commits on no branch of the run, and names no merge command. Real git in a throwaway repository; merges and reviews are
// real calls.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, git, write, commit } = require('./worktree-helpers.cjs');
const { lines } = require('../../src/cli/run-trees.cjs');

const { Engine } = core('engine.cjs');
const { Store } = core('store.cjs');

const OK = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const RUN = 'merged-names-run', LONE = 'no-branch-run';
let dir, store, E, repo, n = 0, into;
const orch = (run = RUN) => ({ ...callerFor('orchestrator'), run_id: run });
const op = () => ({ role: 'operator', run_id: 'cli', pid: process.pid });
const call = (method, args, caller = orch()) => E.handle(method, { caller, ...args });
const dry = async (run = RUN) => (await call('task.worktreeSweep', { run_id: run, dry_run: true }, op())).kept;
const merge = (ids) => call('integration.merge', { task_ids: ids, evaluate: false });
const render = (k) => lines({ worktrees_closed: { removed: [], kept: [k], failed: [], orphans: [] } }).join('\n');

before(async () => {
  dir = sandbox();
  repo = makeRepo(dir);
  store = new Store(`${dir}/memory.db`);
  E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
  await call('run.attach', { adapter_pid: process.pid, project_dir: repo });
  await call('run.attach', { adapter_pid: process.pid, project_dir: repo }, orch(LONE));
  const anchor = await done('anchor'); // a merged work: the run's integration branch exists from here on
  into = (await merge([anchor.id])).into_branch;
});
after(() => { store.close(); cleanup(dir); });

// A done task with a tree and one commit (`over` adds create fields, e.g. a plan or tree_of).
async function done(label, over = {}, run = RUN) {
  const t = await call('task.create', { spec: `${label} ${++n}`, files_owned: [`${label}${n}.txt`], acceptance: OK, ...over }, orch(run));
  const tree = over.tree_of ? (await call('task.get', { task_id: over.tree_of })).worktree : (await call('task.worktreeCreate', { task_id: t.id, repo }, op())).worktree;
  write(tree.path, `${label}${n}.txt`, `${n}\n`); commit(tree.path, `${label} ${n}`);
  assert.strictEqual((await call('task.evaluate', { task_id: t.id }, orch(run))).state, 'done');
  return { id: t.id, tree };
}
// A review of `work`, handed back with `verdict` ('holds' | 'refuted') and evaluated; verdict null leaves it unanswered.
async function review(work, verdict) {
  const r = await call('task.create', { spec: 'review', depends_on: [work.id], acceptance: { verdict: true } });
  if (!verdict) return r;
  const wid = `rv-${++n}`;
  await call('worker.write', { id: wid, substrate: 'claude-code', pid: process.pid, state: 'running', session_id: `s-${wid}`, last_event_at: Date.now() });
  const a = await call('task.assign', { task_id: r.id, worker_id: wid });
  await call('lease.release', { lease_id: a.new_lease.id, result: { verdict, summary: 's', findings: [] } }, { ...callerFor('worker', { worker_id: wid }), run_id: RUN });
  await call('task.evaluate', { task_id: r.id, worktree: dir });
  return r;
}
const keptOf = async (id, run = RUN) => (await dry(run)).find((x) => x.task_ids.includes(id));
const ERUN = () => `the run's integration branch ${into}`;
const NO_CMD = (k) => assert.doesNotMatch(render(k), /belay worktree merge|to land/, render(k));

test('no review planned or made: a tree whose first task merged at an earlier head names only the later task, its state and its commit, and no command', async () => {
  const first = await done('first');
  await merge([first.id]); // merged at head A
  const second = await done('second', { tree_of: first.id });
  const headB = git(repo, 'rev-parse', '--short', `refs/heads/${first.tree.branch}`).trim();
  const k = await keptOf(second.id);
  assert.strictEqual(k.reason, 'not_merged', JSON.stringify(k));
  assert.strictEqual(k.detail, `done task ${second.id} (no review is planned or made) is not merged (${first.id} is); 1 commit not on ${ERUN()}: ${headB}`);
  NO_CMD(k);
});

test('a holding review: the task is said to be held and not merged', async () => {
  const w = await done('held');
  const r = await review(w, 'holds');
  const k = await keptOf(w.id);
  assert.ok(k.detail.startsWith(`done task ${w.id} (its review ${r.id} holds) is not merged`), k.detail);
  NO_CMD(k);
});

test('a task whose review refuted it says so', async () => {
  const w = await done('refuted');
  const r = await review(w, 'refuted');
  const k = await keptOf(w.id);
  assert.ok(k.detail.startsWith(`done task ${w.id} (its review ${r.id} refuted it and no fix of it has been reviewed since) is not merged`), k.detail);
  assert.doesNotMatch(k.detail, /merged at an earlier head/, 'work that never merged is not read as merged');
  NO_CMD(k);
});

test('a task with no review that its plan asks for says so', async () => {
  const w = await done('unreviewed', { policy: { review: { worker: 'someone' }, integrate: 'on_hold' } });
  const k = await keptOf(w.id);
  assert.ok(k.detail.startsWith(`done task ${w.id} (its plan asks for a review and none has been made) is not merged`), k.detail);
  NO_CMD(k);
});

test('a task whose review has not answered says so', async () => {
  const w = await done('pending');
  const r = await review(w, null);
  const k = await keptOf(w.id);
  assert.ok(k.detail.startsWith(`done task ${w.id} (its review ${r.id} has not answered) is not merged`), k.detail);
  NO_CMD(k);
});

test('a task whose only review was cancelled says the review was cancelled, not that none was asked', async () => {
  const w = await done('cancelled');
  const r = await review(w, null);
  await call('task.cancel', { task_id: r.id, reason: 'dropped' });
  const k = await keptOf(w.id);
  assert.ok(k.detail.startsWith(`done task ${w.id} (its review ${r.id} was cancelled) is not merged`), k.detail);
  assert.doesNotMatch(k.detail, /no review is planned or made/);
  NO_CMD(k);
});

test('a run with no integration branch yet: the held task still gets its state', async () => {
  const w = await done('lonely', {}, LONE);
  const k = await keptOf(w.id, LONE);
  assert.strictEqual(k.reason, 'not_merged', JSON.stringify(k));
  assert.ok(k.detail.startsWith(`done task ${w.id} (no review is planned or made) is not merged`), k.detail);
  NO_CMD(k);
});

test('two tasks sharing a tree, one not held: each names its own state', async () => {
  const a = await done('mixa');
  const b = await done('mixb', { tree_of: a.id, policy: { review: { worker: 'someone' }, integrate: 'on_hold' } });
  const k = await keptOf(b.id);
  assert.ok(k.detail.includes(`${a.id} (no review is planned or made)`) && k.detail.includes(`${b.id} (its plan asks for a review and none has been made)`), k.detail);
  NO_CMD(k);
});

test('a task that landed inside another task\'s merge counts as merged: the line names no task and says the commit is the later one', async () => {
  const a = await done('inner');
  const c = await done('outer', { tree_of: a.id });
  const m = await merge([c.id]);
  assert.ok(m.merged.some((x) => x.task_id === c.id && Array.isArray(x.covers) && x.covers.includes(a.id)), `setup: the merge of the second covers the first: ${JSON.stringify(m.merged)}`);
  write(a.tree.path, 'late.txt', 'late\n'); commit(a.tree.path, 'after the merge');
  const late = git(repo, 'rev-parse', '--short', `refs/heads/${a.tree.branch}`).trim();
  const k = await keptOf(a.id);
  assert.strictEqual(k.detail, `done task ${a.id}, ${c.id} merged at an earlier head; 1 commit not on ${ERUN()}: ${late}`);
  NO_CMD(k);
});

test('commits made after every task merged are named as commits, with no task named', async () => {
  const t = await done('solo');
  await merge([t.id]);
  write(t.tree.path, 'late2.txt', 'late\n'); commit(t.tree.path, 'after the merge');
  const late = git(repo, 'rev-parse', '--short', `refs/heads/${t.tree.branch}`).trim();
  const k = await keptOf(t.id);
  assert.strictEqual(k.detail, `done task ${t.id} merged at an earlier head; 1 commit not on ${ERUN()}: ${late}`);
  NO_CMD(k);
});
