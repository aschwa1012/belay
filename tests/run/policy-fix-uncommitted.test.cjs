'use strict';
require('../helpers/tmp.cjs');
// policy-fix-uncommitted.test.cjs — a done fix whose builder left the change uncommitted is sent back to be committed once, before its re-review and before any merge, and the ask spends
// no fix round (policy-rounds.cjs commitAction, core/commit-fix.cjs). Real core and executor for the round trip; pure rows for the bounds.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const RF = require('../../src/run/policy-rounds.cjs');
const BG = require('../../src/run/build-gate.cjs');

const test = guarded(nodeTest);
const names = (out) => out.steps.map((s) => [s.step, s.task_id, s.outcome]);

test('a fix left uncommitted is committed before its re-review, on the last round and at the hard cap, and the work then merges', async () => {
  const e = await M.env({ label: 'fix-uncommitted', attach: { max_fix_rounds: 1, fix_hard_cap: 1, fix_hard_cap_source: 'run spec' } });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    const t = await e.orch.task.create({ id: 'W', spec: 'write a.txt', acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, 'the work');
    assert.strictEqual((await M.handBack(e, 'build-w', t, undefined, wt)).state, 'done');
    await M.reviewed(e, t, 'w', 'refuted');
    const handBack = async (id, result = { branch: 'b', head: 'h' }) => { const l = M.leaseOf(e, id); await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result }); return M.evaluate(e, id, true); };
    assert.deepStrictEqual(names(await e.tick()), [['fix', 'W', 'done']], 'the one round');
    write(wt, 'a.txt', 'fixed\n'); // and no commit
    const fixed = await handBack('W-fix-1');
    assert.deepStrictEqual([fixed.state, fixed.results.uncommitted], ['done', true]);
    assert.deepStrictEqual(names(await e.tick()), [['fix_commit', 'W', 'done']], 'the ask, and no re-review yet');
    assert.strictEqual(M.leaseOf(e, 'W-commit-1').holder, 'build-w');
    assert.match((await M.rowOf(e, 'W-commit-1')).spec, /Task W-fix-1 .*uncommitted changes \(a\.txt\).*commit your work/);
    assert.deepStrictEqual([(await M.rowOf(e, 'W')).review.fix_rounds_used, await e.poll()], [1, []], 'no round spent, no wake');
    assert.deepStrictEqual(names(await e.tick()), [], 'nothing until it is committed');
    commit(wt, 'the fix');
    assert.strictEqual((await handBack('W-commit-1')).state, 'done');
    assert.deepStrictEqual(names(await e.tick()), [['re_review', 'W', 'done']], 'one re-review: of the fix, not of the ask');
    const rr = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict && (r.depends_on || []).includes('W-fix-1'));
    await M.handBackLeased(e, rr.id, { verdict: 'holds', summary: 'fixed' });
    assert.deepStrictEqual(names(await e.tick()), [['integrate', 'W', 'done']]);
    assert.strictEqual((await M.rowOf(e, 'W')).integration.state, 'merged');
  } finally { await e.close(); }
});

const PLAN = M.PLAN;
const rel = (at, over = {}) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [], ...over });
const T = (id, over = {}) => ({ id, seq: 100, created_seq: 1, run_id: 'r1', state: 'done', policy: null, policy_rev: null, depends_on: [], repairs: null, results: rel(20), handoff: { by: 'b1', at: 10 }, lease: null, review: null, integration: null, ...over });
const loose = rel(20, { uncommitted: true, uncommitted_paths: ['a.txt'] });
const refutation = T('R', { created_seq: 2, state: 'released', acceptance: { verdict: true }, depends_on: ['W'], handoff: { by: 'rv', at: 11 }, results: rel(21, { passed: false, checks: [{ kind: 'verdict', executable: true, passed: false }] }) });
const work = (over = {}) => T('W', { policy: PLAN, policy_rev: 1, review: { state: 'refuted', review_id: 'R', rounds_left: 0, fix_rounds_used: 1, max_fix_rounds: 1 }, ...over });
const fixRow = (over = {}) => T('F', { created_seq: 3, repairs: 'W', depends_on: ['W'], answers: ['R'], policy_made: true, made_for: { table: 'task', id: 'R' }, results: loose, ...over });
const askRow = (state) => T('C', { created_seq: 4, repairs: 'W', depends_on: ['F'], policy_made: true, made_for: { table: 'task', id: 'F' }, state });
const snap = (tasks, steps = []) => ({ runId: 'r1', tasks, integrations: [], steps, failures: [], rounds: { caps: { max: 1, hard: 1, conflict: 3 } }, now: 100 });
const steps = (s) => due(s).map((c) => c.step);

test('a fix is asked to commit once, and not when the run has moved past it', () => {
  assert.deepStrictEqual(steps(snap([work(), refutation, fixRow()])), ['fix_commit']);
  const taken = (outcome, row_ref = null) => [{ seq: 9, run_id: 'r1', step: 'fix_commit', task_id: 'W', trigger_table: 'task', trigger_id: 'F', trigger_seq: 100, outcome, row_ref, at: 90 }];
  assert.deepStrictEqual(steps(snap([work(), refutation, fixRow(), askRow('done')], taken('done', 'task:C'))), ['re_review'], 'an ask handed back uncommitted too asks no second time');
  assert.deepStrictEqual(steps(snap([work(), refutation, fixRow(), askRow('cancelled')], taken('done', 'task:C'))), ['re_review'], 'a cancelled ask holds nothing');
  assert.deepStrictEqual(steps(snap([work(), refutation, fixRow(), askRow('assigned')], taken('exception', 'task:C'))), [], 'an ask at work holds the re-review, however its step ended');
  const later = T('F2', { created_seq: 5, repairs: 'W', depends_on: ['F'], answers: ['R'], state: 'assigned', results: null, handoff: null });
  assert.ok(!steps(snap([work(), refutation, fixRow(), later])).includes('fix_commit'), 'a later fix stands');
});

test('the ask puts back a file a check changed and deletes none of the project\'s; a Codex builder, for whom belay commits, is told of no git command', async () => {
  const { wording } = require('../../src/run/policy-rounds-run.cjs');
  const [{ spec }] = due(snap([work(), refutation, fixRow()]));
  assert.match(spec, /git restore <file>, never delete it/);
  assert.doesNotMatch(spec, /remove them/);
  const codex = await wording({ core: { worker: { list: async () => ({ workers: [{ id: 'cx', substrate: 'codex' }] }) } } }, 'cx', spec);
  assert.match(codex, /Do not delete a file of the project/);
  assert.doesNotMatch(codex, /git (restore|add|commit)|Commit everything/);
});

test('an ask written just before a shutdown is handed over by the retake: no second ask, and no spent cap for the work\'s own', async () => {
  const { carry } = require('../../src/run/step-wait.cjs');
  const back = (id) => [{ seq: 9, run_id: 'r1', step: 'fix_commit', task_id: 'W', trigger_table: 'task', trigger_id: id, trigger_seq: 100, outcome: 'skipped', error: 'E_NOT_NOW: the adapter is shutting down', at: 90 }];
  const ofFix = snap([work(), refutation, fixRow(), askRow('open')], back('F'));
  const own = snap([T('W', { policy: PLAN, policy_rev: 1, results: loose }), { ...askRow('open'), depends_on: ['W'], made_for: { table: 'task', id: 'W' } }], back('W')); // its ask is the one round the cap allows
  for (const s of [ofFix, own]) {
    const [c, ...more] = due(s);
    assert.deepStrictEqual([c.step, more.length, (await carry(c, async () => s.steps, s.tasks)).waitFix], ['fix_commit', 0, 'C']);
  }
});

test('a merge fix left uncommitted holds the retried merge until it is committed', () => {
  const R = { ...refutation, state: 'done', results: rel(21) };
  const W = work({ review: { state: 'holds', review_id: 'R' }, integration: { state: 'conflict', id: 'i1' } });
  const F = fixRow({ answers: null, conflict_fix: true, made_for: { table: 'integration', id: 'i1' } });
  const s = snap([W, R, F], [{ seq: 8, run_id: 'r1', step: 'fix_conflict', task_id: 'W', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, outcome: 'done', row_ref: 'task:F', at: 40 }]);
  assert.deepStrictEqual(steps(s), ['fix_commit'], 'no integrate beside it');
  const byId = new Map(s.tasks.map((t) => [t.id, t]));
  const rf = RF.ctxOf({ runId: 'r1', now: 100, tasks: s.tasks, steps: s.steps, failures: [], caps: s.rounds.caps, integrations: [] });
  assert.match(BG.mergeBlock(W, { byId, ints: new Map(), runId: 'r1', rf, mf: F, merging: null, red: null, RF }).text, /fix F .*uncommitted/);
});

test('the wake for a spent fix cap still comes when the work had been asked to commit', () => {
  const ask = T('C', { created_seq: 2, repairs: 'W', depends_on: ['W'], policy_made: true, made_for: { table: 'task', id: 'W' } }); // the ask of the work itself: the one round
  const R = { ...refutation, created_seq: 3, results: rel(21, { passed: false, checks: [{ kind: 'verdict', executable: true, passed: false, detail: { verdict: 'refuted', summary: 'no', findings: [] } }] }) };
  const revisions = [['W', 1], ['C', 2], ['R', 3]].map(([id, seq]) => ({ id, seq, policy_rev: id === 'W' ? 1 : null, evaluated_at: null, written_at: seq }));
  assert.deepStrictEqual(PW.derive({ ...snap([work(), ask, R]), revisions }).map((x) => x.exception), ['E2']);
});
