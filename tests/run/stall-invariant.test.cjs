'use strict';
require('../helpers/tmp.cjs');
// stall-invariant.test.cjs — silence is impossible: a property test over generated run states, driving the real stall watcher (createStallWatcher) with an injected clock
// and an injected pid check (no sleep, no process, no Math.random: the generator is seeded, the seeds are fixed in this file).
//
// THE ORACLE. A state is built from CLUSTERS, each a small set of rows made for one case, and each cluster carries its own label, decided here from what the case IS
// (the audit's reasoning), never by calling the readings under test (stall-quiet, stall-moving, explain):
//   owed    the cluster leaves something for the orchestrator once nothing moves: an open task, a task assigned to a holder that is not streaming, a released task nobody
//           carries (with or without a result), done work its plan has not reviewed or merged, a refutation nobody answered, a halt nobody answered, a claim or a merge
//           whose owner is gone. NOT owed: done and merged and reviewed, done with no plan, a refutation a later fix and review answered, a halt the orchestrator answered
//           on work that is otherwise finished.
//   moving  a fact with a live owner and an age bound, the bounds written here from the brief of the check (not imported): a worker mid-turn on a live pid whose last
//           stream event is under 5 min old; a hand-back with no evaluation result under 60 s old; a first-take claim whose claimant lives and is under 10 min old (30 min
//           for a step that runs the run's checks: integrate, checks, merge); a merge whose owner lives and is under 30 min old. A due step, a held step and an assigned
//           task moves nothing.
// A state is DONE when no cluster is owed, MOVING when any cluster moves or a worker of the run is mid-turn and fresh, PAUSED when the run row is paused. The bystander
// `Z` (done, no plan, merged) is in every state: a row outside every cause. Facts that move (fresh streams, young claims) are re-stamped at every poll, as the live
// owners re-write them; every other row is written once, `delta` before the first poll, which is the newest row write of the state.
// Reminder schedule (oracle's own table): wakes at 2, 4, 8 and 16 min of quiet counted from the newest row write, then every 30 min; the first wake is the threshold
// (2 min) after the watcher first saw the quiet.
//
// A silence found (an invariant a generated state breaks) is not fixed or weakened here: it is cut to its smallest state and kept below as a skipped test whose name
// says what breaks (see SILENCES at the end).

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const { wakeId } = require('../../src/run/wake-pipe.cjs');

const RUN = 'r1', LIVE = 4242, STEP = 10000, MIN = 60000;
const THRESHOLD = 120000;
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const NOFIX = { build: { worker: 'b1' }, review: { worker: 'rv' }, integrate: 'on_hold' }; // no fix step: a failure is the orchestrator's (E5, E6)
const BUILD = { build: { worker: 'b1' } };
const BOUND = { worker: 5 * MIN, eval: MIN, build: 10 * MIN, check: 30 * MIN, merge: 30 * MIN }; // the oracle's own age bounds
const SPAN = (k) => (k <= 3 ? [240000, 480000, 960000][k - 1] : 960000 + (k - 3) * 30 * MIN); // the quiet span of reminder k >= 1

// ---- the seeded generator (mulberry32) ----
function prng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// ---- row shapes belay writes ----
const rel = (at, passed = true, checks = []) => ({ trigger: 'release', evaluated_at: at, executable: true, passed, checks });
// a review's evaluation carries its verdict as a check, as the reviewer's hand-back does
const verdict = (v, findings = []) => ({ kind: 'verdict', executable: true, passed: v === 'holds', detail: { verdict: v, summary: 's', findings } });
const lease = (holder) => ({ id: `l-${holder}`, holder, holder_role: 'worker', expired: false });
const wk = (id, over = {}) => ({ id, run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: LIVE, pid_alive: true, ...over });
const HELD = 'E_NOT_NOW: waiting for builder bX, busy with task Y, waiting since 5; the claim is reopened and the step retaken once it is free';

// A state's building context: k.id(label) a fresh id (a uuid-shaped one in the long style, so a cut shows), k.t0 the first poll, k.w the rows' write time.
function ctxOf(style, t0, delta) {
  let n = 0;
  const id = (label) => { n += 1; return style === 'uuid' ? `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}` : `${label}${n}`; };
  const holder = (label) => (style === 'uuid' ? `${label}-${'h'.repeat(40)}${(n += 1)}` : `${label}${(n += 1)}`);
  return { id, holder, t0, w: t0 - delta, known: new Set() };
}
const T = (k, id, over = {}) => { k.known.add(id); return { id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: k.w, written_by: 'orchestrator', acted_by: null, ...over }; };
const planned = (plan, rev = 1) => ({ policy: plan, policy_rev: rev });
const merged = (id, passed = true) => ({ state: 'merged', id: `i-${id}`, passed });
const NOT = { state: 'not_merged', into: null };
// planned work: done, reviewed (holds), merged green, unless overridden
const work = (k, X, over = {}) => T(k, X, { state: 'done', ...planned(PLAN), handoff: { by: `b-${X}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${X}` }, integration: merged(X), ...over });
const review = (k, X, over = {}) => T(k, `R${X}`, { state: 'done', acceptance: { verdict: true }, depends_on: [X], handoff: { by: 'rv', at: 3 }, results: rel(4, true, [verdict('holds')]), ...over });
const stamp = (k, cur, age, moves) => (moves ? cur - age : k.t0 - age);
const cl = (o) => ({ tasks: [], steps: [], ints: [], revs: [], workers: [], owed: false, moving: false, ids: [], ...o });

// ---- the cluster catalogue: [name, (k, cur) -> cluster]. `cur` is the clock the moving facts are stamped from (the poll's, or the frozen one). ----
const V = [];
const add = (name, fn) => V.push([name, fn]);

for (const p of ['none', 'build', 'full']) add(`open task, plan ${p}`, (k) => { const X = k.id('open'); return cl({ tasks: [T(k, X, { ...planned({ none: null, build: BUILD, full: PLAN }[p], p === 'none' ? null : 1) })], owed: true, ids: [X] }); });
add('open task behind a done dependency, plan none', (k) => { const D = k.id('dep'), X = k.id('open'); return cl({ tasks: [work(k, D, { policy: null, policy_rev: null, review: null, integration: null }), T(k, X, { depends_on: [D] })], owed: true, ids: [X] }); });
const HOLDERS = { idle: {}, dead: { state: 'dead', pid_alive: false }, stopped: { state: 'stopped', pid_alive: false }, parked: { state: 'parked', pid_alive: false, paused_at: 5, paused_by: 'operator' }, absent: null, 'mid-turn, stale stream': { mid_turn: 1, stale: true }, 'mid-turn, fresh stream': { mid_turn: 1, fresh: 1000 }, 'mid-turn, stream at the bound': { mid_turn: 1, fresh: BOUND.worker - 1000 }, 'mid-turn row, pid gone, stream fresh': { mid_turn: 1, fresh: 1000, pid_alive: false, nomove: true }, 'mid-turn row, stopped, stream fresh': { mid_turn: 1, fresh: 1000, state: 'stopped', nomove: true } };
const holderRow = (k, cur, h, over) => (over === null ? [] : [wk(h, { ...over, ...(over.stale ? { last_event_at: k.t0 - BOUND.worker - 100000 } : {}), ...(over.fresh ? { last_event_at: cur - over.fresh } : {}), stale: undefined, fresh: undefined, nomove: undefined })]);
for (const [hn, over] of Object.entries(HOLDERS)) for (const p of [null, PLAN]) add(`assigned to a holder (${hn}), ${p ? 'planned' : 'no plan'}`, (k, cur) => { const X = k.id('asg'), h = k.holder('w'); return cl({ tasks: [T(k, X, { state: 'assigned', lease: lease(h), ...(p ? planned(p) : {}) })], workers: holderRow(k, cur, h, over), owed: true, moving: !!(over && over.fresh && !over.nomove) && { age: over.fresh, bound: BOUND.worker }, ids: [X] }); });
for (const [rn, over] of [['none', null], ['passed', rel(60)], ['failed', rel(60, false, [{ kind: 'command', passed: false, exit_code: 1, argv: ['npm', 'test'] }])]]) for (const age of [30000, 59000, 61000, 300000]) add(`released, ${rn === 'none' ? 'no evaluation result' : `evaluation ${rn}`}, handed back ${age / 1000}s ago`, (k, cur) => { const X = k.id('rel'), mv = !over && age < BOUND.eval, at = stamp(k, cur, age, mv); return cl({ tasks: [T(k, X, { state: 'released', handoff: { by: 'bx', at }, results: over && { ...over, evaluated_at: at + 1 } })], owed: true, moving: mv && { age, bound: BOUND.eval }, ids: [X] }); });
add('done, no plan', (k) => cl({ tasks: [T(k, k.id('d'), { state: 'done', handoff: { by: 'bx', at: 1 }, results: rel(2) })] }));
add('cancelled', (k) => cl({ tasks: [T(k, k.id('c'), { state: 'cancelled' })] }));
add('done and reviewed and merged', (k) => { const X = k.id('ok'); return cl({ tasks: [work(k, X), review(k, X)] }); });
add('done, plan with a review, none made: the review step is due', (k) => { const X = k.id('nr'); return cl({ tasks: [work(k, X, { review: null, integration: NOT })], owed: true, ids: [X] }); });
add('done, reviewed holds, not merged: the integrate step is due', (k) => { const X = k.id('nm'); return cl({ tasks: [work(k, X, { integration: NOT }), review(k, X)], owed: true, ids: [X] }); });
add('done, reviewed holds, merged red', (k) => { const X = k.id('red'); return cl({ tasks: [work(k, X, { integration: merged(X, false) }), review(k, X)], ints: [{ id: `i-${X}`, run_id: RUN, seq: 30, state: 'merged', passed: false, acted_by: 'policy', task_ids: [X], written_at: k.w }], owed: true, ids: [X] }); });
add('done, reviewed holds, not merged, plan has no integrate', (k) => { const X = k.id('ni'); return cl({ tasks: [work(k, X, { ...planned({ ...PLAN, integrate: undefined }), integration: NOT }), review(k, X)], owed: true, ids: [X] }); });
for (const [hn, over] of Object.entries({ open: undefined, ...HOLDERS })) add(`review pending: ${hn === 'open' ? 'review task open' : `review assigned to a reviewer (${hn})`}`, (k, cur) => { const X = k.id('wp'), h = k.holder('rv'); const R = `R${X}`; return cl({ tasks: [work(k, X, { review: { state: 'unreviewed', review_id: R }, integration: NOT }), T(k, R, hn === 'open' ? { acceptance: { verdict: true }, depends_on: [X] } : { state: 'assigned', acceptance: { verdict: true }, depends_on: [X], lease: lease(h) })], workers: hn === 'open' ? [] : holderRow(k, cur, h, over), owed: true, moving: !!(over && over.fresh && !over.nomove) && { age: over.fresh, bound: BOUND.worker }, ids: [R] }); });
const refuted = (k, X, over = {}) => review(k, X, { id: `R${X}`, state: 'released', results: rel(40, false, [verdict('refuted', [{ severity: 'blocking', title: 'wrong' }])]), seq: 6, ...over });
add('refuted, no fix, not answered', (k) => { const X = k.id('rf'); return cl({ tasks: [work(k, X, { review: { state: 'refuted', review_id: `R${X}` }, integration: NOT }), refuted(k, X)], owed: true, ids: [X] }); });
for (const mg of [true, false]) add(`refuted, answered by a fix and a holding re-review, ${mg ? 'merged' : 'not merged'}`, (k) => { const X = k.id('ra'), F = k.id('fx'), R2 = k.id('r2'); return cl({ tasks: [work(k, X, { review: { state: 'holds', review_id: R2 }, integration: mg ? merged(X) : NOT }), refuted(k, X), T(k, F, { state: 'done', repairs: X, depends_on: [X], handoff: { by: 'bx', at: 50 }, results: rel(60) }), T(k, R2, { state: 'done', acceptance: { verdict: true }, depends_on: [F], seq: 9, handoff: { by: 'rv', at: 61 }, results: rel(62, true, [verdict('holds')]) })], owed: !mg, ids: mg ? [] : [X] }); });
add('refuted, a fix that is not yet re-reviewed', (k) => { const X = k.id('rb'), F = k.id('fx'); return cl({ tasks: [work(k, X, { review: { state: 'refuted', review_id: `R${X}` }, integration: NOT }), refuted(k, X), T(k, F, { state: 'done', repairs: X, depends_on: [X], handoff: { by: 'bx', at: 50 }, results: rel(60) })], owed: true, ids: [X, F] }); });
// steps: a first-take claim moves the run only while its claimant lives and it is young
for (const sn of ['build', 'integrate']) for (const [cn, pid] of [['live', LIVE], ['dead', 99999], ['absent', null]]) for (const age of [MIN, 15 * MIN, 31 * MIN]) add(`${sn} step started, claimant ${cn}, ${age / MIN} min old`, (k, cur) => { const X = k.id('st'), bound = sn === 'build' ? BOUND.build : BOUND.check, mv = pid === LIVE && age < bound; return cl({ tasks: [T(k, X, planned(PLAN))], steps: [{ seq: 2, run_id: RUN, step: sn, task_id: X, outcome: 'started', trigger_table: 'task', trigger_id: X, trigger_seq: 1, at: stamp(k, cur, age, mv), claimant_pid: pid, retake_of: null }], owed: true, moving: mv && { age, bound }, ids: [X] }); });
for (const [wn, text] of [['busy worker', HELD], ['tree', 'E_NOT_NOW: the tree of t1 is held (tree_leased: worker rv-1; it clears when x); task t2 is written and is handed over once it clears; the claim is reopened and the step retaken']]) for (const retaken of [false, true]) add(`step held on E_NOT_NOW (${wn}), ${retaken ? 'retaken every pass' : 'skipped'}`, (k, cur) => { const X = k.id('hw'); return cl({ tasks: [work(k, X, { integration: NOT }), review(k, X)], steps: [retaken ? { seq: 5, run_id: RUN, step: 'integrate', task_id: X, outcome: 'started', retake_of: text, claimant_pid: LIVE, at: cur, finished_at: null, trigger_table: 'task', trigger_id: X, trigger_seq: 1 } : { seq: 5, run_id: RUN, step: 'integrate', task_id: X, outcome: 'skipped', error: text, at: cur, finished_at: cur, trigger_table: 'task', trigger_id: X, trigger_seq: 1 }], owed: true, ids: [X] }); });
for (const [on, owner] of [['live', LIVE], ['dead', 99999]]) for (const age of [5 * MIN, 31 * MIN]) add(`merge in flight, owner ${on}, ${age / MIN} min old`, (k, cur) => { const X = k.id('mg'), mv = owner === LIVE && age < BOUND.merge; return cl({ tasks: [work(k, X, { integration: NOT }), review(k, X)], ints: [{ id: 'i2', run_id: RUN, seq: 40, state: 'merging', stale: false, task_ids: [X], owner_pid: owner, written_at: stamp(k, cur, age, mv) }], owed: true, moving: mv && { age, bound: BOUND.merge }, ids: [X] }); });
add('many open tasks with long holders (the wake cap)', (k) => { const ids = Array.from({ length: 12 }, () => k.id('many')), h = k.holder('w'); return cl({ tasks: ids.map((x, i) => T(k, x, i % 2 ? { state: 'assigned', lease: lease(h) } : {})), workers: [wk(h)], owed: true, ids }); });

// ---- halts: each HALTING kind, answered or not. `lifted` is the row the orchestrator writes; what the rest of the cluster owes is `after`. ----
const HALTS = {
  escalation: (k, X, ans, st) => ({ tasks: [work(k, X, { state: st, handoff: { by: 'b', at: 1, result: { escalate: { kind: 'scope', reason: 'I changed b.txt' } } }, ...(st === 'released' ? { review: null, integration: null, results: rel(2) } : {}), ...(ans ? { amended: [{ by: 'orchestrator', at: 5 }] } : {}) }), ...(st === 'done' ? [review(k, X)] : [])], after: st === 'released' }),
  E1: (k, X, ans) => ({ tasks: [work(k, X, { ...planned(NOFIX, ans ? 2 : 1), policy: ans ? PLAN : { build: { worker: 'b1' }, integrate: 'on_hold' }, review: null, integration: NOT })], revs: [{ id: X, seq: 90, policy_rev: 1, evaluated_at: 2, written_at: 2 }], after: true }),
  E2: (k, X, ans) => ({ tasks: [work(k, X)], steps: [{ seq: 7, run_id: RUN, step: 'fix', task_id: X, outcome: 'exception', error: 'E_FIX_ROUNDS: no round left', trigger_table: 'task', trigger_id: X, trigger_seq: 1, policy_rev: 1, at: k.t0 - 2000000, finished_at: k.t0 - 2000000 }], answer: (t) => ({ ...t, policy_rev: 2 }), revs: [], after: false }),
  E3: (k, X, ans) => ({ tasks: [work(k, X, { ...planned(NOFIX), integration: ans ? merged(X) : NOT }), review(k, X)], ints: [{ id: 'ic', run_id: RUN, seq: 50, state: 'conflict', acted_by: 'policy', task_ids: [X], conflict: { task_id: X, files: ['a'] }, written_at: k.w }, ...(ans ? [{ id: 'ic2', run_id: RUN, seq: 60, state: 'merged', passed: true, acted_by: 'policy', task_ids: [X], written_at: k.w }] : [])], after: false, mergedAfter: true }),
  E5: (k, X, ans) => ({ tasks: [T(k, X, { state: 'released', ...planned(NOFIX, ans ? 2 : 1), handoff: { by: 'b', at: 10 }, results: rel(20, false, [{ kind: 'command', passed: false, exit_code: 1, argv: ['npm', 'test'] }]) })], revs: [{ id: X, seq: 90, policy_rev: 1, evaluated_at: 20, written_at: 20 }], after: true }),
  E6: (k, X, ans) => ({ tasks: [T(k, X, { state: 'released', ...planned(NOFIX, ans ? 2 : 1), handoff: { by: 'b', at: 10 }, results: rel(20, false, [{ kind: 'command', passed: false, exit_code: 1, argv: ['npm', 'test'], concurrent: [{ id: 'o' }] }]) })], revs: [{ id: X, seq: 90, policy_rev: 1, evaluated_at: 20, written_at: 20 }], after: true }),
  E7: (k, X, ans) => { const R = `R${X}`; return { tasks: [work(k, X, { ...planned(PLAN, ans ? 2 : 1), integration: NOT }), review(k, X, { results: rel(4, true, [verdict('holds', [{ severity: 'should_fix', title: 'naming' }])]) })], revs: [{ id: X, seq: 5, policy_rev: 1, written_at: 1 }, { id: R, seq: 20, evaluated_at: 4, policy_rev: null, written_at: 4 }], after: true }; },
  E8: (k, X, ans) => ({ tasks: [work(k, X)], steps: [{ seq: 7, run_id: RUN, step: 'review', task_id: X, outcome: 'exception', error: 'boom', trigger_table: 'task', trigger_id: X, trigger_seq: 1, policy_rev: 1, at: k.t0 - 2000000, finished_at: k.t0 - 2000000 }], answer: (t) => ({ ...t, policy_rev: 2 }), after: false }),
};
const HALT_ROW = (name, k, X, ans, st) => {
  const h = HALTS[name](k, X, ans, st);
  if (h.answer && ans) h.tasks = h.tasks.map((t) => (t.id === X ? h.answer(t) : t));
  return h;
};
for (const name of Object.keys(HALTS)) for (const ans of [false, true]) for (const st of name === 'escalation' ? ['done', 'released'] : ['-']) add(`halt ${name}${st === '-' ? '' : ` on a ${st} task`}, ${ans ? 'answered' : 'unanswered'}`, (k) => { const X = k.id('h'); const h = HALT_ROW(name, k, X, ans, st); return cl({ tasks: h.tasks, steps: h.steps || [], ints: h.ints || [], revs: h.revs || [], owed: !ans || h.after, ids: [X], halt: { name, X, ans } }); });


// ---- one state: its rows at a poll, its labels, and the drive ----
const DELTAS = [0, 5000, 55000, 100000]; // how long before the first poll the newest row was written
const spec = (picks, o = {}) => ({ picks, style: 'short', delta: 0, paused: false, t0: 1000000000, ...o });
const name = (s) => `${s.picks.map((i) => V[i][0]).join(' + ')} [${s.style}, delta ${s.delta}${s.paused ? ', paused' : ''}]`;
// `cur`: the clock moving facts are stamped from; `bumps`: the offsets (ms after the first poll) at which the bystander row is rewritten (a new seq and write time).
function snapshot(s, t, cur, bumps = []) {
  const k = ctxOf(s.style, s.t0, s.delta);
  const Z = k.id('Z'), parts = s.picks.map((i) => V[i][1](k, cur));
  const done = bumps.filter((b) => t >= s.t0 + b);
  const z = T(k, Z, { state: 'done', handoff: { by: 'bx', at: 1 }, results: rel(2), ...(done.length ? { seq: 100 + done.length, written_at: s.t0 + done[done.length - 1] } : {}) });
  const snap = { runId: RUN, tasks: parts.flatMap((p) => p.tasks).concat(z), integrations: parts.flatMap((p) => p.ints), steps: parts.flatMap((p) => p.steps), revisions: parts.flatMap((p) => p.revs), failures: [], rounds: { caps: { max: 2, hard: null } }, ...(s.paused ? { run: { paused_at: 5, paused_by: 'operator' } } : {}) };
  // the orchestrator's own row (rewritten every poll: its turn after a wake) and a worker of ANOTHER run mid-turn: neither is the run's movement
  const workers = parts.flatMap((p) => p.workers).concat(wk('orch', { mid_turn: 0, last_event_at: t, written_at: t }), wk('foreign', { run_id: 'other', mid_turn: 1, last_event_at: t }));
  return { snap, workers, parts, known: k.known };
}
const labels = (s) => { const { parts } = snapshot(s, s.t0, s.t0); const mv = parts.filter((p) => p.moving); return { owed: parts.some((p) => p.owed), moving: mv.length > 0, mv, ids: parts.filter((p) => p.owed).flatMap((p) => p.ids), paused: s.paused }; };
// Polls every STEP from the first poll for `total` ms. `freezeAt`: from that offset the moving facts stop being re-stamped. -> [{ at, wake }]
function play(s, { total, freezeAt = null, bumps = [] }) {
  const c = { t: s.t0 }, w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: (p) => p === LIVE }), seen = { absorbed: [], pending: new Map() }, out = [];
  let known = new Set();
  for (let off = 0; off <= total; off += STEP) {
    c.t = s.t0 + off;
    const x = snapshot(s, c.t, freezeAt == null ? c.t : Math.min(c.t, s.t0 + freezeAt), bumps);
    known = new Set([...known, ...x.known]);
    for (const wake of w.poll(seen, x.snap, x.workers)) out.push({ at: off, wake });
  }
  return { out, known };
}
const grid = (ms) => Math.ceil(ms / STEP) * STEP;
const TOTAL = 50 * MIN;
// (5) the cap, whole ids, only known ids; (1) a new id each time
function wellFormed(s, r, why) {
  const ids = new Set();
  for (const { wake } of r.out) {
    assert.ok(Buffer.byteLength(wake.text) <= PW.WAKE_TEXT_MAX, `${why}: ${Buffer.byteLength(wake.text)} bytes: ${wake.text}`);
    for (const m of wake.text.matchAll(/[0-9a-f]{8}-[0-9a-f-]*/g)) assert.ok(r.known.has(m[0]), `${why}: a cut or invented id ${m[0]}: ${wake.text}`);
    assert.ok(wake.task_ids.every((id) => r.known.has(id)), `${why}: task_ids ${JSON.stringify(wake.task_ids)}`);
    const id = wakeId(RUN, wake);
    assert.ok(!ids.has(id), `${why}: the id ${id} was delivered before`);
    ids.add(id);
  }
}
function checkBase(s) {
  const L = labels(s), r = play(s, { total: TOTAL }), why = name(s), at = r.out.map((o) => o.at);
  wellFormed(s, r, why);
  if (L.paused || L.moving || !L.owed) { assert.deepStrictEqual(at, [], `${why}: ${L.paused ? 'paused' : L.moving ? 'moving' : 'done'}, yet woken: ${r.out.map((o) => o.wake.text).join(' | ')}`); return L; }
  assert.ok(at.length && at[0] >= THRESHOLD && at[0] <= THRESHOLD + STEP, `${why}: owed and quiet, expected the wake within ${THRESHOLD}+${STEP} ms, got ${JSON.stringify(at)}`);
  const want = [at[0]]; // (2) one more at each reminder time, none between: the spans count from the newest row write, `delta` before the first poll
  for (let q = 1; SPAN(q) - s.delta <= TOTAL; q += 1) want.push(Math.max(grid(SPAN(q) - s.delta), want[0] + STEP));
  assert.deepStrictEqual(at, want, `${why}: the reminder times`);
  assert.ok(r.out[0].wake.task_ids.some((id) => L.ids.includes(id)) || !L.ids.length, `${why}: the wake names none of the owed ids ${L.ids}: ${r.out[0].wake.text}`);
  assert.ok(r.out.slice(1).every((o) => /^belay: reminder/.test(o.wake.text)), `${why}: a repeat that is not a reminder`);
  return L;
}
// (4) a row outside the cause rewritten twice: each rewrite restarts the wake (a new id, within the threshold plus a poll), neither silences it
function checkRewrite(s) {
  const L = labels(s), why = `${name(s)} rewritten`;
  if (L.paused || L.moving || !L.owed) return;
  const b1 = 60000, b2 = 290000, r = play(s, { total: b2 + 16 * MIN + STEP, bumps: [b1, b2] }), at = r.out.map((o) => o.at);
  wellFormed(s, r, why);
  assert.deepStrictEqual(at, [b1 + THRESHOLD, b2 + THRESHOLD, b2 + 240000, b2 + 480000, b2 + 960000].map(grid), `${why}: ${r.out.map((o) => o.wake.text).join(' | ')}`);
}
// (1) from moving to quiet: the clock of the threshold starts when the last movement ends
function checkEndOfMovement(s) {
  const L = labels(s);
  if (L.paused || L.mv.length !== 1 || !L.owed || s.picks.some((i) => /mid-turn, stream/.test(V[i][0]) && false)) return;
  const f = 10 * MIN, end = f - L.mv[0].moving.age + L.mv[0].moving.bound, why = `${name(s)} movement ends at ${end}`;
  const r = play(s, { total: end + THRESHOLD + 3 * STEP, freezeAt: f }), at = r.out.map((o) => o.at);
  wellFormed(s, r, why);
  assert.ok(at.length >= 1 && at[0] >= grid(end) + THRESHOLD && at[0] <= grid(end) + THRESHOLD + STEP, `${why}: expected the wake at ${grid(end) + THRESHOLD} (+${STEP}), got ${JSON.stringify(at)}`);
  assert.ok(r.out.slice(1).every((o) => /^belay: reminder/.test(o.wake.text)), `${why}: a repeat that is not a reminder`);
}

// ---- the sampled cross product: every cluster alone (both id styles alternate, every delta), then random mixtures from fixed seeds ----
const singles = V.map((_, i) => spec([i], { style: i % 2 ? 'uuid' : 'short', delta: DELTAS[i % 4], paused: i % 7 === 3 }));
const mixtures = [];
for (const seed of [11, 2027, 90210, 424242]) {
  const rnd = prng(seed), pick = (n) => Math.floor(rnd() * n);
  for (let n = 0; n < 150; n += 1) {
    const picks = [pick(V.length)];
    for (let j = pick(4); j > 0; j -= 1) { const p = pick(V.length); if (!picks.includes(p)) picks.push(p); }
    mixtures.push(spec(picks, { style: rnd() < 0.5 ? 'uuid' : 'short', delta: DELTAS[pick(4)], paused: rnd() < 0.08 }));
  }
}
const all = singles.concat(mixtures);
// every state is checked and every break reported together (the first would hide the rest)
const each = (states, fn) => { const bad = []; for (const x of states) { try { fn(x); } catch (e) { bad.push(String(e.message).split('\n')[0].slice(0, 700)); } } assert.deepStrictEqual(bad, []); };

test('the halt fixtures are what they say: each HALTING kind derives, halts when unanswered and does not when answered', () => {
  for (const kind of Object.keys(HALTS)) {
    assert.ok(kind === 'escalation' || PW.HALTING.has(kind), kind);
    for (const ans of [false, true]) for (const st of kind === 'escalation' ? ['done', 'released'] : ['-']) {
      const k = ctxOf('short', 1000000000, 0), X = 'H1', h = HALT_ROW(kind, k, X, ans, st);
      const snap = { runId: RUN, tasks: h.tasks, integrations: h.ints || [], steps: h.steps || [], revisions: h.revs || [], failures: [], rounds: { caps: { max: 2, hard: null } } };
      const ex = PW.derive(snap).filter((e) => e.exception === kind && e.task_id === X);
      const live = ex.filter((e) => !e.lifted);
      assert.strictEqual(live.length > 0, !ans, `${kind} ${ans ? 'answered' : 'unanswered'}${st === '-' ? '' : ` on ${st}`}: ${JSON.stringify(ex.map((e) => [e.exception, e.lifted]))}`);
      if (!ans) assert.ok(PW.haltedIds(ex, h.tasks).has(X), kind);
    }
  }
});

test(`silence is impossible: ${all.length} generated states (${singles.length} single clusters, ${mixtures.length} mixtures from 4 fixed seeds): the base schedule`, () => {
  const seen = { owed: 0, moving: 0, done: 0, paused: 0 };
  each(all, (s) => { const L = checkBase(s); seen[L.paused ? 'paused' : L.moving ? 'moving' : L.owed ? 'owed' : 'done'] += 1; });
  assert.ok(seen.owed > 40 && seen.moving > 10 && seen.done > 5 && seen.paused > 5, `the sample reaches every class: ${JSON.stringify(seen)}`);
});

test('a row outside the cause rewritten twice restarts the wake each time and silences nothing', () => {
  each(singles.concat(mixtures.slice(0, 120)), checkRewrite);
});

test('a run that was moving and goes quiet is woken the threshold after its last movement ended', () => {
  each(singles.concat(mixtures), checkEndOfMovement);
});

// ---- SILENCES: none found by seeds 11, 2027, 90210, 424242 (703 states). A state that breaks an invariant goes here as a skipped test named for what breaks, cut to its smallest state. ----
