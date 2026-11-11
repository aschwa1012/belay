'use strict';
require('../helpers/tmp.cjs');
// message-facts.test.cjs — what worker_message says about the turn, derived from the stream's own boundaries (midturn.cjs):
//   - a turn the substrate starts by itself (FAKE_EXTRA_INIT: a cross-session message, a finished background task) is a running turn;
//   - the open tool call, and what became of a mid-turn text: queued to a new turn (inferred), or taken inside the turn (inferred);
//   - the interrupt's plan_step line reads the lease; still_queued comes from the interrupt's own response;
//   - worker_last_reply carries what became of the mid-turn messages.
// The fake executables only; every wait is on the event itself.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const MT = require('../../src/run/midturn.cjs');
const { createParser } = require('../../src/run/parsers.cjs');
const parseLine = (o) => createParser('claude-code').pushChunk(`${JSON.stringify(o)}\n`).events;

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));

function setup(t, runId, env = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-msgfacts-'));
  fs.mkdirSync(path.join(d, 'wt'));
  const gate = fwd(path.join(d, 'gate'));
  const recv = fwd(path.join(d, 'recv.jsonl'));
  const vars = { FAKE_RECV_FILE: recv, BELAY_TEST_MODE: '1', ...(env.gated ? { FAKE_ANSWER_GATE_FILE: gate } : {}), ...env };
  delete vars.gated;
  Object.assign(process.env, vars);
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS } });
  t.after(async () => { await m.shutdown().catch(() => {}); for (const k of Object.keys(vars)) delete process.env[k]; try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } });
  return { core, m, dataDir: fwd(d), worktree: fwd(path.join(d, 'wt')), release: () => fs.writeFileSync(gate, 'go') };
}
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 20)); }
}
const spawn1 = (m, worktree, extra = {}) => m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1', ...extra });

test('a turn the substrate started by itself is a running turn: mid_turn is true and the note says so (it was "between turns" before)', async (t) => {
  const { m, worktree } = setup(t, 'run-facts-extra', { FAKE_EXTRA_INIT: '1', FAKE_EXTRA_INIT_DELAY_MS: '60000' });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  await until(() => w.turns >= 1 && w.turnEnded && w.streamTurnOpen); // the first result, then the unsolicited init, with no result yet
  assert.equal(w.turnEnded, true, 'belay\'s own flag says idle: it only tracks belay\'s writes');
  const a = await m.message({ worker_id: 'w1', text: 'during the unsolicited turn' });
  assert.equal(a.mid_turn, true);
  assert.equal(a.turn_state, 'running');
  assert.match(a.note, /mid-turn \(turn 2\)/);
  assert.doesNotMatch(a.note, /between turns/);
});

test('an interrupt during a turn the substrate started by itself cuts it: applied is true, not "no turn to cut"', async (t) => {
  const { m, worktree } = setup(t, 'run-facts-extra-int', { FAKE_EXTRA_INIT: '1', FAKE_EXTRA_INIT_DELAY_MS: '60000' });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  await until(() => w.turns >= 1 && w.turnEnded && w.streamTurnOpen);
  const a = await m.message({ worker_id: 'w1', text: 'stop that', interrupt: true });
  assert.equal(a.interrupt.applied, true, JSON.stringify(a.interrupt));
  assert.equal(a.interrupt.turn_result, 'error_during_execution');
  assert.deepEqual(a.interrupt.still_queued, [], 'the interrupt\'s own response said nothing stays queued');
  assert.match(a.note, /the interrupt reported no earlier message still queued/);
});

test('the interrupt answer reads the task lease: owed while held, not owed once released, and no cut is not called a cut', async (t) => {
  const s = setup(t, 'run-facts-lease', { gated: true });
  await spawn1(s.m, s.worktree, { task_id: 't1' });
  const a = await s.m.message({ worker_id: 'w1', text: 'change of plan', interrupt: true });
  assert.equal(a.interrupt.applied, true);
  assert.deepEqual(a.interrupt.still_queued, []);
  assert.match(a.task.plan_step, /the cut turn is an ordinary turn end; the hand-back is still owed/);
  // The lease is released (the hand-back reached the core) while a second turn runs; the cut of that turn is told truthfully.
  const w = s.m._worker('w1');
  [...s.core.leases.values()].find((l) => l.holder === 'w1').released_at = Date.now();
  await until(() => w.turnEnded === false || w.turns >= 2);
  const b = await s.m.message({ worker_id: 'w1', text: 'again', interrupt: true });
  assert.match(b.task.plan_step, /the lease was already released, so the hand-back reached the core and no second one is owed/);
});

test('an interrupt where the turn ended on its own says no turn was cut in the plan line', async (t) => {
  const s = setup(t, 'run-facts-nocut', { gated: true, FAKE_INTERRUPT_RACE: 'before' });
  await spawn1(s.m, s.worktree, { task_id: 't1' });
  const a = await s.m.message({ worker_id: 'w1', text: 'racing', interrupt: true });
  assert.equal(a.interrupt.applied, false);
  assert.match(a.task.plan_step, /no turn was cut; the hand-back is still owed/);
  assert.doesNotMatch(a.task.plan_step, /the cut turn/);
});

test('the interrupt\'s control_response still_queued list reaches the parser event, and a response without one says so', () => {
  const ev = (line) => parseLine(line).find((e) => e.kind === 'control_response');
  assert.deepEqual(ev({ type: 'control_response', response: { subtype: 'success', request_id: 'r1', response: { still_queued: ['a', 'b'] } } }).still_queued, ['a', 'b']);
  assert.equal(ev({ type: 'control_response', response: { subtype: 'success', request_id: 'r2' } }).still_queued, null);
});

// A worker record with just what midturn.cjs reads, and the events the parser would give it.
function rec() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-mt-'));
  const dir = path.join(dataDir, 'workers', 'wx');
  fs.mkdirSync(dir, { recursive: true });
  return { id: 'wx', dir, dataDir, turns: 0, readyAt: 1, turnEnded: false, streamTurnOpen: false, openTools: 0, parser: { writeIndex: 0 }, midWrites: [] };
}
const ev = (w, kind, at) => MT.onEvent(w, { kind, at });

test('a tool call open when the text is written: the note says it is read at that call\'s result; the result that follows decides "taken inside the turn" (inferred)', () => {
  const w = rec();
  ev(w, 'ready', 10); ev(w, 'tool_use', 20);
  assert.equal(MT.toolOpen(w), true);
  const f = MT.plainFacts(w, true, true);
  assert.deepEqual([f.mid_turn, f.tool_open, f.turn_state], [true, true, 'running']);
  assert.match(f.note, /with a tool call open.*reads it at that call's result, inside turn 1.*belay does not see the read/);
  w.parser.writeIndex = 1; MT.noteWrite(w, 1, true);
  ev(w, 'tool_result', Date.now() + 5);
  assert.equal(MT.toolOpen(w), false);
  assert.deepEqual([w.midWrites[0].outcome, /^inferred:/.test(w.midWrites[0].basis)], ['taken_inside_turn', true]);
  ev(w, 'turn_end', Date.now() + 10); ev(w, 'ready', Date.now() + 20);
  assert.equal(w.midWrites[0].outcome, 'taken_inside_turn', 'a later turn does not change what was decided');
  fs.rmSync(w.dataDir, { recursive: true, force: true });
});

test('a text written with no tool call open: a result, then a new init and no later write by belay, is "started a new turn" (inferred); a later write leaves it undecided', () => {
  const a = rec(); const b = rec();
  for (const [w, laterWrite] of [[a, false], [b, true]]) {
    ev(w, 'ready', 10);
    w.parser.writeIndex = 1; MT.noteWrite(w, 1, false);
    ev(w, 'turn_end', Date.now() + 5);
    assert.equal(w.midWrites[0].outcome, 'turn_ended_first');
    if (laterWrite) w.parser.writeIndex = 2; // belay wrote again before the next init: that init might be the later write's
    ev(w, 'ready', Date.now() + 10);
  }
  assert.deepEqual([a.midWrites[0].outcome, /^inferred:/.test(a.midWrites[0].basis)], ['started_new_turn', true]);
  assert.equal(b.midWrites[0].outcome, 'turn_ended_first', 'undecided, never claimed');
  assert.deepEqual(MT.read(a.dataDir, 'wx').map((m) => m.outcome), ['started_new_turn']);
  for (const w of [a, b]) fs.rmSync(w.dataDir, { recursive: true, force: true });
});

test('a process that ends before the stream decides leaves the outcome as process_ended; the idle answer is unchanged', () => {
  const w = rec();
  MT.noteWrite(w, 1, false);
  MT.reset(w);
  assert.equal(w.midWrites[0].outcome, 'process_ended');
  w.streamTurnOpen = false; w.turnEnded = true;
  assert.deepEqual(MT.plainFacts(w, false, false), { mid_turn: false, turn_state: 'started', note: 'worker was between turns; this message started turn 1' });
  fs.rmSync(w.dataDir, { recursive: true, force: true });
});

test('worker_last_reply lists what became of the mid-turn messages, beside the reply it already carries', () => {
  const w = rec();
  fs.writeFileSync(path.join(w.dir, 'stream.jsonl'), `${JSON.stringify({ type: 'result', subtype: 'success', result: 'done' })}\n`);
  MT.noteWrite(w, 1, true);
  const out = require('../../src/mcp/last-reply.cjs').read(w.dataDir, 'wx');
  assert.equal(out.text, 'done');
  assert.deepEqual(out.messages_written_mid_turn.map((m) => [m.turn, m.tool_open, m.outcome]), [[1, true, 'undecided']]);
  fs.rmSync(w.dataDir, { recursive: true, force: true });
});
