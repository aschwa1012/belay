'use strict';
require('../helpers/tmp.cjs');
// explain-lifts.test.cjs — explain.cjs, the one explanation of why a task is halted and what lifts it. Three parts:
//  1. The table against the real core. Each seed in explain-cells.cjs makes one halting exception in one task state on a sandbox store (real core, executor and
//     watcher); every act the orchestrator has is tried (a fresh store after each accepted one); an act lifts the halt when the core accepted it AND the derive then
//     reads the halt as lifted. Every act the table names must lift; an act that lifts and is not named must be listed in OMITTED, with why.
//  2. The words the stall wake and task_list carry, for real halts, within the wake's cap with ids of real length.
//  3. The stall check reads a wait with the steps' own parsers: reword a wait where the steps read it and the stall check follows.
// Cells not reached (UNREACHED) are not in the table: their words say that what lifts the halt depends.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const C = require('./explain-cells.cjs');
const EX = require('../../src/run/explain.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');
const SW = require('../../src/run/step-wait.cjs');
const STEPS = require('../../src/run/policy-steps-run.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const test = guarded(nodeTest);
const THRESHOLD = 120000;

// The cell each seed must make (the exception, whose task it is answered on, the state).
const SEED_CELL = {
  'escalation/released': 'escalation/self/released', 'escalation/done': 'escalation/self/done', 'escalation/done-refuted': 'escalation/self/done',
  'escalation/done-merged': 'escalation/self/merged', 'escalation/done-follow-up': 'escalation/self/done', 'escalation-on-fix/released': 'escalation/fix/released', 'escalation-on-fix/done': 'escalation/fix/done',
  'escalation-on-review/released': 'escalation/review/released', 'escalation-on-review/done': 'escalation/review/done',
  'E1/open': 'E1/self/open', 'E1/done': 'E1/self/done', 'E2/released': 'E2/self/released', 'E2/done': 'E2/self/done', 'E2/done-soft': 'E2/self/done', 'E3/done': 'E3/self/done',
  'E5/released': 'E5/self/released', 'E6/released': 'E6/self/released', 'E7/done': 'E7/self/done',
  'E8/open': 'E8/self/open', 'E8/released': 'E8/self/released', 'E8/done': 'E8/self/done',
  'E8/done-unreviewed': 'E8/self/done', 'E8/done-merged': 'E8/self/merged',
};
// What the real core does that the words leave out, because it holds for one field of the exception and not the kind (the words never say "only").
const OMITTED = {
  'E1/self/done': { review: 'a review row lifts an E1 on the plan\'s review field only; an E1 on fix or re_review is lifted by a plan amend alone' },
  // After a failed fix or fix_checks step the amend lifts the halt and the step is never taken again (its claim is keyed by the review or integration row), so the
  // words leave the amend out there; a failed review step is retaken after an amend, and its words keep it (tests/run/failed-step-exits.test.cjs does each exit).
  // A review lifts the halt there too and moves nothing (one that holds leaves the work refuted, or the merged head red), so it is left out with the amend.
  'E8/self/done': { amend_plan: 'left out for a failed fix step only: the amend retakes nothing there', review: 'left out for a failed fix step only: a review that holds fixes nothing' },
  'E8/self/merged': { amend_plan: 'left out for a failed fix_checks step: the amend retakes nothing there', review: 'left out for a failed fix_checks step: a review that holds leaves the head red' },
};
// Cells no real-core seed reaches here, and why; the words for each say that what lifts the halt depends.
const UNREACHED = [
  [{ kind: 'E3', state: 'done' }, 'a conflict: no act the core refuses or accepts lifts it by the exception\'s own rule; a merge attempt writes a new row that supersedes it, and the conflict stands'],
  [{ kind: 'E8', state: 'assigned' }, 'a task assigned with an unlifted E8: an assign is the act that lifts it, so no such state is left standing'],
  [{ kind: 'E1', state: 'released' }, 'no E1 stands on a released task in the seeds'],
  [{ kind: 'E5', state: 'done' }, 'a failed evaluation leaves a task released, never done'],
  [{ kind: 'E7', state: 'merged', merged: true }, 'a hold with should-fix findings on merged work is not an E7 (derive leaves merged work out)'],
];
const NAMED = { fix_from_review: 'fix', new_review: 'review' };

for (const seed of Object.keys(SEED_CELL)) {
  test(`${seed}: every act the words name lifts the halt in the real core, and none is claimed that does not`, async () => {
    const { halt, acts } = await C.observeAll(seed);
    assert.ok(halt, `${seed} made no halt`);
    const cell = EX.cellOf(halt);
    assert.strictEqual(cell, SEED_CELL[seed]);
    const observed = Object.entries(acts).filter(([a, v]) => a !== 'amend_plan_origin' && v.accepted && v.lifted).map(([a]) => NAMED[a] || a);
    const named = EX.liftsOf(halt);
    if (halt.via) assert.ok(!(acts.amend_plan_origin.accepted && acts.amend_plan_origin.lifted), `${cell}: an amend of the ${halt.via}'s own plan is not the lift; the root work's is`);
    if (named === null) {
      assert.deepStrictEqual(observed, [], `${cell}: the table has no cell but acts lift it: ${JSON.stringify(acts)}`);
      if (halt.kind === 'E3') assert.match(EX.phrase(halt), /^lifted by task_create repairs\+tree_of, task_assign, integrate task \+ done fixes$/, 'the conflict fix, which tests/run/true-remedies-e3.test.cjs does against the real core');
      else assert.strictEqual(EX.phrase(halt), EX.UNKNOWN);
      return;
    }
    for (const a of named) assert.ok(observed.includes(a), `${cell}: the words name ${a}, which did not lift it: ${JSON.stringify(acts)}`);
    for (const a of observed.filter((x) => !named.includes(x))) assert.ok((OMITTED[cell] || {})[a], `${cell}: ${a} lifts it and the words do not name it: ${JSON.stringify(acts)}`);
  });
}

test('every cell of the table has a seed, and the cells not reached say that it depends', () => {
  const seeded = new Set(Object.values(SEED_CELL));
  for (const k of Object.keys(EX.TABLE)) assert.ok(seeded.has(k), `${k} is in the table and no seed reaches it`);
  for (const [h, why] of UNREACHED) {
    const halt = { via: null, on: null, merged: false, ...h };
    assert.ok(why.length > 20);
    assert.strictEqual(EX.liftsOf(halt), null, JSON.stringify(h));
    // No act is named from the table; an E3 has the conflict fix instead, every other cell says plainly that belay can name none (the old words sent the reader to a wake that names no lift).
    if (h.kind === 'E3') assert.match(EX.phrase(halt), /^lifted by task_create repairs\+tree_of/); else assert.strictEqual(EX.phrase(halt), EX.UNKNOWN);
    assert.doesNotMatch(EX.phrase(halt), /\bwake\b|depends/);
  }
  assert.ok(Object.keys(C.SEEDS).every((s) => SEED_CELL[s]), 'a seed with no expected cell');
});

test('the words are per cell and never say "only"', () => {
  for (const k of Object.keys(EX.TABLE)) {
    const [kind, via, state] = k.split('/');
    const p = EX.phrase({ kind, via: via === 'self' ? null : via, state: state === 'merged' ? 'done' : state, merged: state === 'merged' });
    assert.match(p, /^lifted by /);
    assert.doesNotMatch(p, /\bonly\b/, k);
    assert.ok(Buffer.byteLength(p) <= 110, `${k}: ${p}`);
  }
  assert.match(EX.phrase({ kind: 'E8', via: null, state: 'done', merged: false, refuted: true }), /fix_from_review/);
  assert.doesNotMatch(EX.phrase({ kind: 'E8', via: null, state: 'done', merged: false, refuted: false }), /fix_from_review/, 'a fix needs a refuted review of the work');
  assert.doesNotMatch(EX.phrase({ kind: 'escalation', via: null, state: 'done', merged: false }), /fix_from_review/);
  assert.match(EX.phrase({ kind: 'escalation', via: 'fix', state: 'released', merged: false }), /\(the fix\).*plan amend \(root work\)/);
});

// ---- the stall wake and task_list, over real halts ----
const worker = (id) => ({ id, run_id: M.RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true });
async function stallWake(seed) {
  const s = C.SEEDS[seed];
  const e = await M.env({ label: `wake-${seed}`.replace('/', '-'), attach: s.attach || {} });
  try {
    const made = await s.run(e);
    await e.poll();
    const snap = e.watcher.snapshot(), ws = [worker('nobody')];
    let t = 1000000;
    const w = createStallWatcher({ core: {}, runId: M.RUN, now: () => t, reminders: false }), seen = new Map();
    w.poll(seen, snap, ws); t += THRESHOLD;
    return { made, out: w.poll(seen, snap, ws), halts: SQ.haltedOf(snap, ws, new Map()) };
  } finally { await e.close(); }
}

test('a done task halted by an E8 of the fix step: the wake names the fix made with fix_from_review and a worker, and no plan amend', async () => {
  const { made, out, halts } = await stallWake('E8/done');
  assert.deepStrictEqual(halts.map((h) => [h.task, h.kind, h.state]), [[made.root, 'E8', 'done']]);
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.match(out[0].text, /\(E8, done\)/);
  assert.match(out[0].text, /lifted by fix_from_review with worker_id\.$/);
  assert.doesNotMatch(out[0].text, /\bonly\b|plan amend|a review/);
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(out[0].text)} bytes`);
});

test('a done task halted by an E8 with no review of it: no fix_from_review is named (the core refuses it)', async () => {
  const { out } = await stallWake('E8/done-unreviewed');
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.match(out[0].text, /\(E8, done\).*lifted by plan amend, or a review/);
  assert.doesNotMatch(out[0].text, /fix_from_review/);
});

test('a done task halted by an escalation: a plan amend is the lift, and no fix is named (the core does not lift an escalation by a fix)', async () => {
  const { made, out } = await stallWake('escalation/done');
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.ok(out[0].text.includes(made.root));
  assert.match(out[0].text, /\(escalation, done\).*lifted by plan amend/);
  assert.doesNotMatch(out[0].text, /fix_from_review|re-assign|\bonly\b/);
});

test('a released task halted by an escalation: the acts that lift it, from the table', async () => {
  const { out } = await stallWake('escalation/released');
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.match(out[0].text, /lifted by re-assign, cancel, evaluate to done or acceptance amend, or plan amend/);
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX);
});

// Rows only, ids of real length (up to 64 characters): the wake keeps its cap and names whole ids; the words go before an id is cut.
const RUN = 'r1', LONG = (c) => c.repeat(64);
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, ...over });
const ESC = { kind: 'scope', reason: 'outside files_owned' };
const base = (tasks, over = {}) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } }, ...over });
const idle = () => [{ id: 'bx', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
const wakeOf = (snap) => { let t = 1000000; const w = createStallWatcher({ core: {}, runId: RUN, now: () => t, reminders: false }), seen = new Map(); w.poll(seen, snap, idle()); t += THRESHOLD; return w.poll(seen, snap, idle()); };

test('long ids: an escalation on a fix of a done root keeps the cap and whole ids, and never a lift the table does not hold', () => {
  const W = T(LONG('w'), { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'b', at: 1 }, results: rel(2), review: { state: 'holds', review_id: 'R' } });
  const F = T(LONG('f'), { state: 'released', repairs: W.id, depends_on: [W.id], policy: PLAN, policy_rev: 1, acted_by: 'policy', policy_made: true, handoff: { by: 'b', at: 10, result: { escalate: ESC } }, written_by: 'b', written_at: 20, results: rel(11) });
  const snap = base([W, F]);
  const [h] = SQ.haltedOf(snap, idle(), new Map());
  assert.deepStrictEqual([h.task, h.kind, h.on, h.via, h.state], [W.id, 'escalation', F.id, 'fix', 'released']);
  const [wake] = wakeOf(snap);
  assert.ok(Buffer.byteLength(wake.text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(wake.text)} bytes`);
  assert.ok(wake.text.includes(W.id), 'the root id, whole');
  if (/lifted by/.test(wake.text)) assert.ok(wake.text.includes(EX.phrase(h)), 'a lift is said whole or not at all');
});

test('a done task halted by an E3 (a real conflict): the wake names the conflict fix, not a wake that says nothing', async () => {
  const { made, out, halts } = await stallWake('E3/done');
  const CONFLICT = 'lifted by task_create repairs+tree_of, task_assign, integrate task + done fixes';
  assert.deepStrictEqual(halts.map((h) => [h.task, h.kind, h.lift]), [[made.root, 'E3', CONFLICT]]);
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.ok(out[0].text.includes(`(E3, done); ${CONFLICT}`), out[0].text);
  assert.doesNotMatch(out[0].text, /its wake|plan amend/);
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(out[0].text)} bytes`);
});

// ---- the stall check reads a wait with the steps' own parsers ----
const WRUN = 'run-w';
const TW = (flag, holder) => SW.outcomeFor({ step: 'fix_checks' }, { code: 'E_PRECONDITION', detail: { [flag]: true, holder, task_id: 'F' } }, 'F').error; // the step's own words
const BW = () => STEPS.busyOutcome({}, 'bx', 'builder', { task_id: 'T9' }).error;
const wrel = (at) => ({ trigger: 'release', evaluated_at: at, passed: true, executable: true, checks: [] });
const WT = (id, over = {}) => ({ id, seq: 10, run_id: WRUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, acted_by: null, trigger: null, written_at: 50, ...over });
const WX = WT('X', { state: 'done', policy: { ...PLAN }, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: wrel(2), review: { state: 'holds', review_id: 'RX' }, integration: { state: 'merged', id: 'i1', passed: false } });
const WRX = WT('RX', { state: 'done', acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: wrel(4) });
const WI = { id: 'i1', run_id: WRUN, seq: 30, state: 'evaluated', passed: false, acted_by: 'policy', into_branch: `belay/integrate/${WRUN}`, head_sha: 'h1', base_sha: 'h0', task_ids: ['X'], checks: [{ argv: ['npm', 'test'], task_ids: ['X'], passed: false, exit_code: 1 }] };
const WF = WT('F', { repairs: 'X', depends_on: ['X'], acted_by: 'policy', policy_made: true, made_for: { table: 'integration', id: 'i1' }, trigger: { table: 'integration', id: 'i1', seq: 30 } });
const stepRow = { seq: 1, run_id: WRUN, step: 'fix_checks', task_id: 'X', trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, policy_rev: 1, at: 90, finished_at: 100, worker_id: null, row_ref: null };
const skippedRow = (error) => ({ ...stepRow, outcome: 'skipped', error, retake_of: null });
const retakenRow = (text) => ({ ...stepRow, outcome: 'started', error: null, at: Date.now(), claimant_pid: process.pid, finished_at: null, retake_of: text });
const wsnap = (steps) => ({ runId: WRUN, tasks: [WX, WRX, WF], integrations: [WI], steps, failures: [], rounds: { caps: { max: 1, hard: null } } });
const widle = () => [{ id: 'bx', run_id: WRUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }, { id: 'rv-1', run_id: WRUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
const waiting = (steps) => { const st = SQ.stallOf(wsnap(steps), widle(), new Map()); return st ? st.waiting : null; };

test('the stall check reads the steps\' own wait text: a tree wait and a busy-worker wait, skipped or retaken, are held steps naming what they wait on', () => {
  for (const flag of ['tree_occupied', 'tree_leased']) {
    const text = TW(flag, 'rv-1');
    assert.ok(SW.waitOf({ outcome: 'skipped', error: text }), 'the step reads its own text');
    for (const row of [skippedRow(text), retakenRow(text)]) assert.deepStrictEqual(waiting([row]), [`fix_checks X (${flag} by rv-1, tree of F)`], row.outcome);
  }
  const busy = BW();
  assert.ok(STEPS.parseWait(busy), 'the step reads its own text');
  for (const row of [skippedRow(busy), retakenRow(busy)]) assert.deepStrictEqual(waiting([row]), ['fix_checks X (bx busy with T9)'], row.outcome);
});

test('a wait reworded where the steps read it is read the same way by the stall check (they agree, or fail together)', () => {
  const NEW_TREE = 'E_NOT_NOW: F sits in a tree held by rv-1 (tree_leased)'; // a wording nobody reads yet
  const NEW_BUSY = 'E_NOT_NOW: parked behind bx, which works on T9';
  const row = (text) => retakenRow(text);
  // before: nobody reads either wording, so a retake of an E_NOT_NOW is a held step all the same, named without a reason
  assert.deepStrictEqual(waiting([row(NEW_TREE)]), ['fix_checks X']);
  assert.deepStrictEqual(waiting([row(NEW_BUSY)]), ['fix_checks X']);
  const was = { waitOf: SW.waitOf, WAIT_RE: STEPS.WAIT_RE, parseWait: STEPS.parseWait };
  const calls = { tree: 0, busy: 0 };
  try {
    // reword the wait in the steps' own readers, in one place each
    SW.waitOf = (r) => { calls.tree++; return r && r.outcome === 'skipped' && r.error === NEW_TREE ? { tree_task: 'F', flag: 'tree_leased', holder: 'rv-1', task: 'F' } : was.waitOf(r); };
    STEPS.WAIT_RE = /^E_NOT_NOW: parked behind /;
    STEPS.parseWait = (e) => { calls.busy++; return e === NEW_BUSY ? { role: 'builder', worker: 'bx', busy: 'T9', paused_by: null, since: 1 } : was.parseWait(e); };
    assert.ok(SW.waitOf({ outcome: 'skipped', error: NEW_TREE }) && STEPS.parseWait(NEW_BUSY), 'the steps now read the new wording');
    assert.deepStrictEqual(waiting([row(NEW_TREE)]), ['fix_checks X (tree_leased by rv-1, tree of F)'], 'the stall check follows the tree wording');
    assert.deepStrictEqual(waiting([row(NEW_BUSY)]), ['fix_checks X (bx busy with T9)'], 'and the busy wording');
    assert.ok(calls.tree > 2 && calls.busy > 2, 'through the steps\' own functions');
    // and the old wording, which the steps no longer read, is still a held step (a retake of an E_NOT_NOW) but names no reason
    STEPS.parseWait = () => null; SW.waitOf = () => null;
    assert.deepStrictEqual(waiting([retakenRow(TW('tree_occupied', 'rv-1'))]), ['fix_checks X'], 'a wording the steps do not read names no reason');
    assert.deepStrictEqual(waiting([retakenRow(BW())]), ['fix_checks X'], 'nor does a busy wait the steps do not read, once WAIT_RE is reworded');
  } finally { SW.waitOf = was.waitOf; STEPS.WAIT_RE = was.WAIT_RE; STEPS.parseWait = was.parseWait; }
  assert.deepStrictEqual(waiting([retakenRow(TW('tree_occupied', 'rv-1'))]), ['fix_checks X (tree_occupied by rv-1, tree of F)'], 'restored');
});

test('the stall check keeps no copy of the steps\' wait wording', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../src/run/stall-quiet.cjs'), 'utf8').split('\n').map((l) => l.replace(/\s\/\/.*$/, '')).filter((l) => !/^\s*\/\//.test(l)).join('\n'); // code only
  for (const copy of [/tree_occupied/, /tree_leased/, /is held/, /waiting for/, /busy with task/, /paused by/, /is written/]) assert.doesNotMatch(src, copy, String(copy));
});
