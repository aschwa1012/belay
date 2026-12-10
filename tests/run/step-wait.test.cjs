'use strict';
require('../helpers/tmp.cjs');
// step-wait.test.cjs — a plan step that met a TEMPORARY refusal (tree_occupied, tree_leased) waits and is retried instead of ending in an exception (E8) that halts its
// task; the retake hands over the SAME task the step wrote, spends no further round, and ends done with the row the merge retry and the red hold read. Any other refusal is
// an exception as before. The real core and the real executor; the refusal is injected at the executor's assign (a deterministic seam: no process, no sleep).

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const RF = require('../../src/run/policy-rounds.cjs');
const BG = require('../../src/run/build-gate.cjs');
const GF = require('../../src/run/gate-facts.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const test = guarded(nodeTest);
const FLAGS = ['tree_occupied', 'tree_leased'];
const refusal = (flag, code = 'E_PRECONDITION') => Object.assign(new Error(`the tree is not free (${flag})`), { code, detail: { task_id: 'T', tree: 't', holder: 'rv-1', ...(flag.startsWith('tree_') ? { [flag]: true } : {}) } });
// The adapter's assign with a block: while `gate.refuse` names a flag the assignment is refused as the core refuses it; otherwise it is the core's own.
const gated = (e, gate) => e.exec({ assignFor: (stepCore) => async (a) => { if (gate.refuse) throw refusal(gate.refuse, gate.code); return stepCore.task.assign(a); } });
const kinds = (out) => out.steps.map((s) => [s.step, s.outcome]);
const rowsOf = (e, step) => M.stepsOf(e).filter((s) => s.step === step);
const noInteg = (list) => list.filter((s) => s[0] !== 'integrate');

async function conflicting(e) {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const edit = async (label, text) => {
    const t = await e.orch.task.create({ spec: `${label} edits a.txt`, acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', text); commit(wt, `task ${t.id}`);
    assert.strictEqual((await M.handBack(e, `build-${label}`, t, undefined, wt)).state, 'done');
    await M.reviewed(e, t, label, 'holds');
    return t;
  };
  const a = await edit('a', 'from a\n');
  const b = await edit('b', 'from b\n');
  return { a, b };
}

for (const flag of FLAGS) {
  // the flag only changes the refusal text, which the fix step below proves per flag: the 10 s conflict cell runs once
  if (flag === 'tree_occupied') test(`${flag}: the fix_conflict step waits (no exception, no halt, no second fix task), then hands over the same fix and the merge retry takes it`, async () => {
    const e = await M.env({ label: `wait-conflict-${flag}`, attach: { max_fix_rounds: 1 } });
    try {
      const { b } = await conflicting(e);
      const gate = { refuse: flag }, x = gated(e, gate);
      await x.tick(); // a lands, b conflicts
      const out = await x.tick();
      assert.deepStrictEqual(noInteg(kinds(out)), [['fix_conflict', 'skipped']]);
      const [row] = rowsOf(e, 'fix_conflict');
      assert.match(row.error, new RegExp(`^E_NOT_NOW: the tree of \\S+ is held \\(${flag}: worker rv-1;`));
      const fixes = M.fixesOf(e, b.id);
      assert.strictEqual(fixes.length, 1, 'the fix task was written once');
      assert.strictEqual(e.raw('SELECT COUNT(*) AS n FROM lease WHERE task_id = ?', fixes[0].id)[0].n, 0, 'and nobody holds it: nothing was assigned into the tree');
      assert.deepStrictEqual(M.stepsOf(e).filter((s) => s.outcome === 'exception'), [], 'no exception');
      assert.deepStrictEqual((await e.poll()).filter((w) => w.exception), [], 'no E8 and no cap wake');
      assert.ok(!(await M.halted(e)).has(b.id), 'the task is not halted');
      await x.tick(); await x.tick();
      assert.strictEqual(M.fixesOf(e, b.id).length, 1, 'still blocked, retried: never a second fix task');
      assert.strictEqual(rowsOf(e, 'fix_conflict').length, 1, 'one row for the whole wait');
      gate.refuse = null; // the block clears
      assert.deepStrictEqual(noInteg(kinds(await x.tick())), [['fix_conflict', 'done']]);
      const [done] = rowsOf(e, 'fix_conflict');
      assert.strictEqual(done.row_ref, `task:${fixes[0].id}`, 'the row names the fix that was written while waiting');
      assert.strictEqual(M.fixesOf(e, b.id).length, 1);
      assert.ok(M.leaseOf(e, fixes[0].id).holder, 'the builder holds it now');
      assert.strictEqual((await M.rowOf(e, b.id)).review.fix_rounds_used, 0, 'a conflict fix is no fix round');
      const l = M.leaseOf(e, fixes[0].id);
      await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'fixed' } });
      assert.strictEqual((await M.evaluate(e, fixes[0].id, true)).state, 'done');
      const retry = await x.tick();
      assert.ok(kinds(retry).some((s) => s[0] === 'integrate'), `the merge retry takes the fix: ${JSON.stringify(kinds(retry))}`);
    } finally { await e.close(); }
  });

  test(`${flag}: the fix step waits for the tree, then hands over the fix it wrote; a round is spent once`, async () => {
    const e = await M.env({ label: `wait-fix-${flag}`, attach: { max_fix_rounds: 1 } });
    try {
      const { task, builder } = await M.workDone(e, 'f');
      await M.reviewed(e, task, 'f', 'refuted');
      const gate = { refuse: flag }, x = gated(e, gate);
      assert.deepStrictEqual(kinds(await x.tick()), [['fix', 'skipped']]);
      assert.match(rowsOf(e, 'fix')[0].error, new RegExp(`^E_NOT_NOW: the tree of \\S+ is held \\(${flag}`));
      const [fix] = M.fixesOf(e, task.id);
      assert.ok(fix, 'the fix was written');
      assert.deepStrictEqual((await e.poll()).filter((w) => w.exception), [], 'no E8');
      assert.ok(!(await M.halted(e)).has(task.id));
      await x.tick();
      assert.strictEqual(M.fixesOf(e, task.id).length, 1, 'never a second fix task');
      gate.refuse = null;
      assert.deepStrictEqual(kinds(await x.tick()), [['fix', 'done']]);
      assert.strictEqual(rowsOf(e, 'fix')[0].row_ref, `task:${fix.id}`);
      assert.strictEqual(M.leaseOf(e, fix.id).holder, builder);
      assert.strictEqual(M.fixesOf(e, task.id).length, 1);
      assert.strictEqual((await M.rowOf(e, task.id)).review.fix_rounds_used, 1, 'one round');
    } finally { await e.close(); }
  });

  test(`${flag}: the re_review hand-over waits and hands over the review it wrote`, async () => {
    const e = await M.env({ label: `wait-rereview-${flag}` });
    try {
      const { task } = await M.workDone(e, 'r');
      const { judge } = await M.reviewed(e, task, 'r', 'refuted');
      const gate = { refuse: null }, x = gated(e, gate);
      assert.deepStrictEqual(kinds(await x.tick()), [['fix', 'done']]);
      const [fix] = M.fixesOf(e, task.id);
      assert.strictEqual((await M.handBackLeased(e, fix.id)).state, 'done');
      gate.refuse = flag;
      assert.deepStrictEqual(kinds(await x.tick()), [['re_review', 'skipped']]);
      const made = () => e.raw("SELECT DISTINCT id FROM task WHERE depends_on LIKE ? AND acceptance LIKE '%\"verdict\":true%'", `%${fix.id}%`);
      assert.strictEqual(made().length, 1, 'the review was written once');
      await x.tick();
      assert.strictEqual(made().length, 1, 'never a second review');
      assert.deepStrictEqual(M.stepsOf(e).filter((s) => s.outcome === 'exception'), []);
      gate.refuse = null;
      assert.deepStrictEqual(kinds(await x.tick()), [['re_review', 'done']]);
      assert.strictEqual(made().length, 1);
      assert.strictEqual(rowsOf(e, 're_review')[0].row_ref, `task:${made()[0].id}`);
      assert.strictEqual(M.leaseOf(e, made()[0].id).holder, judge, 'the refuter holds it');
    } finally { await e.close(); }
  });
}

test('a refusal NOT on the list is an exception exactly as before: E_FILES_OVERLAP and E_SELF_REVIEW still halt the task (E8)', async () => {
  for (const code of ['E_FILES_OVERLAP', 'E_SELF_REVIEW']) {
    const e = await M.env({ label: `wait-off-${code}` });
    try {
      const { task } = await M.workDone(e, 'o');
      await M.reviewed(e, task, 'o', 'refuted');
      const x = gated(e, { refuse: 'none', code });
      assert.deepStrictEqual(kinds(await x.tick()), [['fix', 'exception']], code);
      assert.match(rowsOf(e, 'fix')[0].error, /^the task could not be assigned: /);
      assert.strictEqual((await e.poll()).filter((w) => w.exception === 'E8').length, 1);
      assert.ok((await M.halted(e)).has(task.id));
    } finally { await e.close(); }
  }
  const SW = require('../../src/run/step-wait.cjs');
  // the code without the detail flag, and the flag under another code, are not on the list either
  assert.strictEqual(SW.kindOf(refusal('other')), null);
  assert.strictEqual(SW.kindOf(refusal('tree_occupied', 'E_BUSY')), null);
  assert.deepStrictEqual(SW.REFUSALS.map((r) => r.flag), FLAGS);
});

// The orchestrator assigns the waiting fix, whatever else rewrote the step's row meanwhile (a busy builder, a stillDue skip, a pause skip), at the last round and one before.
for (const max of [1, 2]) for (const rewrite of ['none', 'busy', 'stillDue', 'paused']) {
  test(`the orchestrator assigns the waiting fix first (max_conflict_rounds ${max}, row rewritten by: ${rewrite}): one fix, the step superseded, no E2, the merge retried, no re-review`, async () => {
    const e = await M.env({ label: `wait-orch-first-${max}-${rewrite}`, attach: { max_conflict_rounds: max } });
    try {
      const { b } = await conflicting(e);
      const gate = { refuse: 'tree_occupied' }, x = gated(e, gate);
      await x.tick(); await x.tick();
      const [fix] = M.fixesOf(e, b.id);
      const bw = await e.worker('build-b');
      let other = null;
      if (rewrite === 'busy') { // the builder is given another task: the next pass rewrites the row to a busy wait
        const y = await e.orch.task.create({ spec: 'other work', acceptance: M.PASS });
        other = (await e.orch.task.assign({ task_id: y.id, worker_id: 'build-b' })).new_lease;
        await x.tick();
        assert.match(rowsOf(e, 'fix_conflict')[0].error, /^E_NOT_NOW: waiting for builder build-b/);
      } else if (rewrite !== 'none') {
        const err = rewrite === 'stillDue' ? 'E_NOT_NOW: the plan or the facts changed after the claim: fix_conflict is no longer due' : 'E_PAUSED: the run was paused after the step was claimed';
        e.orch.owner.engine.store.p("UPDATE policy_step SET error = ? WHERE step = 'fix_conflict'").run(err);
      }
      gate.refuse = null;
      if (other) await bw.lease.release({ lease_id: other.id, reason: 'done' });
      await e.orch.task.assign({ task_id: fix.id, worker_id: 'build-b' });
      assert.deepStrictEqual(noInteg(kinds(await x.tick())), [['fix_conflict', 'superseded']], JSON.stringify(rowsOf(e, 'fix_conflict')));
      assert.strictEqual(rowsOf(e, 'fix_conflict')[0].row_ref, `task:${fix.id}`);
      assert.strictEqual(M.fixesOf(e, b.id).length, 1, 'one fix task');
      assert.strictEqual((await M.rowOf(e, b.id)).review.conflict_rounds_used, 1, 'one round');
      assert.deepStrictEqual((await e.poll()).filter((w) => w.exception), [], 'no E2, no E8');
      const l = M.leaseOf(e, fix.id);
      await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { branch: 'b', head: 'fixed' } });
      assert.strictEqual((await M.evaluate(e, fix.id, true)).state, 'done');
      const out = kinds(await x.tick());
      assert.ok(out.some((s) => s[0] === 'integrate'), `the merge is retried: ${JSON.stringify(out)}`);
      assert.ok(!out.some((s) => s[0] === 're_review'), 'a merge fix is never sent to re-review');
      assert.strictEqual(M.fixesOf(e, b.id).length, 1);
    } finally { await e.close(); }
  });
}

test('task_list says why: the waiting step reads as waiting_now with the refusal and the retake, no new text', async () => {
  const e = await M.env({ label: 'wait-blocked-by' });
  try {
    const { b } = await conflicting(e);
    const x = gated(e, { refuse: 'tree_leased' });
    await x.tick(); await x.tick();
    const snap = { runId: M.RUN, run: { id: M.RUN, ended_at: null, paused_at: null }, tasks: (await e.h.task.list({})).tasks, integrations: (await e.h.integration.list({})).integrations, steps: (await e.h.policy.list({})).rows, failures: [], now: Date.now(), rounds: { caps: RF.capsOf({}) }, maxBuilds: 4 };
    const why = GF.blockedBy(snap).get(b.id);
    assert.deepStrictEqual({ for: why.for, code: why.code }, { for: 'fix_conflict', code: 'waiting_now' }, JSON.stringify(why));
    assert.match(why.text, /the plan tried fix_conflict .*put it back: E_NOT_NOW: the tree of \S+ is held \(tree_leased: worker rv-1/);
  } finally { await e.close(); }
});

// ---- rows only: the findings at the base, and the fix_checks wait at the cap ----
const RUN = 'run-w';
const BRANCH = `belay/integrate/${RUN}`;
const PLAN = { build: { worker: 'bX' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, passed: true, executable: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, acted_by: null, trigger: null, written_at: 50, ...over });
const X = T('X', { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bX', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RX' }, integration: { state: 'merged', id: 'i1', passed: false } });
const RX = T('RX', { state: 'done', acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const I1 = { id: 'i1', run_id: RUN, seq: 30, state: 'evaluated', passed: false, acted_by: 'policy', into_branch: BRANCH, head_sha: 'h1', base_sha: 'h0', task_ids: ['X'], checks: [{ argv: ['npm', 'test'], task_ids: ['X'], passed: false, exit_code: 1 }] };
const planFor = (t) => (t.policy ? { plan: t.policy, rev: 1 } : null);
const stepRow = (over) => ({ seq: 1, run_id: RUN, step: 'fix_checks', task_id: 'X', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, policy_rev: 1, at: 90, finished_at: 100, ...over });
const WAIT = (flag, fix) => `E_NOT_NOW: the tree of ${fix} is held (${flag}: worker rv-1; it clears when x); task ${fix} is written and is handed over once it clears; the claim is reopened and the step retaken`;
const ctx = (tasks, steps, max = 2) => RF.ctxOf({ runId: RUN, tasks, steps, integrations: [I1], failures: [], caps: { max, hard: null } });
const key = BG.keyOf('fix_checks', { table: 'integration', id: 'i1', seq: 30 });
const openFix = () => T('F', { repairs: 'X', depends_on: ['X'], acted_by: 'policy', policy_made: true, made_for: { table: 'integration', id: 'i1' }, trigger: { table: 'integration', id: 'i1', seq: 30 } });

test('findings at the base: an E8 fix_checks claim is final; the hand-assigned fix is not the plan\'s fix, so no retry merge and the red hold stays', () => {
  const F = T('F', { state: 'done', repairs: 'X', depends_on: ['X'], handoff: { by: 'bX', at: 150 }, results: rel(160) }); // assigned by hand after the E8, handed back, done
  const steps = [stepRow({ outcome: 'exception', error: 'the task could not be assigned: E_FILES_OVERLAP', row_ref: 'task:F' })];
  const rf = ctx([X, RX, F], steps);
  // the claim counts only done/started/superseded: the exception is no answer, so the round reads as still owed ...
  assert.strictEqual(RF.mergeAction(I1, rf, planFor).step, 'fix_checks');
  // ... but the executor never takes it: its (step, trigger) key has a claim that is not a reopenable skip, so no second repair task is made
  assert.ok(BG.claimedMap(steps).has(key));
  // the retry merge reads only a done or superseded merge-side step: the hand-assigned fix is not found
  assert.strictEqual(RF.mergeFixOf(rf, 'X'), null);
  // and the red hold reads the claim whatever it ended as: it stays
  assert.deepStrictEqual(RF.redOf(rf, planFor), { integration: I1, root: 'X' });
  // at max_fix_rounds 1 the done fix F has spent the one round: the cap, not a step
  assert.strictEqual(RF.mergeAction(I1, ctx([X, RX, F], steps, 1), planFor).cap, true);
});

test('a fix_checks step waiting on the tree: the written fix is its round already (the cap does not stop the retake), the step is retaken, the branch stays held', () => {
  for (const flag of FLAGS) {
    const F = openFix();
    const steps = [stepRow({ outcome: 'skipped', error: WAIT(flag, 'F') })];
    const rf = ctx([X, RX, F], steps, 1);
    const m = RF.mergeAction(I1, rf, planFor);
    assert.strictEqual(m.step, 'fix_checks', JSON.stringify(m));
    assert.ok(!m.cap);
    assert.ok(!BG.claimedMap(steps).has(key), 'a wait is a skip the claim reopens: the step is retaken');
    assert.deepStrictEqual(RF.redOf(rf, planFor), { integration: I1, root: 'X' }, 'the branch stays red while it waits');
    // handed over after the wait: the step ends done naming F, exactly the row a fix assigned at once leaves
    const doneRows = [stepRow({ outcome: 'done', row_ref: 'task:F' })];
    const F2 = { ...F, state: 'done', handoff: { by: 'bX', at: 150 }, results: rel(160) };
    assert.strictEqual(RF.mergeFixOf(ctx([X, RX, F2], doneRows, 1), 'X').id, 'F', 'the retry merge takes the fix');
    assert.strictEqual(RF.mergeAction(I1, ctx([X, RX, F2], doneRows, 1), planFor).answered, true);
  }
  // a claim that ended (the E8 of a refusal not on the list) is no wait: the unassigned fix is a spent round and the cap reads as before
  assert.strictEqual(RF.mergeAction(I1, ctx([X, RX, openFix()], [stepRow({ outcome: 'exception', error: 'the task could not be assigned: E_FILES_OVERLAP', row_ref: 'task:F' })], 1), planFor).cap, true);
});

test('a wait that never clears is named by the stall wake once the threshold passes', () => {
  const steps = [stepRow({ outcome: 'skipped', error: WAIT('tree_occupied', 'F') })];
  const snap = { runId: RUN, tasks: [X, RX, openFix()], integrations: [I1], steps, failures: [], rounds: { caps: { max: 1, hard: null } } };
  const workers = [{ id: 'bx', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
  let t = 1000000;
  const w = createStallWatcher({ core: {}, runId: RUN, now: () => t });
  const seen = new Map();
  assert.deepStrictEqual(w.poll(seen, snap, workers), [], 'the first sight starts the clock');
  t += 120000;
  const out = w.poll(seen, snap, workers);
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.match(out[0].text, /step held on E_NOT_NOW \(waits on belay\): fix_checks X/);
});

test('a waiting fix the orchestrator assigned (stamps reset) is found by the own facts of the task at the cap, whatever the row of the step says', () => {
  const F = T('F', { repairs: 'X', depends_on: ['X'], state: 'assigned', lease: { id: 'l1', holder: 'bX' }, policy_made: true, made_for: { table: 'integration', id: 'i1' } });
  for (const log of [[], [stepRow({ outcome: 'skipped', error: 'E_NOT_NOW: waiting for builder bX, busy with task Y, waiting since 5; the claim is reopened' })]]) {
    assert.strictEqual(RF.mergeAction(I1, ctx([X, RX, F], log, 1), planFor).step, 'fix_checks');
  }
  assert.strictEqual(RF.mergeAction(I1, ctx([X, RX, { ...F, policy_made: false }], [], 1), planFor).cap, true, 'a fix no step made is not it');
  assert.strictEqual(RF.mergeAction(I1, ctx([X, RX, { ...F, state: 'done' }], [stepRow({ outcome: 'done', row_ref: 'task:F' })], 1), planFor).answered, true);
  assert.strictEqual(RF.isMergeFix(ctx([X, RX, F], []), F), true, 'never re-reviewed');
});
