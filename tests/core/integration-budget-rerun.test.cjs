'use strict';
// integration-budget-rerun.test.cjs — a merge whose checks did not finish is checked again, alone: a repeat integrate re-runs exactly the unfinished commands with a
// fresh budget (the ones that passed at that head are reused), and the plan does it once by itself (rerun_merge) before the orchestrator is woken. Real git; the short budget is
// the tests-only BELAY_TEST_MERGE_BUDGET_MS seam, and a marker file makes a command hang the first time and pass the second.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, guarded } = require('./worktree-helpers.cjs');
const slow = guarded(test);
const { openCore } = core('index.cjs');
const RF = require('../../src/run/policy-rounds.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const { mergeText } = require('../../src/cli/cmd-worktree.cjs');
const IC = require('../../src/core/integration-checks.cjs');
const { ACCEPTANCE_BUDGET_MS } = require('../../src/core/evaluate.cjs');

let dir, orch, op, testCtx;
before(async () => {
  testCtx = process.env.NODE_TEST_CONTEXT; delete process.env.NODE_TEST_CONTEXT;
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
});
after(async () => {
  delete process.env.BELAY_TEST_MERGE_BUDGET_MS;
  await op.close(); await orch.shutdownOwner(); await orch.close(); cleanup(dir);
  if (testCtx !== undefined) process.env.NODE_TEST_CONTEXT = testCtx;
});

const TRIVIAL = { argv: [process.execPath, '-e', '0'] };
async function work(repo, files) {
  const t = await orch.task.create({ spec: 'w', acceptance: { commands: [TRIVIAL] } });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  for (const [rel, text] of Object.entries(files)) write(w.path, rel, text);
  commit(w.path, `task ${t.id}`);
  return orch.task.evaluate({ task_id: t.id });
}

slow('a repeat integrate of a merge whose check did not finish re-runs only that check with a fresh budget, and the head is then checked', async () => {
  const repo = makeRepo(dir), marker = path.join(dir, 'hung.marker'), counter = path.join(dir, 'passed-once.count');
  const a = await work(repo, { 'a.txt': 'a\n' });
  const hangOnce = { argv: [process.execPath, '-e', `const fs = require('fs'); const m = ${JSON.stringify(marker)}; if (fs.existsSync(m)) process.exit(0); fs.writeFileSync(m, '1'); setTimeout(() => {}, 30000)`], timeout_ms: 600000 };
  const countOnce = { argv: [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x')`] };
  process.env.BELAY_TEST_MERGE_BUDGET_MS = '4000';
  const first = await orch.integration.merge({ task_ids: [a.id], into: 'belay/integrate/test-run', checks: [countOnce, hangOnce], evaluate: false });
  assert.strictEqual(first.passed, null, 'not checked');
  assert.deepStrictEqual(first.checks.map((c) => [c.passed, c.not_finished === true]), [[true, false], [null, true]]);
  assert.strictEqual(first.checks_unfinished.length, 1);
  const fact = (await orch.task.list({})).tasks.find((t) => t.id === a.id).integration;
  assert.deepStrictEqual([fact.passed === false, fact.checks_passed], [false, undefined], 'neither failed nor passed on the task fact');
  assert.strictEqual(fs.readFileSync(counter, 'utf8'), 'x');
  delete process.env.BELAY_TEST_MERGE_BUDGET_MS; // the repeat's own budget is fresh and its one command passes at once: how long it is does not matter, so a slow step cannot spend it
  const s0 = Date.now();
  const again = await orch.integration.merge({ task_ids: [a.id], into: 'belay/integrate/test-run', checks: [countOnce, hangOnce], evaluate: false });
  const wall = Date.now() - s0;
  const rerun = again.checks.find((c) => JSON.stringify(c.argv) === JSON.stringify(hangOnce.argv));
  assert.ok(rerun, 'the check that did not finish is in the repeat');
  assert.strictEqual(rerun.reused_from, undefined, 'a check that did not finish is never reused as passed');
  assert.deepStrictEqual([rerun.exit_code, rerun.passed, rerun.not_finished], [0, true, undefined], 'it ran again, and now finished');
  assert.ok(!(again.reused_checks || []).some((c) => JSON.stringify(c.argv) === JSON.stringify(hangOnce.argv)), 'the reused list does not name it');
  assert.ok(ACCEPTANCE_BUDGET_MS - rerun.budget_capped_ms <= wall, `a fresh budget: only this call's own time was spent before the check began (${ACCEPTANCE_BUDGET_MS - rerun.budget_capped_ms} ms of ${wall} ms)`);
  assert.strictEqual(fs.readFileSync(counter, 'utf8'), 'x', 'the check that passed at that head was reused, not run again');
  assert.strictEqual(again.passed, true, 'checked once every command passed');
  assert.ok(again.checks.some((c) => c.reused_from) && !IC.unfinishedOf(again.checks).length);
});

slow('a repeat call naming only the tasks (the run merge checks apply by themselves) goes through the standing-merge path and re-runs the unfinished check', async () => {
  const repo = makeRepo(dir), marker = path.join(dir, 'hung2.marker');
  const a = await work(repo, { 'b.txt': 'b' + String.fromCharCode(10) });
  const hangOnce = { argv: [process.execPath, '-e', `const fs = require('fs'); const m = ${JSON.stringify(marker)}; if (fs.existsSync(m)) process.exit(0); fs.writeFileSync(m, '1'); setTimeout(() => {}, 30000)`], timeout_ms: 600000 };
  await op.run.attach({ adapter_pid: process.pid, merge_checks: [hangOnce] });
  try {
    process.env.BELAY_TEST_MERGE_BUDGET_MS = '4000';
    const first = await orch.integration.merge({ task_ids: [a.id], into: 'belay/integrate/test-run', evaluate: false });
    assert.strictEqual(first.passed, null);
    // Make the first row a plan step's (the row the standing-merge answer is for): the orchestrator's repeat would be answered by it, existing: true, were its checks not owed.
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(`${dir}/data/memory.db`);
    try { db.prepare("UPDATE integration SET acted_by = 'policy' WHERE id = ?").run(first.id); } finally { db.close(); }
    delete process.env.BELAY_TEST_MERGE_BUDGET_MS; // the repeat's own budget is fresh and its one command passes at once: how long it is does not matter, so a slow step cannot spend it
    const again = await orch.integration.merge({ task_ids: [a.id], into: 'belay/integrate/test-run', evaluate: false });
    assert.notStrictEqual(again.existing, true, 'not answered by the standing row');
    assert.notStrictEqual(again.id, first.id, 'a new row');
    assert.strictEqual(again.passed, true);
    const ran = again.checks.find((c) => JSON.stringify(c.argv) === JSON.stringify(hangOnce.argv));
    assert.ok(ran, 'the check that did not finish is in the repeat');
    assert.strictEqual(ran.reused_from, undefined, 'a check that did not finish is never reused as passed');
    assert.strictEqual(ran.exit_code, 0, 'it ran again');
  } finally { await op.run.attach({ adapter_pid: process.pid, merge_checks: null }); }
});

const PLAN = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const T = (id, over = {}) => ({ id, seq: 100, run_id: 'r1', state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, ...over });
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const un = { argv: ['node', 'slow'], task_ids: ['X'], passed: null, not_finished: true };
const bad = { argv: ['node', 'red'], task_ids: ['X'], passed: false, exit_code: 1 };
const row = (id, seq, checks, over = {}) => ({ id, run_id: 'r1', seq, began_seq: seq, state: 'evaluated', into_branch: 'belay/integrate/r1', acted_by: 'policy', head_sha: `h${seq}`, base_sha: 'b', task_ids: ['X'], merged: [{ task_id: 'X' }], checks, passed: IC.headPassed(checks), written_at: seq, ...over });
const snap = (ints, steps = []) => {
  const X = T('X', { seq: 5, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RX' }, integration: { state: 'merged', id: ints[0].id } });
  const RX = T('RX', { seq: 6, state: 'done', acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
  return { runId: 'r1', tasks: [X, RX], integrations: ints, steps, failures: [], rounds: { caps: { max: 2, hard: null } } };
};
const claim = (id, row_ref) => ({ seq: 50, run_id: 'r1', step: 'rerun_merge', task_id: 'X', outcome: 'done', row_ref, trigger_table: 'integration', trigger_id: id, trigger_seq: 30, at: 35 });

test('the plan re-checks an unfinished head once by itself, wakes nobody first, and wakes E13 only if the re-run does not finish either', () => {
  const i1 = row('i1', 30, [un]);
  let s = snap([i1]);
  assert.deepStrictEqual(due(s).filter((c) => c.step === 'rerun_merge').map((c) => [c.task_id, c.trigger.id, c.task_ids]), [['X', 'i1', ['X']]]);
  assert.deepStrictEqual(PW.derive(s).map((e) => e.exception), [], 'no wake while the re-check is still to come');
  const i2 = row('i2', 60, [un], { began_seq: 60 });
  s = snap([i1, i2], [claim('i1', 'integration:i2')]);
  assert.deepStrictEqual(due(s).filter((c) => c.step === 'rerun_merge'), [], 'once: the re-run\'s own row is not re-run');
  assert.deepStrictEqual(PW.derive(s).map((e) => e.exception), ['E13']);
  assert.match(PW.wakeOf(PW.derive(s)[0]).text, /did not finish/);
  const i3 = row('i3', 60, [{ argv: ['node', 'slow'], task_ids: ['X'], passed: true }], { began_seq: 60 });
  assert.deepStrictEqual(PW.derive(snap([i1, i3], [claim('i1', 'integration:i3')])).map((e) => e.exception), [], 'the re-run passed: the head is checked');
});

// The wake's words per state: a first cut that the plan has not yet re-run is no wake at all (the plan's own re-run will likely finish: nothing to tell);
// a merge cut by the orchestrator says the head is unchecked and what runs it; the plan's own re-run cut again also says what to change.
test('the merge E13 text per state: no wake while the plan re-runs; the orchestrator\'s merge says the head is unchecked; a re-run cut again says to split the check', () => {
  const i1 = row('i1', 30, [un]);
  assert.deepStrictEqual(PW.derive(snap([i1])).map((e) => e.exception), [], 'the plan\'s own re-run comes first: no alarm, no wake');
  const orch = row('i1', 30, [un], { acted_by: null });
  const t1 = PW.wakeOf(PW.derive(snap([orch]))[0]).text;
  assert.match(t1, /[Hh]ead unchecked.*integrate again/);
  assert.doesNotMatch(t1, /split|[Hh]alts nothing|narrow/, 'a first cut is not a check that does not fit');
  const i2 = row('i2', 60, [un], { began_seq: 60, trigger: { table: 'integration', id: 'i1', seq: 30 } });
  const t2 = PW.wakeOf(PW.derive(snap([i1, i2], [claim('i1', 'integration:i2')]))[0]).text;
  assert.match(t2, /[Hh]ead unchecked.*integrate again.*split/, t2);
  assert.doesNotMatch(t2, /[Hh]alts nothing|narrow/);
  assert.ok(Buffer.byteLength(t2) + 15 <= 221, `${Buffer.byteLength(t2)} bytes`);
  const ended = row('i2', 60, [{ ...un, cancelled: true }], { began_seq: 60, trigger: { table: 'integration', id: 'i1', seq: 30 } });
  const t3 = PW.wakeOf(PW.derive(snap([i1, ended], [claim('i1', 'integration:i2')]))[0]).text;
  assert.doesNotMatch(t3, /split/, 'a re-run that the end of the run cut is not a check that does not fit');
});

test('a real failure found by the re-check (no commit merged, head equal to base) still makes the branch red', () => {
  const i1 = row('i1', 30, [un]);
  const i2 = row('i2', 60, [bad], { began_seq: 60, head_sha: 'b', base_sha: 'b' });
  const s = snap([i1, i2], [claim('i1', 'integration:i2')]);
  const rf = RF.ctxOf({ ...s, caps: s.rounds.caps });
  const planFor = () => ({ plan: PLAN, rev: 1 });
  const red = RF.redOf(rf, planFor);
  assert.ok(red && red.integration.id === 'i2', 'the re-check row holds the branch red');
  assert.strictEqual(RF.blamedOf(rf), 'X');
  const quiet = RF.ctxOf({ ...snap([row('i1', 30, [{ argv: ['a'], task_ids: ['X'], passed: true, reused_from: 'i0' }], { head_sha: 'b', base_sha: 'b' })]), caps: s.rounds.caps });
  assert.strictEqual(RF.redOf(quiet, planFor), null, 'a row that added nothing and ran nothing is still no head');
});

test('a re-check row holds the branch red before its step records the row (the row names its own claim)', () => {
  const i1 = row('i1', 30, [un]);
  const i2 = row('i2', 60, [bad], { began_seq: 60, head_sha: 'b', base_sha: 'b', trigger: { table: 'integration', id: 'i1', seq: 30 } });
  const s = snap([i1, i2], []); // no claim finished yet
  const rf = RF.ctxOf({ ...s, caps: s.rounds.caps });
  assert.ok(RF.redOf(rf, () => ({ plan: PLAN, rev: 1 })), 'red in the window');
});

test('a checks-only call at the same head (evaluate: false, a passing extra check) does not lift a real failure or the red hold', () => {
  const i1 = row('i1', 30, [bad]);
  const i2 = row('i2', 60, [{ argv: ['node', 'extra'], task_ids: [], source: 'integrate', passed: true, exit_code: 0 }], { began_seq: 60, head_sha: 'b', base_sha: 'b', task_ids: ['X'] });
  const s = snap([i1, i2]);
  const rf = RF.ctxOf({ ...s, caps: s.rounds.caps });
  const planFor = () => ({ plan: PLAN, rev: 1 });
  assert.strictEqual(RF.mergeAction(i1, rf, planFor).step, 'fix_checks');
  assert.ok(RF.redOf(rf, planFor), 'still red');
});

test('an integrate that moves nothing clears a red head only when a time limit cut every failed check and each passed with a longer one', () => {
  const cut = { ...bad, timed_out: true, timeout_ms: 120000 }, green = (c, timeout_ms) => ({ ...c, passed: true, timed_out: false, exit_code: 0, timeout_ms });
  const red = (...checks) => row('i1', 30, checks);
  const again = (checks) => row('i2', 60, checks, { began_seq: 60, acted_by: null, head_sha: 'h30', base_sha: 'h30' });
  const Y = T('Y', { seq: 7, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'by', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'RY' } });
  const RY = T('RY', { seq: 8, state: 'done', acceptance: { verdict: true }, depends_on: ['Y'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
  const fix = T('F', { seq: 9, state: 'released', repairs: 'X', acted_by: 'policy', trigger: { table: 'integration', id: 'i1', seq: 30 }, handoff: { by: 'bx', at: 50 } });
  const answered = { ...claim('i1', 'task:F'), step: 'fix_checks' };
  const merges = (ints) => { const s = snap(ints, [answered]); s.tasks.push(Y, RY, fix); return due(s).filter((c) => c.step === 'integrate').map((c) => c.task_id); };
  assert.deepStrictEqual(merges([red(cut)]), [], 'held while the head is red');
  assert.deepStrictEqual(merges([red(cut), again([green(cut, 600000)])]), ['Y'], 'the other held work is merged');
  const other = { argv: ['node', 'other'], task_ids: ['X'], passed: false, exit_code: 1, timeout_ms: 120000 };
  for (const [why, ints] of [
    ['a check that failed by itself, repeated until it passes', [red({ ...bad, timeout_ms: 120000 }), again([green(bad, 600000)])]],
    ['the same limit', [red(cut), again([green(cut, 120000)])]],
    ['another check', [red(cut), again([green(other, 600000)])]],
    ['a pass that was only reused', [red(cut), again([{ ...green(cut, 600000), reused_from: 'i0' }])]],
    ['a real failure beside it', [red(cut, other), again([green(cut, 600000), green(other, 600000)])]],
  ]) assert.deepStrictEqual(merges(ints), [], `still held: ${why}`);
});

test('a later merge that did not finish does not drop an earlier real failure\'s fix round', () => {
  const failed = row('i1', 30, [bad]);
  const later = row('i2', 60, [un], { began_seq: 60, task_ids: ['X', 'Y'] });
  const s = snap([failed, later]);
  const rf = RF.ctxOf({ ...s, caps: s.rounds.caps });
  const m = RF.mergeAction(failed, rf, () => ({ plan: PLAN, rev: 1 }));
  assert.strictEqual(m && m.step, 'fix_checks');
});

// Removing a merge's worktree (the end of a run does) writes its row again under a higher seq. What a pass takes: the due steps whose claim is not taken.
test('a fix step taken for a merge is not taken again once the merge\'s row has a new version; one put back, or never taken, is', () => {
  const now = 100 * 3600000, BG = require('../../src/run/build-gate.cjs');
  const red = row('i1', 90, [bad], { began_seq: 30 }), conflict = row('i1', 90, [], { began_seq: 30, state: 'conflict', passed: null, merged: [], conflict: { task_id: 'X', files: ['a'] } });
  const F = (state) => T('F', { seq: 60, state, repairs: 'X', acted_by: 'policy', trigger: { table: 'integration', id: 'i1', seq: 30 } });
  const took = (step, over = {}) => ({ ...claim('i1', 'task:F'), step, at: now - 20 * 3600000, ...over });
  const at = (i, fix, steps) => { const s = snap([i], steps); return { ...s, tasks: [...s.tasks, ...(fix ? [fix] : [])], now }; };
  const taken = (s) => { const m = BG.claimedMap(s.steps); return due(s).filter((c) => RF.MERGE_FIX_STEPS.has(c.step) && !m.has(BG.keyOf(c.step, c.trigger))).map((c) => c.step); };
  for (const [i, step] of [[red, 'fix_checks'], [conflict, 'fix_conflict']]) {
    for (const state of ['open', 'cancelled']) assert.deepStrictEqual(taken(at(i, F(state), [took(step)])), [], `${step}, its fix ${state}`);
    assert.deepStrictEqual(taken(at(i, null, [took(step, { outcome: 'skipped', row_ref: null, error: 'E_NOT_NOW: busy' })])), [step], 'put back');
    assert.deepStrictEqual(taken(at(i, null, [])), [step], 'never taken');
  }
  const s = at(red, F('cancelled'), [took('fix_checks')]);
  assert.strictEqual(RF.redOf(RF.ctxOf({ ...s, caps: s.rounds.caps }), () => ({ plan: PLAN, rev: 1 })), null, 'a cancelled fix holds no other merge');
});

test('a merge fix at work on the last allowed round: the 45 minutes before the cap wake do not run while the run is ended', () => {
  const MIN = 60000, now = 6000 * MIN, end = now - 1200 * MIN;
  const red = row('i1', 90, [bad], { began_seq: 30 }), conflict = row('i1', 90, [], { began_seq: 30, state: 'conflict', passed: null, merged: [], conflict: { task_id: 'X', files: ['a'] } });
  const workers = [{ id: 'bx', run_id: 'r1', state: 'stopped', stopped_by: 'run_close', session_id: 's', exited_at: end, written_at: end, substrate: 'claude-code' }];
  for (const [i, step] of [[red, 'fix_checks'], [conflict, 'fix_conflict']]) {
    const look = (claimedAt, since) => {
      const built = { ...claim('i1', 'lease:L0'), seq: 40, step: 'build', trigger_table: 'task', trigger_id: 'X', worker_id: 'bx', at: claimedAt - 60 * MIN };
      const s = snap([i], [built, { ...claim('i1', 'task:F'), step, worker_id: 'bx', at: claimedAt }]);
      s.tasks[0].policy = { ...PLAN, build: { spawn: { agent_type: 'coder' } } };
      const F = T('F', { seq: 60, state: 'assigned', lease: { id: 'L', holder: 'bx', holder_role: 'worker' }, repairs: 'X', acted_by: 'policy', policy_made: true, made_for: { table: 'integration', id: 'i1' }, trigger: { table: 'integration', id: 'i1', seq: 30 }, created_seq: 60, worktree: { branch: 'belay/X', path: 'C:/t/X' }, ...(step === 'fix_conflict' ? { conflict_fix: true } : {}) });
      const caps = { ...RF.capsOf({ max_fix_rounds: 1, max_conflict_rounds: 1, ...(since ? { orch_since: since } : {}) }) };
      const all = { ...s, tasks: [...s.tasks, F], now, rounds: { caps }, workers, ...(since ? { life: { epoch: 2, since } } : {}) };
      const ex = PW.derive(all), halted = PW.haltedIds(ex, all.tasks);
      return [ex.map((e) => e.exception), [...halted].length > 0, due({ ...all, halted }).filter((d) => d.step === 'return' && !halted.has(d.task_id)).length];
    };
    assert.deepStrictEqual(look(end - 10 * MIN, now - MIN), [[], false, 1], `${step}: carried on a minute ago, its builder is brought back`);
    assert.deepStrictEqual(look(end - 10 * MIN, now - 60 * MIN).slice(0, 2), [['E2'], true], `${step}: still out after an hour of this life`);
    assert.deepStrictEqual(look(now - 60 * MIN, null).slice(0, 2), [['E2'], true], `${step}: a first life, as ever`);
  }
});

test('belay worktree merge prints a check that did not finish as UNFINISHED, never FAIL', () => {
  const r = { id: 'i', into_branch: 'b', worktree: 'w', state: 'evaluated', merged: [], not_merged: [], passed: null, checks: [{ argv: ['x'], task_ids: ['t'], passed: null, not_finished: true }, { argv: ['y'], task_ids: ['t'], passed: false }] };
  const out = mergeText(r);
  assert.match(out, /UNFINISHED x/);
  assert.match(out, /FAIL y/);
});
