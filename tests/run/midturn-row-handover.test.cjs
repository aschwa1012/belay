'use strict';
require('../helpers/tmp.cjs');
// midturn-row-handover.test.cjs — the stored worker row says "mid-turn" whenever worker_message would: one definition (midturn.cjs isMid).
// The plan hands a shared reviewer its next task while its current turn still runs, with no tool call open. Claude Code queues the text to a new
// turn: a `result`, then a new init. belay's own flag (`turnEnded`) is set by that result and cleared only by belay's own writes, so through the
// whole next turn the row said mid_turn 0 and was never refreshed: the stall check read the reviewer as idle, the idle close ended the run over it,
// and the lease keep-alive read its frozen last_event_at. Here the real run manager drives the fake Claude (FAKE_QUEUE: queue the text to a new turn;
// FAKE_ANSWER_GATE_ONCE: each turn is held until the test opens its gate), and the rows it wrote go through the readers that decide.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const MT = require('../../src/run/midturn.cjs');
const { isMidTurn } = require('../../src/run/wake.cjs');
const { idleClose } = require('../../src/run/orchestrator-idle-close.cjs');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));
const RUN = 'run-handover';

function setup(t, env = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-handover-'));
  fs.mkdirSync(path.join(d, 'wt'));
  const gate = fwd(path.join(d, 'gate'));
  const vars = { BELAY_TEST_MODE: '1', BELAY_ROW_REFRESH_MS: '100', FAKE_HEARTBEAT_MS: '30', FAKE_ANSWER_GATE_FILE: gate, FAKE_ANSWER_GATE_ONCE: '1', FAKE_QUEUE: '1', FAKE_TOOL_USES: '0', ...env };
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS } });
  t.after(async () => {
    await m.shutdown().catch(() => {});
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ }
  });
  // A turn is held until its own numbered file exists (<gate>.1, <gate>.2, ...): nothing is ever deleted, so no other process holding a
  // file open can break the fake. Each call opens the next turn.
  let opened = 0;
  current = { m, ids: ['rv', 'bg'] };
  return { core, m, worktree: fwd(path.join(d, 'wt')), open: () => { opened += 1; fs.writeFileSync(`${gate}.${opened}`, 'go'); } };
}
// What a timeout says about the workers the test started: settled or not, exit code and signal, the tail of stderr.
let current = null;
function workerState() {
  if (!current) return '';
  const out = [];
  for (const id of current.ids) {
    let w = null;
    try { w = current.m._worker(id); } catch { /* not started */ }
    if (w) out.push(`${id}: settled=${w.settled} exitCode=${w.exitCode} exitSignal=${w.exitSignal} turns=${w.turns} stderr tail=${JSON.stringify(String(w.stderr || '').slice(-400))}`);
  }
  return out.length ? ` (${out.join('; ')})` : '';
}
async function until(fn, what, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}${workerState()}`); await new Promise((r) => setTimeout(r, 20)); }
}
const asListed = (core, id) => ({ ...core.currentWorker(id), pid_alive: true }); // worker.list adds the pid check; the rest is the row as written

// The reviewer's first turn is running; its second task is written and queued; turn 1 ends and turn 2 begins and is held open.
async function handOver(t, env) {
  const s = setup(t, env);
  await s.m.spawn({ substrate: 'claude-code', worktree: s.worktree, prompt: 'review A', worker_id: 'rv' });
  const w = s.m._worker('rv');
  assert.equal(w.turnEnded, false, 'turn 1 is held open by the gate');
  const a = await s.m.message({ worker_id: 'rv', text: 'review B' });
  assert.equal(a.mid_turn, true);
  assert.equal(a.tool_open, false, 'no tool call is open: the text is queued to a new turn, not read inside this one');
  s.open(); // turn 1 ends
  await until(() => w.turns === 1 && w.streamTurnOpen, 'turn 2 to open on the stream');
  assert.equal(w.turnEnded, true, 'turn 1\'s result set the flag, and belay wrote nothing since');
  assert.equal(MT.isMid(w), true, 'what worker_message would say: mid-turn');
  return { ...s, w };
}

test('a task handed over while the previous turn still runs leaves the row mid-turn through the next turn, and the row is refreshed', async (t) => {
  const { core, w, open } = await handOver(t);
  await until(() => core.currentWorker('rv').turns === 1, 'turn 1\'s row');
  const at = core.rowsFor('rv').length;
  await until(() => core.rowsFor('rv').length >= at + 3 || core.currentWorker('rv').mid_turn === 1, 'the row to say mid-turn or three more rows');
  assert.equal(core.currentWorker('rv').mid_turn, 1, 'the stored flag agrees with worker_message through turn 2');
  assert.equal(core.currentWorker('rv').state, 'running');
  await until(() => core.rowsFor('rv').length >= at + 3, 'three refresh rows while turn 2 streams');
  const during = core.rowsFor('rv').slice(at);
  assert.ok(during.every((r) => r.mid_turn === 1), `every row of turn 2 says mid-turn: ${during.map((r) => r.mid_turn)}`);
  const stamps = during.map((r) => r.last_event_at);
  assert.ok(stamps[stamps.length - 1] > stamps[0], `last_event_at moves with the stream: ${stamps}`);
  open(); // turn 2 ends
  await until(() => w.turns === 2 && core.currentWorker('rv').turns === 2, 'turn 2\'s row');
  assert.equal(core.currentWorker('rv').mid_turn, 0, 'turn 2 ended: the row says between turns');
});

test('through the queued turn: no stall wake over thirty minutes, and the idle close holds with the review open', async (t) => {
  const { core, open } = await handOver(t);
  await until(() => core.currentWorker('rv').turns === 1 && core.currentWorker('rv').mid_turn === 1, 'the row to say mid-turn');
  const row = asListed(core, 'rv');
  // The open review is assigned to the reviewer, its lease live. The run's own silence lever is an hour, so what decides is whether the row says mid-turn.
  const review = { id: 'R-B', seq: 5, run_id: RUN, state: 'open', policy: null, depends_on: ['B'], repairs: null, acceptance: { verdict: true }, results: null, handoff: null, review: null, integration: null, written_at: row.last_event_at, lease: { holder: 'rv', holder_role: 'worker', released_at: null, expires_at: row.last_event_at + 86400000 } };
  const snap = { runId: RUN, tasks: [review], integrations: [], steps: [], failures: [], rounds: { caps: { max: 1, hard: null } }, run: { silent_after_ms: 3600000 } };
  const c = { t: row.last_event_at + 1000 }; // the row's stream is fresh at the first poll; the reviewer is not asked about again
  const stall = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, reminders: false });
  const seen = new Map(); const wakes = [];
  for (let i = 0; i < 450; i++) { wakes.push(...stall.poll(seen, snap, [row])); c.t += 4000; } // 30 minutes
  assert.deepEqual(wakes.map((x) => x.text), [], 'no stall wake while the reviewer works');
  // The control: the same poll over the row as it used to be written (not mid-turn, last event frozen) does wake, so the silence above is the row's doing.
  const old = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, reminders: false }); const oldSeen = new Map(); const oldWakes = [];
  const frozen = { ...row, mid_turn: 0 }; c.t = row.last_event_at + 1000;
  for (let i = 0; i < 450; i++) { oldWakes.push(...old.poll(oldSeen, snap, [frozen])); c.t += 4000; }
  assert.ok(oldWakes.length >= 1, 'a row that says between turns is a stall to the check');

  const calls = { holds: [], closed: [] };
  await idleClose({
    state: { pendingWrites: [], idle: true }, rows: [row], runId: RUN, pending_deaths: [], turnAtCall: 3, hold: { isPaused: () => false }, awaitingWakeIds: () => [],
    callWatcher: { holds: () => [] }, recordHold: (...a) => calls.holds.push(a), writeWake() {}, closeThenKillOnDeadline: (why) => calls.closed.push(why),
    preClose: { check: async () => ({ ran: false, wake: null }) }, policyWatcher: null,
  });
  assert.deepEqual(calls.closed, [], 'the run is not closed over a reviewer mid-turn');
  assert.deepEqual(calls.holds[0][1], ['rv'], 'the hold names the reviewer as busy');
  // The control: over the row as it used to be written, the same pass closes the run.
  const was = { holds: [], closed: [] };
  await idleClose({
    state: { pendingWrites: [], idle: true }, rows: [frozen], runId: RUN, pending_deaths: [], turnAtCall: 3, hold: { isPaused: () => false }, awaitingWakeIds: () => [],
    callWatcher: { holds: () => [] }, recordHold: (...a) => was.holds.push(a), writeWake() {}, closeThenKillOnDeadline: (why) => was.closed.push(why),
    preClose: { check: async () => ({ ran: false, wake: null }) }, policyWatcher: null,
  });
  assert.equal(was.closed.length, 1, 'a row that says between turns lets the close through');
  open();
});

test('a turn the substrate starts by itself holds the idle close, and the close is free again when it ends', async (t) => {
  // FAKE_EXTRA_INIT: after the turn's result the fake opens a second turn belay never wrote to stdin (a background task finishing, another session's message).
  const s = setup(t, { FAKE_EXTRA_INIT: '1', FAKE_EXTRA_INIT_DELAY_MS: '1200', FAKE_QUEUE: '0', FAKE_ANSWER_GATE_FILE: '', FAKE_ANSWER_GATE_ONCE: '0' });
  delete process.env.FAKE_ANSWER_GATE_FILE;
  await s.m.spawn({ substrate: 'claude-code', worktree: s.worktree, prompt: 'work', worker_id: 'bg' });
  const w = s.m._worker('bg');
  await until(() => w.turns === 1 && w.streamTurnOpen, 'the substrate\'s own turn to open on the stream');
  assert.equal(w.turnEnded, true, 'belay started no turn: its own flag says between turns');
  await until(() => s.core.currentWorker('bg').mid_turn === 1, 'the row to say mid-turn');
  const busy = async (row) => {
    const out = { holds: [], closed: [] };
    await idleClose({
      state: { pendingWrites: [], idle: true }, rows: [row], runId: RUN, pending_deaths: [], turnAtCall: 2, hold: { isPaused: () => false }, awaitingWakeIds: () => [],
      callWatcher: { holds: () => [] }, recordHold: (...a) => out.holds.push(a), writeWake() {}, closeThenKillOnDeadline: (why) => out.closed.push(why),
      preClose: { check: async () => ({ ran: false, wake: null }) }, policyWatcher: null,
    });
    return out;
  };
  const during = await busy(asListed(s.core, 'bg'));
  assert.deepEqual(during.closed, [], 'held while its own turn runs');
  assert.deepEqual(during.holds[0][1], ['bg']);
  await until(() => s.core.currentWorker('bg').turns === 2 && s.core.currentWorker('bg').mid_turn === 0, 'the turn\'s end to reach the row');
  assert.equal(isMidTurn(asListed(s.core, 'bg')), false);
  const after = await busy(asListed(s.core, 'bg'));
  assert.equal(after.closed.length, 1, 'with nothing running the close goes ahead');
});

test('a wait during the queued turn waits for it: it does not answer "already" with the turn before', async (t) => {
  const { m, core, w, open } = await handOver(t);
  const r = await m.wait({ worker_ids: ['rv'], timeout_ms: 400 });
  assert.equal(r.timed_out, true, `answered ${JSON.stringify(r)} while turn 2 runs`);
  assert.deepEqual(r.busy.map((b) => b.worker_id), ['rv']);
  const turn = m.wait({ worker_ids: ['rv'], timeout_ms: 10000 });
  open(); // turn 2 ends
  const done = await turn;
  assert.equal(done.event, 'turn_end');
  assert.equal(done.turn, 2, 'it is turn 2 that ended');
  assert.equal(MT.isMid(w), false);
  assert.equal(core.currentWorker('rv').turns >= 1, true);
});

test('a worker between turns with its own background command running reads as busy to the stall check and the idle close', async (t) => {
  // FAKE_BG_TASK: the turn backgrounds a task that ends 2.5 s later; turn 1 ends first, so the worker waits on it between turns.
  const s = setup(t, { FAKE_BG_TASK: '1', FAKE_BG_TASK_MS: '2500', FAKE_BG_TURN_DELAY_MS: '10', FAKE_ANSWER_GATE_FILE: undefined, FAKE_ANSWER_GATE_ONCE: undefined, FAKE_QUEUE: undefined, FAKE_HEARTBEAT_MS: undefined });
  s.core.task.list = async () => ({ tasks: [{ id: 'T', state: 'assigned', lease: { holder: 'bg', holder_role: 'worker', released_at: null } }] }); // the worker holds its task's lease
  await s.m.spawn({ substrate: 'claude-code', worktree: s.worktree, prompt: 'work', worker_id: 'bg' });
  const row = await until(() => s.core.rowsFor('bg').find((r) => r.turns === 1 && r.mid_turn === 0 && r.bg_running === 1), 'a between-turns row that says a background command runs');
  const listed = { ...row, pid_alive: true };
  assert.equal(isMidTurn(listed), true, 'busy to the idle close and the stall wake');
  const SM = require('../../src/run/stall-moving.cjs');
  const c = SM.ctxOf({ run: null }, { now: row.last_event_at + 20 * 60000 });
  assert.equal(SM.workerMoves(listed, c), true, 'twenty minutes after its last event it still moves the run');
  assert.equal(SM.workerMoves({ ...listed, bg_running: 0 }, c), false, 'the control: without the fact it is idle');
  await until(() => s.core.currentWorker('bg').bg_running === 0, 'the row to say the command ended');
});

test('a background command counts only while the worker holds a lease, and only for 30 minutes', () => {
  const BG = require('../../src/run/background.cjs');
  const w = { bgTasks: new Map([['t1', { task_id: 't1', status: 'running', started_at: 1000 }]]), bgLeased: true };
  assert.equal(BG.bgFact(w, 1000 + 60000), true, 'a running command under a held lease');
  assert.equal(BG.bgFact({ ...w, bgLeased: false }, 1000 + 60000), false, 'handed back: idle, as before');
  assert.equal(BG.bgFact(w, 1000 + BG.BG_MAX_MS), false, 'a command that has run 30 minutes no longer holds the run');
});

test('the row says mid-turn while the turn runs when the stream opens a turn belay did not write into, with the refresh knob unset', async (t) => {
  // FAKE_BG_TASK: the turn backgrounds a task that completes 1.5 s later and starts a turn of its own (an init, held FAKE_BG_TURN_DELAY_MS before its result).
  // No BELAY_ROW_REFRESH_MS: the refresh is its default minute, so only the at-once write (worker.cjs refreshRow, rowMid) can put mid_turn 1 on the row.
  const s = setup(t, { FAKE_BG_TASK: '1', FAKE_BG_TASK_MS: '1500', FAKE_BG_TURN_DELAY_MS: '2500', BELAY_ROW_REFRESH_MS: undefined, FAKE_ANSWER_GATE_FILE: undefined, FAKE_ANSWER_GATE_ONCE: undefined, FAKE_QUEUE: undefined, FAKE_HEARTBEAT_MS: undefined });
  await s.m.spawn({ substrate: 'claude-code', worktree: s.worktree, prompt: 'work', worker_id: 'bg' });
  const w = s.m._worker('bg');
  await until(() => w.turns === 1 && s.core.currentWorker('bg').turns === 1, 'turn 1 and its row');
  assert.equal(s.core.currentWorker('bg').mid_turn, 0, 'between turns until the background task finishes');
  await until(() => w.streamTurnOpen, 'the task own turn to open on the stream');
  // "At once" is "while the turn still runs", not "within so many milliseconds": turn 1 is over (turns 1) and the next turn's own end writes
  // mid_turn 0 with turns 2, so a row with turns 1 that says mid-turn can only have been written by the init of that turn (the refresh is its
  // default minute). The rows are the history, so a slow test process cannot miss the row by polling after the turn is over.
  await until(() => s.core.rowsFor('bg').find((r) => r.turns === 1 && r.mid_turn === 1), 'a row that says mid-turn after turn 1');
  assert.equal(w.turnEnded, true, 'belay wrote nothing into this turn');
  await until(() => s.core.currentWorker('bg').turns === 2 && s.core.currentWorker('bg').mid_turn === 0, 'the turn end to reach the row');
});
