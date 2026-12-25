'use strict';
require('../helpers/tmp.cjs');
// quiet-turn.test.cjs: a run's resume brings back a worker that has handed its task back. It is told so, not to continue, and the end of that turn wakes
// nobody, unless it carries something. Nor does the end of a turn that was cut so that a message could follow it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { openCore } = require('../../src/core/index.cjs');
const RE = require('../../src/run/release-eval.cjs');
const { diffWorkers } = require('../../src/run/wake.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { waitFor } = require('../helpers/wait.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const RUN = 'quiet-turn-run';

test('a run resume tells a worker that handed its task back that nothing is left, and that turn wakes nobody; a resume of that worker alone wakes', { timeout: 240000 }, async (t) => {
  const dir = sandbox(), recv = path.join(dir, 'recv.jsonl');
  process.env.FAKE_RECV_FILE = fwd(recv);
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: makeRepo(dir) });
  const m = createRunManager({ core: core.harness(), dataDir: dir, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  t.after(async () => {
    delete process.env.FAKE_RECV_FILE;
    try { await m.shutdown(); } catch { /* best effort */ }
    try { await core.shutdownOwner(); } catch { /* best effort */ }
    await core.close(); cleanup(dir);
  });
  const task = await core.task.create({ spec: 'do T', files_owned: ['a.js'], policy: null, acceptance: { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] } });
  const tree = (await core.task.worktreeCreate({ task_id: task.id })).worktree.path; // the task has a tree of its own, so the worker starts in a home folder
  await m.spawn({ substrate: 'claude-code', worktree: tree, prompt: 'go', worker_id: 'w1', task_id: task.id });
  await m._waitTurn('w1', 60000);
  const w = m._worker('w1');
  await w.queue;
  assert.notStrictEqual(w.worktree, tree);
  const own = await openCore({ dataDir: dir, caller: callerFor('worker', { worker_id: 'w1', run_id: RUN }), embed: false });
  await own.lease.release({ lease_id: (await core.task.get({ task_id: task.id })).lease.id, result: { branch: `belay/${task.id}`, summary: 'done' } });
  await own.close();
  assert.strictEqual((await core.task.evaluate({ task_id: task.id })).state, 'done');

  // One pause and resume, and what the wake side makes of the resumed turn's end.
  const round = async (extra, parked = () => {}) => {
    await m.pause({ worker_id: 'w1', by: 'operator:1' });
    parked(w.paused);
    const rows = async () => (await core.worker.list({})).workers;
    const before = diffWorkers({ prev: {}, rows: await rows(), runId: RUN, nowMs: 0, graceMs: 100 }).next;
    const turns = w.turns;
    await m.resume({ worker_id: 'w1', by: 'operator:1', ...extra });
    await m._waitTurn('w1', 60000);
    await w.queue;
    const after = await rows();
    const { events } = diffWorkers({ prev: before, rows: after, runId: RUN, nowMs: 1, graceMs: 100 });
    assert.deepStrictEqual(events.map((e) => [e.event, e.turn]), [['turn_end', turns + 1]]);
    const texts = fs.readFileSync(recv, 'utf8').trim().split('\n').map((l) => JSON.parse(l).text);
    return { text: texts.pop(), wakes: await RE.enrichWakes(core, RUN, events, new Map(), { workers: after }) };
  };
  const withRun = await round({ with_run: true });
  assert.match(withRun.text, new RegExp(`handed task ${task.id} back`));
  assert.doesNotMatch(withRun.text, /continue/i);
  assert.ok(!withRun.text.includes(tree), `it is not sent to the tree: ${withRun.text}`);
  assert.deepStrictEqual(withRun.wakes, []);
  assert.strictEqual((await round({})).wakes.length, 1);
  const wakesAfter = async (parked) => (await round({ with_run: true }, parked)).wakes.length;
  assert.strictEqual(await wakesAfter((p) => { p.atWork = true; }), 1, 'the pause ended a turn or a background command');
  assert.strictEqual(await wakesAfter((p) => { delete p.atWork; }), 1, 'a worker taken over from another adapter: not known');
});

// A worker in the middle of a turn that ends only when `go()` is called, over a store whose writes are kept.
async function midTurn(t) {
  const dir = sandbox(), gate = path.join(dir, 'gate');
  process.env.FAKE_ANSWER_GATE_FILE = fwd(gate);
  const rows = [], marks = []; // the worker's rows and the ledger events, in the order the run manager wrote them
  const core = createFakeCore();
  const write = core.worker.write;
  core.worker.write = async (r) => { const out = await write(r); if (!out.skipped) rows.push({ ...out, pid_alive: true, marks: marks.length }); return out; };
  core.memory.recordEvent = async (ev) => { marks.push(ev); };
  core.memory.events = async () => ({ events: marks });
  core.task.list = async () => ({ tasks: [] });
  const wt = path.join(dir, 'wt'); fs.mkdirSync(wt);
  const m = createRunManager({ core, dataDir: dir, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  t.after(async () => { delete process.env.FAKE_ANSWER_GATE_FILE; try { await m.shutdown(); } catch { /* best effort */ } cleanup(dir); });
  await m.spawn({ substrate: 'claude-code', worktree: fwd(wt), prompt: 'go', worker_id: 'w1', task_id: 't1' });
  const wakes = async (from, to) => RE.enrichWakes(core, RUN, diffWorkers({ prev: { w1: { turns: from.turns, state: from.state } }, rows: [to], runId: RUN, nowMs: 0, graceMs: 100 }).events, new Map(), { workers: [to] });
  return { core, m, rows, wakes, started: rows[rows.length - 1], go: () => fs.writeFileSync(gate, 'go') };
}

test('a turn cut by worker_message with interrupt wakes nobody; the turn of the message does', { timeout: 120000 }, async (t) => {
  const { m, rows, wakes, started, go } = await midTurn(t);
  assert.strictEqual((await m.message({ worker_id: 'w1', text: 'change of plan', interrupt: true })).interrupt.applied, true);
  const cut = rows.find((r) => r.turns === 1);
  go();
  await m._waitTurn('w1', 60000);
  await m._worker('w1').queue;
  const next = rows.find((r) => r.turns === 2);
  assert.strictEqual(cut.marks, 1, 'the mark is there before the row that wakes');
  assert.deepStrictEqual(await wakes(started, cut), []);
  assert.deepStrictEqual((await wakes(cut, next)).map((e) => e.turn), [2]);
  assert.deepStrictEqual((await wakes(started, next)).map((e) => e.turn), [2], 'both ends seen in one look');
});

test('a turn cut by a stand-down wakes: the user may have moved the task, and the orchestrator does not know', { timeout: 120000 }, async (t) => {
  const { m, rows, wakes, started } = await midTurn(t);
  await m.message({ worker_id: 'w1', text: 'the task is not yours any more', interrupt: true, stand_down: true });
  assert.deepStrictEqual((await wakes(started, rows.find((r) => r.turns === 1))).map((e) => e.turn), [1]);
});

test('the end of a cut turn wakes when the store was slow and the interrupter gave up: its message was not sent', { timeout: 120000 }, async (t) => {
  process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_INTERRUPT_MS = '300';
  t.after(() => { delete process.env.BELAY_TEST_MODE; delete process.env.BELAY_INTERRUPT_MS; });
  const { core, m, rows, wakes, started } = await midTurn(t);
  const checkpoint = core.continuity.checkpoint;
  let answer; const slow = new Promise((r) => { answer = r; });
  core.continuity.checkpoint = async (a) => { await slow; return checkpoint(a); };
  await assert.rejects(m.message({ worker_id: 'w1', text: 'change of plan', interrupt: true }), (e) => e.detail.message_sent === false);
  await waitFor(() => m._worker('w1').turns === 1, { deadlineMs: 20000, label: 'the end of the cut turn being recorded' });
  answer();
  await m._worker('w1').queue;
  assert.deepStrictEqual((await wakes(started, rows.find((r) => r.turns === 1))).map((e) => e.turn), [1]);
});

test('the end of a quiet turn still wakes with a hand-back\'s check, after an earlier turn nobody heard of, for another process, and when the marks cannot be read', async () => {
  const mark = { kind: 'quiet_turn', worker_id: 'w1', message: JSON.stringify({ turn: 3, pid: 7 }) };
  const task = { id: 't1', run_id: 'r', state: 'released', handoff: { by: 'w1', at: 10 }, results: null };
  const poll = (ev = {}, { tasks = [], pid = 7, read = async () => ({ events: [mark] }) } = {}) => RE.enrichWakes(
    { task: { list: async () => ({ tasks }) }, memory: { events: read } }, 'r',
    [{ worker_id: 'w1', event: 'turn_end', turn: 3, seq: 9, ...ev }], new Map(), { workers: [{ id: 'w1', run_id: 'r', pid }] });
  assert.deepStrictEqual(await poll(), []);
  assert.deepStrictEqual((await poll({}, { tasks: [task] }))[0].evaluating, ['t1'], 'the check that the pause had cancelled');
  assert.strictEqual((await poll({ turns_skipped: 1 })).length, 1);
  assert.strictEqual((await poll({}, { pid: 8 })).length, 1);
  assert.strictEqual((await poll({}, { read: async () => { throw new Error('busy'); } })).length, 1);
});
