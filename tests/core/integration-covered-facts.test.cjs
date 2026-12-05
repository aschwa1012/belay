'use strict';
// A task that landed inside another task's merge (S, a tree_of sharer of T, in the merge's `covers`) has checks of its own on the merged head.
// What reads that head must follow them: an `evaluate: false` repeat keeps S's unfinished check, S's own fact follows S's own checks, and a
// branch the user owns does not move past S's failing check. Real git; the short budget is the tests-only BELAY_TEST_MERGE_BUDGET_MS seam.
require('../helpers/tmp.cjs');
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, git, guarded } = require('./worktree-helpers.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const IC = require('../../src/core/integration-checks.cjs');
const slow = guarded(test);
const { openCore } = core('index.cjs');
const INTO = 'belay/integrate/test-run';

let testCtx;
before(() => { testCtx = process.env.NODE_TEST_CONTEXT; delete process.env.NODE_TEST_CONTEXT; });
after(() => { delete process.env.BELAY_TEST_MERGE_BUDGET_MS; if (testCtx !== undefined) process.env.NODE_TEST_CONTEXT = testCtx; });

// mode 'ok' passes; 'keep' fails without base/keep.txt; 'hang' never ends inside an integration tree (so the hand-back evaluation passes).
const cmd = (counter, tag, mode) => ({ argv: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(counter)}, ${JSON.stringify(tag)} + '\\n'); ${mode === 'keep' ? "process.exit(require('fs').existsSync('base/keep.txt') ? 0 : 1)" : mode === 'hang' ? "if (process.cwd().includes('integrate-test-run')) setTimeout(() => {}, 30000)" : 'process.exit(0)'}`], timeout_ms: 600000 });
const ran = (counter) => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean) : []);

// X (merged first by each test), T in its own tree, S in T's tree; all three judged done.
async function setup({ sMode, xRemovesKeep }) {
  const dir = sandbox();
  const counter = path.join(dir, 'counter.txt').split('\\').join('/');
  const orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  const op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
  const repo = makeRepo(dir);
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  await op.run.attach({ adapter_pid: process.pid, merge_into: 'allowed' });
  const mk = async (spec, acceptance, extra = {}) => orch.task.create({ spec, acceptance: { commands: [acceptance] }, ...extra });
  let x = await mk('x', cmd(counter, 'X', 'ok'));
  x = await op.task.worktreeCreate({ task_id: x.id, repo });
  if (xRemovesKeep) fs.rmSync(path.join(x.worktree.path, 'base/keep.txt')); else write(x.worktree.path, 'x.txt', 'x\n');
  commit(x.worktree.path, 'x');
  assert.strictEqual((await orch.task.evaluate({ task_id: x.id })).state, 'done');
  let t = await mk('t', cmd(counter, 'T', 'ok'));
  t = await op.task.worktreeCreate({ task_id: t.id, repo });
  write(t.worktree.path, 't.txt', 't\n'); commit(t.worktree.path, 't');
  assert.strictEqual((await orch.task.evaluate({ task_id: t.id })).state, 'done');
  const s = await mk('s', cmd(counter, 'S', sMode), { tree_of: t.id, depends_on: [t.id] });
  write(t.worktree.path, 's.txt', 's\n'); commit(t.worktree.path, 's');
  assert.strictEqual((await orch.task.evaluate({ task_id: s.id })).state, 'done');
  const close = async () => { delete process.env.BELAY_TEST_MERGE_BUDGET_MS; await op.close(); try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); } };
  const fact = async (id) => (await orch.task.list({})).tasks.find((z) => z.id === id).integration;
  return { counter, orch, op, repo, x, t, s, close, fact };
}

slow('a covered task whose own check fails on the merged head does not read its peer\'s passed result', async () => {
  const e = await setup({ sMode: 'keep', xRemovesKeep: true });
  try {
    await e.orch.integration.merge({ task_ids: [e.x.id], into: INTO });
    const r = await e.orch.integration.merge({ task_ids: [e.t.id], into: INTO });
    assert.strictEqual(r.passed, false);
    const fs_ = await e.fact(e.s.id), ft = await e.fact(e.t.id);
    assert.deepStrictEqual([fs_.state, fs_.via, fs_.id, fs_.head], ['merged', e.t.id, r.id, r.head_sha], 'S still reads landed through T');
    assert.strictEqual(fs_.passed, false, 'S\'s result is its own failing check');
    assert.strictEqual(PW.mergedOk({ integration: fs_ }), false, 'so a task that depends on S is not released');
    assert.strictEqual(ft.passed, true, 'T\'s own check passed, and its fact says so');
  } finally { await e.close(); }
});

slow('a covered task whose own check did not finish reads unfinished, not its peer\'s passed result', async () => {
  const e = await setup({ sMode: 'hang', xRemovesKeep: false });
  try {
    await e.orch.integration.merge({ task_ids: [e.x.id], into: INTO });
    process.env.BELAY_TEST_MERGE_BUDGET_MS = '4000';
    const r = await e.orch.integration.merge({ task_ids: [e.t.id], into: INTO });
    assert.strictEqual(r.passed, null);
    const f = await e.fact(e.s.id);
    assert.deepStrictEqual([f.state, f.via], ['merged', e.t.id]);
    assert.strictEqual(f.passed, null, 'neither passed nor failed');
    assert.strictEqual((f.checks_unfinished || []).length, 1, 'S\'s unfinished check is named');
    assert.strictEqual(PW.mergedOk({ integration: f }), false);
  } finally { await e.close(); }
});

slow('a branch the user owns does not move past a covered task\'s failing check', async () => {
  const e = await setup({ sMode: 'keep', xRemovesKeep: true });
  try {
    git(e.repo, 'branch', 'feature/u');
    assert.strictEqual((await e.orch.integration.merge({ task_ids: [e.x.id], into: 'feature/u' })).passed, true);
    const before = git(e.repo, 'rev-parse', 'feature/u');
    fs.writeFileSync(e.counter, '');
    const r = await e.orch.integration.merge({ task_ids: [e.t.id], into: 'feature/u' });
    assert.deepStrictEqual(ran(e.counter).sort(), ['S', 'T'], 'S\'s own command ran on the merged head');
    assert.strictEqual(r.checks.find((c) => c.task_ids.includes(e.s.id)).passed, false);
    assert.strictEqual(r.passed, false);
    assert.strictEqual(r.applied, 'none');
    assert.strictEqual(git(e.repo, 'rev-parse', 'feature/u'), before, 'feature/u did not move');
  } finally { await e.close(); }
});

slow('an evaluate:false repeat keeps a covered task\'s unfinished check: the head does not read checked', async () => {
  const e = await setup({ sMode: 'hang', xRemovesKeep: false });
  try {
    await e.orch.integration.merge({ task_ids: [e.x.id], into: INTO });
    process.env.BELAY_TEST_MERGE_BUDGET_MS = '4000';
    const r = await e.orch.integration.merge({ task_ids: [e.t.id], into: INTO });
    assert.strictEqual(r.passed, null);
    // the budget (started at the checks, with the test variable set) covers all of them, so on a slow machine X's and T's commands may not finish either: S's must be among those that did not
    const owed = IC.unfinishedOf(r.checks).map((c) => c.task_ids.join()).sort();
    assert.ok(owed.includes(e.s.id), 'S\'s command did not finish');
    assert.deepStrictEqual(IC.unfinishedOf(r.checks).filter((c) => c.exit_code === 0 && !c.timed_out), [], 'no command that ran to its own exit 0 reads unfinished'); // one the budget cut can still record exit 0, with timed_out
    await e.op.run.attach({ adapter_pid: process.pid, merge_checks: [cmd(e.counter, 'RUN', 'ok')] }); // a run-level check that passes
    fs.writeFileSync(e.counter, '');
    delete process.env.BELAY_TEST_MERGE_BUDGET_MS; // the repeat runs one passing run-level check: a slow step must not spend a short budget
    const again = await e.orch.integration.merge({ task_ids: r.task_ids, into: INTO, evaluate: false });
    assert.deepStrictEqual(ran(e.counter), ['RUN'], 'no task command ran');
    assert.deepStrictEqual(IC.unfinishedOf(again.checks).map((c) => c.task_ids.join()).sort(), owed, 'every unfinished check, S\'s among them, is carried onto the new row');
    assert.strictEqual(again.passed, null, 'a head with an unfinished check is not checked');
  } finally { await e.close(); }
});
