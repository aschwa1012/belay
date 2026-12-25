'use strict';
require('../helpers/tmp.cjs');
// stall-landed.test.cjs: one unfinished task keeps the done wake back for the whole run, so the 120 s stall wake says what has landed since the last one. It comes
// when it came before, and no fact of the stall but ids of open work gives way for it. Plain rows and an injected clock; each task's `integration` is the core's own
// reading of the merge rows, which name the works already on the branch again.

const test = require('node:test');
const assert = require('node:assert');
const PW = require('../../src/run/policy-wakes.cjs');
const ST = require('../../src/run/stall-text.cjs');
const { withLanded } = require('../../src/run/stall-landed.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const { doneOf } = require('../../src/run/done-wake.cjs');
const { ofTask } = require('../../src/core/integration-state.cjs');

const RUN = 'r1';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const uuid = (n) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
const task = (id, over = {}) => ({ id, seq: 10, run_id: RUN, state: 'open', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, written_at: 1, acceptance: {}, results: null, handoff: null, review: null, integration: null, worktree: { branch: `belay/${id}` }, ...over });
const done = (id, over = {}) => task(id, { state: 'done', results: { trigger: 'release', executable: true, passed: true, evaluated_at: 2, checks: [] }, review: { state: 'holds', review_id: `R-${id}` }, ...over });
const halted = (id) => ({ tasks: [task(id)], steps: [{ seq: 4, run_id: RUN, step: 'build', task_id: id, outcome: 'exception', error: 'E_PRECONDITION: no tree', trigger_table: 'task', trigger_id: id, trigger_seq: 10, policy_rev: 1, at: 1, finished_at: 2 }] });

// The merges [at, [entries], over], oldest first. An entry is a task id, or { id, covers }. Each row carries the works already on the branch, as the core writes them.
function merge(tasks, merges) {
  const rows = []; let on = [];
  for (const [at, entries, over = {}] of merges) {
    const own = entries.map((e) => (e.id ? e : { id: e })).map((e) => ({ task_id: e.id, sha: e.id, by_this_call: true, already: false, empty: false, covers: e.covers || [e.id] }));
    const merged = [...(over.into_branch ? [] : on.map((m) => ({ ...m, by_this_call: false, already: true }))), ...own];
    rows.push({ id: `i${at}`, seq: at, run_id: RUN, into_branch: `belay/integrate/${RUN}`, state: 'evaluated', passed: true, head_sha: `head${at}`, written_at: at, outcome_at: at, task_ids: merged.map((m) => m.task_id), merged, checks: [], ...over });
    if (!over.into_branch) on = merged;
  }
  const newest = rows.slice().reverse();
  return { integrations: rows, tasks: tasks.map((t) => (t.state === 'done' ? { ...t, integration: ofTask(t, newest, tasks.filter((p) => p !== t && p.worktree.branch === t.worktree.branch)) } : t)) };
}

// The wakes of a run that has been quiet for the threshold, and just before it. `told`: when the last done wake went, null for none.
async function quiet({ tasks, steps = [], merges = [], told = null, events = async () => ({ events: told === null ? [] : [{ kind: 'run_done', written_at: told }] }) }) {
  const clock = { t: 1e7 }, core = { memory: { events } };
  const w = createStallWatcher({ core, runId: RUN, now: () => clock.t, reminders: false, pidAlive: () => true });
  const snap = { runId: RUN, steps, ...merge(tasks, merges), failures: [], rounds: { caps: { max: 2, hard: null } } };
  assert.strictEqual(doneOf(snap, PW.derive(snap)), null, 'no done wake');
  const poll = () => w.pollSettled(new Map(), snap, []);
  await poll(); clock.t += 119000;
  assert.deepStrictEqual(await poll(), []);
  clock.t += 1000;
  const out = await poll();
  assert.strictEqual(out.length, 1);
  assert.ok(Buffer.byteLength(out[0].text) <= PW.WAKE_TEXT_MAX, `${Buffer.byteLength(out[0].text)} bytes: ${out[0].text}`);
  return out[0].text;
}
const open = task('later', { policy: null, policy_rev: null });

test('a halted task of an earlier request: the wake names it, what lifts it, and then only the works the last done wake did not tell of', async () => {
  const old = halted('OLD');
  const text = await quiet({ ...old, tasks: [...old.tasks, done('told'), done('new-b'), done('new-a')], merges: [[100, ['told']], [300, ['new-b', 'new-a']]], told: 200 });
  assert.match(text, /halted, unanswered \(waits on you\): OLD \(E8\); lifted by .* Landed since the last done wake: new-a, new-b\.$/);
});

test('a work that landed through a fix or with another task on its branch is named once, and one that was told of only when a fix of it landed since', async () => {
  const fix = done('F', { repairs: 'A', worktree: { branch: 'belay/A' } }), more = done('more', { worktree: { branch: 'belay/A' } });
  assert.match(await quiet({ tasks: [open, done('A'), fix], merges: [[300, ['F']]], told: 200 }), /done wake: A\.$/, 'the fix was rebased and does not cover the work');
  assert.match(await quiet({ tasks: [open, done('A'), more], merges: [[300, [{ id: 'more', covers: ['A', 'more'] }]]], told: 200 }), /done wake: A, more\.$/);
  assert.match(await quiet({ tasks: [open, done('A'), more], merges: [[100, ['A']], [300, [{ id: 'more', covers: ['A', 'more'] }]]], told: 200 }), /done wake: more\.$/);
  assert.match(await quiet({ tasks: [open, done('A'), fix], merges: [[100, ['A']], [300, ['F']]], told: 200 }), /done wake: A\.$/);
});

test('a merge into the user\'s own branch: a work that was told of is not named again, one that landed nowhere before is', async () => {
  const main = { into_branch: 'main' };
  assert.match(await quiet({ tasks: [open, done('told'), done('new')], merges: [[100, ['told']], [250, ['told'], main], [300, ['new']]], told: 200 }), /done wake: new\.$/);
  assert.match(await quiet({ tasks: [open, done('A')], merges: [[300, ['A'], main]], told: 200 }), /done wake: A\.$/);
});

test('no done wake yet, nothing landed since, failed checks, and a ledger that cannot be read', async () => {
  assert.match(await quiet({ tasks: [open, done('A')], merges: [[300, ['A']]] }), / Landed so far: A\.$/);
  assert.doesNotMatch(await quiet({ tasks: [open, done('A')], merges: [[300, ['A']]], told: 400 }), /Landed/);
  const red = { passed: false, checks: [{ argv: ['npm', 'test'], task_ids: ['A'], passed: false, exit_code: 1 }] };
  assert.doesNotMatch(await quiet({ tasks: [open, done('A')], merges: [[300, ['A'], red]] }), /Landed/);
  assert.doesNotMatch(await quiet({ tasks: [open, done('A')], merges: [[300, ['A']]], events: async () => { throw new Error('busy'); } }), /Landed/);
});

test('long ids: what lifts the halt stays, and what landed is counted when it cannot be named', async () => {
  const old = halted(uuid(99)), news = [1, 2, 3].map((n) => done(uuid(n))), merges = [[300, news.map((t) => t.id)]];
  const plain = await quiet(old), text = await quiet({ ...old, tasks: [...old.tasks, ...news], merges });
  assert.ok(text.startsWith(plain), text);
  assert.match(text, /Landed[^:]*: 3\.$/);
  const crowd = Array.from({ length: 6 }, (_, i) => task(uuid(i + 10), { policy: null, policy_rev: null }));
  assert.match(await quiet({ tasks: [...crowd, ...news], merges }), /6 open or handed back.* Landed[^:]*: 3\.$/, 'some ids of open work make room for the count');
  const both = await quiet({ tasks: [...old.tasks, ...crowd, ...news], steps: old.steps, merges });
  assert.match(both, new RegExp(`${uuid(99)} \\(E8\\); lifted by`), both);
});

test('no other fact of the stall gives way, and a text that was cut gets its full stop', async () => {
  const news = [1, 2, 3].map((n) => done(uuid(n))), snap = { runId: RUN, ...merge(news, [[300, news.map((t) => t.id)]]) };
  const core = { memory: { events: async () => ({ events: [] }) } };
  const add = async (st) => { const parts = { st: { ...ST.NONE, runTasks: [], ...st }, halts: [], lead: 'belay: stalled 120s', stale: false }, before = ST.compose(parts); return [before, await withLanded(before, parts, { core, runId: RUN, snap })]; };
  const three = (f) => [1, 2, 3].map(f);
  for (const st of [
    { unknown: three((n) => ({ id: `ticket-${n}`, text: `ticket-${n} (assigned to builder-name-${n}, running)` })) },
    { waiting: three((n) => `re_review ticket-${n} (reviewer-${n} busy with ticket-${n + 10})`) },
    { paused: three((n) => `build ticket-${n} (operator:1234${n} paused its worker)`) },
  ]) { const [before, after] = await add(st); assert.ok(after === before || after.startsWith(before.replace(/\.$/, '')), `${before}\n${after}`); }
  for (let n = 1; n < 9; n += 1) for (let u = 0; u < 4; u += 1) { // whatever the wake was cut to
    const [, after] = await add({ open: Array.from({ length: n }, (_, i) => uuid(i + 10)), unmerged: Array.from({ length: u }, (_, i) => uuid(i + 30)), unknown: [{ id: 'w', text: 'w (assigned to b1, running)' }] });
    assert.ok(Buffer.byteLength(after) <= PW.WAKE_TEXT_MAX);
    if (/Landed/.test(after)) assert.match(after, /\. Landed/);
  }
});
