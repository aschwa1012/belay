'use strict';
require('../helpers/tmp.cjs');
// orchestrator-silence.test.cjs — a headless orchestrator turn that has produced no output for the run's `silent_after_ms` is silent (orchestrator-silence.cjs),
// and a silent open turn releases its hold on the idle close, which then decides by its own rules (orchestrator-idle-close.cjs). What counts as output, and
// what does not (Claude Code's acknowledgement of a write belay made), is tested here too. Both halves are driven with an injected clock and stub arguments:
// nothing here waits.

const test = require('node:test');
const assert = require('node:assert');
const { createOrchestratorSilence } = require('../../src/run/orchestrator-silence.cjs');
const { idleClose } = require('../../src/run/orchestrator-idle-close.cjs');

const clock = (t = 1000000) => { const c = { t, now: () => c.t }; return c; };
const mkSilence = (thresholdMs, c = clock()) => createOrchestratorSilence({ thresholdMs, now: c.now });
// Time passes the way it does in a run: the awake clock is ticked at least once a poll (here every 30 s, under its 60 s suspend jump).
function pass(s, c, ms) { const end = c.t + ms; while (c.t < end) { c.t = Math.min(end, c.t + 30000); s.tick(c.t); } }
const line = (o) => `${JSON.stringify(o)}\n`;
const OUT = line({ type: 'system', subtype: 'thinking_tokens' });
const out = (s) => s.noteChunk(OUT);
const life = (uuid, state) => line({ type: 'command_lifecycle', command_uuid: uuid, state });

test('the threshold is the run lever, and five minutes when the spec says nothing', () => {
  assert.strictEqual(createOrchestratorSilence().threshold_ms, 300000);
  for (const bad of [null, undefined, 0, -5, 1.5, '300000', NaN]) assert.strictEqual(createOrchestratorSilence({ thresholdMs: bad }).threshold_ms, 300000, String(bad));
  for (const ms of [180000, 600000, 3600000]) assert.strictEqual(createOrchestratorSilence({ thresholdMs: ms }).threshold_ms, ms);
  // The same quiet is silent under one lever and not under another.
  const c = clock(); const a = mkSilence(180000, c); const b = mkSilence(undefined, c);
  out(a); out(b); pass(a, c, 200000); b.tick(c.t);
  assert.ok(a.check(), 'silent after 200 s under a 180 s lever');
  assert.strictEqual(b.check(), null, 'not silent after 200 s under the default');
  pass(b, c, 100000);
  assert.ok(b.check(), 'silent after 300 s under the default');
});

test('a stream that has produced nothing yet is not silent', () => {
  const c = clock(); const s = mkSilence(180000, c);
  pass(s, c, 3600000);
  assert.strictEqual(s.check(), null);
});

test('output arriving just under the threshold apart never makes the turn silent, for several thresholds', () => {
  for (const ms of [180000, 300000, 900000, 3600000]) {
    const c = clock(); const s = mkSilence(ms, c);
    out(s);
    for (let i = 0; i < 20; i += 1) {
      pass(s, c, ms - 1);
      assert.strictEqual(s.check(), null, `${ms}: step ${i}, one ms under`);
      out(s);
    }
    pass(s, c, ms);
    const f = s.check();
    assert.ok(f, `${ms}: exactly the threshold with no output is silent`);
    assert.strictEqual(f.quiet_ms, ms);
    assert.strictEqual(f.threshold_ms, ms);
    assert.strictEqual(f.since, c.t - ms);
  }
});

test('output clears the silence, and the quiet counts again from it', () => {
  const c = clock(); const s = mkSilence(180000, c);
  out(s); pass(s, c, 180000);
  assert.ok(s.check());
  out(s);
  assert.strictEqual(s.check(), null);
  pass(s, c, 179999); assert.strictEqual(s.check(), null);
  pass(s, c, 1); assert.ok(s.check());
});

test('time the host was suspended is not quiet, and check itself records a suspend no ticker has seen yet', () => {
  const c = clock(0); const s = mkSilence(180000, c);
  s.tick(0); out(s);
  c.t = 1200000; // twenty minutes with the lid shut, and the poll runs before the ticker: check ticks first
  assert.strictEqual(s.check(), null, 'the sleep alone is not silence');
  pass(s, c, 179999); assert.strictEqual(s.check(), null);
  pass(s, c, 1);
  const f = s.check();
  assert.ok(f && f.quiet_ms === 180000, JSON.stringify(f));
});

// ------------------------------------------------------------------ what is output

test('a line acknowledging a write belay made is not output, whatever its state; the same line for a uuid belay did not write is', () => {
  const c = clock(); const s = mkSilence(180000, c);
  out(s); s.wrote('u-mine');
  for (const state of ['queued', 'started', 'completed', 'cancelled']) {
    pass(s, c, 100000);
    s.noteChunk(life('u-mine', state));
  }
  assert.ok(s.check(), 'four acknowledgements over 400 s did not restart the count');
  s.noteChunk(life('u-not-mine', 'queued'));
  assert.strictEqual(s.check(), null, 'an acknowledgement of something belay did not write is output');
});

test('a chunk counts if any line in it does: an acknowledgement beside a real line, several acknowledgements, a lifecycle line with no uuid', () => {
  const c = clock(); const s = mkSilence(180000, c);
  s.wrote('a'); s.wrote('b');
  const silent = () => { out(s); pass(s, c, 180000); assert.ok(s.check(), 'silent before the chunk'); };
  silent(); s.noteChunk(life('a', 'queued') + life('b', 'started') + life('a', 'started'));
  assert.ok(s.check(), 'only acknowledgements: still silent');
  s.noteChunk(life('a', 'queued') + OUT);
  assert.strictEqual(s.check(), null, 'an acknowledgement and a real line: output');
  silent(); s.noteChunk(life('a', 'queued') + line({ type: 'command_lifecycle', state: 'queued' }));
  assert.strictEqual(s.check(), null, 'a lifecycle line with no uuid is output');
  silent(); s.noteChunk(Buffer.from(life('a', 'completed')));
  assert.ok(s.check(), 'a Buffer chunk is read the same way');
});

test('unparseable output and a partial line are output; so is the rest of a line that began in an earlier chunk; a blank line is not', () => {
  const c = clock(); const s = mkSilence(180000, c);
  s.wrote('a');
  const silent = () => { out(s); pass(s, c, 180000); assert.ok(s.check()); };
  silent(); s.noteChunk('not json at all\n');
  assert.strictEqual(s.check(), null, 'raw text is output');
  silent(); s.noteChunk(life('a', 'queued').trim()); // no newline: the line is not whole
  assert.strictEqual(s.check(), null, 'a partial line is output');
  pass(s, c, 180000); assert.ok(s.check());
  s.noteChunk('\n'); // the rest of that line, in the next chunk
  assert.strictEqual(s.check(), null, 'its tail is output');
  silent(); s.noteChunk('\n');
  assert.ok(s.check(), 'a blank line is not output');
  s.noteChunk('   \r\n');
  assert.ok(s.check(), 'whitespace is not output');
});

test('record names the threshold and the latest silence seen, whether or not the run ended by it; reason names where to look and what to raise, and does not say "stdin closed"', () => {
  const c = clock(); const s = mkSilence(300000, c);
  assert.deepStrictEqual(s.record(), { threshold_ms: 300000, last_silent: null });
  out(s); pass(s, c, 301000);
  const f = s.check();
  assert.deepStrictEqual(s.record(), { threshold_ms: 300000, last_silent: f });
  const why = s.reason(f);
  assert.match(why, /^the orchestrator's turn went silent: no output for 301 s \(limit 300 s of awake time\) while no worker was mid-turn; its stdin was closed\. If that turn was in fact healthy, raise silent_after_ms in the run spec; the stream is stream\.jsonl in the run's orchestrator_dir \(see the receipt\)$/);
  assert.ok(!/stdin closed/.test(why), 'a run ended by its own idle rule says "stdin closed"; this one is told apart from it');
});

// ------------------------------------------------------------------ the idle close

const IDLE_WHY = 'orchestrator ended a turn with no worker mid-turn; stdin closed';
function ctx(over = {}) {
  const closed = [], holds = [];
  const c = {
    state: { pendingWrites: [], idle: false, finishing: false }, rows: [], runId: 'r1', pending_deaths: [], turnAtCall: 1, hold: { isPaused: () => false },
    awaitingWakeIds: () => [], callWatcher: { holds: () => [] }, recordHold: (...a) => holds.push(a), writeWake() {},
    closeThenKillOnDeadline: (why) => closed.push(why), preClose: { check: async () => ({ ran: false, wake: null }) },
    ...over,
  };
  return { c, closed, holds };
}
const silentSilence = () => { const k = clock(); const s = mkSilence(180000, k); out(s); pass(s, k, 180000); return { s, k }; };
const busyRow = { id: 'w1', run_id: 'r1', state: 'running', mid_turn: 1, pid_alive: true };

test('an open turn that is not silent never reaches the close, with or without the silence argument', async () => {
  const k = clock(); const s = mkSilence(180000, k); out(s); pass(s, k, 179999);
  for (const silence of [s, null, undefined]) {
    const { c, closed } = ctx({ silence });
    assert.strictEqual(await idleClose(c), false);
    assert.deepStrictEqual(closed, []);
  }
});

test('a silent open turn with no worker mid-turn is closed by the ordinary rule, and ended_by names the silence', async () => {
  const { s } = silentSilence();
  const { c, closed } = ctx({ silence: s });
  assert.strictEqual(await idleClose(c), true);
  assert.strictEqual(closed.length, 1);
  assert.match(closed[0], /^the orchestrator's turn went silent: no output for 180 s/);
  assert.ok(!/stdin closed/.test(closed[0]));
});

test('a silent open turn with a worker mid-turn is held, not closed; the hold is recorded; the close follows the worker\'s turn', async () => {
  const { s } = silentSilence();
  const a = ctx({ silence: s, rows: [busyRow] });
  assert.strictEqual(await idleClose(a.c), false);
  assert.deepStrictEqual(a.closed, []);
  assert.deepStrictEqual(a.holds.map((h) => h[1]), [['w1']], 'the busy worker is what holds it');
  const b = ctx({ silence: s, rows: [{ ...busyRow, mid_turn: 0 }] });
  assert.strictEqual(await idleClose(b.c), true);
  assert.match(b.closed[0], /went silent/);
});

test('the idle close\'s other holds still decide for a silent turn: an unanswered write and a pause', async () => {
  const { s } = silentSilence();
  const w = ctx({ silence: s, state: { pendingWrites: [{ index: 1, worker_id: 'w1', at_ms: 0 }], idle: false, finishing: false } });
  assert.strictEqual(await idleClose(w.c), false);
  assert.deepStrictEqual(w.closed, []);
  const p = ctx({ silence: s, hold: { isPaused: () => true } });
  assert.strictEqual(await idleClose(p.c), false);
  assert.deepStrictEqual(p.closed, []);
});

test('output that arrives while the close is still reading its digest ends the silence: nothing is closed', async () => {
  const { s, k } = silentSilence();
  const flushDigest = Object.assign(async () => { out(s); return false; }, { write: async () => {} });
  const { c, closed } = ctx({ silence: s, flushDigest });
  assert.strictEqual(await idleClose(c), false);
  assert.deepStrictEqual(closed, []);
  pass(s, k, 180000);
  assert.strictEqual(await idleClose(ctx({ silence: s, flushDigest: Object.assign(async () => false, { write: async () => {} }) }).c), true, 'and quiet again for the threshold closes it');
});

test('an idle orchestrator closes exactly as before, with the same reason, whether or not its stream is silent', async () => {
  const { s } = silentSilence();
  for (const silence of [s, null]) {
    const { c, closed } = ctx({ silence, state: { pendingWrites: [], idle: true, finishing: false } });
    assert.strictEqual(await idleClose(c), true);
    assert.deepStrictEqual(closed, [IDLE_WHY]);
  }
});
