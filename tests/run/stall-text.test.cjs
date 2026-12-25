'use strict';
require('../helpers/tmp.cjs');
// A stall wake that names a halted task keeps the words that lift it (the remedy) as long as it names the halted id, even when crowded with uuid ids,
// and open work is named or counted by kind. Every text stays within the cap.

const test = require('node:test');
const assert = require('node:assert');
const ST = require('../../src/run/stall-text.cjs');
const EX = require('../../src/run/explain.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const { due } = require('../../src/run/policy-exec.cjs');
const GF = require('../../src/run/gate-facts.cjs');

const U = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
test('a halted uuid task named beside n open uuid tasks keeps its lift words', () => {
  const rows = [];
  for (const n of [0, 1, 2, 3, 5]) {
    const h = { task: U(99), kind: 'E8', state: 'done', merged: false, refuted: false, on: null, via: null }; // a cell explain.cjs has words for
    const halts = [{ ...h, lift: EX.phrase(h) }];
    const st = { ...ST.NONE, open: Array.from({ length: n }, (_, i) => U(i + 1)) };
    const text = ST.compose({ st, halts, lead: 'belay: stalled 120s' });
    rows.push({ n, bytes: Buffer.byteLength(text), names: text.includes(U(99)), remedy: /lifted by/.test(text), text });
    assert.ok(Buffer.byteLength(text) <= PW.WAKE_TEXT_MAX);
  }
  const lost = rows.filter((r) => r.n > 0 && !/open or handed back/.test(r.text));
  assert.deepStrictEqual(lost.map((r) => r.n), [], 'open work neither named nor counted by kind');
  const bad = rows.filter((r) => r.names && !r.remedy);
  assert.deepStrictEqual(bad.map((r) => r.n), [], `named the halted id without its remedy: ${JSON.stringify(bad.map((r) => r.text))}`);
});

const halted = (task) => { const h = { task, kind: 'E8', state: 'done', merged: false, refuted: false, on: null, via: null }; return [{ ...h, lift: EX.phrase(h) }]; };
const fits = (text) => assert.ok(Buffer.byteLength(text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(text)} bytes: ${text}`);

test('the close: one halted task and three done-not-merged tasks with short ids name the halted id, its remedy and all three ids', () => {
  const st = { ...ST.NONE, unmerged: ['u0', 'u1', 'u2'] };
  const text = ST.compose({ st, halts: halted('H1'), lead: 'belay: stalled at the close', tail: ' The run closes when you next end a turn.', everyKind: true });
  fits(text);
  assert.match(text, /H1 \(E8/);
  assert.match(text, /lifted by/);
  for (const id of ['u0', 'u1', 'u2']) assert.ok(text.includes(id), `${id} in ${text}`);
});

test('the time wake: one halted task, one open and one unmerged task with short ids name both other ids beside the remedy', () => {
  const st = { ...ST.NONE, open: ['open-xxxxx'], unmerged: ['merge-xxxxx'] };
  const text = ST.compose({ st, halts: halted('task-halted-0001'), lead: 'belay: stalled 120s' });
  fits(text);
  assert.match(text, /lifted by/);
  assert.ok(text.includes('open-xxxxx') && text.includes('merge-xxxxx'), text);
});

test('uuid ids: the remedy is kept and the other kinds stay counts when no id fits beside it; no text, the close included, is over the cap', () => {
  for (const [open, unmerged] of [[[U(1)], []], [[U(1), U(2), U(3)], []], [[U(1)], [U(2)]], [[], [U(1), U(2)]]]) {
    const st = { ...ST.NONE, open, unmerged };
    const text = ST.compose({ st, halts: halted(U(99)), lead: 'belay: stalled 120s' });
    fits(text);
    assert.match(text, /lifted by/, text);
    if (open.length) assert.match(text, new RegExp(open.length + ' open or handed back'), text);
    if (unmerged.length) assert.match(text, new RegExp(unmerged.length + ' done, not landed'), text);
    for (const id of open.concat(unmerged)) assert.ok(!text.includes(id), `no uuid fits beside the remedy: ${text}`);
    fits(ST.compose({ st, halts: halted(U(99)), lead: 'belay: stalled 120s', tail: ' The run closes when you next end a turn.', everyKind: true }));
  }
});

// ---- stall-codex-command: A Codex worker mid-turn running one command (a Codex turn writes no event between a command's ----
{
const RUN = 'r1';
const LIVE = 4242;
const A = { id: 'A', seq: 100, run_id: RUN, state: 'assigned', policy: null, depends_on: [], repairs: null, results: null, handoff: null, lease: { id: 'l', holder: 'cx', holder_role: 'worker', expired: false }, review: null, integration: null };
const snap = { runId: RUN, tasks: [A], integrations: [], steps: [], failures: [] };
// One command from t0 for `mins` minutes, then its completion event and the turn goes on streaming. -> the wakes over mins + 2 minutes.
function run(mins) {
  const c = { t: 1000000 }, t0 = c.t, w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: (p) => p === LIVE, reminders: false }), out = [];
  for (; c.t - t0 <= (mins + 2) * 60000; c.t += 10000) {
    const last = c.t - t0 < mins * 60000 ? t0 : c.t;
    out.push(...w.poll(new Map(), snap, [{ id: 'cx', run_id: RUN, substrate: 'codex', state: 'running', turns: 0, mid_turn: 1, pid: LIVE, pid_alive: true, last_event_at: last }]));
  }
  return out;
}

test('a 6-minute command does not wake (the 5 min bound plus the 2 min threshold is 7 min)', () => {
  assert.deepStrictEqual(run(6).map((o) => o.text), []);
});

test('a 9-minute command (the 540 s a check run may take) gets no "cause unknown" wake', () => {
  assert.deepStrictEqual(run(9).map((o) => o.text), []);
});

test('a 19-minute command, inside the twenty minutes the header comment and amd 39 state, gets no wake', () => {
  assert.deepStrictEqual(run(19).map((o) => o.text), []);
});
}

// ---- stall-finished-e1: A run the done wake calls done, whose only halt is an E1 on finished work (PW.finishedE1), must get ... ----
{
const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', integrate: 'on_hold' }; // no re_review
const rel = (at, passed = true) => ({ trigger: 'release', evaluated_at: at, executable: true, passed, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'done', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, acceptance: { commands: [] }, ...over });
// X held by RX and merged; the orchestrator then made fix F by hand (repairs X), evaluated it and merged it by hand, no review of F (DS.handMergedFix).
const X = T('X', { seq: 40, policy: PLAN, policy_rev: 1, handoff: { by: 'b1', at: 1 }, results: rel(2), review: { state: 'pending', review_id: 'RX', unreviewed_fix: 'F' }, integration: { state: 'merged', id: 'i1', passed: true } });
const RX = T('RX', { seq: 41, acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const F = T('F', { seq: 60, repairs: 'X', depends_on: ['X'], handoff: { by: 'b1', at: 50 }, results: rel(55), integration: { state: 'merged', id: 'i2', passed: true } });
const I = (id, seq) => ({ id, seq, run_id: RUN, state: 'merged', passed: true, into_branch: `belay/integrate/${RUN}`, head_sha: `${id}0123456789abcdef`, task_ids: [] });
const snap = { runId: RUN, tasks: [X, RX, F], integrations: [I('i1', 30), I('i2', 70)], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } } };
const clock = (t0 = 1000000) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };

test('precondition: doneOf calls the run done, with the E1 on finished work counted as halted_finished', () => {
  const ex = PW.derive(snap);
  assert.ok(ex.some((e) => e.exception === 'E1' && e.task_id === 'X' && e.field === 're_review'), `derive: ${JSON.stringify(ex.map((e) => [e.exception, e.task_id, e.field]))}`);
  const d = doneOf(snap, ex);
  assert.ok(d, 'the run is done by the done wake');
  assert.ok(d.summary.halted_finished >= 1, JSON.stringify(d.summary.halted_finished));
});

test('the same done run gets no stall wake over 40 minutes, and the headless close is not held', async () => {
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  const workers = [{ id: 'b1', run_id: RUN, state: 'running', turns: 3, mid_turn: 0, pid: 1, pid_alive: true }];
  while (c.t - t0 <= 40 * 60000) { out.push(...w.poll(seen, snap, workers)); c.tick(10000); }
  const close = await createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }).atClose(snap, workers);
  assert.deepStrictEqual({ wakes: out.map((o) => `${o.worker_id.replace(/:[0-9a-f]{16}/, ':<h>')} ${o.text}`), close: close && close.text }, { wakes: [], close: null });
});

test('an open task depending on the work with a finished E1 is still named by the stall wake', () => {
  const D = T('D', { seq: 90, state: 'open', depends_on: ['X'], acceptance: { commands: [] } });
  const s3 = { ...snap, tasks: [X, RX, F, D] };
  assert.strictEqual(doneOf(s3), null, 'the run is not done with D open');
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  const workers = [{ id: 'b1', run_id: RUN, state: 'running', turns: 3, mid_turn: 0, pid: 1, pid_alive: true }];
  while (c.t - t0 <= 10 * 60000) { out.push(...w.poll(seen, s3, workers)); c.tick(10000); }
  assert.ok(out.length >= 1, "none"); for (const o of out) { assert.match(o.text, /open or handed back[^;]*D/); assert.doesNotMatch(o.text, /E1/); }
});

test('an open second fix of the work with a finished E1 keeps that halt: the stall wake still names it', () => {
  const F2 = T('F2', { seq: 95, state: 'open', repairs: 'X', depends_on: ['X'], acceptance: { commands: [] } });
  const s4 = { ...snap, tasks: [X, RX, F, F2] };
  assert.strictEqual(doneOf(s4), null, 'the run is not done with F2 open');
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  const workers = [{ id: 'b1', run_id: RUN, state: 'running', turns: 3, mid_turn: 0, pid: 1, pid_alive: true }];
  while (c.t - t0 <= 10 * 60000) { out.push(...w.poll(seen, s4, workers)); c.tick(10000); }
  assert.ok(out.length >= 1, 'a stall wake');
  for (const o of out) assert.match(o.text, /halted, unanswered[^;]*: X /);
});

// Work Y done under a plan with no review step, and merged by the orchestrator. -> its exceptions, its done wake and the stall wakes of an hour.
function mergedUnreviewed({ merge = {}, row = {}, passed = true, fixes = [] } = {}) {
  const Y = T('Y', { seq: 40, policy: { build: { worker: 'b1' }, integrate: 'on_hold' }, policy_rev: 1, handoff: { by: 'b1', at: 1 }, results: rel(2), integration: { state: 'merged', id: 'i1', at: 3, passed, ...merge } });
  const s2 = { runId: RUN, tasks: [Y, ...fixes], integrations: [{ ...I('i1', 30), passed, ...row }], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } } };
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  const workers = [{ id: 'b1', run_id: RUN, state: 'running', turns: 3, mid_turn: 0, pid: 1, pid_alive: true }];
  while (c.t - t0 <= 60 * 60000) { out.push(...w.poll(seen, s2, workers)); c.tick(10000); }
  const ex = PW.derive(s2);
  return { e1: ex.filter((e) => e.exception === 'E1').map((e) => `${e.task_id}:${e.field}`), done: doneOf(s2, ex), wakes: out.map((o) => o.text) };
}

test('work with no review in its plan, merged by the orchestrator with passing checks, is halted no more: no stall wake, and the done wake comes', () => {
  const r = mergedUnreviewed();
  assert.deepStrictEqual([r.e1, r.wakes], [[], []]);
  assert.ok(r.done);
});

test('that halt stays, and the stall wake names it, while the merge does not carry the whole work with checks that did not fail', () => {
  const F = (over) => T('F', { seq: 95, repairs: 'Y', ...over });
  for (const [name, a] of Object.entries({
    'its checks failed': { passed: false },
    'a fix is open': { fixes: [F({ state: 'open' })] },
    'a done fix is not merged': { fixes: [F({ results: rel(5), integration: { state: 'not_merged', into: null } })] },
    'the merge was forced before the work was done': { merge: { at: 1 } },
  })) {
    const r = mergedUnreviewed(a);
    assert.deepStrictEqual([r.e1, r.done], [['Y:review'], null], name);
    assert.ok(r.wakes.length >= 1 && r.wakes.every((t) => /halted, unanswered[^;]*: Y /.test(t)), `${name}: ${JSON.stringify(r.wakes)}`);
  }
});

test('that halt stays when the integration that landed the work failed as a whole, though no check of the work itself did', () => {
  const failed = mergedUnreviewed({ merge: { passed: null }, row: { state: 'failed', passed: false } }); // a hook left edits: the checks were not run
  const beside = mergedUnreviewed({ row: { state: 'evaluated', passed: false } }); // the check of another task merged by the same call failed
  for (const r of [failed, beside]) {
    assert.deepStrictEqual([r.e1, r.done], [['Y:review'], null]);
    assert.ok(r.wakes.length >= 1);
  }
});

test('that halt stays, and no done wake comes, while a done fix has no tree of its own: nothing says its change was merged', () => {
  const r = mergedUnreviewed({ fixes: [T('F', { seq: 95, repairs: 'Y', results: rel(5) })] });
  assert.deepStrictEqual([r.e1, r.done], [['Y:review'], null]);
});
}

// ---- stall-held-holder-label: A step held on a not-now refusal behind a holder that is not mid-turn (idle, stopped, silent): the ... ----
{
const RUN = 'r1', W = 1000000, LIVE = 4242;
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: W, written_by: 'orchestrator', acted_by: null, ...over });
const worker = (over = {}) => ({ id: 'b1', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: LIVE, pid_alive: true, ...over });
const held = { seq: 5, run_id: RUN, step: 'build', task_id: 'B', outcome: 'skipped', error: 'E_NOT_NOW: waiting for builder b1, busy with task A, waiting since 5; the claim is reopened and the step retaken once it is free', trigger_table: 'task', trigger_id: 'B', trigger_seq: 1, policy_rev: 1, at: W, finished_at: W };
const snap = { runId: RUN, tasks: [T('A', { state: 'assigned', lease: { id: 'l', holder: 'b1', holder_role: 'worker', expired: false } }), T('B')], integrations: [], steps: [held], failures: [], rounds: { caps: { max: 2, hard: null } } };
function drive(workersAt, total = 5 * 60000) {
  const c = { t: W }, w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: (p) => p === LIVE }), out = [];
  while (c.t <= W + total) { out.push(...w.poll(new Map(), snap, workersAt(c.t))); c.t += 10000; }
  return out;
}

// The holder may be between turns (idle, stopped) or mid-turn by its row with a stream gone quiet (silent, a Codex command past its bound): "not moving"
// is true of all of them, "not mid-turn" only of the first two.
test('a step held behind a holder that is not moving waits on you, and the wake names the holder\'s task', () => {
  const states = {
    idle: [() => [worker()]],
    stopped: [() => [worker({ state: 'stopped', pid_alive: false })]],
    silent: [(t) => [worker({ mid_turn: 1, last_event_at: W, ...(t >= W + 5 * 60000 + 5000 ? { silent_since: W } : {}) })], 9 * 60000],
    'codex in a long command': [() => [worker({ substrate: 'codex', mid_turn: 1, last_event_at: W })], 25 * 60000],
  };
  for (const [name, [at, total]] of Object.entries(states)) {
    const out = drive(at, total);
    assert.ok(out.length >= 1, `${name}: a wake`);
    for (const o of out) {
      assert.match(o.text, /step held on E_NOT_NOW \(waits on you: its holder is not moving\): build B \(b1 busy with A\)/, `${name}: ${o.text}`);
      assert.ok(!/not mid-turn/.test(o.text), `${name}: ${o.text}`);
      if (/silent|codex/.test(name)) assert.match(o.text, /no worker with a fresh stream/, `${name}: ${o.text}`);
      assert.ok(!/waits on belay/.test(o.text), `${name}: ${o.text}`);
      assert.ok(o.task_ids.includes('A') && o.task_ids.includes('B'), `${name}: ${JSON.stringify(o.task_ids)}`);
      assert.ok(Buffer.byteLength(o.text) <= PW.WAKE_TEXT_MAX);
    }
  }
});

test('a holder really mid-turn raises nothing', () => {
  assert.deepStrictEqual(drive((t) => [worker({ mid_turn: 1, last_event_at: t })]), []);
});
}

// ---- stall-plan-merge-long: a merge the plan makes may run its commands for the sum of their own timeouts, longer than the 30 ... ----
{
const RUN = 'r1', MIN = 60000;
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, ...over });
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, executable: true, passed: true, checks: [] });
const done = (id) => T(id, { seq: 5, state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, integration: { state: 'not_merged', into: null } });
const review = (id) => T(`R${id}`, { state: 'done', acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4) });
const idle = [{ id: 'bx', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }, { id: 'rv', run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true }];
const rows = (t0) => ({
  runId: RUN, tasks: [done('B'), review('B')], failures: [], rounds: { caps: { max: 2, hard: null } },
  integrations: [{ id: 'i2', run_id: RUN, seq: 40, state: 'merging', stale: false, task_ids: ['B'], owner_pid: process.pid, written_at: t0, at: t0, into_branch: 'belay/integrate/r1' }],
  steps: [{ seq: 2, run_id: RUN, step: 'integrate', task_id: 'B', outcome: 'started', claimant_pid: process.pid, trigger_table: 'task', trigger_id: 'B', trigger_seq: 5, at: t0, policy_rev: 1 }],
});
const check = (over = {}) => ({ kind: 'integration_check', task_ids: ['B'], integration_id: 'i2', command: 'npm test', ms: 5 * MIN, last_seen_ms: 1000, ...over });

// The run is polled once a minute while one merge command runs; every poll sees the same rows.
function wakes(activity, minutes) {
  const c = { t: 10000000 }, t0 = c.t;
  const w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: () => true, activity: () => activity(c.t - t0), reminders: false });
  const out = [], seen = new Map();
  out.push(...w.poll(seen, rows(t0), idle));
  for (let i = 0; i < minutes; i += 1) { c.t += MIN; out.push(...w.poll(seen, rows(t0), idle)); }
  return out;
}

test('one merge command running 45 minutes under its own 60-minute timeout is moving the whole time: no stall wake', () => {
  assert.deepStrictEqual(wakes((age) => [check({ ms: age, since: 10000000, timeout_ms: 60 * MIN })], 45), []);
});

test('the same command past its own timeout stops proving movement, and the stall wake comes', () => {
  const out = wakes((age) => [check({ ms: age, since: 10000000, timeout_ms: 40 * MIN })], 45);
  assert.strictEqual(out.length, 1, JSON.stringify(out));
  assert.strictEqual(out[0].event, 'stalled');
});
}

// ---- stall-wait-row-holder: A skipped busy-wait row that nothing will retake (its trigger task B was cancelled, so policy.list ... ----
{
const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, ...over });
const clock = (t0 = 1000000) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const drive = (snap, workers, total = 30 * 60000, step = 10000) => {
  const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: () => false }), seen = new Map(), out = [], t0 = c.t;
  while (c.t - t0 <= total) { out.push(...w.poll(seen, snap, workers)); c.tick(step); }
  return out;
};
const A = T('A', { state: 'assigned', seq: 120, lease: { id: 'l-b1', holder: 'b1', holder_role: 'worker', expired: true } });
const B = T('B', { state: 'cancelled', seq: 130 });
const waitRow = (over = {}) => ({ seq: 5, run_id: RUN, step: 'build', task_id: 'B', outcome: 'skipped', error: 'E_NOT_NOW: waiting for builder b1, busy with task A, waiting since 5; the claim is reopened and the step retaken once it is free', trigger_table: 'task', trigger_id: 'B', trigger_seq: 1, policy_rev: 1, at: 90, finished_at: 100, ...over });
const base = (steps) => ({ runId: RUN, tasks: [A, B], integrations: [], steps, failures: [], rounds: { caps: { max: 2, hard: null } } });
const stopped = [{ id: 'b1', run_id: RUN, state: 'stopped', turns: 1, mid_turn: 0, pid: 1, pid_alive: false }];

test('control: without the stale wait row, a task assigned to a stopped holder wakes once, cause unknown', () => {
  const out = drive(base([]), stopped).filter((w, i) => i === 0 || !/^belay: reminder/.test(w.text));
  assert.strictEqual(out.length, 1, JSON.stringify(out.map((o) => o.text)));
  assert.match(out[0].text, /cause unknown: A \(assigned to b1, stopped\)/);
});

test('with a final (never retaken) busy-wait row naming b1, A assigned to stopped b1 must still wake within 30 min', () => {
  for (const [name, row] of Object.entries({ 'final as policy.list reports it': waitRow({ final: true }), 'no final flag': waitRow() })) {
    const out = drive(base([row]), stopped);
    assert.ok(out.length >= 1 && out.some((o) => o.task_ids.includes('A')), `${name}: expected a wake naming A, got ${JSON.stringify(out.map((o) => o.text))}`);
  }
});
}

// ---- stall-review-wait: a review queued behind a shared or named reviewer that is alive and busy with another review is a ... ----
{
const RUN = 'run-r';
const T0 = 1000000;
const SILENT = 300000;
const PLAN = { build: { worker: 'bX' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at) => ({ trigger: 'release', evaluated_at: at, passed: true, executable: true, checks: [] });
const T = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, acted_by: null, trigger: null, written_at: 50, ...over });
const work = (id, over = {}) => T(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: 'bX', at: 1 }, results: rel(2), ...over });
const held = { holder: 'rv', holder_role: 'worker', released_at: null, expired: false, expires_at: T0 + 1e9 };
const WAIT = `E_NOT_NOW: waiting for reviewer rv, busy with task RA, waiting since ${T0}; the claim is reopened and the step retaken once it is free`;
const waitRow = { seq: 1, run_id: RUN, step: 'review', task_id: 'B', outcome: 'skipped', error: WAIT, trigger_table: 'task', trigger_id: 'B', trigger_seq: 12, policy_rev: 1, at: 90, finished_at: 100, worker_id: null, row_ref: null, retake_of: null };
// Review A is the reviewer's, leased and assigned; work B is done and its review waits. `made`: B's review is a task the orchestrator made with a review step of its own (queued, nobody holds it).
const tasks = (made, over = {}) => [
  work('A', { review: { state: null, review_id: 'RA' } }),
  T('RA', { state: 'assigned', acceptance: { verdict: true }, depends_on: ['A'], lease: held, seq: 11 }),
  work('B', { seq: 12 }),
  ...(made ? [T('RB', { acceptance: { verdict: true }, depends_on: ['B'], seq: 13, policy: { review: { worker: 'rv' } }, ...over })] : []),
];
const snapOf = (made, ts = tasks(made)) => ({ runId: RUN, tasks: ts, integrations: [], steps: [{ ...waitRow, ...(made ? { task_id: 'RB', trigger_id: 'RB', trigger_seq: 13 } : {}) }], failures: [], rounds: { caps: { max: 1, hard: null } }, run: { silent_after_ms: SILENT }, now: T0 });
const reviewer = (at) => ({ id: 'rv', run_id: RUN, state: 'running', turns: 1, mid_turn: 1, pid: process.pid, pid_alive: true, last_event_at: at, written_at: at });
const clock = () => { const c = { t: T0 + 1000, now: () => c.t }; return c; };

for (const made of [false, true]) {
  const label = made ? 'a made review queued behind the reviewer' : 'a plan review step waiting for the reviewer';
  test(`${label}: no stall wake over 60 minutes of the reviewer moving, then one wake naming the reviewer once it goes silent`, () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false }), seen = new Map(), snap = snapOf(made);
    const early = [];
    for (let i = 0; i < 900; i++) { early.push(...w.poll(seen, snap, [reviewer(c.t - 1000)])); c.t += 4000; } // 60 minutes, its stream fresh at every poll
    assert.deepEqual(early.map((x) => x.text), [], 'no wake while the reviewer moves');
    const stopAt = c.t - 4000, late = [];
    for (let i = 0; i < 450; i++) { late.push(...w.poll(seen, snap, [reviewer(stopAt)])); c.t += 4000; } // then nothing, for 30 minutes
    assert.equal(late.length, 1, `one wake: ${JSON.stringify(late.map((x) => x.text))}`);
    assert.match(late[0].text, /review (B|RB) \(rv busy with RA\)/, 'it names the reviewer and what it is busy with');
    assert.doesNotMatch(late[0].text, /nobody assigned/, 'the queued review is not an unassigned task');
    assert.ok(!late[0].task_ids.includes('RB') || made, 'ids');
  });

  test(`${label}: the due step is a wait on its reviewer, and task_list says so`, () => {
    const snap = snapOf(made);
    const step = due({ ...snap }).find((d) => d.step === 'review');
    assert.ok(step, 'the review step is still due: it runs and is retaken');
    assert.deepEqual(step.waits, { role: 'reviewer', worker: 'rv', task: 'RA' });
    const blocked = GF.blockedBy({ ...snap, maxBuilds: 10, workers: [reviewer(T0)] });
    const b = blocked.get(made ? 'RB' : 'B');
    assert.equal(b && b.code, 'waiting_reviewer', JSON.stringify(b));
    assert.match(b.text, /waiting for reviewer rv, busy with task RA/);
  });

  test(`${label}: the idle close names nobody for it while the reviewer holds the other review`, async () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false, planned: () => true });
    const wake = await w.atClose(snapOf(made), [reviewer(c.t - 1000)]);
    assert.ok(!wake || !/RB|nobody assigned/.test(wake.text), JSON.stringify(wake && wake.text));
  });
}

test('a wake built while a task it would name turns done leaves that task out', async () => {
  const c = clock();
  const open = [T('X', { seq: 20 }), T('Y', { seq: 21 }), T('Z', { state: 'done' })]; // two open tasks nobody is assigned
  const snap = { runId: RUN, tasks: open, integrations: [], steps: [], failures: [], rounds: { caps: { max: 1, hard: null } }, now: T0 };
  const core = { task: { list: async () => ({ tasks: open.map((t) => (t.id === 'Y' ? { ...t, state: 'done', seq: 30 } : t)) }) } };
  const w = createStallWatcher({ core, runId: RUN, now: c.now, reminders: false, planned: () => true });
  const wake = await w.atClose(snap, [reviewer(c.t - 1000)]);
  assert.ok(wake, 'X is still open and named');
  assert.deepEqual(wake.task_ids.filter((id) => id === 'X' || id === 'Y'), ['X']);
  assert.doesNotMatch(wake.text, /\bY\b/);
  const gone = { task: { list: async () => ({ tasks: open.map((t) => (t.id === 'X' || t.id === 'Y' ? { ...t, state: 'cancelled', seq: 31 } : t)) }) } };
  const none = await createStallWatcher({ core: gone, runId: RUN, now: c.now, reminders: false, planned: () => true }).atClose(snap, []);
  assert.equal(none, null, 'nothing open is left to name: the run closes');
});

for (const made of [false, true]) {
  test(`${made ? 'a made review' : 'a plan review step'} behind a reviewer gone silent, before any wait row was written: the wake names the reviewer and says the step is due and not taken (it waits on belay)`, () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false }), seen = new Map();
    const snap = { ...snapOf(made), steps: [] }; // the step is due and has not yet been taken: no E_NOT_NOW row
    const stopAt = c.t, wakes = [];
    for (let i = 0; i < 300; i++) { wakes.push(...w.poll(seen, snap, [reviewer(stopAt)])); c.t += 4000; } // 20 minutes of silence
    assert.equal(wakes.length, 1, JSON.stringify(wakes.map((x) => x.text)));
    assert.match(wakes[0].text, /rv/, 'it names the reviewer');
    assert.match(wakes[0].text, /1 step due, not taken \(waits on belay\): review R?B/, 'a step due with no wait row is belay\'s to take: it is said');
  });

  test(`${made ? 'a made review' : 'a plan review step'} before any wait row was written: the idle close names the review and records it as left open`, async () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false, planned: () => true });
    const snap = { ...snapOf(made), steps: [] };
    const quiet = [reviewer(c.t - 2 * SILENT)]; // the real close is reached only with no worker mid-turn: the reviewer has gone silent
    const wake = await w.atClose(snap, quiet);
    assert.ok(wake && new RegExp(made ? '\\bRB\\b' : 'step due, not taken \\(waits on belay\\): review B').test(wake.text), JSON.stringify(wake && wake.text));
    assert.equal(await w.atClose(snap, quiet), null, 'told once, then the close goes ahead');
    assert.ok(w.record().closed_open.some((id) => id === (made ? 'RB' : 'B')), JSON.stringify(w.record().closed_open));
  });

  test(`${made ? 'a made review' : 'a plan review step'} with its wait row written: no step is due and untaken, and the close does not name the review`, async () => {
    const c = clock(), w = createStallWatcher({ core: {}, runId: RUN, now: c.now, reminders: false, planned: () => true });
    const wake = await w.atClose(snapOf(made), [reviewer(c.t - 1000)]);
    assert.ok(!wake || !/waits on belay|nobody assigned|\bRB\b/.test(wake.text), JSON.stringify(wake && wake.text));
    assert.ok(!(w.record().closed_open || []).includes(made ? 'RB' : 'B'), JSON.stringify(w.record().closed_open));
  });
}
}
