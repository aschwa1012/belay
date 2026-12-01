'use strict';
require('../helpers/tmp.cjs'); // scratch never lands in an indexed folder, and what this file makes is removed at exit
// orchestrator-silent-turn.test.cjs — a headless run whose orchestrator has an open turn that streams nothing for `silent_after_ms` is no longer held open
// for good. The real orchestrator loop runs against the fake claude (tests/run/fakes/fake-claude.cjs): FAKE_ANSWER_GATE_FILE holds a turn open after its
// init, with no line of any kind unless FAKE_HEARTBEAT_MS says the stream moves. The lever is small here (the CLI refuses less than three minutes; this
// loop is called directly), and every wait is for an event: a line in the stream, a hold the loop recorded, a settle.

const holdsDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'belay-silent-holds-'));
const HOLDS = require('node:path').join(holdsDir, 'holds.jsonl');
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_HOLDS_FILE = HOLDS; // read once, when orchestrator.cjs loads

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const { endedCleanly } = require('../../src/cli/run-interactive.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const tick = () => new Promise((r) => setTimeout(r, 20));
async function until(pred, ms, what) {
  const end = Date.now() + ms;
  while (!pred()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await tick(); }
}
const KEYS = ['BELAY_CLAUDE_EXE', 'FAKE_ANSWER_GATE_FILE', 'FAKE_HEARTBEAT_MS', 'FAKE_FOLD'];

function sandbox(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `belay-silent-${tag}-`));
  const sb = { root, worktree: fwd(path.join(root, 'wt')), dataDir: fwd(path.join(root, '.belay')), orchestratorDir: fwd(path.join(root, 'orch')), gate: fwd(path.join(root, 'never-created-gate')) };
  fs.mkdirSync(sb.worktree, { recursive: true }); fs.mkdirSync(sb.dataDir, { recursive: true });
  fs.writeFileSync(HOLDS, '');
  return sb;
}
async function withEnv(sb, env, fn) {
  const keep = KEYS.map((k) => process.env[k]);
  process.env.BELAY_CLAUDE_EXE = FAKE; process.env.FAKE_ANSWER_GATE_FILE = sb.gate; // a gate nobody creates: the turn stays open
  if (env.heartbeat) process.env.FAKE_HEARTBEAT_MS = String(env.heartbeat); else delete process.env.FAKE_HEARTBEAT_MS;
  // fold: a message written into the open turn is answered with lifecycle lines only, as Claude Code does while its model call is hung (no init, no text).
  if (env.fold) process.env.FAKE_FOLD = '1'; else delete process.env.FAKE_FOLD;
  try { return await fn(); } finally {
    KEYS.forEach((k, i) => { if (keep[i] === undefined) delete process.env[k]; else process.env[k] = keep[i]; });
    try { fs.rmSync(sb.root, { recursive: true, force: true }); } catch { /* the suite's temp guard removes what is left */ }
  }
}
const start = (core, runId, sb, extra) => runOrchestrator({ core, runId, dataDir: sb.dataDir, onAttached: async () => ({ ok: true }), spec: {
  worktree: sb.worktree, promptText: 'hello', orchestratorDir: sb.orchestratorDir, model: 'claude-sonnet-5', allowedTools: null,
  startupTimeoutMs: 15000, timeoutMs: 30000, mcpToolTimeoutMs: 600, pollMs: 50, closeGraceMs: 3000, ...extra,
} });
const streamLines = (sb, needle) => {
  try { return fs.readFileSync(path.join(sb.orchestratorDir, 'stream.jsonl'), 'utf8').split('\n').filter((l) => l.includes(needle)).length; } catch { return 0; }
};
const holdRecords = () => { try { return fs.readFileSync(HOLDS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

test('a first turn that never ends and streams nothing ends the run after silent_after_ms, named, exit 1', { timeout: 60000 }, async () => {
  const RUN = 'run-silent-first';
  const sb = sandbox('first');
  await withEnv(sb, {}, async () => {
    const t0 = Date.now();
    const out = await start(createFakeCore({ runId: RUN }), RUN, sb, { silentAfterMs: 2000, timeoutMs: 20000 });
    const took = Date.now() - t0;
    assert.notStrictEqual(out.ended_by, 'timeout', `the run was left open until its timeout: ${out.ended_by}`);
    assert.match(out.ended_by, /^the orchestrator's turn went silent: no output for \d+ s \(limit 2 s of awake time\) while no worker was mid-turn; its stdin was closed\. If that turn was in fact healthy, raise silent_after_ms in the run spec; the stream is stream\.jsonl in the run's orchestrator_dir \(see the receipt\)$/);
    assert.strictEqual(endedCleanly('headless', out), false, 'the run exits 1: it was not ended by its own idle rule');
    assert.ok(took >= 2000, `ended after the threshold, not before it: ${took} ms`);
    assert.ok(out.silence.last_silent.quiet_ms >= 2000 && out.silence.threshold_ms === 2000, JSON.stringify(out.silence));
    assert.strictEqual(out.orchestrator.turns, 0, 'the turn never ended');
  });
});

test('the lever sets the bound: a threshold longer than the run\'s own timeout leaves the timeout to end it', { timeout: 60000 }, async () => {
  const RUN = 'run-silent-lever';
  const sb = sandbox('lever');
  await withEnv(sb, {}, async () => {
    const out = await start(createFakeCore({ runId: RUN }), RUN, sb, { silentAfterMs: 600000, timeoutMs: 3000 });
    assert.strictEqual(out.ended_by, 'timeout');
    assert.strictEqual(out.silence.threshold_ms, 600000);
    assert.strictEqual(out.silence.last_silent, null);
  });
});

test('a turn whose stream keeps moving is never silent, however long it stays open', { timeout: 60000 }, async () => {
  const RUN = 'run-silent-moving';
  const sb = sandbox('moving');
  await withEnv(sb, { heartbeat: 400 }, async () => {
    const out = await start(createFakeCore({ runId: RUN }), RUN, sb, { silentAfterMs: 2000, timeoutMs: 6000 });
    assert.strictEqual(out.ended_by, 'timeout', 'only the timeout ended it');
    assert.strictEqual(out.silence.last_silent, null);
    assert.ok(streamLines(sb, 'tool_progress') >= 10, 'the heartbeat reached the stream');
  });
});

test('silent with a worker mid-turn: held until that worker\'s turn ends, and a new line from the orchestrator clears the silence', { timeout: 90000 }, async () => {
  const RUN = 'run-silent-worker';
  const sb = sandbox('worker');
  const core = createFakeCore({ runId: RUN });
  const w = { turns: 0, mid: 1, seq: 1 };
  let listN = 0;
  core.task.list = async () => ({ tasks: [] }); // the wake's release read
  core.worker = { ...core.worker, list: async () => { listN += 1; return { workers: [{ id: 'w1', run_id: RUN, state: 'running', turns: w.turns, seq: w.seq, pid: process.pid, pid_alive: true, mid_turn: w.mid }] }; } };
  await withEnv(sb, {}, async () => {
    const t0 = Date.now();
    let settled = null;
    const runP = start(core, RUN, sb, { silentAfterMs: 2000 }).then((r) => { settled = { at: Date.now(), out: r }; return r; });
    // The idle close runs only once the turn is silent, so the first hold it records is the silence releasing the open-turn hold, with the worker holding it.
    await until(() => holdRecords().some((h) => Array.isArray(h.busy) && h.busy.includes('w1')), 20000, 'the idle close to hold on the busy worker');
    assert.ok(Date.now() - t0 >= 2000, `the hold cannot be recorded before the threshold: ${Date.now() - t0} ms`);
    const n0 = listN; await until(() => listN >= n0 + 10, 5000, 'ten more polls');
    assert.strictEqual(settled, null, 'the run goes on while the worker is mid-turn, past the silence');

    // The worker ends a turn: the loop writes the orchestrator a wake, and the fake starts a turn for it and its stream shows an init line, which is real output (its lifecycle lines alone would not be). That ends the silence.
    const inits = streamLines(sb, '"subtype":"init"');
    w.turns = 1; w.seq = 2;
    await until(() => streamLines(sb, '"subtype":"init"') > inits, 10000, 'the orchestrator to take the wake and show a line');
    const movedAt = Date.now();
    w.mid = 0; // and the worker's turn is over
    const out = await runP;
    assert.match(out.ended_by, /^the orchestrator's turn went silent/);
    assert.ok(out.wakes.some((x) => x.worker_id === 'w1' && x.event === 'turn_end'), 'the wake was written');
    assert.ok(settled.at - movedAt >= 2000 - 250, `the quiet counts again from the line, not from before it: the run ended ${settled.at - movedAt} ms after it`);
  });
});

// ------------------------------------------------------------------ belay's own writes into a hung turn
// With `fold`, a message written into the open turn is answered with `command_lifecycle` lines only (queued, started), which is what Claude Code does
// while its model call hangs. Those lines acknowledge a write belay made: they are not output, so a notice belay writes does not restart the count.

test('a notice belay writes into a hung turn does not restart the silence: the run ends at the bound plus the notice\'s own timeout', { timeout: 60000 }, async (t) => {
  const RUN = 'run-silent-notice';
  const sb = sandbox('notice');
  const core = createFakeCore({ runId: RUN });
  core.task.worktreeSweep = async () => ({ kept: [{ reason: 'dirty', path: 'wt/a', task_ids: ['t1'], paths: ['a.txt'] }] }); // the pre-close notice is owed
  await withEnv(sb, { fold: true }, async () => {
    const t0 = Date.now();
    const out = await start(core, RUN, sb, { silentAfterMs: 3000, mcpToolTimeoutMs: 800, timeoutMs: 20000 });
    const took = Date.now() - t0;
    t.diagnostic(`S 3000 ms, M 800 ms: the run ended ${took} ms after it started; quiet at the close ${out.silence.last_silent && out.silence.last_silent.quiet_ms} ms`);
    assert.match(out.ended_by, /went silent/, out.ended_by);
    assert.ok(out.wakes.some((x) => x.event === 'pre_close'), `the notice was written into the hung turn: ${JSON.stringify(out.wakes.map((x) => x.event))}`);
    // The notice is written once the turn is silent (3000 ms) and holds the close until it is answered or its timeout (800 ms) passes. If its acknowledgement
    // had restarted the count, the quiet at the close would be counted from the acknowledgement and stay near 3000 ms.
    assert.ok(out.silence.last_silent.quiet_ms >= 3000 + 800, `the quiet is counted from the orchestrator's last output, not from the acknowledgement: ${JSON.stringify(out.silence)}`);
    assert.ok(streamLines(sb, '"command_lifecycle"') >= 1, 'the acknowledgements reached the stream, and were not counted');
  });
});

test('reminders every interval into a hung turn, with the bound above the interval, still end the run', { timeout: 60000 }, async (t) => {
  const RUN = 'run-silent-reminders';
  const sb = sandbox('reminders');
  const core = createFakeCore({ runId: RUN });
  const w = { turns: 0, seq: 1 };
  core.task.list = async () => ({ tasks: [] });
  core.worker = { ...core.worker, list: async () => ({ workers: [{ id: 'w1', run_id: RUN, state: 'running', turns: w.turns, seq: w.seq, pid: process.pid, pid_alive: true, mid_turn: 0 }] }) };
  await withEnv(sb, { fold: true }, async () => {
    const t0 = Date.now();
    // A write every 700 ms (a wake for each turn the worker ends), each acknowledged at once and none answered: the interval is under the 2500 ms bound.
    const every = setInterval(() => { w.turns += 1; w.seq += 1; }, 700);
    try {
      const out = await start(core, RUN, sb, { silentAfterMs: 2500, mcpToolTimeoutMs: 250, timeoutMs: 15000 }); // a write holds the close for 250 ms of every 700: the 50 ms poll has 450 ms to find the gap
      t.diagnostic(`S 2500 ms, a write every 700 ms: the run ended ${Date.now() - t0} ms after it started with ${out.wakes.length} writes`);
      assert.notStrictEqual(out.ended_by, 'timeout', 'the writes kept a dead turn open until the timeout');
      assert.match(out.ended_by, /went silent/);
      assert.ok(out.wakes.length >= 3, `writes went into the silent turn: ${out.wakes.length}`);
      assert.ok(out.silence.last_silent.quiet_ms >= 2500, JSON.stringify(out.silence));
    } finally { clearInterval(every); }
  });
});