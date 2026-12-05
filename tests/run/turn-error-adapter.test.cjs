'use strict';
require('../helpers/tmp.cjs');
// turn-error-adapter.test.cjs — the worker adapter records a Claude Code turn that ended in an error as the row's `turn_error`
// { turn, subtype }, clears it when the next turn ends clean, and never records a turn belay cut itself (a park, a worker_message
// interrupt, a stand-down). Every case drives tests/run/fakes/fake-claude.cjs over tests/run/fake-core.cjs; FAKE_ERROR_TURNS names the
// answers (1-based) that end in an error result, FAKE_ANSWER_GATE_FILE holds a turn open so a cut has a turn to cut.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const SD = require('../../src/run/stand-down.cjs');
const TE = require('../../src/run/turn-error.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { waitFor } = require('../helpers/wait.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const FAKE_CODEX = fwd(path.join(__dirname, 'fakes', 'fake-codex.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));
const ERR = { subtype: 'error_during_execution' };

function setup(t, runId, env = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-turnerr-'));
  fs.mkdirSync(path.join(d, 'wt'));
  const gate = fwd(path.join(d, 'gate'));
  const recv = fwd(path.join(d, 'recv.jsonl'));
  const vars = { FAKE_RECV_FILE: recv, BELAY_TEST_MODE: '1', ...(env.gated ? { FAKE_ANSWER_GATE_FILE: gate } : {}), ...env };
  delete vars.gated;
  Object.assign(process.env, vars);
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS } });
  t.after(async () => { await m.shutdown().catch(() => {}); for (const k of Object.keys(vars)) delete process.env[k]; try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } });
  const received = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { core, m, worktree: fwd(path.join(d, 'wt')), received, release: () => fs.writeFileSync(gate, 'go') };
}
const spawn1 = (m, worktree, extra = {}) => m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1', ...extra });
const row = (core) => core.currentWorker('w1');
const until = (pred, label) => waitFor(pred, { deadlineMs: 20000, label });
const erroredRows = (core) => core.rowsFor('w1').filter((r) => r.turn_error);

test('the rule: an error result is recorded with its turn and subtype; a cut, a clean result and a foreign subtype are not', () => {
  const w = (o = {}) => ({ turns: 3, interrupting: null, ...o });
  assert.deepStrictEqual(TE.of(w(), { is_error: true, subtype: 'error_max_turns', at: 5 }, false), { turn: 3, subtype: 'error_max_turns' });
  assert.deepStrictEqual(TE.of(w(), { is_error: true, subtype: undefined, at: 5 }, false), { turn: 3, subtype: null }, 'an error with no subtype still says it');
  assert.deepStrictEqual(TE.of(w(), { is_error: true, subtype: 'Not A Word; rm', at: 5 }, false), { turn: 3, subtype: null }, 'only the substrate\'s own word shape is kept');
  assert.strictEqual(TE.of(w(), { is_error: false, subtype: 'success', at: 5 }, false), null);
  assert.strictEqual(TE.of(w(), { is_error: true, ...ERR, at: 5 }, true), null, 'a pause or park cut');
  assert.strictEqual(TE.of(w({ interrupting: { at: 5 } }), { is_error: true, ...ERR, at: 5 }, false), null, 'a result parsed while an interrupt is in flight');
  assert.strictEqual(TE.of(w({ interrupting: { at: 5 } }), { is_error: true, ...ERR, at: 9 }, false), null);
  assert.deepStrictEqual(TE.of(w({ interrupting: { at: 5 } }), { is_error: true, ...ERR, at: 4 }, false), { turn: 3, subtype: 'error_during_execution' }, 'a result that landed before the interrupt began is not its cut');
  assert.deepStrictEqual(TE.of(w({ interrupting: null }), { is_error: true, ...ERR, at: 9 }, false), { turn: 3, subtype: 'error_during_execution' }, 'a real error on a later turn, after the interrupt returned');
});

test('an error turn is on the row with its turn and subtype, every row until the next turn ends says it, and a clean turn clears it', async (t) => {
  const { core, m, worktree, received } = setup(t, 'run-te-row', { FAKE_ERROR_TURNS: '1,3' });
  await spawn1(m, worktree);
  await until(() => row(core) && row(core).turns === 1 && row(core).turn_error, 'the row of the error turn');
  assert.deepStrictEqual(row(core).turn_error, { turn: 1, subtype: 'error_during_execution' });
  await m.message({ worker_id: 'w1', text: 'second' });
  await until(() => received().some((r) => r.text === 'second') && row(core).state === 'running', 'the second message written');
  await until(() => row(core).turns === 2 && row(core).turn_error === null, 'a clean second turn clearing it');
  // Between the error turn and the end of the next turn, the turn-start row still said turn 1 failed (the wake may not have been built yet).
  const turn1 = core.rowsFor('w1').filter((r) => r.turns === 1);
  assert.ok(turn1.length >= 1 && turn1.every((r) => r.turn_error && r.turn_error.turn === 1), JSON.stringify(turn1.map((r) => [r.state, r.turn_error])));
  await m.message({ worker_id: 'w1', text: 'third' });
  await until(() => row(core).turns === 3 && row(core).turn_error, 'the third turn, an error again');
  assert.deepStrictEqual(row(core).turn_error, { turn: 3, subtype: 'error_during_execution' });
});

test('FAKE_ERROR_SUBTYPE reaches the row as the substrate\'s own word', async (t) => {
  const { core, m, worktree } = setup(t, 'run-te-sub', { FAKE_ERROR_TURNS: '1', FAKE_ERROR_SUBTYPE: 'error_max_turns' });
  await spawn1(m, worktree);
  await until(() => row(core) && row(core).turn_error, 'the error row');
  assert.deepStrictEqual(row(core).turn_error, { turn: 1, subtype: 'error_max_turns' });
});

test('a restarted worker\'s first row does not carry the old process\'s turn error', async (t) => {
  const { core, m, worktree } = setup(t, 'run-te-restart', { FAKE_ERROR_TURNS: '1' });
  await spawn1(m, worktree);
  await until(() => row(core) && row(core).turn_error, 'the error row');
  const oldPid = row(core).pid;
  const r = await m.restart({ worker_id: 'w1', first_turn_timeout_ms: 8000 });
  assert.notStrictEqual(r.new_pid, oldPid, 'a new process');
  // The fake counts turns per process, so its first answer errors again (FAKE_ERROR_TURNS=1): only the rows written before that turn ended speak for the rule.
  const mine = core.rowsFor('w1').filter((x) => x.pid === r.new_pid && x.turns === 1);
  assert.ok(mine.length >= 1, 'the new process wrote a row before its first turn ended');
  assert.ok(mine.every((x) => x.turn_error === null), `rows of the new process: ${JSON.stringify(mine.map((x) => [x.state, x.turns, x.turn_error]))}`);
});

test('a turn cut by a worker_message interrupt is not an error: no row of the worker ever says so', async (t) => {
  const { core, m, worktree, received, release } = setup(t, 'run-te-msg', { gated: true });
  await spawn1(m, worktree);
  const a = await m.message({ worker_id: 'w1', text: 'change of plan', interrupt: true });
  assert.strictEqual(a.interrupt.applied, true);
  assert.strictEqual(a.interrupt.turn_result, 'error_during_execution', 'the cut turn did end in an error result');
  release();
  await until(() => received().some((r) => r.text === 'change of plan') && row(core).turns === 2 && row(core).mid_turn === 0, 'the cut turn and the next both ended');
  assert.deepStrictEqual(erroredRows(core), [], 'the cut was never recorded as an error');
});

test('a turn cut by a stand-down is not an error', async (t) => {
  const { core, m, worktree, received, release } = setup(t, 'run-te-sd', { gated: true });
  await spawn1(m, worktree, { task_id: 't1' });
  const moved = { ...core, task: { ...core.task, get: async ({ task_id }) => ({ id: task_id, state: 'assigned', lease: { id: 'L2', holder: 'w2', holder_role: 'worker', released_at: null } }) } };
  const pending = SD.standDown(m, { core: moved }, { worker_id: 'w1', task_id: 't1', kind: 'cancelled', reason: 'no longer needed' });
  await until(() => received().length >= 2, 'the notice read by the worker'); release(); // the gate holds the notice turn until the cut is seen
  const out = await pending;
  assert.strictEqual(out.how, 'interrupted');
  assert.deepStrictEqual(erroredRows(core), []);
});

test('a turn cut by a park is not an error, on any row the park writes', async (t) => {
  const { core, m, worktree } = setup(t, 'run-te-park', { FAKE_ANSWER_DELAY_MS: '8000' });
  await spawn1(m, worktree).catch(() => {});
  await until(() => m._worker('w1') && m._worker('w1').readyAt, 'the worker ready');
  const r = await m.pause({ worker_id: 'w1', by: 'operator:1' });
  assert.strictEqual(r.interrupted, true);
  assert.ok(r.results_after_interrupt.includes('error_during_execution'), JSON.stringify(r.results_after_interrupt));
  assert.strictEqual(row(core).state, 'paused');
  assert.deepStrictEqual(erroredRows(core), []);
});
