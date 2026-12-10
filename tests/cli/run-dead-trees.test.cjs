'use strict';
// run-dead-trees.test.cjs — the start of `belay run` removes the task trees of runs proven dead, by the close's own rules. Real git in
// throwaway repositories, a real core in this process; the sweep module is called as cmd-run calls it. Nothing here runs Claude Code.

const { test: nodeTest, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { core, sandbox, cleanup, callerFor, deadPid } = require('../core/helpers.cjs');
const SH = require('./stop-helpers.cjs');
const { makeRepo, git, write, commit, guarded } = require('../core/worktree-helpers.cjs');
const { sweepDead, lines } = require('../../src/cli/run-dead-trees.cjs');
const { waitFor } = require('../helpers/wait.cjs');
const test = guarded(nodeTest);

const { openCore } = core('index.cjs');
const OK = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
let dir, data, repo, owner, starter, n = 0;
const opened = [];

// A run with a recorded run process (dead, or this process when `live`) and an orchestrator attach; `end` ends its row.
async function mkRun(name, { live = false } = {}) {
  const op = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: name }), embed: false });
  await op.run.attach({ adapter_pid: live ? process.pid : deadPid() });
  const orch = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: name }), embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  opened.push(op, orch);
  return { op, orch, end: () => op.run.end({ exit_reason: 'test' }) };
}
// A task with its tree: cancelled (clean), or `done` with a commit of its own (evaluated, not merged), or left open.
async function treeTask(r, mode = 'cancelled') {
  const t = await r.orch.task.create({ spec: `work ${++n}`, files_owned: [`d${n}.txt`], acceptance: OK });
  const w = (await r.op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  if (mode === 'done') {
    write(w.path, `d${n}.txt`, 'x\n'); commit(w.path, `work ${n}`);
    assert.strictEqual((await r.orch.task.evaluate({ task_id: t.id })).state, 'done');
  } else if (mode === 'cancelled') await r.orch.task.cancel({ task_id: t.id, reason: 'test' });
  return { id: t.id, w };
}
const start = (extra = {}) => sweepDead({ core: starter, runId: 'starter', ...extra });

before(async () => {
  dir = sandbox(); data = `${dir}/data`; repo = makeRepo(dir);
  owner = await openCore({ dataDir: data, caller: callerFor('orchestrator'), embed: false });
  await owner.run.attach({ adapter_pid: process.pid });
  starter = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'starter' }), embed: false });
});
after(async () => {
  for (const c of [starter, ...opened]) await c.close();
  await owner.shutdownOwner(); await owner.close();
  cleanup(dir);
});

test("a dead run's merged clean tree is removed at the next run's start and named", async () => {
  const r = await mkRun('dead-clean');
  const { id, w } = await treeTask(r, 'done'); // a done task with a commit of its own, merged: the tree is finished work
  const m = await r.orch.integration.merge({ task_ids: [id], evaluate: false });
  assert.ok(m.state === 'merged' || m.state === 'evaluated', m.state);
  await r.end();
  const b = await start();
  assert.ok(b.removed.some((x) => x.task_ids.includes(id) && x.path === w.path), JSON.stringify(b));
  assert.ok(!fs.existsSync(w.path));
  assert.ok(git(repo, 'rev-parse', `refs/heads/${w.branch}`), 'the branch is kept');
  assert.ok(lines(b).some((l) => l.includes(`removed: ${w.path}`)), lines(b).join('\n'));
  assert.strictEqual((await start()).removed.length, 0, 'a second start has nothing to do');
});

test('uncommitted, untracked and unmerged work is kept and named with its reason', async () => {
  const rD = await mkRun('dead-dirty'); const dirty = await treeTask(rD);
  write(dirty.w.path, 'base/keep.txt', 'changed\n');
  const rU = await mkRun('dead-untracked'); const untracked = await treeTask(rU);
  write(untracked.w.path, 'new-file.txt', 'u\n');
  const rM = await mkRun('dead-unmerged'); const unmerged = await treeTask(rM, 'done');
  await Promise.all([rD.end(), rU.end(), rM.end()]);
  const b = await start();
  const why = (t) => (b.kept.find((x) => x.task_ids.includes(t.id)) || {}).reason;
  assert.strictEqual(why(dirty), 'dirty', JSON.stringify(b));
  assert.strictEqual(why(untracked), 'dirty');
  assert.strictEqual(why(unmerged), 'not_merged');
  for (const t of [dirty, untracked, unmerged]) assert.ok(fs.existsSync(t.w.path), 'nothing of it was removed');
  const text = lines(b).join('\n');
  assert.match(text, /kept 3/);
  assert.match(text, /\(not_merged: /);
  assert.ok(text.includes(unmerged.w.path));
});

test('a tree belay did not make is untouched', async () => {
  const r = await mkRun('dead-foreign'); await treeTask(r); await r.end();
  const foreign = `${repo}.worktrees/user-made`;
  git(repo, 'worktree', 'add', '-q', '-b', 'user-branch', foreign);
  write(foreign, 'mine.txt', 'mine\n');
  const b = await start();
  assert.ok(fs.existsSync(`${foreign}/mine.txt`), "the user's tree and its file stand");
  assert.ok(![...b.removed, ...b.kept, ...b.failed].some((x) => x.path === foreign), 'no row names it, so nothing is judged');
  assert.ok(git(repo, 'worktree', 'list').includes('user-made'));
});

test("a live run's trees are untouched and counted, not named as kept", async () => {
  const r = await mkRun('alive', { live: true });
  const { w } = await treeTask(r);
  const b = await start();
  assert.ok(fs.existsSync(w.path));
  assert.strictEqual(b.removed.length, 0);
  assert.ok(b.untouched >= 1 && !b.kept.some((x) => x.path === w.path));
  const own = await sweepDead({ core: starter, runId: 'alive' });
  assert.ok(!own.runs_checked.includes('alive'), "the starting run's own id is skipped");
});

test('a failing removal does not stop the start, and the line names the manual command', async () => {
  const r = await mkRun('dead-fail'); await treeTask(r); await r.end();
  const b = await start({ deps: { prune: async () => { throw new Error('boom'); } } });
  assert.match(b.error, /boom/);
  assert.match(lines(b).join('\n'), /trees were left; belay worktree prune --yes removes the merged ones/);
});

test('a slow removal is cut at the bound and cancelled; the start goes on', async () => {
  const r = await mkRun('dead-slow'); await treeTask(r); await r.end();
  const cancelled = [];
  const t0 = Date.now();
  const b = await start({ boundMs: 50, deps: { prune: () => new Promise(() => {}), cancel: async (a) => { cancelled.push(a.run_id); } } });
  assert.strictEqual(b.skipped, 'timeout');
  assert.ok(cancelled.length === 1 && b.left.includes(cancelled[0]));
  assert.ok(Date.now() - t0 < 10000);
  assert.match(lines(b).join('\n'), /cut by its time bound; trees were left .a removal may still be finishing.; belay worktree prune --yes/);
});

test("the run's keep_task_worktrees lever skips it: nothing is judged", async () => {
  let called = false;
  const b = await start({ keep: true, deps: { prune: async () => { called = true; return {}; } } });
  assert.strictEqual(b.skipped, 'keep_task_worktrees');
  assert.strictEqual(called, false);
  assert.deepStrictEqual(lines(b), []);
});

test('a cut keeps what the sweep had done, names the tree in flight, and reports the rest as left', async () => {
  const r1 = await mkRun('dead-cut-a'); await treeTask(r1); await r1.end();
  let release;
  const gate = new Promise((res) => { release = res; });
  const b = await start({ boundMs: 50, deps: {
    prune: async () => { await gate; return { removed: [{ task_ids: ['t-late'], path: 'P/late' }], kept: [], failed: [], orphans: [] }; },
    cancel: async () => { release(); return { in_flight: 'P/inflight' }; },
  } });
  assert.strictEqual(b.skipped, 'timeout');
  assert.deepStrictEqual(b.removed.map((x) => x.path), ['P/late'], 'the result that settled after the cancel is kept');
  assert.strictEqual(b.unsettled, false);
  const text = lines(b).join('\n');
  assert.match(text, /removed 1/);
  assert.match(text, /trees were left/);
});

test('a removal that does not settle is named as possibly unrecorded and the report says it may still be finishing', async () => {
  const r = await mkRun('dead-cut-b'); await treeTask(r); await r.end();
  const b = await start({ boundMs: 50, deps: { prune: () => new Promise(() => {}), cancel: async () => ({ in_flight: 'P/inflight' }) } });
  assert.strictEqual(b.unsettled, true);
  assert.deepStrictEqual(b.possibly_unrecorded, ['P/inflight']);
  const text = lines(b).join('\n');
  assert.match(text, /worktree possibly removed but not recorded: P\/inflight/);
  assert.match(text, /may still be finishing/);
});

test('finding the runs is inside the bound too', async () => {
  const hang = { task: { list: () => new Promise(() => {}) } };
  const b = await sweepDead({ core: hang, runId: 'starter', boundMs: 50 });
  assert.strictEqual(b.skipped, 'timeout');
  assert.match(lines(b).join('\n'), /prune --yes removes the merged ones/);
});

test('Ctrl-C during the start removal stops it, reports it, and passes the signal on', async () => {
  const r = await mkRun('dead-sigint'); await treeTask(r); await r.end();
  const cancelled = [], printed = []; let reraised = 0, printedAtRaise = null, pruneEntered = false;
  const p = start({ print: (t) => printed.push(t), deps: { prune: () => { pruneEntered = true; return new Promise(() => {}); }, cancel: async (a) => { cancelled.push(a.run_id); return {}; }, reraise: () => { reraised += 1; printedAtRaise = printed.length; } } });
  await waitFor(() => pruneEntered, { label: 'the removal to reach the hanging prune' }); // the signal is sent while a removal is in flight, however long the start took
  process.emit('SIGINT');
  const b = await p;
  assert.strictEqual(b.skipped, 'interrupted');
  assert.strictEqual(cancelled.length, 1);
  assert.strictEqual(reraised, 1);
  assert.ok(printedAtRaise > 0 && /interrupted/.test(printed.join('')), 'what was done is printed before the signal is passed on');
});

test('integration trees and trees recorded by no row are in the lines', () => {
  const b = { skipped: null, removed: [], kept: [], failed: [], integration_removed: [{ path: 'I/gone' }], integration_kept: [{ path: 'I/kept', reason: 'dirty', detail: 'x' }], orphans: [{ path: 'O/orphan', branch: 'belay/x' }], untouched: 0, left: [], possibly_unrecorded: [], unsettled: false, error: null };
  const text = lines(b).join('\n');
  assert.match(text, /integration trees: removed 1, kept 1/);
  assert.match(text, /I\/kept \(dirty: x\)/);
  assert.match(text, /1 tree\(s\) recorded by no row, untouched; O\/orphan/);
});

test('belay run itself removes a dead run\'s tree before the orchestrator attaches, and records it in the receipt', async () => {
  const sbox = SH.sandbox();
  const prevData = data, prevRepo = repo;
  const seedData = `${sbox}/.belay`;
  const seedRepo = makeRepo(sbox);
  let tree, ownerCore, cores = [], runCtx = null;
  try {
    data = seedData; repo = seedRepo; // mkRun and treeTask read these
    ownerCore = await openCore({ dataDir: seedData, caller: callerFor('orchestrator'), embed: false });
    await ownerCore.run.attach({ adapter_pid: process.pid });
    const before = opened.length;
    const r = await mkRun('dead-e2e');
    tree = await treeTask(r);
    await r.end();
    cores = opened.splice(before);
    for (const c of cores) await c.close();
    await ownerCore.shutdownOwner(); await ownerCore.close(); ownerCore = null;
    const { specPath, runId, orchestratorDir } = SH.makeSpec(sbox, { poll_ms: 300 });
    const run = SH.runCli(specPath, seedData, { BELAY_CLAUDE_EXE: `${SH.ROOT}/tests/run/fakes/fake-claude.cjs`, FAKE_ANSWER_DELAY_MS: '60000' });
    const orch = await SH.connectOrchestratorCore(seedData, runId, run);
    runCtx = { run, orch, runId, orchestratorDir };
    assert.ok(!fs.existsSync(tree.w.path), 'the dead run\'s tree was removed by the time the new run attached');
    await new Promise((res) => { const c = require('node:child_process').spawn(process.execPath, [SH.CLI, 'stop', runId, '--data', seedData], { cwd: SH.ROOT, windowsHide: true }); c.once('exit', res); });
    await SH.waitForExit(run.proc, 30000);
    const receipt = JSON.parse(fs.readFileSync(`${orchestratorDir}/run.json`, 'utf8'));
    assert.ok(receipt.dead_trees_at_start.removed.some((x) => x.path === tree.w.path), JSON.stringify(receipt.dead_trees_at_start));
  } finally {
    if (runCtx) { if (runCtx.run.proc.exitCode === null) { try { runCtx.run.proc.kill(); } catch { /* exact child handle */ } } await SH.releaseCore(runCtx.orch); }
    if (ownerCore) await SH.releaseCore(ownerCore);
    data = prevData; repo = prevRepo;
    SH.cleanup(sbox);
  }
});
