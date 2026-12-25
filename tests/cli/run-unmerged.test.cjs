'use strict';
require('../helpers/tmp.cjs');
// The end of a run names finished work that is not on the run's branch, and nothing that was left out on purpose or has nothing to land.
// The first test is real calls of the core on one work, so the rows it reads have the core's own shape; the second sets the other cases as rows of
// that shape over real git branches (a tree and an evaluation each would cost seconds and prove nothing more).

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const { makeRepo, git, write, commit } = require('../core/worktree-helpers.cjs');
const { attentionFor, attentionLine } = require('../../src/cli/run-attention.cjs');

const { Engine } = core('engine.cjs');
const { Store } = core('store.cjs');

const OK = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const RUN = 'unmerged-run', OWN = `belay/integrate/${RUN}`;
const PLAN = { review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' };
let dir, repo;
before(() => { dir = sandbox(); repo = makeRepo(dir); });
after(() => cleanup(dir));

const read = (list, extra = {}) => attentionFor({ core: { task: { list }, integration: { list: async () => ({ integrations: [] }) }, worker: { list: async () => ({ workers: [] }) } }, runId: RUN, wakes: [], ce: null, within: (ce, p) => p, ...extra });

test('refuted work is left out until its fix is done; a run that stops before the re-review names the work', { timeout: 120000 }, async () => {
  const store = new Store(`${dir}/memory.db`);
  try {
    const E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
    const orch = { ...callerFor('orchestrator'), run_id: RUN };
    const op = { role: 'operator', run_id: RUN, pid: process.pid };
    const call = (method, args, caller = orch) => E.handle(method, { caller, ...args });
    const now = () => read(() => call('task.list', {}, op));
    await call('run.attach', { adapter_pid: process.pid, project_dir: repo });
    await call('task.create', { id: 'work', spec: 'w', files_owned: ['w.txt'], acceptance: OK, policy: PLAN });
    const tree = (await call('task.worktreeCreate', { task_id: 'work', repo }, op)).worktree;
    write(tree.path, 'w.txt', '1\n'); commit(tree.path, 'work');
    assert.strictEqual((await call('task.evaluate', { task_id: 'work' })).state, 'done');
    assert.deepStrictEqual((await now()).not_on_run_branch, [{ task: 'work', branch: tree.branch }], 'done, before any review');

    await call('task.create', { id: 'rev', spec: 'review', depends_on: ['work'], acceptance: { verdict: true } });
    await call('worker.write', { id: 'rv', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's', last_event_at: Date.now() });
    const a = await call('task.assign', { task_id: 'rev', worker_id: 'rv' });
    await call('lease.release', { lease_id: a.new_lease.id, result: { verdict: 'refuted', summary: 's', findings: [{ severity: 'blocking', title: 't', file: 'w.txt', line: 1, detail: 'd' }] } }, { ...callerFor('worker', { worker_id: 'rv' }), run_id: RUN });
    await call('task.evaluate', { task_id: 'rev', worktree: dir });
    assert.match(attentionLine(await now()), /^needs a look: 1 unfinished task \(work\); /, 'refuted, no fix: unfinished, and not named as finished work to land');

    await call('task.fixFromReview', { review_id: 'rev', id: 'work-fix' });
    write(tree.path, 'w.txt', '2\n'); commit(tree.path, 'fix');
    assert.strictEqual((await call('task.evaluate', { task_id: 'work-fix' })).state, 'done');
    assert.match(attentionLine(await now()), /^needs a look: 1 finished task not on the run's branch \(work\)/);
  } finally { store.close(); }
});

test('landed, merged, opted-out and empty work is not named; work on another belay branch is; what git cannot answer is said', { timeout: 60000 }, async () => {
  const base = git(repo, 'rev-parse', 'HEAD');
  const row = (id, over = {}) => ({ id, run_id: RUN, state: 'done', policy: PLAN, depends_on: [], repairs: null, review: null, results: { head_sha: null }, integration: { state: 'not_merged', into: null }, worktree: { repo, branch: `belay/${id}`, base_sha: base }, ...over });
  const branch = (id) => { // a branch of the task with one commit, made without a tree of its own
    git(repo, 'checkout', '-q', '-b', `belay/${id}`, base); write(repo, `${id}.txt`, 'x\n'); commit(repo, id); git(repo, 'checkout', '-q', 'main');
  };
  for (const id of ['landed', 'squashed', 'elsewhere', 'no-plan', 'opted-out']) branch(id);
  git(repo, 'branch', 'belay/research', base);
  git(repo, 'merge', '--no-ff', '-q', '-m', 'the user lands it', 'belay/landed');
  git(repo, 'branch', 'belay/integrate/other', 'belay/elsewhere'); // whoever lands the run's branch still lacks it
  const tasks = [row('landed'), row('elsewhere'), row('no-plan', { policy: null }), row('opted-out', { policy: { ...PLAN, integrate: null } }), row('research'), row('merged', { integration: { state: 'merged', into: OWN } })];
  const a = await read(async () => ({ tasks }));
  assert.deepStrictEqual([a.not_on_run_branch, a.run_branch_unchecked], [[{ task: 'elsewhere', branch: 'belay/elsewhere' }], undefined]);

  git(repo, 'merge', '--squash', '-q', 'belay/squashed'); commit(repo, 'squash');
  assert.strictEqual(attentionLine(await read(async () => ({ tasks: [row('squashed')] }), { landedOn: 'main' })), null);

  const gone = row('gone'); gone.worktree = { ...gone.worktree, repo: `${dir}/no-such-repo` };
  assert.match(attentionLine(await read(async () => ({ tasks: [gone] }))), /not checked: whether 1 finished task is on the run's branch \(gone\)/);
});
