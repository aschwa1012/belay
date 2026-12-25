'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// budget-close.test.cjs — a headless run whose last turn takes it past 90% of its budget: it ends when nothing is left to do, and is paused when anything is, with no
// new turn between the breach and the pause. The real loop, the real budget guard, the suite's fake core and the fake Claude (each turn costs $0.001).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const { createBudgetGuard } = require('../../src/run/budget-guard.cjs');
const { owesOf } = require('../../src/run/budget-close.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const RUN = 'run-budget-close';
const PLAN = { build: { worker: 'b1' }, review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const work = (over = {}) => ({ id: 'A', seq: 10, run_id: RUN, state: 'done', policy: PLAN, policy_rev: 1, depends_on: [], repairs: null, lease: null, acceptance: { commands: [] }, review: { review_id: 'R-A', state: 'holds' }, integration: { state: 'merged' }, results: { trigger: 'release', executable: true, passed: true, checks: [] }, ...over });
const review = (over = {}) => ({ id: 'R-A', seq: 11, run_id: RUN, state: 'done', policy: null, depends_on: ['A'], repairs: null, lease: null, acceptance: { verdict: true }, results: { trigger: 'release', executable: true, passed: true, checks: [{ kind: 'verdict', executable: true, passed: true }] }, handoff: { by: 'rv' }, ...over });
const halt = { seq: 5, run_id: RUN, step: 'follow_up', task_id: 'A', trigger_table: 'task', trigger_id: 'R-A', trigger_seq: 11, policy_rev: 1, outcome: 'exception', error: 'E_GIT: x', at: 1, finished_at: 2 };

// One run. `crossAt`: the turn whose cost takes the run past 90% of its budget (null: a budget far away). `workers(turnsEnded)`: the worker rows after that many turns.
// -> the loop's result, the guard, the texts the orchestrator had received when the pause took hold, and all it ever received.
async function drive({ crossAt, tasks = [], steps = [], workers = () => [], policy = false }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-budget-close-'));
  const f = (n) => fwd(path.join(root, n));
  fs.mkdirSync(f('wt')); fs.mkdirSync(f('.belay'));
  const received = () => { try { return fs.readFileSync(f('recv.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).text); } catch { return []; } };
  const core = createFakeCore({ runId: RUN });
  let pausedBy = null, hook = null, atPause = null, ended = 0; // ended: the turn ends the loop itself has seen
  core.usage = { spend: async () => ({ usd: 0, unknown_turns: 0 }) };
  core.task.list = async () => ({ tasks });
  core.policy = { list: async (a = {}) => { const rows = steps.filter((s) => s.seq > (a.since_seq || 0)); return { rows, last_seq: rows.length ? rows[rows.length - 1].seq : 0 }; } };
  core.worker = { ...core.worker, list: async () => ({ workers: workers(ended).map((w) => ({ id: 'w1', run_id: RUN, state: 'running', pid: process.pid, pid_alive: true, seq: 2, turns: 0, mid_turn: 0, ...w })) }) };
  core.run = { ...core.run, get: async () => ({ run: { id: RUN, paused_by: pausedBy } }), setBudget: async () => ({}) };
  const limit = crossAt == null ? 100 : (crossAt - 0.5) / 900; // 90% of it lies between the turn before and this one
  const guard = createBudgetGuard({ core, runId: RUN, runLimit: limit, pauseRun: async (why) => {
    pausedBy = `operator:1 [${why}]`;
    const p = hook.pause(pausedBy); // the hold's own state is set before anything is awaited
    await p; atPause = received();
    setTimeout(() => hook.stop('the test ends the paused run'), 300);
    return { already: false };
  } });
  const note = guard.noteOrchestratorCost;
  guard.noteOrchestratorCost = (cost) => { ended += 1; return note(cost); };
  const vars = { BELAY_CLAUDE_EXE: fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs')), FAKE_RECV_FILE: f('recv.jsonl') };
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  try {
    const out = await runOrchestrator({ core, runId: RUN, dataDir: f('.belay'), onAttached: async () => ({ ok: true }), stopControl: { attach: (h) => { hook = h; } }, spec: {
      worktree: f('wt'), promptText: 'hello', orchestratorDir: f('orch'), model: 'claude-sonnet-5', allowedTools: null, budgetWake: guard, policy,
      startupTimeoutMs: 8000, timeoutMs: 40000, mcpToolTimeoutMs: 6000, pollMs: 50, closeGraceMs: 3000,
    } });
    await guard.settled();
    return { out, guard, atPause, received: received() };
  } finally {
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    cleanup(root);
  }
}

test('nothing is left: the run ends on that turn as it does without a budget, is not paused, and the guard says it ended over the threshold', { timeout: 60000 }, async () => {
  const r = await drive({ crossAt: 1 });
  assert.match(r.out.ended_by, /stdin closed$/);
  assert.deepStrictEqual([r.out.orchestrator.turns, r.out.pauses.length, r.atPause], [1, 0, null]);
  const over = r.guard.endedOver();
  assert.ok(over.spent_usd >= over.soft_threshold * over.limit_usd, JSON.stringify(over));
  assert.deepStrictEqual(r.guard.state().record.events.map((e) => e.type), ['ended']);
});

const LEFT = {
  'done work its plan merges is not merged': { tasks: [work({ integration: null }), review()] },
  'a halted task the close has named before': { tasks: [work(), review()], steps: [halt], policy: true },
};
for (const [name, c] of Object.entries(LEFT)) {
  test(`${name}: without a budget the run ends, and past the threshold on that same turn it is paused`, { timeout: 90000 }, async () => {
    const free = await drive({ ...c, crossAt: null });
    assert.match(free.out.ended_by, /stdin closed$/);
    assert.strictEqual(free.guard.endedOver(), null);
    const last = free.out.orchestrator.turns;
    if (c.steps) assert.deepStrictEqual(free.out.stall.closed_open, ['A'], 'the close had named it and went ahead');

    const r = await drive({ ...c, crossAt: last });
    assert.strictEqual(r.out.pauses.length, 1, r.out.ended_by);
    assert.strictEqual(r.atPause.length, last, 'no new turn before the pause');
    assert.strictEqual(r.guard.endedOver(), null);
  });
}

test('a worker still in a turn: paused', { timeout: 60000 }, async () => {
  const r = await drive({ crossAt: 1, workers: () => [{ mid_turn: 1 }] });
  assert.deepStrictEqual([r.out.pauses.length, r.atPause.length], [1, 1]);
});

test('a wake found between the breach and the decision starts no turn: the run is paused and the wake is held for the resume', { timeout: 60000 }, async () => {
  const r = await drive({ crossAt: 1, workers: (ended) => [ended ? { turns: 1, seq: 3 } : { mid_turn: 1 }] }); // the worker's turn is seen to have ended in the pass that decides
  assert.deepStrictEqual([r.out.pauses.length, r.atPause.length], [1, 1]);
  assert.deepStrictEqual(r.out.wakes_held.map((w) => w.worker_id), ['w1']);
  assert.ok(r.received.every((t) => !/finished turn/.test(t)), r.received.join(' | '));
});

test('what counts as left: every task not done, unmerged planned work and a halt; not a cancelled task, work with no plan, or a refuted review that has been answered', () => {
  const owes = (tasks, exceptions) => owesOf(tasks, RUN, exceptions);
  assert.strictEqual(owes([work(), review()]), false);
  for (const state of ['open', 'assigned', 'released']) assert.strictEqual(owes([work({ state, integration: null, review: null })]), true, state);
  assert.strictEqual(owes([work({ integration: { state: 'merged', checks_passed: false } }), review()]), true, 'merged with its checks failed');
  assert.strictEqual(owes([work(), review()], [{ exception: 'E8', task_id: 'A', field: 'follow_up' }]), true);
  assert.strictEqual(owes([work({ state: 'cancelled' }), work({ id: 'B', policy: null, integration: null, review: null }), work({ id: 'C', run_id: 'other', state: 'open' })]), false);
  const refuted = review({ id: 'R-0', seq: 5, state: 'released' });
  assert.strictEqual(owes([work({ integration: null, policy: null }), refuted]), true);
  assert.strictEqual(owes([work(), refuted, review()]), false, 'a later review of the work holds');
});
