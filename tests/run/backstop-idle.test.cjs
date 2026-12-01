'use strict';
require('../helpers/tmp.cjs');
// backstop-idle.test.cjs — the stall backstop (stall-quiet.cjs, stall-moving.cjs, stall-wake.cjs timed): what is rightly idle wakes nobody, what only looks like
// movement wakes once after the threshold, and the wake stays within its cap with ids whole. Through the injected clock and an injected pid check: no sleep, no
// process, no timer. Rows are the shapes belay writes (as stall-wake-threshold.test.cjs).

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const SM = require('../../src/run/stall-moving.cjs');

const RUN = 'r1';
const THRESHOLD = 120000;
const LIVE = 4242; // the pid the injected check reports alive; any other is gone
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const rel = (at, passed = true) => ({ trigger: 'release', evaluated_at: at, executable: true, passed, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, ...over });
const done = (id, over = {}) => T(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, integration: { state: 'merged', id: `i-${id}`, passed: true }, ...over });
const review = (id, over = {}) => T(`R${id}`, { state: 'done', acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4), ...over });
const lease = (holder) => ({ id: `l-${holder}`, holder, holder_role: 'worker', expired: false });
const worker = (id, over = {}) => ({ id, run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: LIVE, pid_alive: true, ...over });
const streaming = (c, id, over = {}) => worker(id, { mid_turn: 1, last_event_at: c.t, ...over });
const base = (tasks, over = {}) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } }, ...over });
const clock = (t0 = 1000000) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; } }; return c; };
const mk = (c, opts = {}) => createStallWatcher({ core: {}, runId: RUN, now: c.now, pidAlive: (p) => p === LIVE, ...opts });
// Polls at the start and then every `step` ms for `total` ms; `snapAt(c)` and `workersAt(c)` give each poll its rows. -> every wake
function drive(c, w, snapAt, workersAt, { total = 20 * THRESHOLD, step = 10000 } = {}) {
  const out = [], seen = new Map(), t0 = c.t;
  while (c.t - t0 <= total) { out.push(...w.poll(seen, typeof snapAt === 'function' ? snapAt(c) : snapAt, typeof workersAt === 'function' ? workersAt(c) : workersAt)); c.tick(step); }
  // The watcher runs with reminders on, so a rightly idle case must stay silent at every reminder time too; the reminders of a stall that did wake are
  // pinned in stall-remind.test.cjs, and the cases here count the time wakes only.
  return out.filter((w, i) => i === 0 || !/^belay: reminder/.test(w.text)); // a stall's first wake is a reminder when its rows are older than the threshold: it still counts
}
const quiet = (snap, workers = [worker('bx')], opts = {}) => { const c = clock(); return drive(c, mk(c, opts), snap, workers); };

// ---- rightly idle: a run that is done, or whose rows the plan or a person answers, wakes nobody ----

test('no tasks, and every task done and merged: nothing is owed', () => {
  assert.deepStrictEqual(quiet(base([])), []);
  assert.deepStrictEqual(quiet(base([done('X'), review('X'), done('B'), review('B')])), []);
});

test('a refuted review stays released for good: answered by a fix that held, it is not owed; nor is a superseded one', () => {
  const refuted = (id, over = {}) => review(id, { state: 'released', results: rel(40, false), ...over });
  const X = done('X', { review: { state: 'holds', review_id: 'RX2' } });
  const F = T('F', { state: 'done', repairs: 'X', depends_on: ['X'], handoff: { by: 'bx', at: 50 }, results: rel(60) });
  const finished = base([X, refuted('X', { seq: 6 }), F, review('X', { id: 'RX2', seq: 9 })]);
  assert.deepStrictEqual(quiet(finished), [], 'a fix of the work exists and the work was re-reviewed');
  const superseded = base([X, refuted('X', { seq: 6 }), review('X', { id: 'RX2', seq: 9 })]);
  assert.deepStrictEqual(quiet(superseded), [], 'a later review of the same work supersedes it');
  const open = base([done('X', { review: { state: 'refuted', review_id: 'RX' } }), refuted('X', { seq: 6 })]);
  const out = quiet(open);
  assert.strictEqual(out.length, 1, 'the opposite: a refutation nobody answered is owed');
  assert.ok(out[0].text.includes('RX'));
});

test('done work with no plan (handed back to the orchestrator, policy null) is nothing the run owes', () => {
  assert.deepStrictEqual(quiet(base([T('N', { state: 'done', handoff: { by: 'bx', at: 1 }, results: rel(2) })])), []);
});

test('work only waiting on a reviewer that is really mid-turn: no wake while its stream is fresh, a wake once it is not', () => {
  const X = done('X', { review: { state: 'unreviewed', review_id: 'RX' }, integration: { state: 'not_merged', into: null } });
  const RX = T('RX', { state: 'assigned', acceptance: { verdict: true }, depends_on: ['X'], lease: lease('rv') });
  const snap = base([X, RX]);
  const c = clock();
  assert.deepStrictEqual(drive(c, mk(c), snap, (cl) => [worker('b-X'), streaming(cl, 'rv')], { total: 60 * 60000 }), [], 'an hour of fresh events');
  const c2 = clock();
  const stale = drive(c2, mk(c2), snap, [worker('b-X'), worker('rv', { mid_turn: 1, last_event_at: c2.t })], { total: 30 * 60000 });
  assert.strictEqual(stale.length, 1, 'mid-turn on a stream that went quiet: past the silent threshold the run stalls');
  assert.match(stale[0].text, /cause unknown: RX \(assigned to rv, running\)/);
});

test('a long real step under its bound wakes nobody: a merge whose checks run five minutes, a spawn waiting for ready', () => {
  const merging = (c) => ({ id: 'i2', run_id: RUN, seq: 40, state: 'merging', stale: false, task_ids: ['B'], owner_pid: LIVE, written_at: c.t0 });
  const c = clock(); c.t0 = c.t;
  const snap = (cl) => base([done('B', { integration: { state: 'not_merged', into: null } }), review('B')], { integrations: [merging(c)], steps: [{ seq: 2, run_id: RUN, step: 'build', task_id: 'N', outcome: 'started', trigger_table: 'task', trigger_id: 'N', trigger_seq: 1, at: c.t0, claimant_pid: LIVE, retake_of: null }] });
  assert.deepStrictEqual(drive(c, mk(c), snap, [worker('bx')], { total: 9 * 60000 }), [], 'nine minutes, a ten-minute step and a thirty-minute merge');
});

test('a paused run is not a stall; the clock starts when it resumes', () => {
  const X = done('X', { integration: { state: 'not_merged', into: null } });
  const c = clock(), w = mk(c);
  assert.deepStrictEqual(drive(c, w, base([X, review('X')], { run: { paused_at: 5, paused_by: 'operator' } }), [worker('bx')]), [], 'paused for twenty thresholds');
  assert.deepStrictEqual(w.poll(new Map(), base([X, review('X')]), [worker('bx')]), [], 'resumed: the first sight starts the clock');
  c.tick(THRESHOLD);
  assert.strictEqual(w.poll(new Map(), base([X, review('X')]), [worker('bx')]).length, 1);
});

// ---- what only looked like movement ----

test('a worker mid-turn counts only on a live pid and a stream younger than the silent threshold (the run lever, else five minutes)', () => {
  const c = { now: 1000000 };
  const ctx = SM.ctxOf({}, c), lever = SM.ctxOf({ run: { silent_after_ms: 60000 } }, c);
  const mid = (over = {}) => worker('w', { mid_turn: 1, last_event_at: c.now - 1000, ...over });
  assert.strictEqual(SM.workerMoves(mid(), ctx), true);
  assert.strictEqual(SM.workerMoves(mid({ last_event_at: c.now - SM.SILENT_MS }), ctx), false, 'a quiet stream');
  assert.strictEqual(SM.workerMoves(mid({ last_event_at: c.now - 61000 }), lever), false, 'the run lever');
  assert.strictEqual(SM.workerMoves(mid({ pid_alive: false }), ctx), false, 'a dead pid');
  assert.strictEqual(SM.workerMoves(mid({ silent_since: c.now - 1 }), ctx), false, 'belay marked it silent');
  assert.strictEqual(SM.workerMoves(mid({ substrate: 'codex', last_event_at: c.now - 10 * 60000 }), ctx), true, 'Codex has no stream inside a command: still moving at ten minutes');
  assert.strictEqual(SM.workerMoves(mid({ substrate: 'codex', last_event_at: c.now - SM.CODEX_MS }), ctx), false, 'Codex past twenty minutes');
  assert.strictEqual(SM.workerMoves(mid({ substrate: 'codex', last_event_at: c.now - 100000 }), lever), true, 'a Codex worker is bound by twenty minutes, not a shorter silent_after_ms');
  const long = SM.ctxOf({ run: { silent_after_ms: 30 * 60000 } }, c);
  assert.strictEqual(SM.workerMoves(mid({ substrate: 'codex', last_event_at: c.now - 25 * 60000 }), long), true, 'a Codex worker is never bound shorter than a longer silent_after_ms');
  assert.strictEqual(SM.workerMoves(mid({ last_event_at: undefined, started_at: undefined, written_at: undefined }), ctx), false, 'no clock fact: not moving');
});

test('an evaluation that has not landed moves the run only inside its start grace or while a check is recorded as running', () => {
  const R = (c, over = {}) => T('N', { state: 'released', handoff: { by: 'bx', at: c.t }, ...over });
  const run = (activity) => { const c = clock(), at = c.t; return drive(c, mk(c, { activity }), () => base([R({ t: at })]), [worker('bx')], { total: 20 * 60000 }); };
  const idle = run(() => []);
  assert.strictEqual(idle.length, 1);
  assert.match(idle[0].text, /cause unknown: N \(released, no evaluation result\)/);
  assert.deepStrictEqual(run(() => [{ kind: 'evaluation_check', ms: 5000, task_ids: ['N'] }]), [], 'a check is running');
  assert.strictEqual(run(() => [{ kind: 'evaluation_check', ms: SM.CHECK_MS, task_ids: ['N'] }]).length, 1, 'a check older than any budget proves nothing');
  const c = clock(); // inside the grace: the first poll is the hand-back's own second
  assert.deepStrictEqual(createStallWatcher({ core: {}, runId: RUN, now: c.now }).poll(new Map(), base([R(c)]), [worker('bx')]), []);
});

test('a claim moves the run only while its claimant lives and it is young; a merge only while its owner lives; a due step moves nothing and is named', () => {
  const step = (c, over = {}) => ({ seq: 2, run_id: RUN, step: 'build', task_id: 'N', outcome: 'started', trigger_table: 'task', trigger_id: 'N', trigger_seq: 1, at: c.t, claimant_pid: LIVE, retake_of: null, ...over });
  const N = T('N', { policy: PLAN, policy_rev: 1 });
  const cases = {
    'a dead claimant': [(c) => base([N], { steps: [step(c, { claimant_pid: 99999 })] }), /cause unknown: step build N/],
    'no claimant at all': [(c) => base([N], { steps: [step(c, { claimant_pid: null })] }), /cause unknown: step build N/],
    'a claim past its ten minutes': [(c, t0) => base([N], { steps: [step({ t: t0 })] }), /cause unknown: step build N/],
    'a merge whose owner is gone': [(c) => base([done('B', { integration: { state: 'not_merged', into: null } }), review('B')], { integrations: [{ id: 'i2', run_id: RUN, seq: 40, state: 'merging', stale: false, task_ids: ['B'], owner_pid: 99999, written_at: c.t }] }), /cause unknown: merge i2/],
  };
  for (const [name, [snapOf, re]] of Object.entries(cases)) {
    const c = clock(), t0 = c.t, w = mk(c);
    const out = drive(c, w, (cl) => snapOf(cl, t0), [worker('bx')], { total: 30 * 60000 });
    assert.ok(out.length >= 1 && re.test(out[0].text), `${name}: ${JSON.stringify(out.map((o) => o.text))}`);
    assert.strictEqual(out.length, 1, `${name}: once`);
  }
  const c = clock(), t0 = c.t; // a merge past its thirty minutes with a live owner
  const old = drive(c, mk(c), () => base([done('B', { integration: { state: 'not_merged', into: null } }), review('B')], { integrations: [{ id: 'i2', run_id: RUN, seq: 40, state: 'merging', stale: false, task_ids: ['B'], owner_pid: LIVE, written_at: t0 }] }), [worker('bx')], { total: 45 * 60000 });
  assert.strictEqual(old.length, 1);
  assert.match(old[0].text, /cause unknown: merge i2/);
});

// ---- the wake itself ----

const UID = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
test('the wake is once per unchanged state, restart-stable, within the cap, and names fewer ids whole instead of cutting one', () => {
  const tasks = [1, 2, 3, 4, 5, 6].map((n) => T(UID(n), { state: 'assigned', lease: lease('bx') }));
  const snap = base(tasks);
  const wakes = [];
  for (const w of [mk(clock()), mk(clock())]) { // two watchers: a restart
    const c = clock(), w2 = mk(c);
    wakes.push(drive(c, w2, snap, [worker('bx')], { total: 10 * THRESHOLD }));
  }
  assert.deepStrictEqual(wakes.map((o) => o.length), [1, 1], 'once each');
  assert.strictEqual(wakes[0][0].worker_id, wakes[1][0].worker_id, 'the same id after a restart');
  const text = wakes[0][0].text;
  assert.ok(Buffer.byteLength(text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(text)} bytes`);
  assert.match(text, /and \d+ more/);
  for (const m of text.matchAll(/\d{8}-aaaa/g)) assert.ok(text.includes(UID(Number(m[0].slice(0, 8)))), `id cut: ${m.index}`);
  assert.deepStrictEqual(wakes[0][0].task_ids.length, 6, 'the event still carries every id');
  const moved = base(tasks.map((t, i) => (i ? t : { ...t, seq: 101 })));
  const c = clock(), w = mk(c);
  const first = drive(c, w, snap, [worker('bx')], { total: 5 * THRESHOLD });
  const second = drive(c, w, moved, [worker('bx')], { total: 5 * THRESHOLD });
  assert.strictEqual(first.length + second.length, 2);
  assert.notStrictEqual(first[0].worker_id, second[0].worker_id, 'a row moved: another state, another id');
});

test('a step that is due and untaken is named once the threshold passes, and the header does not say no step is due', () => {
  const X = done('X', { review: null, integration: { state: 'not_merged', into: null } });
  const out = quiet(base([X]));
  assert.strictEqual(out.length, 1);
  assert.match(out[0].text, /step due, not taken \(waits on belay\): review X/);
  assert.doesNotMatch(out[0].text, /no step due/);
});

// ---- review findings ----

test('a refutation that landed after the fix is not answered by it; one the fix preceded is', () => {
  const refuted = (id, over = {}) => review(id, { state: 'released', results: rel(40, false), ...over });
  const X = done('X', { policy: null, review: { state: 'refuted', review_id: 'RX2' } });
  const F = T('F', { state: 'done', repairs: 'X', depends_on: ['X'], seq: 50, results: rel(60) });
  const out = quiet(base([X, refuted('X', { id: 'RX', seq: 6 }), F, refuted('X', { id: 'RX2', seq: 70 })]));
  assert.strictEqual(out.length, 1);
  assert.ok(out[0].text.includes('RX2'), out[0].text);
});

test('a worker mid-turn on a quiet stream is not called "no worker mid-turn"', () => {
  const RX = T('RX', { state: 'assigned', depends_on: ['X'], acceptance: { verdict: true }, lease: lease('rv') });
  const out = quiet(base([done('X'), RX]), [worker('rv', { mid_turn: 1, last_event_at: 0 })]);
  assert.strictEqual(out.length, 1);
  assert.doesNotMatch(out[0].text, /no worker mid-turn/);
  assert.match(out[0].text, /no worker with a fresh stream/);
});

test('a check of another run moves nothing here; a check of this run does', () => {
  const R = (c) => T('N', { state: 'released', handoff: { by: 'bx', at: c.t } });
  const run = (items) => { const c = clock(), at = c.t; return drive(c, mk(c, { activity: () => items }), () => base([R({ t: at })]), [worker('bx')], { total: 10 * 60000 }); };
  assert.strictEqual(run([{ kind: 'evaluation_check', ms: 1000, task_ids: ['other-run-task'] }]).length, 1);
  assert.deepStrictEqual(run([{ kind: 'evaluation_check', ms: 1000, task_ids: ['N'] }]), []);
});

test('a tree wait with uuid ids keeps its task and its cause inside the cap; dropped parts are counted', () => {
  const U = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
  const wait = `E_NOT_NOW: the tree of ${U(1)} is held (tree_leased: worker rv-1; it clears when x); task ${U(2)} is written and is handed over once it clears; the claim is reopened and the step retaken`;
  const step = { seq: 1, run_id: RUN, step: 'fix_checks', task_id: U(3), outcome: 'skipped', error: wait, trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, policy_rev: 1, at: 90, finished_at: 100 };
  const W = done(U(3), { review: { state: 'holds', review_id: `R${U(3)}` }, integration: { state: 'merged', id: 'i1', passed: false } });
  const I1 = { id: 'i1', run_id: RUN, seq: 30, state: 'evaluated', passed: false, acted_by: 'policy', into_branch: 'belay/integrate/r1', head_sha: 'h1', base_sha: 'h0', task_ids: [U(3)], checks: [{ argv: ['npm', 'test'], task_ids: [U(3)], passed: false, exit_code: 1 }] };
  const out = quiet(base([W, review(U(3)), T(U(2), { repairs: U(3), depends_on: [U(3)], acted_by: 'policy', policy_made: true, made_for: { table: 'integration', id: 'i1' }, trigger: { table: 'integration', id: 'i1', seq: 30 } })], { integrations: [I1], steps: [step], roundSteps: [step], rounds: { caps: { max: 1, hard: null } } }), [worker('bx'), worker('rv-1')]);
  assert.strictEqual(out.length, 1);
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(out[0].text)}`);
  assert.ok(out[0].text.includes(U(3)) && /tree_leased by rv-1/.test(out[0].text), String(out[0].text));
});

test('a finished two-round run: the first re-review (of the first fix) is answered by the second fix', () => {
  const refuted = (id, deps, seq) => review('x', { id, depends_on: deps, state: 'released', results: rel(40, false), seq });
  const X = done('X', { policy: null, review: { state: 'holds', review_id: 'RF2' } });
  const F1 = T('F1', { state: 'done', repairs: 'X', depends_on: ['X'], seq: 20, results: rel(25) });
  const F2 = T('F2', { state: 'done', repairs: 'X', depends_on: ['X'], seq: 50, results: rel(55) });
  const tasks = [X, refuted('RX', ['X'], 6), F1, refuted('RF1', ['F1'], 30), F2, review('x', { id: 'RF2', depends_on: ['F2'], seq: 60 })];
  assert.deepStrictEqual(quiet(base(tasks)), []);
});

test('a long holder id and uuid tasks: the wake still names a whole task within the cap', () => {
  const U = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
  const holder = 'h'.repeat(60);
  const tasks = [1, 2, 3].map((n) => T(U(n), { state: 'assigned', lease: lease(holder) }));
  const out = quiet(base(tasks), [worker(holder, { mid_turn: 1, last_event_at: 0 })]);
  assert.strictEqual(out.length, 1);
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX);
  assert.ok(out[0].text.includes(U(1)), out[0].text);
});

test('a tree wait with a 60-character holder, skipped or retaken, still wakes with its task id', () => {
  const U = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
  const holder = 'h'.repeat(60);
  const wait = `E_NOT_NOW: the tree of ${U(1)} is held (tree_leased: worker ${holder}; it clears when x); task ${U(2)} is written and is handed over once it clears; the claim is reopened and the step retaken`;
  const I1 = { id: 'i1', run_id: RUN, seq: 30, state: 'evaluated', passed: false, acted_by: 'policy', into_branch: 'belay/integrate/r1', head_sha: 'h1', base_sha: 'h0', task_ids: [U(3)], checks: [{ argv: ['npm', 'test'], task_ids: [U(3)], passed: false, exit_code: 1 }] };
  const rows = { skipped: { outcome: 'skipped', error: wait }, retaken: { outcome: 'started', error: null, retake_of: wait, claimant_pid: LIVE, at: Date.now(), finished_at: null } }; // a fresh claim by the rounds' own clock
  for (const [name, over] of Object.entries(rows)) {
    const step = { seq: 1, run_id: RUN, step: 'fix_checks', task_id: U(3), trigger_table: 'integration', trigger_id: 'i1', trigger_seq: 30, policy_rev: 1, at: 90, finished_at: 100, ...over };
    const tasks = [done(U(3), { integration: { state: 'merged', id: 'i1', passed: false } }), review(U(3)), T(U(2), { repairs: U(3), depends_on: [U(3)], acted_by: 'policy', policy_made: true, made_for: { table: 'integration', id: 'i1' }, trigger: { table: 'integration', id: 'i1', seq: 30 } })];
    const out = quiet(base(tasks, { integrations: [I1], steps: [step], roundSteps: [step], rounds: { caps: { max: 1, hard: null } } }), [worker(holder, { mid_turn: 1, last_event_at: 0 })]);
    assert.strictEqual(out.length, 1, name);
    assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX, name);
    assert.ok(out[0].text.includes(U(3)) && out[0].task_ids.includes(U(3)), `${name}: ${out[0].text}`);
    assert.doesNotMatch(out[0].text, /halted|E2/, `${name}: the held-step fallback, no halt`);
  }
});
