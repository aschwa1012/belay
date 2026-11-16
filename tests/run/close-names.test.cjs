'use strict';
require('../helpers/tmp.cjs');
// close-names.test.cjs — the headless idle close names everything the stall backstop would name (stall-wake.cjs atClose, stall-text.cjs): halted work, a task
// released on stale results, not only open tasks and done-unmerged work. A rightly finished run closes with no wake, and an unchanged state is named once.
// Rows are the shapes belay writes (as backstop-idle.test.cjs); no clock to speak of: the close reads the rows and the worker list.

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const PW = require('../../src/run/policy-wakes.cjs');

const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const NOREVIEW = { fix: 'builder', re_review: 'refuter', integrate: 'on_hold' }; // no reviewer: a done work of it is halted by E1
const rel = (at, passed = true) => ({ trigger: 'release', evaluated_at: at, executable: true, passed, checks: [] });
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, written_by: 'orchestrator', acted_by: null, ...over });
const done = (id, over = {}) => T(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: { by: `b-${id}`, at: 1 }, results: rel(2), review: { state: 'holds', review_id: `R${id}` }, integration: { state: 'merged', id: `i-${id}`, passed: true }, ...over });
const review = (id, over = {}) => T(`R${id}`, { state: 'done', acceptance: { verdict: true }, depends_on: [id], handoff: { by: 'rv', at: 3 }, results: rel(4), ...over });
const worker = (id) => ({ id, run_id: RUN, state: 'running', turns: 1, mid_turn: 0, pid: process.pid, pid_alive: true });
const base = (tasks, over = {}) => ({ runId: RUN, tasks, integrations: [], steps: [], failures: [], rounds: { caps: { max: 2, hard: null } }, ...over });
const mk = () => createStallWatcher({ core: {}, runId: RUN, planned: () => true, now: () => 1000000, pidAlive: () => false });
const WORKERS = [worker('bx')];

test('work that is only halted: named at the close, once, then the close goes ahead with it recorded', async () => {
  const H = T('H', { state: 'done', policy: NOREVIEW, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: rel(2) });
  const snap = base([H]), w = mk();
  const ev = await w.atClose(snap, WORKERS);
  assert.ok(ev, 'a wake instead of a silent close');
  assert.strictEqual(ev.worker_id, `stall-close:${RUN}`);
  assert.deepStrictEqual(ev.task_ids, ['H']);
  assert.match(ev.text, /halted, unanswered \(waits on you\): H \(E1, done\)/);
  assert.match(ev.text, /The run closes when you next end a turn\.$/);
  assert.ok(Buffer.byteLength(ev.text) <= PW.WAKE_TEXT_MAX);
  assert.strictEqual(await w.atClose(snap, WORKERS), null, 'unchanged state: the close goes ahead');
  assert.deepStrictEqual(w.record().closed_open, ['H']);
});

test('a released task left on stale results (its acceptance was amended) is named at the close', async () => {
  const S = T('S', { state: 'released', policy: PLAN, policy_rev: 1, handoff: { by: 'bx', at: 10 }, results: { ...rel(20), stale: 'acceptance amended' } });
  const ev = await mk().atClose(base([S]), WORKERS);
  assert.ok(ev, 'named');
  assert.ok(ev.task_ids.includes('S') && ev.text.includes('S'), ev && ev.text);
});

test('a finished run closes with no wake: done and merged, an answered refutation, work with no plan, no task', async () => {
  const X = done('X', { review: { state: 'holds', review_id: 'RX2' } });
  const refuted = review('X', { state: 'released', results: rel(40, false), seq: 6 });
  const F = T('F', { state: 'done', repairs: 'X', depends_on: ['X'], handoff: { by: 'bx', at: 50 }, results: rel(60) });
  const cases = {
    merged: base([done('X'), review('X')]),
    answered: base([X, refuted, F, review('X', { id: 'RX2', seq: 9 })]),
    'no plan': base([T('N', { state: 'done', handoff: { by: 'bx', at: 1 }, results: rel(2) })]),
    'no tasks': base([]),
  };
  for (const [name, snap] of Object.entries(cases)) {
    const w = mk();
    assert.strictEqual(await w.atClose(snap, WORKERS), null, name);
    assert.strictEqual(w.record().closed_open, null, name);
  }
});

test('a moved state is named again, the close names open tasks beside the halted one, and long ids stay whole within the cap', async () => {
  const UID = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
  const halted = [1, 2, 3, 4, 5, 6].map((n) => T(UID(n), { state: 'done', policy: NOREVIEW, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: rel(2) }));
  const w = mk(), snap = base(halted);
  const ev = await w.atClose(snap, WORKERS);
  assert.ok(Buffer.byteLength(ev.text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(ev.text)} bytes`);
  for (const m of ev.text.matchAll(/\d{8}-aaaa/g)) assert.ok(ev.text.includes(UID(Number(m[0].slice(0, 8)))), 'an id cut');
  assert.strictEqual(ev.task_ids.length, 6, 'the event keeps every id');
  assert.strictEqual(await w.atClose(snap, WORKERS), null);
  const moved = base(halted.map((t, i) => (i ? t : { ...t, seq: 101 })).concat(T('O', { policy: PLAN, policy_rev: 1 })));
  const again = await w.atClose(moved, WORKERS);
  assert.ok(again && again.task_ids.includes('O'), 'a row moved: named again, the open task too');
});

test('a mixed close with uuid ids names a task of every kind, not only the halted one', async () => {
  const UID = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
  const H = T(UID(1), { state: 'done', policy: NOREVIEW, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: rel(2) });
  const O = T(UID(2), { policy: PLAN, policy_rev: 1 });
  const S = T(UID(3), { state: 'released', policy: PLAN, policy_rev: 1, handoff: { by: 'bx', at: 10 }, results: { ...rel(20), stale: 'acceptance amended' } });
  const ev = await mk().atClose(base([H, O, S]), WORKERS);
  assert.ok(Buffer.byteLength(ev.text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(ev.text)} bytes`);
  for (const id of [UID(1), UID(2), UID(3)]) assert.ok(ev.text.includes(id), `${id} named: ${ev.text}`);
  assert.deepStrictEqual([...ev.task_ids].sort(), [UID(1), UID(2), UID(3)]);
});

test('a crowded close that cannot name one id per kind still names whole ids, never counts only', async () => {
  for (const len of [36, 60]) {
    const UID = (n) => `${String(n).padStart(len - 15, '0')}-aaaa-4bbb-8c`.padEnd(len, 'x');
    const rows = [];
    for (let n = 0; n < 3; n++) {
      rows.push(T(UID(10 + n), { state: 'done', policy: NOREVIEW, policy_rev: 1, handoff: { by: 'bx', at: 1 }, results: rel(2) }));
      rows.push(T(UID(20 + n), { policy: PLAN, policy_rev: 1 }));
      rows.push(T(UID(30 + n), { state: 'released', policy: PLAN, policy_rev: 1, handoff: { by: 'bx', at: 10 }, results: { ...rel(20), stale: 'acceptance amended' } }));
    }
    const ev = await mk().atClose(base(rows), WORKERS);
    assert.ok(Buffer.byteLength(ev.text) <= PW.WAKE_TEXT_MAX, `${len}: ${Buffer.byteLength(ev.text)} bytes`);
    const named = rows.filter((t) => ev.text.includes(t.id));
    assert.ok(named.length >= 2, `${len}: ${named.length} ids named in: ${ev.text}`);
    const cut = [...ev.text.matchAll(/\b\d{2,}[0-9a-z-]*aaaa-4bbb-8cx*/g)].map((m) => m[0]);
    assert.ok(cut.every((c) => rows.some((t) => t.id === c)), `${len}: an id cut: ${ev.text}`);
    assert.strictEqual(ev.task_ids.length, 9);
  }
});
