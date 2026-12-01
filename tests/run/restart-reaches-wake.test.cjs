'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// restart-reaches-wake.test.cjs â€” a restart that returned early (`not ready yet`) is followed by no call that waits (the
// orchestrator ends its turn), so the orchestrator must hear how the relaunch ended from the wakes alone: a `turn_end` wake when the relaunched
// worker's first turn ends, a `death` wake when the relaunch fails and writes its dead row. Both wake paths are driven off
// the rows a real run manager writes: the headless poll (the real orchestrator loop against the fake executable) and the
// interactive publisher (its pipe). The slow relaunch is injected (a held row write), so nothing waits on a fixed sleep.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');

// The budget seam, as tests/run/restart-early-return.test.cjs has it: the manager takes createBudget when it loads, so the
// wrap goes in first. While `seam.ends` is set the call's budget ends when that promise resolves.
const RB = require('../../src/run/restart-budget.cjs');
const seam = { ends: null };
const realCreateBudget = RB.createBudget;
RB.createBudget = (ms, now) => {
  const real = realCreateBudget(ms, now);
  const ends = seam.ends;
  return ends ? { ...real, within: (p) => Promise.race([p, ends.then(() => RB.EARLY)]) } : real;
};
test.after(() => { RB.createBudget = realCreateBudget; });

const { createRunManager } = require('../../src/run/index.cjs');
const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const { startWakePublisher } = require('../../src/run/wake-pipe.cjs');
const KM = require('../../src/core/kill-mark.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const { waitFor } = require('../helpers/wait.cjs');

const RUN = 'run-fake';
const fwd = (p) => p.replace(/\\/g, '/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } };

// A run manager over the fake core, whose worker.list reads as the real one does for the run's wakes: every row carries pid_alive.
function rig(prefix) {
  const data = fwd(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const worktree = fwd(path.join(data, 'wt'));
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore({ runId: RUN, resumeLineText: 'LINE' });
  const stats = { lists: 0 };
  core.worker.list = async () => {
    stats.lists += 1;
    return { workers: [...core.workerRows.keys()].map((id) => { const r = core.currentWorker(id); return { ...r, pid_alive: alive(r.pid) }; }) };
  };
  const m = createRunManager({ core, dataDir: data, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  const orchDir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}orch-`))); // the orchestrator's files may not live in the data dir
  return { data, worktree, core, m, stats, orchDir };
}

// w1 finishes one turn. holdRelaunch then restarts it and the call returns early, with the relaunch unsettled and held. A
// relaunch that succeeds is held at its first row, so the store shows the old life stopped. A relaunch that fails is let
// through its starting row and held at its first dead row: the resume exits before it is ready (E_NO_READY) and the operator's
// kill mark stops a fresh conversation replacing it, so the start fails the documented way.
async function firstTurn(r) {
  await r.m.spawn({ substrate: 'claude-code', worktree: r.worktree, prompt: 'hello', worker_id: 'w1' });
  await r.m._waitTurn('w1', 20000);
  return r;
}
async function holdRelaunch(r, { failRelaunch }) {
  const oldPid = r.m._worker('w1').pid;
  let release = null; let budgetEnds = null;
  const held = new Promise((res) => { release = res; });
  seam.ends = new Promise((res) => { budgetEnds = res; });
  const write = r.core.worker.write.bind(r.core.worker);
  let armed = false;
  let marked = false;
  r.core.worker.write = async (row) => {
    const relaunch = row.id === 'w1' && row.pid && row.pid !== oldPid;
    if (relaunch && failRelaunch) {
      if (row.state === 'starting' && !marked) { marked = true; KM.mark(r.data, 'w1', row.pid, null); }
      if (row.state === 'dead') { armed = true; budgetEnds(); await held; } // the budget ends as the failed start's dead row is held
    } else if (relaunch && !armed && row.state === 'starting') { armed = true; budgetEnds(); await held; } // as the relaunch's first row is held
    return write(row);
  };
  if (failRelaunch) process.env.FAKE_FAIL_RESUME = '1';
  let receipt;
  try { receipt = await r.m.restart({ worker_id: 'w1', first_turn_timeout_ms: 20000, mcp_budget_ms: 300 }); } finally { seam.ends = null; delete process.env.FAKE_FAIL_RESUME; } // the relaunched process was started with it already
  assert.strictEqual(receipt.restart_path, 'early_return', JSON.stringify(receipt));
  assert.strictEqual(armed, true, 'the relaunch was held, so the call returned before it finished');
  assert.notStrictEqual(r.core.currentWorker('w1').state, 'dead', 'nothing has failed yet');
  const inflight = r.m._worker('w1').restartInFlight; // the relaunch the call left running
  assert.ok(inflight, 'the relaunch is still in flight');
  // Called once the watcher has its baseline: lets the relaunch finish, and for a failing one says how it failed.
  const finish = async () => { release(); if (failRelaunch) await assert.rejects(inflight, (e) => e && e.code === 'E_NO_READY', 'the relaunch failed as a start that never became ready'); };
  return { oldPid, release: () => release(), finish };
}
const deadRow = (core) => core.rowsFor('w1').filter((x) => x.state === 'dead').pop();
// A failed start can write more than one dead row for the life (a later write restates the row); the wake is owed for the first.
const deadSeqs = (core) => core.rowsFor('w1').filter((x) => x.state === 'dead').map((x) => x.seq);
// Once the dead row is in the store: three more reads of the store by the watcher under test, each a real read.
async function furtherReads(r) {
  await waitFor(() => deadRow(r.core), { label: 'the failed relaunch\'s dead row' });
  const seen = r.stats.lists;
  await waitFor(() => r.stats.lists >= seen + 3, { label: 'the watcher to read the store again' });
}

// ---- the headless path: the real orchestrator loop (fake executable), kept open by a second worker that is mid-turn ----

async function withFakeExe(fn) {
  const saved = process.env.BELAY_CLAUDE_EXE;
  process.env.BELAY_CLAUDE_EXE = FAKE;
  try { return await fn(); } finally { if (saved === undefined) delete process.env.BELAY_CLAUDE_EXE; else process.env.BELAY_CLAUDE_EXE = saved; }
}
// w2's first turn is held on a gate file, so the orchestrator has a worker mid-turn and stays open while w1 relaunches.
async function spawnGated(r) {
  const gate = fwd(path.join(r.data, 'w2.gate'));
  const prev = process.env.FAKE_ANSWER_GATE_FILE;
  process.env.FAKE_ANSWER_GATE_FILE = gate;
  try { await r.m.spawn({ substrate: 'claude-code', worktree: r.worktree, prompt: 'hello', worker_id: 'w2' }); } finally { if (prev === undefined) delete process.env.FAKE_ANSWER_GATE_FILE; else process.env.FAKE_ANSWER_GATE_FILE = prev; }
  return () => fs.writeFileSync(gate, 'open');
}
const startOrchestrator = (r) => withFakeExe(() => runOrchestrator({ core: r.core, runId: RUN, dataDir: r.data, onAttached: async () => ({ ok: true }), spec: {
  worktree: r.worktree, promptText: 'hello', orchestratorDir: r.orchDir, model: 'claude-sonnet-5', allowedTools: null,
  startupTimeoutMs: 20000, timeoutMs: 120000, mcpToolTimeoutMs: 120000, pollMs: 50, closeGraceMs: 3000,
} }));

async function headless(t, { failRelaunch }) {
  const r = rig('belay-restart-wake-h-');
  t.after(async () => { try { await r.m.shutdown(); } catch { /* best effort */ } cleanup(r.data); cleanup(r.orchDir); });
  await firstTurn(r);
  const openGate = await spawnGated(r);
  const { oldPid, release, finish } = await holdRelaunch(r, { failRelaunch });
  try {
    const run = startOrchestrator(r);
    const seen = r.stats.lists;
    await waitFor(() => r.stats.lists >= seen + 3, { label: 'the orchestrator loop to have read the held store' }); // its baseline is taken before the relaunch ends
    await finish();
    if (failRelaunch) await furtherReads(r); // w2 keeps the orchestrator open while it reads the store again
    else await waitFor(() => r.core.currentWorker('w1').turns >= 2 && r.m._worker('w1').pid !== oldPid, { label: 'the relaunched first turn to end' });
    openGate(); // w2's turn ends; the orchestrator closes once every wake is answered
    return { out: await run, r, oldPid };
  } finally { release(); openGate(); }
}

test('headless: a relaunch that succeeds after an early return reaches the orchestrator as a turn_end wake', async (t) => {
  const { out, r } = await headless(t, { failRelaunch: false });
  const w = out.wakes.filter((x) => x.worker_id === 'w1' && x.event === 'turn_end' && x.turn >= 2);
  assert.strictEqual(w.length, 1, JSON.stringify(out.wakes));
  assert.strictEqual(w[0].turn, r.core.currentWorker('w1').turns);
});

test('headless: a relaunch that fails after an early return reaches the orchestrator as a death wake naming the worker', async (t) => {
  const { out, r, oldPid } = await headless(t, { failRelaunch: true });
  const dead = deadRow(r.core);
  assert.notStrictEqual(dead.pid, oldPid, 'the dead row is the relaunch\'s, not the old life\'s');
  const w = out.wakes.filter((x) => x.worker_id === 'w1' && x.event === 'death');
  assert.strictEqual(w.length, 1, JSON.stringify(out.wakes));
  assert.ok(deadSeqs(r.core).some((s) => w[0].established_by === `worker.list row seq ${s} for the run`), w[0].established_by);
});

// ---- both paths derive the wakes with diffWorkers: a later dead row of the same life is no second death ----

test('diffWorkers: a death is announced once; a later dead row of the same life (its creation time now set) announces nothing', () => {
  const { diffWorkers } = require('../../src/run/wake.cjs');
  const base = { run_id: RUN, id: 'w1', turns: 1, pid: 4242, exit_code: 1, exit_signal: null, death_established_by: 'exit-event' };
  const opts = { runId: RUN, nowMs: 0, graceMs: 1000 };
  const first = diffWorkers({ ...opts, prev: { w1: { turns: 1, state: 'starting' } }, rows: [{ ...base, state: 'dead', seq: 11, pid_created: null }] });
  assert.deepStrictEqual(first.events.map((e) => [e.event, e.worker_id, e.seq]), [['death', 'w1', 11]]);
  const later = diffWorkers({ ...opts, prev: first.next, rows: [{ ...base, state: 'dead', seq: 14, pid_created: 123456 }] });
  assert.deepStrictEqual(later.events, []);
  const again = diffWorkers({ ...opts, prev: later.next, rows: [{ ...base, state: 'dead', seq: 14, pid_created: 123456 }] });
  assert.deepStrictEqual(again.events, []);
});

// ---- the interactive path: the wake publisher, read from its pipe ----

const uniquePipe = () => (process.platform === 'win32'
  ? `\\\\.\\pipe\\belay-test-restart-wake-${crypto.randomBytes(5).toString('hex')}`
  : path.join(os.tmpdir(), `belay-test-restart-wake-${crypto.randomBytes(5).toString('hex')}.sock`));
function pipeClient(pipe) {
  const wakes = [];
  const sock = net.connect(pipe);
  let buf = '';
  sock.on('data', (d) => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const o = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (o.id) wakes.push(o); } });
  sock.on('error', () => {});
  return { wakes, close: () => sock.destroy() };
}

async function interactive(t, { failRelaunch }) {
  const r = rig('belay-restart-wake-i-');
  const pipe = uniquePipe();
  const pub = startWakePublisher({ core: r.core, runId: RUN, pipeName: pipe, pollMs: 25 });
  let client = null;
  t.after(async () => { if (client) client.close(); await pub.stop(); try { await r.m.shutdown(); } catch { /* best effort */ } cleanup(r.data); cleanup(r.orchDir); });
  await pub.listening;
  client = pipeClient(pipe);
  await firstTurn(r);
  const { oldPid, release, finish } = await holdRelaunch(r, { failRelaunch });
  try {
    const seen = r.stats.lists;
    await waitFor(() => r.stats.lists >= seen + 3, { label: 'the publisher to have read the held store' });
    await finish();
    if (failRelaunch) await waitFor(() => deadRow(r.core), { label: 'the failed relaunch\'s dead row' });
    else await waitFor(() => r.core.currentWorker('w1').turns >= 2 && r.m._worker('w1').pid !== oldPid, { label: 'the relaunched first turn to end' });
  } finally { release(); }
  return { client, r, oldPid, pub };
}

test('interactive: a relaunch that succeeds after an early return reaches the publisher as a turn_end wake', async (t) => {
  const { client, r } = await interactive(t, { failRelaunch: false });
  const turns = r.core.currentWorker('w1').turns;
  const w = await waitFor(() => client.wakes.find((x) => /^run-fake:w1:turn_end:/.test(x.id) && Number(x.id.split(':')[3]) >= 2), { label: 'a turn_end wake for the relaunched turn' });
  assert.strictEqual(Number(w.id.split(':')[3]), turns);
  assert.match(w.text, /worker w1 finished turn 2\./);
});

test('interactive: a relaunch that fails after an early return reaches the publisher as a death wake naming the worker', async (t) => {
  const { client, r, oldPid, pub } = await interactive(t, { failRelaunch: true });
  const dead = deadRow(r.core);
  assert.notStrictEqual(dead.pid, oldPid, 'the dead row is the relaunch\'s, not the old life\'s');
  const w = await waitFor(() => client.wakes.find((x) => /^run-fake:w1:death:/.test(x.id)), { label: 'a death wake for the failed relaunch' });
  assert.ok(deadSeqs(r.core).some((s) => w.id.endsWith(`:${s}`)), `${w.id} names none of the dead rows ${deadSeqs(r.core)}`);
  assert.match(w.text, /worker w1 died/);
  // No second death wake arrives over three more reads of the store.
  const polls = pub.stats().polls;
  await waitFor(() => pub.stats().polls >= polls + 3, { label: 'the publisher to read the store again' });
  assert.deepStrictEqual(client.wakes.filter((x) => /:w1:death:/.test(x.id)).map((x) => x.id), [w.id], 'one death wake for the one death');
});
