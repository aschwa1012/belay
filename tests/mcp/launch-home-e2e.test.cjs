'use strict';
require('../helpers/tmp.cjs');
// launch-home-e2e.test.cjs — proposed ADR 0089 piece 1 through the real adapter (tests/mcp/rpc.cjs, the exact live call), the real run manager and the real
// plan executor, over the fake Claude Code executable (no real session: see the proposed amendment for what is not measured). A planned task is built by a
// worker whose row names a home folder, never a task tree; the test plays the worker's hands (it writes and commits in the task's tree by absolute path and
// hands the lease back through the core), the hand-back is evaluated in the TASK's tree, the review and the merge follow. The same worker is then handed a second
// task in another tree and works it; a second worker asking for the tree it holds is refused.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { callerFor, sleep } = require('../core/helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const RUN = 'live-1';
const fwd = (p) => String(p).split('\\').join('/');
const same = (a, b) => fwd(a).toLowerCase() === fwd(b).toLowerCase();
// the check runs in the folder it is evaluated in: it passes only where the task's own file is
const needs = (file) => ({ commands: [{ argv: [process.execPath, '-e', `process.exit(require('node:fs').existsSync(${JSON.stringify(file)}) ? 0 : 1)`], timeout_ms: 20000 }] });
const PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder', integrate: 'on_hold' };

async function until(fn, what, ms = 90000) {
  const t0 = Date.now(); let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

test('a planned task is built by a home-launched worker, evaluated in its tree, reviewed and merged; a worker started for one task then takes a task in another tree; a second worker is refused the tree the first holds', { timeout: 300000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-launch-home-e2e-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const recv = `${dir}/recv.jsonl`;
  const op = await openCore({ dataDir: data, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  await op.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const a = launch({ role: 'orchestrator', run: RUN, data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE, BELAY_POLICY_TICK_MS: '200', FAKE_RECV_FILE: recv } });
  const cores = [];
  t.after(async () => {
    for (const c of cores) await c.close().catch(() => {});
    try { await op.shutdownOwner(); } catch { /* the adapter's owner may already be gone */ }
    await op.close().catch(() => {});
    await teardown(a, dir);
  });
  await a.initialize();
  const rows = async () => (await op.task.list({})).tasks;
  const row = async (id) => (await rows()).find((x) => x.id === id);
  const workers = async () => ((await op.worker.list({})).workers || []);
  const asWorker = async (id) => { const c = await openCore({ dataDir: data, caller: callerFor('worker', { worker_id: id, run_id: RUN }), embed: false }); cores.push(c); return c; };
  // a hand-back is evaluated when the worker's turn ends with the lease released: the fake answers at once, so a message after the release is the turn that ends
  const endTurn = async (id) => { const r = await a.call('worker_message', { worker_id: id, text: 'the work is handed back' }, 60000); assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent)); };
  // what the worker does with its hands: its task's file, written and committed in the task's tree by absolute path, then the lease handed back
  const handBack = async (workerId, task, file) => {
    const r = await row(task);
    const tree = r.worktree.path;
    write(tree, file, `${task}\n`); commit(tree, `task ${task}`);
    const w = await asWorker(workerId);
    await w.lease.release({ lease_id: r.lease.id, reason: 'done', result: { branch: r.worktree.branch, head: cp.execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() } });
    await endTurn(workerId);
    return tree;
  };

  // ---- 1. the plan builds ha-1 with a worker whose folder on record is its home
  const made = await a.call('task_create', { tasks: [{ id: 'ha-1', spec: 'write a.txt', acceptance: needs('a.txt'), files_owned: ['a.txt'], worktree: true, policy: PLAN }] }, 120000);
  assert.strictEqual(made.isError, false, JSON.stringify(made.structuredContent));
  const tree1 = (await row('ha-1')).worktree.path;
  const builder = await until(async () => (await workers()).find((w) => w.task_id === 'ha-1' && w.substrate === 'claude-code' && w.state === 'running' && w.pid), 'the plan to start the builder');
  const home = `${data}/workers/${builder.id}/home`;
  assert.ok(same(builder.worktree, home), `the builder's row names its home as its folder: ${builder.worktree}`);
  assert.ok(!fwd(builder.worktree).startsWith(fwd(path.dirname(tree1)) + '/'), 'and the home is in no tree');
  const spec = JSON.parse(fs.readFileSync(`${data}/workers/${builder.id}/argv.json`, 'utf8')).spec;
  assert.ok(same(spec.cwd, tree1), `it was started in its task's tree, as every coder on the default surface is: ${spec.cwd}`);
  assert.ok(same(spec.args[spec.args.indexOf('--add-dir') + 1], path.dirname(tree1)), 'with the folder that holds the trees added');
  assert.ok(fs.readFileSync(recv, 'utf8').includes(tree1), "its task names the tree's absolute path");
  assert.ok((await row('ha-1')).lease.holder === builder.id, 'it holds the task');

  // ---- 2. the hand-back is evaluated in the task's tree (the check passes only there), then the review and the merge follow
  await handBack(builder.id, 'ha-1', 'a.txt');
  const built = await until(async () => { const r = await row('ha-1'); return r.state === 'done' || (r.results && r.results.evaluated_at) ? r : null; }, 'the hand-back to be evaluated');
  assert.strictEqual(built.state, 'done', JSON.stringify({ state: built.state, results: built.results, handoff: built.handoff }));
  assert.strictEqual(built.results.passed, true, JSON.stringify(built.results));
  // ---- 3. the SAME worker (the plan's builder, still holding nothing and not yet retired: that happens at the merge) is handed a task in another tree, and works it
  const made2 = await a.call('task_create', { tasks: [
    { id: 'ha-2', spec: 'write b.txt', acceptance: needs('b.txt'), files_owned: ['b.txt'], worktree: true },
    { id: 'ha-3', spec: 'write c.txt', acceptance: needs('c.txt'), files_owned: ['c.txt'], worktree: true },
    { id: 'ha-3b', spec: 'write d.txt', acceptance: needs('d.txt'), files_owned: ['d.txt'], tree_of: 'ha-3' },
  ] }, 120000);
  assert.strictEqual(made2.isError, false, JSON.stringify(made2.structuredContent));
  const tree2 = (await row('ha-2')).worktree.path; const tree3 = (await row('ha-3')).worktree.path;
  assert.ok(!same(tree2, tree3) && !same(tree1, tree2), 'three trees');
  const home1 = (await workers()).find((w) => w.id === builder.id).worktree;
  const given2 = await a.call('task_assign', { task_id: 'ha-2', worker_id: builder.id }, 60000);
  assert.strictEqual(given2.isError, false, JSON.stringify(given2.structuredContent));
  await until(async () => fs.readFileSync(recv, 'utf8').includes(tree2), 'the task text naming the second tree to reach the worker');
  await handBack(builder.id, 'ha-2', 'b.txt');
  const built2 = await until(async () => { const r = await row('ha-2'); return r.state === 'done' || (r.results && r.results.evaluated_at) ? r : null; }, 'the second hand-back to be evaluated');
  assert.strictEqual(built2.state, 'done', JSON.stringify({ state: built2.state, results: built2.results }));

  const given = await a.call('task_assign', { task_id: 'ha-3', worker_id: builder.id }, 60000);
  assert.strictEqual(given.isError, false, JSON.stringify(given.structuredContent));
  assert.strictEqual((await row('ha-3')).lease.holder, builder.id, 'the same worker holds the task in the other tree');
  await until(async () => fs.readFileSync(recv, 'utf8').includes(tree3), 'the task text naming the other tree to reach the worker');
  assert.ok(same((await workers()).find((w) => w.id === builder.id).worktree, home1), 'its folder is still its home');

  // a second worker asking for the tree the first holds is refused, naming the holder and the tree; nothing is written for it
  const refused = await a.call('worker_spawn', { substrate: 'claude-code', task_id: 'ha-3b', prompt: 'work', worker_id: 'second-w' }, 60000);
  assert.strictEqual(refused.isError, true, JSON.stringify(refused.structuredContent));
  const text = JSON.stringify(refused.structuredContent) + JSON.stringify(refused.content);
  assert.ok(text.includes(builder.id) && text.includes(tree3.split('/').pop()), `the refusal names the holder and the tree: ${text}`);
  assert.ok(!(await workers()).some((w) => w.id === 'second-w'), 'no worker row for the refused spawn');
  assert.ok(!fs.existsSync(`${data}/workers/second-w`), 'and no folder');
  assert.strictEqual((await row('ha-3b')).lease, null, 'the task holds no lease');

  // the hand-back of the task in the other tree is evaluated in ITS tree
  await handBack(builder.id, 'ha-3', 'c.txt');
  const built3 = await until(async () => { const r = await row('ha-3'); return r.state === 'done' || (r.results && r.results.evaluated_at) ? r : null; }, 'the third hand-back to be evaluated');
  assert.strictEqual(built3.state, 'done', JSON.stringify({ state: built3.state, results: built3.results }));
  const rev = await until(async () => (await rows()).find((x) => x.acceptance && x.acceptance.verdict === true && (x.depends_on || []).includes('ha-1')), 'the plan to create the review');
  const reviewer = await until(async () => (await workers()).find((w) => w.task_id === rev.id && w.state === 'running' && w.pid), 'the plan to start the reviewer');
  assert.notStrictEqual(reviewer.id, builder.id, 'no worker reviews its own work');
  const rr = await row(rev.id);
  await (await asWorker(reviewer.id)).lease.release({ lease_id: rr.lease.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
  await endTurn(reviewer.id);
  await until(async () => ((await op.policy.list({})).rows || []).find((s) => s.step === 'integrate' && s.task_id === 'ha-1' && s.outcome === 'done'), 'the plan to merge ha-1');
  const branches = cp.execFileSync('git', ['-C', repo, 'branch', '--list', 'belay/integrate/*'], { encoding: 'utf8' }).split('\n').map((s) => s.replace(/^[*+ ]+/, '').trim()).filter(Boolean);
  assert.ok(branches.length >= 1, 'an integration branch was made');
  assert.ok(branches.some((b) => cp.execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', b], { encoding: 'utf8' }).split('\n').includes('a.txt')), 'the merge carries the work');

});
