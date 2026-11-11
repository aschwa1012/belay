'use strict';
require('../helpers/tmp.cjs');
// silent-worker.test.cjs — a worker is silent when its process is alive, the model owes it a reply (the last thing in its stream is a tool result,
// a session start or a message written to it), no tool call is open and its stream has had no event of any kind for the threshold (ADR 0074
// amendment 17). The rule over synthetic events, over a trimmed copy of the real stalled stream (tests/fixtures/silent-worker-stream.jsonl), and
// over a real run manager and a fake Claude Code whose turn is held. The clock is injected: no test waits out a threshold.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SW = require('../../src/run/silent-worker.cjs');
const { createParser } = require('../../src/run/parsers.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const MS = SW.DEFAULT_MS;
const alive = () => true;
// A record as the run manager holds it for a live Claude Code worker, and the same bookkeeping ingest does for each event.
const record = (extra = {}) => ({ id: 'w1', substrate: 'claude-code', child: {}, settled: false, state: 'running', readyAt: 1000, pid: 4242, lastEventAt: 1000, queue: Promise.resolve(), ...extra });
const feed = (w, kind, at, extra = {}) => { w.lastEventAt = at; SW.note(w, { kind, at, ...extra }); };
const factAt = (w, t, ms = MS) => SW.silentFact(w, t, ms, alive);

test('a tool result with no event after it is silent once the threshold passes, never before', () => {
  const w = record();
  feed(w, 'ready', 1000);
  feed(w, 'tool_use', 2000);
  feed(w, 'tool_result', 3000);
  assert.strictEqual(factAt(w, 3000 + MS - 1), null, 'under the threshold');
  const f = factAt(w, 3000 + MS);
  assert.deepStrictEqual(f, { since: 3000, kind: 'tool_result', quiet_ms: MS });
});

test('an open tool call is not silent however long it takes; its result starts the clock', () => {
  const w = record();
  feed(w, 'ready', 1000);
  feed(w, 'tool_use', 2000);
  assert.strictEqual(factAt(w, 2000 + 10 * MS), null, 'a test that runs ten minutes is a tool running');
  feed(w, 'tool_use', 2100); // two calls in parallel
  feed(w, 'tool_result', 3000);
  assert.strictEqual(factAt(w, 3000 + 10 * MS), null, 'one call is still open');
  feed(w, 'tool_result', 4000);
  assert.strictEqual(factAt(w, 4000 + MS).since, 4000);
});

test('any event, a raw line included, restarts the quiet clock and ends the mark', () => {
  const w = record();
  feed(w, 'ready', 1000);
  feed(w, 'tool_result', 2000);
  feed(w, 'raw', 2000 + MS - 1000, { raw_type: 'system/thinking_tokens' }); // a long response streams these about once a second
  assert.strictEqual(factAt(w, 2000 + MS + 5000), null, 'the stream was alive 4 s ago');
  const f = factAt(w, 2000 + 2 * MS);
  assert.strictEqual(f.since, 2000 + MS - 1000);
  assert.strictEqual(f.kind, 'raw system/thinking_tokens', 'the last event named as it was, raw lines by their own type');
  assert.strictEqual(f.quiet_ms, MS + 1000);
});

test('a finished turn, a model that spoke last and a worker with nothing owed are idle, not silent', () => {
  const w = record();
  feed(w, 'ready', 1000);
  feed(w, 'tool_result', 2000);
  feed(w, 'assistant_text', 2500);
  assert.strictEqual(factAt(w, 2500 + 10 * MS), null, 'text with no tool call owes nothing');
  feed(w, 'tool_result', 3000);
  feed(w, 'turn_end', 3500);
  assert.strictEqual(factAt(w, 3500 + 10 * MS), null, 'the turn ended: idle between turns');
  SW.begin(w, 20000); // a message starts a turn the model owes a reply to, and the clock restarts at the write
  assert.strictEqual(factAt(w, 20000 + MS - 1), null);
  assert.deepStrictEqual(factAt(w, 20000 + MS), { since: 20000, kind: 'turn_end', quiet_ms: MS });
});

// Claude Code 2.1.321 (live probe): a message written mid-turn with tool calls is read inside the running turn at the next tool result, with no new init and no second
// result; one written while the model generates text with no tool call runs as a second turn after the first ends.
test('a message written while a tool call is open keeps it open: a call waiting on a person is not silent', () => {
  const w = record();
  feed(w, 'ready', 1000);
  feed(w, 'tool_use', 2000);
  SW.begin(w, 3000);
  assert.strictEqual(factAt(w, 3000 + 10 * MS), null, 'the call is still open, however long it takes');
  feed(w, 'tool_result', 4000); // the worker takes the message at this result, inside the same turn: no init, no turn end
  assert.strictEqual(factAt(w, 4000 + MS - 1), null);
  assert.deepStrictEqual(factAt(w, 4000 + MS), { since: 4000, kind: 'tool_result', quiet_ms: MS });
});

test('a message written while the model generates text runs as a second turn: turn end, a new init, then the reply is owed', () => {
  const w = record();
  feed(w, 'ready', 1000);
  SW.begin(w, 2000);
  assert.strictEqual(factAt(w, 2000 + MS - 1), null);
  feed(w, 'assistant_text', 9000);
  feed(w, 'turn_end', 9100); // the first turn ends with its text
  assert.strictEqual(factAt(w, 9100 + 10 * MS), null, 'between the turns nothing is owed');
  feed(w, 'ready', 9200); // the message's own turn starts
  assert.strictEqual(factAt(w, 9200 + MS - 1), null);
  assert.deepStrictEqual(factAt(w, 9200 + MS), { since: 9200, kind: 'ready', quiet_ms: MS });
});

test('it is not silent while it is being stopped, parked, restarted or compacted, when its pid is gone, or on Codex', () => {
  const quiet = (extra) => { const w = record(extra); feed(w, 'ready', 1000); feed(w, 'tool_result', 2000); return w; };
  const t = 2000 + MS;
  assert.ok(factAt(quiet(), t));
  for (const extra of [{ stopRequested: true }, { parkRequested: { at: 1 } }, { op: 'stop' }, { restartInFlight: {} }, { relaunching: {} }, { cp: { inflight: { at: 1 } } }, { settled: true }, { child: null }, { state: 'paused' }, { state: 'stopping' }, { readyAt: null }, { substrate: 'codex' }]) {
    assert.strictEqual(factAt(quiet(extra), t), null, JSON.stringify(extra));
  }
  assert.strictEqual(SW.silentFact(quiet(), t, MS, () => false), null, 'a dead pid is the death detector\'s');
});

test('the run\'s lever sets the threshold; unset or unreadable it is five minutes', async () => {
  const at = (run) => ({ core: { run: { get: async () => ({ run }) } } });
  assert.strictEqual(await SW.thresholdOf(at({ silent_after_ms: 90000 }), 1), 90000);
  assert.strictEqual(await SW.thresholdOf(at({ silent_after_ms: null }), 1), 300000);
  assert.strictEqual(await SW.thresholdOf({ core: { run: { get: async () => { throw new Error('busy'); } } } }, 1), 300000);
  assert.strictEqual(await SW.thresholdOf({ core: {} }, 1), 300000);
  const ctx = at({ silent_after_ms: 90000 });
  await SW.thresholdOf(ctx, 1000);
  ctx.core.run.get = async () => { throw new Error('not read again inside the ttl'); };
  assert.strictEqual(await SW.thresholdOf(ctx, 1000 + SW.LEVER_TTL_MS - 1), 90000);
});

// The real stalled stream: a builder's tool result at 20:25:16.779Z, then nothing until the restart at 20:38. The lines are Claude Code's own,
// trimmed (signatures and long contents cut). Line times are theirs where a line has one; a line with none follows its neighbour by a second.
test('the real stalled stream: never silent while it streams, silent five minutes after the last tool result, and the next event ends it', () => {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'silent-worker-stream.jsonl'), 'utf8').split('\n').filter(Boolean);
  const parser = createParser('claude-code');
  const w = record({ readyAt: Date.parse('2026-11-10T20:00:00Z'), lastEventAt: Date.parse('2026-11-10T20:00:00Z') });
  SW.reset(w);
  SW.note(w, { kind: 'ready', at: w.readyAt });
  let at = Date.parse('2026-11-10T20:25:06Z');
  const timeline = [];
  for (const [i, line] of lines.entries()) {
    const stamp = JSON.parse(line).timestamp;
    at = stamp ? Date.parse(stamp) : at + 1000;
    if (i >= 12) at = Date.parse('2026-11-10T20:38:35Z') + (i - 12) * 100; // the title change and the init came with the restart
    for (const e of parser.pushLine(line)) {
      e.at = at;
      w.lastEventAt = at;
      timeline.push({ i, kind: e.kind, at });
      if (i < 12) assert.strictEqual(factAt(w, at + 65000), null, `line ${i} (${e.kind}): a 65 s gap, the longest healthy one recorded, is not silence`);
      SW.note(w, e);
    }
  }
  const lastResult = timeline.filter((x) => x.i < 12 && x.kind === 'tool_result').pop();
  assert.strictEqual(lastResult.at, Date.parse('2026-11-10T20:25:16.779Z'));
  // Replay up to that result and look at the clock from there.
  const w2 = record({ readyAt: 1, lastEventAt: 1 });
  SW.reset(w2);
  for (const x of timeline.filter((y) => y.i <= lastResult.i)) { w2.lastEventAt = x.at; SW.note(w2, { kind: x.kind, at: x.at }); }
  assert.strictEqual(factAt(w2, lastResult.at + MS - 1), null);
  const f = factAt(w2, lastResult.at + MS);
  assert.strictEqual(f.since, lastResult.at);
  assert.strictEqual(f.kind, 'tool_result');
  assert.ok(factAt(w2, Date.parse('2026-11-10T20:38:34Z')).quiet_ms > 13 * 60000 - 3000, 'thirteen minutes in, still the same silence');
  // The tool call just before it is open: replay to it and the worker is not silent at all.
  const open = timeline.filter((y) => y.i <= 10);
  const w3 = record({ readyAt: 1, lastEventAt: 1 });
  SW.reset(w3);
  for (const x of open) { w3.lastEventAt = x.at; SW.note(w3, { kind: x.kind, at: x.at }); }
  assert.strictEqual(factAt(w3, open[open.length - 1].at + 13 * 60000), null, 'a call with no result yet is a tool running');
});

// The manager's own pid poll finds it with no help from the test: a worker whose held turn is quiet for the threshold gets the mark on its row.
test('the run manager poll marks a worker that stays quiet, and the next event clears it', async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-silent-poll-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  const gate = path.join(d, 'answer.gate').replace(/\\/g, '/');
  process.env.FAKE_ANSWER_GATE_FILE = gate;
  t.after(() => { delete process.env.FAKE_ANSWER_GATE_FILE; });
  const core = createFakeCore();
  const fake = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
  const m = createRunManager({ core, dataDir: d.replace(/\\/g, '/'), runId: 'run-silent-poll', silentAfterMs: 200, paths: { claudeExe: fake, codexExe: fake, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  t.after(() => m.shutdown());
  await m.spawn({ substrate: 'claude-code', worktree: path.join(d, 'wt').replace(/\\/g, '/'), prompt: 'hello', worker_id: 'w1' });
  const end = Date.now() + 30000;
  while (Date.now() < end && !(core.currentWorker('w1') || {}).silent_since) await new Promise((r) => setTimeout(r, 25));
  const row = core.currentWorker('w1');
  assert.ok(row.silent_since, 'the poll marked the quiet worker');
  assert.strictEqual(row.silent_kind, 'ready');
  fs.writeFileSync(gate, '');
  await m._waitTurn('w1', 15000);
  assert.strictEqual(core.currentWorker('w1').silent_since, null);
});

test('a real run manager: the held turn is marked once the clock passes the threshold, the row says so, and the next event clears it', async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-silent-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  const gate = path.join(d, 'answer.gate').replace(/\\/g, '/');
  process.env.FAKE_ANSWER_GATE_FILE = gate;
  t.after(() => { delete process.env.FAKE_ANSWER_GATE_FILE; });
  const core = createFakeCore();
  const m = createRunManager({
    core, dataDir: d.replace(/\\/g, '/'), runId: 'run-silent',
    paths: { claudeExe: path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/'), codexExe: path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/'), userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') },
  });
  t.after(() => m.shutdown());
  await m.spawn({ substrate: 'claude-code', worktree: path.join(d, 'wt').replace(/\\/g, '/'), prompt: 'hello', worker_id: 'w1' });
  const w = m._worker('w1');
  const marked = () => core.rowsFor('w1').filter((r) => r.silent_since != null);
  assert.strictEqual(await SW.check(w, w.ctx, w.lastEventAt + MS - 1), null, 'under the threshold');
  assert.strictEqual(marked().length, 0, 'nothing is written while the worker is not silent');
  const got = await SW.check(w, w.ctx, w.lastEventAt + MS + 1);
  assert.ok(got && got.since === w.lastEventAt && got.kind === 'ready', `marked: ${JSON.stringify(got)}`);
  assert.strictEqual(marked().length, 1, 'one row write for the silence');
  const row = core.currentWorker('w1');
  assert.deepStrictEqual([row.state, row.silent_since, row.silent_kind], ['running', w.lastEventAt, 'ready']);
  assert.strictEqual(await SW.check(w, w.ctx, w.lastEventAt + 2 * MS), null, 'a silence is marked once');
  assert.strictEqual(marked().length, 1);
  // The held answer arrives: the first event of any kind ends the silence on the row.
  fs.writeFileSync(gate, '');
  await m._waitTurn('w1', 15000);
  const after = core.currentWorker('w1');
  assert.strictEqual(after.silent_since, null, 'the next event cleared the mark');
  assert.strictEqual(after.silent_kind, null);
  assert.strictEqual(w.sil.marked, null);
});
