'use strict';
require('../helpers/tmp.cjs');
// share-builder.test.cjs — a plan's build `share` label through the real adapter (tests/mcp/rpc.cjs, the exact live call), the real run manager and the real plan executor, over the
// fake Claude Code executable (no real session). Two tasks on one label are built by ONE worker belay spawned in a home folder, each in a tree of its own, one after the other; each
// is evaluated, reviewed by a reviewer of its own and merged; the builder is closed only once both are merged. A spawn id two tasks name without a label is refused, in the
// preview and in the real call alike, and a label with unlike settings is refused.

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
const needs = (file) => ({ commands: [{ argv: [process.execPath, '-e', `process.exit(require('node:fs').existsSync(${JSON.stringify(file)}) ? 0 : 1)`], timeout_ms: 20000 }] });
const SHARED = { build: { spawn: { agent_type: 'coder' }, share: 'api' }, review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder', integrate: 'on_hold' };
const item = (id, file, policy, extra = {}) => ({ id, spec: `write ${file}`, acceptance: needs(file), files_owned: [file], policy, ...extra });

async function until(fn, what, ms = 90000) {
  const t0 = Date.now(); let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

async function rig(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-share-builder-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const op = await openCore({ dataDir: data, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  await op.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const a = launch({ role: 'orchestrator', run: RUN, data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE, BELAY_POLICY_TICK_MS: '200', FAKE_RECV_FILE: `${dir}/recv.jsonl`, ...env } });
  const cores = [];
  t.after(async () => {
    for (const c of cores) await c.close().catch(() => {});
    try { await op.shutdownOwner(); } catch { /* the adapter's owner may already be gone */ }
    await op.close().catch(() => {});
    await teardown(a, dir);
  });
  await a.initialize();
  return { a, op, repo, data, dir, cores };
}

test('a spawn id two tasks name without a label is refused in the preview and in the real call; a label with unlike settings is refused', async (t) => {
  const r = await rig(t);
  const two = (pa, pb) => ({ tasks: [item('d1', 'd1.txt', pa), item('d2', 'd2.txt', pb)] });
  const dup = { build: { spawn: { agent_type: 'coder', worker_id: 'bld-small' } } };
  const pre = (await r.a.call('task_create', { preview: true, ...two(dup, dup) })).structuredContent;
  assert.strictEqual(pre.preview, true);
  assert.ok(pre.refused, `the preview refuses, it does not count two builders: ${JSON.stringify(pre)}`);
  assert.strictEqual(pre.refused.code, 'E_ARGS');
  assert.match(pre.refused.message, /worker_id bld-small is also named by task d1/);
  assert.match(pre.refused.message, /same share: <label>/);
  const real = await r.a.call('task_create', two(dup, dup));
  assert.strictEqual(real.isError, true, 'the real call refuses the same plans');
  assert.strictEqual(real.structuredContent.error, 'E_ARGS');
  assert.strictEqual((await r.op.task.list({})).tasks.filter((x) => x.id === 'd1' || x.id === 'd2').length, 0, 'nothing was written');
  // a label whose tasks name unlike settings is not one builder
  const mixed = (await r.a.call('task_create', { preview: true, ...two({ build: { spawn: { agent_type: 'coder' }, share: 'x' } }, { build: { spawn: { agent_type: 'tester' }, share: 'x' } }) })).structuredContent;
  assert.ok(mixed.refused && /share x is also on task d1 with agent_type coder, not tester/.test(mixed.refused.message), JSON.stringify(mixed));
  const codex = (await r.a.call('task_create', { preview: true, tasks: [item('d1', 'd1.txt', { build: { spawn: { agent_type: 'coder', substrate: 'codex' }, share: 'x' } })] })).structuredContent;
  assert.ok(codex.refused && /needs a Claude Code builder/.test(codex.refused.message), JSON.stringify(codex));
  // the same id on two tasks of one label is the way, and one builder is counted
  const ok = (await r.a.call('task_create', { preview: true, ...two({ build: { spawn: { agent_type: 'coder', worker_id: 'bld-small' }, share: 'x' } }, { build: { spawn: { agent_type: 'coder', worker_id: 'bld-small' }, share: 'x' } }) })).structuredContent;
  assert.ok(!ok.refused, JSON.stringify(ok.refused));
  assert.strictEqual(ok.agents.builders, 1);
});

test('two tasks on one build label: one builder takes both in turn, each in a tree of its own, each reviewed by its own reviewer and merged; the builder is closed after the second merge', { timeout: 300000 }, async (t) => {
  const r = await rig(t);
  const { a, op, repo, data } = r;
  const rows = async () => (await op.task.list({})).tasks;
  const row = async (id) => (await rows()).find((x) => x.id === id);
  const workers = async () => ((await op.worker.list({})).workers || []);
  const asWorker = async (id) => { const c = await openCore({ dataDir: data, caller: callerFor('worker', { worker_id: id, run_id: RUN }), embed: false }); r.cores.push(c); return c; };
  const endTurn = async (id) => { const x = await a.call('worker_message', { worker_id: id, text: 'the work is handed back' }, 60000); assert.strictEqual(x.isError, false, JSON.stringify(x.structuredContent)); };
  const handBack = async (workerId, task, file) => {
    const x = await row(task);
    const tree = x.worktree.path;
    write(tree, file, `${task}\n`); commit(tree, `task ${task}`);
    const w = await asWorker(workerId);
    await w.lease.release({ lease_id: x.lease.id, reason: 'done', result: { branch: x.worktree.branch, head: cp.execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() } });
    await endTurn(workerId);
  };
  const evaluated = (id) => until(async () => { const x = await row(id); return x.state === 'done' || (x.results && x.results.evaluated_at) ? x : null; }, `${id} to be evaluated`);
  const review = async (work, verdict) => {
    const rev = await until(async () => (await rows()).find((x) => x.acceptance && x.acceptance.verdict === true && (x.depends_on || []).includes(work)), `the plan to create the review of ${work}`);
    const rw = await until(async () => (await workers()).find((w) => w.task_id === rev.id && w.state === 'running' && w.pid), `the reviewer of ${work}`);
    const rr = await row(rev.id);
    await (await asWorker(rw.id)).lease.release({ lease_id: rr.lease.id, reason: 'done', result: { verdict, summary: 'ok', findings: [] } });
    await endTurn(rw.id);
    return rw;
  };
  const merged = (id) => until(async () => ((await op.policy.list({})).rows || []).find((s) => s.step === 'integrate' && s.task_id === id && s.outcome === 'done'), `the plan to merge ${id}`);

  const batch = { tasks: [item('sb-1', 'a.txt', SHARED, { worktree: true }), item('sb-2', 'b.txt', SHARED)] };
  const pre = (await a.call('task_create', { preview: true, ...batch }, 120000)).structuredContent;
  assert.ok(!pre.refused, JSON.stringify(pre.refused));
  assert.strictEqual(pre.agents.builders, 1, 'one builder for the label in the preview');
  assert.strictEqual(pre.tasks[0].start, 'now');
  assert.match(pre.tasks[1].start, /^after builder share api is free .*ahead of it: sb-1/, 'the queue is shown');
  assert.deepStrictEqual(pre.tasks.map((x) => x.build_share), [{ label: 'api', builder: null }, { label: 'api', builder: null }]);

  const made = await a.call('task_create', batch, 120000);
  assert.strictEqual(made.isError, false, JSON.stringify(made.structuredContent));
  assert.deepStrictEqual(made.structuredContent.agents, pre.agents, 'the real answer counts what the preview counted');
  assert.deepStrictEqual(made.structuredContent.tasks.map((x) => x.start), pre.tasks.map((x) => x.start));

  // the label's builder is spawned once, in a home folder, for the first task; the second waits behind it
  const builder = await until(async () => (await workers()).find((w) => w.task_id === 'sb-1' && w.substrate === 'claude-code' && w.state === 'running' && w.pid), 'the plan to start the builder');
  assert.ok(builder.worktree.split('\\').join('/').endsWith(`/workers/${builder.id}/home`), `a home folder, not a task tree: ${builder.worktree}`);
  assert.strictEqual((await row('sb-1')).lease.holder, builder.id);
  assert.strictEqual((await row('sb-2')).lease, null, 'the second task waits behind the builder');
  assert.strictEqual((await workers()).filter((w) => w.agent_type === 'coder').length, 1, 'one coder');

  // the hand-back of the first frees the builder, which is handed the second in a tree cut for it
  await handBack(builder.id, 'sb-1', 'a.txt');
  assert.strictEqual((await evaluated('sb-1')).results.passed, true);
  const second = await until(async () => { const x = await row('sb-2'); return x.lease && x.lease.holder === builder.id ? x : null; }, 'the builder to be handed the second task');
  assert.ok(second.worktree && second.worktree.path && second.worktree.path !== (await row('sb-1')).worktree.path, 'a tree of its own');
  assert.strictEqual((await workers()).filter((w) => w.agent_type === 'coder').length, 1, 'still one coder');
  await until(async () => fs.readFileSync(`${r.dir}/recv.jsonl`, 'utf8').includes(second.worktree.path), 'the second task to reach the builder'); // a hand-back before it is told would undo the assignment
  await handBack(builder.id, 'sb-2', 'b.txt');
  assert.strictEqual((await evaluated('sb-2')).results.passed, true);

  // each has a review of its own, by a worker that is not the builder
  const rev1 = await review('sb-1', 'holds');
  assert.notStrictEqual(rev1.id, builder.id, 'no worker reviews its own work');
  await merged('sb-1');
  const stoppedBefore = (await workers()).find((w) => w.id === builder.id);
  assert.ok(['running', 'idle', 'starting'].includes(stoppedBefore.state), `the builder is not closed at the first merge: ${stoppedBefore.state}`);
  const rev2 = await review('sb-2', 'holds');
  assert.notStrictEqual(rev2.id, builder.id);
  assert.notStrictEqual(rev2.id, rev1.id, 'a reviewer of its own for each');
  await until(async () => {
    const w = (await workers()).find((x) => x.id === builder.id);
    if (['stopping', 'stopped', 'dead'].includes(w.state)) return ((await op.policy.list({})).rows || []).some((s) => s.step === 'integrate' && s.task_id === 'sb-2' && s.outcome === 'done') || assert.fail('the builder was closed before the second merge');
    return false;
  }, 'the builder to be closed once both are merged');
  const spawned = ((await op.policy.list({})).rows || []).filter((s) => s.step === 'build' && s.outcome === 'done');
  assert.deepStrictEqual(spawned.map((s) => [s.task_id, s.worker_id]), [['sb-1', builder.id], ['sb-2', builder.id]], 'both build steps name the one builder');
  const branches = cp.execFileSync('git', ['-C', repo, 'branch', '--list', 'belay/integrate/*'], { encoding: 'utf8' }).split('\n').map((s) => s.replace(/^[*+ ]+/, '').trim()).filter(Boolean);
  const files = cp.execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', branches[0]], { encoding: 'utf8' }).split('\n');
  assert.ok(files.includes('a.txt') && files.includes('b.txt'), 'both merged');
});
