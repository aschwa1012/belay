'use strict';
require('../helpers/tmp.cjs');
// policy-repair.test.cjs — a red merged head is repaired inside the plan. (1) A round step whose builder belay itself stopped (the plan's close of merged work, the idle
// close: the worker row's stopped_by) brings it back; every other stopper's stop is never undone, and the exception says who stopped it. (2) A task with no depends_on, cut
// from the run's integration branch, is merged by the plan onto a red head, and the dependents that waited on the red work are then ready. Real core, real executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { guarded, makeRepo, write, commit, git } = require('../core/worktree-helpers.cjs');
const { deadPid } = require('../core/helpers.cjs');
const T = require('../../src/mcp/tools.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const names = (out) => out.steps.map((s) => [s.step, s.task_id, s.outcome]);
const CHECK = { commands: [{ argv: [process.execPath, 'check.cjs'], timeout_ms: 20000 }] };
const BRANCH = `belay/integrate/${M.RUN}`;
const BAD_CHECK = "process.exit(require('node:fs').existsSync('bad.txt') ? 1 : 0);\n";

// a adds bad.txt; b's check fails once a is in the tree it is merged into (it passes alone). Both are reviewed and held: the plan merges them and the head is red.
async function redHead(e, plan = M.PLAN) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const work = async (label, files, acceptance, create = {}) => {
    const t = await e.orch.task.create({ spec: label, acceptance, policy: plan, ...create });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    for (const [f, text] of Object.entries(files)) write(wt, f, text);
    commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, `build-${label}`, t, undefined, wt)).state, 'done');
    await M.reviewed(e, t, label, 'holds');
    return { t, wt };
  };
  const a = await work('a', { 'bad.txt': 'x\n' }, M.PASS);
  const b = await work('b', { 'check.cjs': BAD_CHECK }, CHECK);
  return { repo, a, b, work };
}
const newest = async (e) => (await e.h.integration.list({})).integrations.reduce((x, y) => (Number(y.seq) > Number(x.seq) ? y : x));
// The row the run manager writes for a stop: `stopped`, the dead process, and who stopped it.
const stopRow = (e, id, by, extra = {}) => e.orch.worker.write({ id, state: 'stopped', pid: deadPid(), exit_code: 0, death_established_by: 'exit-event', ...(by === undefined ? {} : { stopped_by: by }), ...extra });
const revive = (e, calls) => async (id) => { calls.push(id); await e.orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), stopped_by: null }); };
const stepRows = (e) => M.stepsOf(e);
const holderOf = (e, taskId) => M.leaseOf(e, taskId).holder;
async function handBackFix(e, fixId) {
  const l = M.leaseOf(e, fixId);
  const w = await e.worker(l.holder);
  await w.lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'fixed' } });
  return M.evaluate(e, fixId, true);
}

for (const by of ['retire', 'idle_stop', 'run_close']) {
  test(`the original scenario: two merged tasks, the merged head red, the red task's builder stopped by belay (${by}): it is restarted and fix_checks runs, no E8`, async () => {
    const e = await M.env({ label: `repair-stopped-${by}` });
    try {
      const { b } = await redHead(e);
      assert.deepStrictEqual(names(await e.tick()).map((s) => s[0]), ['integrate', 'integrate']);
      assert.strictEqual((await newest(e)).passed, false, 'the merged head is red');
      await stopRow(e, 'build-b', by);
      const calls = [];
      const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls) }).tick();
      assert.deepStrictEqual(names(out), [['fix_checks', b.t.id, 'done']]);
      assert.deepStrictEqual(calls, ['build-b'], 'the same builder, restarted');
      assert.strictEqual(holderOf(e, M.fixesOf(e, b.t.id)[0].id), 'build-b');
      assert.ok(stepRows(e).some((s) => s.step === 'restart'), 'the restart is a plan step of its own');
      assert.deepStrictEqual((await e.poll()).filter((w) => w.exception === 'E8'), [], 'no E8');
    } finally { await e.close(); }
  });
}

test('a belay-stopped builder that cannot be restarted is replaced by a fresh coder of build.spawn in its tree', async () => {
  const e = await M.env({ label: 'repair-stopped-spawn' });
  try {
    const { b } = await redHead(e, { ...M.PLAN, build: { spawn: { agent_type: 'coder' } } });
    await e.tick();
    await stopRow(e, 'build-b', 'retire');
    const spawned = [];
    const spawnFor = (stepCore) => async (a) => { spawned.push(a); await e.worker(a.worker_id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: async () => { throw Object.assign(new Error('no session'), { code: 'E_NOT_FOUND' }); }, spawnFor }).tick();
    assert.deepStrictEqual(names(out), [['fix_checks', b.t.id, 'done']]);
    assert.strictEqual(spawned.length, 1);
    assert.match(holderOf(e, M.fixesOf(e, b.t.id)[0].id), /^bld-/);
  } finally { await e.close(); }
});

// Every other stopper, and a row from before the column (null), is not undone; the exception names the stopper and the way out.
for (const by of ['orchestrator', 'operator', 'pause', 'restart', 'unattributed', null]) {
  test(`a builder stopped by ${by === null ? 'no recorded stopper (a row from before the column)' : by} is not revived: the exception names who and what the orchestrator can do`, async () => {
    const e = await M.env({ label: `repair-deliberate-${by}` });
    try {
      const { b } = await redHead(e);
      await e.tick();
      await stopRow(e, 'build-b', by, by === 'restart' ? { exited_at: Date.now() - 600000 } : {}); // a restart's stop that is long past
      const calls = [];
      const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls) }).tick();
      assert.deepStrictEqual(names(out), [['fix_checks', b.t.id, 'exception']]);
      assert.deepStrictEqual(calls, [], 'not restarted');
      const err = stepRows(e).find((s) => s.step === 'fix_checks').error;
      assert.ok(err.includes(`stopped by ${by === null ? 'an unrecorded stopper' : by}; lifted by task_create repairs, then task_assign;`), err); // the root is done: an assign of it is refused, so the row names the repair
      if (by === 'orchestrator') {
        const w = (await e.poll()).find((x) => x.exception === 'E8' && x.field === 'fix_checks');
        assert.ok(w, 'the E8 wakes');
        // the root is done and merged: a restart or an assign lifts nothing there, and a plan amend retakes no fix_checks step, so the repair made by hand is named
        assert.match(w.text, /field fix_checks\. (Step fix_checks failed: )?stopped by orchestrator; lifted by task_create repairs, then task_assign/);
        assert.ok(!/worker_restart|task_assign the task/.test(w.text), w.text);
        assert.ok(M.B(w.text) <= require('../../src/run/release-eval.cjs').WAKE_TEXT_MAX, `${M.B(w.text)} bytes`);
      }
    } finally { await e.close(); }
  });
}

// Work built through the plan's own spawn, so the plan's close (retire) is the real one: b is merged green alone and its builder closed; a then lands bad.txt and b's check
// fails on the merged head; the fix round brings b's builder back; b is merged again and the builder is closed a second time.
test('retire, revive, retire again as one sequence through the real retire(): the stop is recorded on the row, and the round brings the builder back', async () => {
  const e = await M.env({ label: 'repair-retire-sequence' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const plan = { ...M.PLAN, build: { spawn: { agent_type: 'coder' } } };
    const spawnFor = (stepCore) => async (a) => { await e.worker(a.worker_id, a.worktree); await stepCore.task.assign({ task_id: a.task_id, worker_id: a.worker_id }); return { id: a.worker_id }; };
    const stops = [];
    // The run manager's graceful stop: the row it writes is `stopped`, and `by` is what policy-wire.cjs passes.
    const stopWorker = async (id) => { stops.push(id); await e.orch.worker.write({ id, state: 'stopped', pid: deadPid(), exit_code: 0, death_established_by: 'exit-event', stopped_by: 'retire' }); };
    const calls = [];
    const x = e.exec({ dataDir: `${e.dir}/data`, spawnFor, stopWorker, restartWorker: revive(e, calls) });
    const built = async (label, files, acceptance) => {
      const t = await e.orch.task.create({ spec: label, acceptance, policy: plan });
      const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
      for (const [f, text] of Object.entries(files)) write(wt, f, text);
      commit(wt, `task ${t.id}`);
      await x.tick(); // the build step spawns the coder with the task
      const builder = holderOf(e, t.id);
      assert.match(builder, /^bld-/);
      const l = M.leaseOf(e, t.id);
      await (await e.worker(builder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'h' } });
      assert.strictEqual((await M.evaluate(e, t.id, wt)).state, 'done');
      await M.reviewed(e, t, label, 'holds');
      return { t, wt, builder };
    };
    const b = await built('b', { 'check.cjs': BAD_CHECK }, CHECK);
    await x.tick(); // b is merged (green on its own)
    await x.tick(); // and the next pass closes its builder (retire reads the rows as the pass began)
    assert.deepStrictEqual(stops, [b.builder], 'the plan closed the builder of merged work');
    assert.strictEqual((await e.h.worker.list({})).workers.find((w) => w.id === b.builder).stopped_by, 'retire');
    const a = await built('a', { 'bad.txt': 'x\n' }, M.PASS);
    await x.tick(); // a is merged; b's check fails on the merged head
    assert.strictEqual((await newest(e)).passed, false);
    const fixed = await x.tick();
    assert.deepStrictEqual(names(fixed).filter((s) => s[0] === 'fix_checks'), [['fix_checks', b.t.id, 'done']]);
    assert.deepStrictEqual(calls, [b.builder], 'the closed builder was brought back');
    const [fix] = M.fixesOf(e, b.t.id);
    assert.strictEqual(holderOf(e, fix.id), b.builder);
    git(b.wt, 'merge', '-q', '--no-edit', BRANCH); git(b.wt, 'rm', '-q', 'bad.txt'); commit(b.wt, 'remove the file the check refuses');
    assert.strictEqual((await handBackFix(e, fix.id)).state, 'done');
    await x.tick(); // b is merged again, green; the builder is closed a second time
    await x.tick();
    assert.strictEqual(stops.filter((s) => s === b.builder).length, 2, `closed again: ${JSON.stringify(stops)}`);
    assert.ok(a.t.id);
  } finally { await e.close(); }
});

// ---- B: repairing a red head inside the plan ----

// The fix round is spent (max_fix_rounds 0), so the head stays red and the plan halts the red work with an exception.
async function redAtCap(e) {
  const r = await redHead(e);
  await e.tick();
  assert.strictEqual((await newest(e)).passed, false);
  return r;
}
// A task created EXACTLY as the orchestrator prompt says: task_create with worktree "belay/integrate/<run>" (the tool layer's validation, then the compose create). It removes
// the file the red check refuses; handed back by a worker and held.
async function repairTask(e, r, { label = 'repair', worktree = BRANCH, extra = {} } = {}) {
  const callCore = (dotted, args) => { const [g, n] = dotted.split('.'); return e.orch[g][n](args); };
  const C = createCompose({ callCore, manager: () => null, openManager: async () => null, dataDir: e.dir, runId: M.RUN });
  const args = T.validateArgs('task_create', { spec: 'remove bad.txt', acceptance: M.PASS, policy: M.PLAN, worktree, ...extra }, { role: 'orchestrator' });
  const t = await C.create(args);
  assert.strictEqual(t.worktree.base_ref, worktree, 'the tree was cut from the integration branch');
  const wt = t.worktree.path;
  git(wt, 'rm', '-q', 'bad.txt'); commit(wt, 'remove the file the check refuses');
  assert.strictEqual((await M.handBack(e, `build-${label}`, t, undefined, wt)).state, 'done');
  await M.reviewed(e, t, label, 'holds');
  return t;
}

for (const form of [BRANCH, `refs/heads/${BRANCH}`]) {
  test(`a repair task created as the prompt says (task_create worktree "${form}") is merged by the plan onto a red head; the merged checks pass and dependents become ready`, async () => {
    const e = await M.env({ label: `repair-task-${form.length}`, attach: { max_fix_rounds: 0 } });
    try {
      const r = await redAtCap(e);
      // a task that depends on the red work waits (the build gate): open, with no lease
      const dep = await e.orch.task.create({ spec: 'next', acceptance: M.PASS, depends_on: [r.b.t.id], policy: { ...M.PLAN, build: { worker: 'build-n' } } });
      await e.worker('build-n');
      await e.tick();
      assert.deepStrictEqual(M.stepsOf(e).filter((s) => s.step === 'build'), [], 'no build while the head is red');
      const t = await repairTask(e, r, { worktree: form });
      const out = await e.tick();
      assert.deepStrictEqual(names(out).filter((s) => s[0] === 'integrate'), [['integrate', t.id, 'done']], JSON.stringify(M.stepsOf(e)));
      assert.deepStrictEqual([(await newest(e)).state, (await newest(e)).passed], ['evaluated', true], 'the merged head is green');
      assert.strictEqual((await M.rowOf(e, r.b.t.id)).integration.passed !== false, true, 'the red work is no longer red');
      const next = await e.tick();
      assert.ok(names(next).some((s) => s[0] === 'build' && s[1] === dep.id), `the dependent is built: ${JSON.stringify(names(next))}`);
    } finally { await e.close(); }
  });
}

test('not repairs, so still held while the head is red: a task from HEAD, a task from the branch that depends on work not merged, and `worktree: true` with `base` (a diff base, not the tree\'s)', async () => {
  const e = await M.env({ label: 'repair-not-exempt', attach: { max_fix_rounds: 0 } });
  try {
    const r = await redAtCap(e);
    const c = await r.work('c', { 'c.txt': 'c\n' }, M.PASS); // from HEAD
    const dependent = await repairTask(e, r, { label: 'dep', extra: { depends_on: [c.t.id] } }); // from the branch, but it depends on work that is not merged
    const based = await e.orch.task.create({ spec: 'based', acceptance: M.PASS, policy: M.PLAN, worktree: true, base: BRANCH });
    assert.strictEqual(based.worktree.base_ref, 'HEAD', 'worktree: true cuts from HEAD whatever the base says');
    write(based.worktree.path, 'based.txt', 'b\n'); commit(based.worktree.path, 'based');
    assert.strictEqual((await M.handBack(e, 'build-based', based, undefined, based.worktree.path)).state, 'done');
    await M.reviewed(e, based, 'based', 'holds');
    const out = await e.tick();
    assert.deepStrictEqual(names(out).filter((s) => s[0] === 'integrate'), [], 'nothing is merged onto the red head');
    assert.ok(c.t.id && dependent.id);
  } finally { await e.close(); }
});

// The recipe is read from the prompt text itself, so the wording cannot drift from what works.
for (const f of ['orchestrator', 'orchestrator-interactive']) {
  test(`the repair recipe in ${f}.md, read from the prompt, makes a task the plan merges onto a red head`, async () => {
    const text = fs.readFileSync(path.join(__dirname, '../../src/run/prompts', `${f}.md`), 'utf8');
    const m = text.match(/add a task whose tree is cut from \`belay\/integrate\/<run>\` \(\`task_create\` with \`worktree: "([^"]+)"\`/);
    assert.ok(m, 'the prompt states the recipe');
    const e = await M.env({ label: `repair-recipe-${f.length}`, attach: { max_fix_rounds: 0 } });
    try {
      const r = await redAtCap(e);
      const t = await repairTask(e, r, { worktree: m[1].replace('<run>', M.RUN) });
      const out = await e.tick();
      assert.deepStrictEqual(names(out).filter((s) => s[0] === 'integrate'), [['integrate', t.id, 'done']]);
      assert.strictEqual((await newest(e)).passed, true);
    } finally { await e.close(); }
  });
}

// A round that comes due while the builder is being restarted waits (E_NOT_NOW); a row that stays stopped by a restart for long enough is an exception.
test('a builder whose old life reads stopped by restart is being restarted: the round is retaken, not halted; later it is the exception', async () => {
  const e = await M.env({ label: 'repair-restart-window' });
  try {
    const { b } = await redHead(e);
    await e.tick();
    await stopRow(e, 'build-b', 'restart', { exited_at: Date.now() });
    const calls = [];
    const x = e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls) });
    const out = await x.tick();
    assert.deepStrictEqual(names(out), [['fix_checks', b.t.id, 'skipped']]);
    assert.match(stepRows(e).find((s) => s.step === 'fix_checks').error, /^E_NOT_NOW: build-b is being restarted/);
    assert.deepStrictEqual((await e.poll()).filter((w) => w.exception === 'E8'), [], 'no E8');
    await stopRow(e, 'build-b', 'restart', { exited_at: Date.now() - 600000 });
    const later = await x.tick();
    assert.deepStrictEqual(names(later), [['fix_checks', b.t.id, 'exception']]);
  } finally { await e.close(); }
});

// The shape the orchestrator that lived the original run used: depends_on both merged tasks, its tree cut from the integration branch with task_worktree and a base.
for (const origin of ['plan', 'orchestrator by hand']) test(`a repair that depends_on the merged (red) tasks, its tree cut from the integration branch by task_worktree, is built, reviewed and merged; one whose tree lacks the head still waits (red merge made by the ${origin})`, async () => {
  const e = await M.env({ label: `repair-natural-shape-${origin.length}`, attach: { max_fix_rounds: 0 } });
  try {
    let r;
    if (origin === 'plan') r = await redAtCap(e);
    else { // the first merge is the orchestrator's own call, as in the real run: the plan made no red merge
      r = await redHead(e);
      await e.orch.integration.merge({ task_ids: [r.a.t.id, r.b.t.id] });
      assert.strictEqual((await newest(e)).passed, false, 'the hand merge is red');
      assert.ok(!(await newest(e)).acted_by, 'and it is not the plan\'s');
    }
    const plan = { ...M.PLAN, build: { worker: 'build-n' } };
    const mk = async (spec, base) => {
      const t = await e.orch.task.create({ spec, acceptance: M.PASS, depends_on: [r.a.t.id, r.b.t.id], policy: plan });
      await e.op.task.worktreeCreate({ task_id: t.id, repo: r.repo, ...(base ? { base } : {}) });
      return t;
    };
    const lacking = await mk('from HEAD', null);
    const fix = await mk('remove bad.txt', BRANCH);
    await e.worker('build-n', (await M.rowOf(e, fix.id)).worktree.path);
    const out = await e.tick();
    assert.deepStrictEqual(names(out).filter((s) => s[0] === 'build').map((s) => s[1]), [fix.id], 'only the task whose tree holds the merged head is built');
    assert.deepStrictEqual(M.stepsOf(e).filter((s) => s.step === 'build').map((s) => [s.task_id, s.outcome, s.error]), [[fix.id, 'done', null]]);
    const wt = (await M.rowOf(e, fix.id)).worktree.path;
    git(wt, 'rm', '-q', 'bad.txt'); commit(wt, 'remove the file the check refuses');
    const l = M.leaseOf(e, fix.id);
    await (await e.worker('build-n')).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await M.evaluate(e, fix.id, wt)).state, 'done');
    await M.reviewed(e, fix, 'natural', 'holds');
    assert.deepStrictEqual(names(await e.tick()).filter((s) => s[0] === 'integrate'), [['integrate', fix.id, 'done']]);
    assert.strictEqual((await newest(e)).passed, true, 'the merged head is green');
    assert.ok(lacking.id);
  } finally { await e.close(); }
});

test('the fix_checks round tells the builder the failure is on the merged head, names the failing command, and has it merge the integration branch first', async () => {
  const e = await M.env({ label: 'repair-checks-spec' });
  try {
    const { b } = await redHead(e);
    await e.tick();
    await e.tick();
    const spec = (await M.rowOf(e, M.fixesOf(e, b.t.id)[0].id)).spec;
    assert.match(spec, /failed on the merged head \(belay\/integrate\/test-run, with task [0-9a-f-]+ and the other merged work in it\)/, spec);
    assert.match(spec, /check\.cjs/, 'the failing command');
    assert.match(spec, /first merge belay\/integrate\/test-run into your branch \(that reproduces the failure\), make those checks pass, commit, and release\./, spec);
  } finally { await e.close(); }
});

// The plan's own build step cuts every dependent of merged work from the integration branch, so the tree alone is not a repair: a dependent that does not name the red work waits.
test('an ordinary dependent (depends only on a, tree cut from the integration branch as the build step cuts it) is held while the head is red; the repair naming the red work goes through', async () => {
  const e = await M.env({ label: 'repair-dependent-held', attach: { max_fix_rounds: 0 } });
  try {
    const r = await redAtCap(e);
    const c = await e.orch.task.create({ spec: 'new feature', acceptance: M.PASS, depends_on: [r.a.t.id], policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: c.id, repo: r.repo, base: BRANCH })).worktree.path;
    write(wt, 'feature.txt', 'f\n'); commit(wt, 'feature');
    assert.strictEqual((await M.handBack(e, 'build-c', c, undefined, wt)).state, 'done');
    await M.reviewed(e, c, 'c', 'holds');
    assert.deepStrictEqual(names(await e.tick()).filter((s) => s[0] === 'integrate'), [], 'c is not merged onto the red head');
    assert.strictEqual((await newest(e)).passed, false, 'the head is still red');
  } finally { await e.close(); }
});

// The end of a run removes the merge's worktree and writes the merge's row again, under a new version: a run carried on with --continue reads that one.
test('a fix of a red merge that the orchestrator cancelled is not made again after the end of the run removed the merge\'s worktree', async () => {
  const e = await M.env({ label: 'repair-cancelled-then-end' });
  try {
    const { b } = await redHead(e);
    await e.tick();
    assert.deepStrictEqual(names(await e.tick()), [['fix_checks', b.t.id, 'done']]);
    const [fix] = M.fixesOf(e, b.t.id), red = await newest(e);
    await e.orch.task.cancel({ task_id: fix.id, reason: 'not wanted' });
    await e.op.integration.remove({ id: red.id });
    assert.ok((await newest(e)).seq > red.seq, 'the row has a new version');
    assert.deepStrictEqual(names(await e.exec().tick()), []);
    assert.deepStrictEqual(M.fixesOf(e, b.t.id), [fix], 'no second fix');
  } finally { await e.close(); }
});

test('no builder is started for the fix of a red merge when the work\'s own worktree was removed', async () => {
  const e = await M.env({ label: 'repair-tree-gone' });
  try {
    const { b } = await redHead(e);
    await e.tick();
    await stopRow(e, 'build-b', 'run_close');
    await e.op.task.worktreeRemove({ task_id: b.t.id, force: true });
    const calls = [];
    const out = await e.exec({ dataDir: `${e.dir}/data`, restartWorker: revive(e, calls) }).tick();
    assert.deepStrictEqual(names(out), [['fix_checks', b.t.id, 'exception']]);
    assert.match(stepRows(e).find((s) => s.step === 'fix_checks').error, /has no worktree \(it was removed\)/);
    assert.deepStrictEqual(calls, [], 'nobody restarted');
  } finally { await e.close(); }
});

test('the fix_checks spec names a node --test check by its whole line, so the builder can run it', () => {
  const RF = require('../../src/run/policy-rounds.cjs');
  const spec = RF.mergeSpec({ kind: 'checks', integration: { checks: [{ passed: false, exit_code: 1, argv: ['node', '--test', '--require', './tests/helpers/tmp.cjs', 'tests/run/widget.test.cjs'] }] }, task: { id: 'T1' } }, 'r1');
  assert.match(spec, /node --test --require \.\/tests\/helpers\/tmp\.cjs tests\/run\/widget\.test\.cjs exit 1/, spec);
});
