'use strict';
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1';
// run-interrupt.test.cjs — Ctrl-C while a headless run closes: the second press shortens the waits and the receipt, the cost and the run's
// end are still written; the third ends belay and says what was not done. The signals are emitted in this process, the clock of the
// presses and the exit are seams, and the waits are held open by the fake orchestrator or by an injected step.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const H = require('./stop-helpers.cjs');
const cmdRun = require('../../src/cli/cmd-run.cjs');
const { closeRunWorkers } = require('../../src/cli/run-close.cjs');
const { ROOT, sandbox, cleanup, makeSpec, waitUntil, currentRunRow } = H;

// One headless run in this process. `press()` is a new key press: the clock moves past the span in which a held key repeats.
function start(over, env, ctxOver) {
  const dir = sandbox();
  const saved = {};
  for (const [k, v] of Object.entries({ BELAY_CLAUDE_EXE: `${ROOT}/tests/run/fakes/fake-claude.cjs`, ...env })) { saved[k] = process.env[k]; process.env[k] = v; }
  const before = process.listenerCount('SIGINT');
  const { specPath, runId, orchestratorDir } = makeSpec(dir, over);
  let clock = 0;
  const exits = [], out = [], atExit = [], receipt = `${orchestratorDir}/run.json`;
  const press = () => { clock += 2000; process.emit('SIGINT'); };
  const done = cmdRun.run({ argv: [specPath], cwd: ROOT, dataDir: `${dir}/.belay`, json: true, interruptDeps: { now: () => clock, exit: (c) => { exits.push(c); atExit.push({ full: fs.existsSync(receipt), early: JSON.parse(fs.readFileSync(`${orchestratorDir}/run.closing.json`, 'utf8')) }); }, write: (t) => out.push(t) }, ...ctxOver(() => press()) });
  const finish = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } cleanup(dir); };
  return { done, press, exits, out, atExit, finish, runId, receipt,dataDir: `${dir}/.belay`, listening: () => process.listenerCount('SIGINT') > before, clean: () => process.listenerCount('SIGINT') === before };
}

test('a second Ctrl-C while the orchestrator does not leave cuts that wait, and the receipt, the cost and the run\'s end are written', async () => {
  const r = start({ close_grace_ms: 600000 }, { FAKE_ANSWER_DELAY_MS: '600000', FAKE_IGNORE_STDIN_END: '1' }, () => ({}));
  try {
    assert.ok(await waitUntil(() => r.listening(), 30000), 'the run listens for Ctrl-C');
    r.press();
    process.emit('SIGINT'); process.emit('SIGINT'); // a held key repeats: not new presses
    assert.deepStrictEqual(r.exits, []);
    r.press();
    const res = await r.done;
    assert.strictEqual(res.json.ended_by, 'interrupted');
    assert.strictEqual(res.json.orchestrator.killed_after_close, true);
    assert.ok(res.json.store.ended && res.json.cost);
    assert.ok(JSON.parse(fs.readFileSync(r.receipt, 'utf8')).cost);
    assert.ok(currentRunRow(r.dataDir, r.runId).ended_at != null);
    assert.deepStrictEqual(r.exits, []);
    assert.ok(r.clean(), 'the handler is gone after the receipt');
  } finally { r.finish(); }
});

test('Ctrl-C while the workers are closed shortens that wait; one more ends belay and names what was not done', async () => {
  const seen = [];
  const r = start({ timeout_ms: 4000 }, {}, (press) => ({ interactiveDeps: { closeRunWorkers: async ({ fast }) => {
    seen.push(fast.requested()); press(); seen.push(fast.requested()); press(); // the exit is a seam, so the close goes on here
    return { adapter_pid: null, adapter_gone: true, adapter_wait_ms: 0, adapter_wait_bound_ms: 0, killed: [], still_alive: [], left_parked: [], errors: [] };
  } } }));
  try {
    const res = await r.done;
    assert.deepStrictEqual(seen, [false, true]);
    assert.deepStrictEqual(r.exits, [130]);
    assert.match(r.out[0], /worker may still be running/);
    assert.match(r.out[0], /end of the run is not recorded/);
    assert.match(r.out[0], /\n {2}- cost: /, 'the cost line is printed');
    const { full, early } = r.atExit[0]; // the files as belay would have left them
    assert.deepStrictEqual([full, early.closing, early.run_id, early.store.ended], [false, true, r.runId, null], 'run.json is there only once the run is over');
    assert.match(r.out[0], /run\.closing\.json/);
    assert.ok(early.orchestrator.usage && early.ended_by);
    assert.deepStrictEqual(early.cost.orchestrator, res.json.cost.orchestrator, 'an orchestrator that ended by itself is not called stopped');
    assert.strictEqual(JSON.parse(fs.readFileSync(r.receipt, 'utf8')).closing, undefined);
    assert.ok(!fs.existsSync(r.receipt.replace('run.json', 'run.closing.json')), 'the early receipt goes once run.json is written');
    assert.strictEqual(res.json.worktrees_closed.skipped, 'interrupted', 'the clean-up is not started once the waits are cut');
  } finally { r.finish(); }
});

test('a held key is one press, while pressing fast still ends a close that hangs, after the receipt is on disk', () => {
  const play = (times, saved = true) => {
    let clock = 0, ended = null;
    const it = require('../../src/run/run-interrupt.cjs').createInterrupt({ runId: 'r', now: () => clock, exit: () => { ended = ended === null ? clock : ended; }, write: () => {} });
    it.orchestratorGone(); // the run is closing
    if (saved) it.receipt({ file: 'run.json', cost: 'cost: x' });
    let waited = null;
    try { for (const t of times) { clock = t; process.emit('SIGINT'); } if (!saved) { waited = ended === null; it.receipt(null); } } finally { it.dispose(); }
    return saved ? { cut: it.requested(), ended } : { waited, ended };
  };
  assert.deepStrictEqual(play([0, 2000], false), { waited: true, ended: 2000 }, 'the last press waits for the receipt');
  for (const delay of [250, 500, 1000]) assert.deepStrictEqual(play([0, ...Array.from({ length: 90 }, (_, i) => delay + i * 33)]), { cut: true, ended: null }, `held, first repeat after ${delay} ms`);
  assert.strictEqual(play(Array.from({ length: 20 }, (_, i) => i * 200)).ended, 1200, 'a press every 200 ms');
});

test('the receipt before the close of a run that was carried on counts its earlier orchestrator', async () => {
  const dir = sandbox();
  const row = (o) => ({ written_by: 'operator', ended_at: null, ...o });
  const epochs = [row({ epoch: 1, orchestrator_pid: 1, ended_at: 5, orch_cost_usd: 2, orch_turns: 1, exit_reason: 'interrupted' }), row({ epoch: 2, orchestrator_pid: 2 })];
  const core = { run: { get: async () => ({ run: epochs[1], epochs }) }, worker: { list: async () => ({ workers: [] }) } };
  let got = null;
  try {
    await require('../../src/cli/run-early-receipt.cjs').write({ core, runId: 'r', dir, facts: {}, partial: { ended_by: 'x', orchestrator: { usage: { orch_cost_usd: 1, orch_turns: 1 }, exit_code: 0 } }, crashedBy: null, attachRow: { epoch: 2, reattached: true }, interrupt: { receipt: (r) => { got = r; } } });
    const o = JSON.parse(fs.readFileSync(got.file, 'utf8')).cost.orchestrator;
    assert.deepStrictEqual([o.usd, o.session_usd], [3, 1]);
    assert.match(got.cost, /1 earlier session/);
  } finally { cleanup(dir); }
});

test('the wait for an adapter the run row does not name ends when the waits are cut', async () => {
  const ID = require('../../src/core/proc-identity.cjs');
  const core = { run: { get: async () => ({ run: { adapter_pid: null } }) }, worker: { list: async () => ({ workers: [] }) } };
  let cut = false;
  const deps = { snapshot: async () => new Map([[process.pid, { ppid: 9000, created: 2000, image: ID.ownImage() }]]), waitPidGone: async () => { cut = true; return null; } };
  const out = await closeRunWorkers({ core, runId: 'r1', graceMs: 600000, ownPid: -1, orchestrator: async () => ({ pid: 9000, created: 1000 }), fast: { requested: () => cut }, deps });
  assert.deepStrictEqual([out.adapter_gone, out.unregistered_adapter_pids], [false, [process.pid]]);
});
