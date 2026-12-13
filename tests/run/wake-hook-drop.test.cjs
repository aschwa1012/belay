'use strict';
require('../helpers/tmp.cjs');
// A user's UserPromptSubmit hook that blocks a prompt makes `$.prompt.submit` resolve `{ drop: reason }` (Claude Code's own mod types; a
// delivered prompt resolves with `text`). The wake mod then records the wake as dropped, resends a claimed wake once, and says so; the
// publisher does not count a dropped row as a delivery. The real core.mjs with an injected clock and submit: no sleeps.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MOD = `file://${path.resolve(__dirname, '../../src/mod/hooks/wake/core.mjs').split('\\').join('/')}`;
const DEATH = 'belay: worker coder-g3 died (exit 1). (ref 0a1b2c3d)';
const TURN = 'belay: worker coder-g3 finished turn 2.';
const rows = (m, text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));

function harness(m, results) {
  const s = { file: '', submitted: [], log: [], clock: 10000 };
  s.d = m.createDelivery({
    file: 'F', now: () => s.clock,
    io: {
      write: async (f, c) => { s.file = c; },
      submit: async (t) => { s.submitted.push(t); return results.length ? results.shift() : { text: t }; },
      log: (e) => s.log.push(e),
    },
  });
  return s;
}

test('drop: an unclaimed wake a hook dropped is recorded dropped once, not resent, and said', async () => {
  const m = await import(MOD);
  const s = harness(m, [{ drop: 'blocked by hook' }]);
  assert.strictEqual(await s.d.deliver('w1', TURN), 'dropped');
  assert.strictEqual(s.submitted.length, 1);
  assert.deepStrictEqual(rows(m, s.file).map((r) => [r.id, r.dropped]), [['w1', 'blocked by hook']], 'one row, saying why');
  assert.strictEqual(s.d.retry.size, 0, 'no resend of an unclaimed wake');
  assert.match(m.droppedNotice(s.d.hookDropped().n, s.d.hookDropped().reason), /dropped by Claude Code \(blocked by hook\)/);
  assert.strictEqual(await s.d.deliver('w2', TURN), 'submitted');
  assert.strictEqual(s.d.hookDropped().n, 0, 'the notice goes when a wake enters');
  assert.strictEqual(await s.d.deliver('w1', TURN), 'skip', 'a replay is not submitted again');
});

test('drop: a claimed wake dropped once is resent after a second and, entering, is recorded without a drop', async () => {
  const m = await import(MOD);
  const s = harness(m, [{ drop: 'blocked' }, { text: DEATH }]);
  assert.strictEqual(await s.d.deliver('d1', DEATH), 'retrying');
  assert.strictEqual(s.file, '', 'nothing recorded yet');
  assert.strictEqual(s.d.retryCount(), 0, 'a wake waiting for its one resend is no refused submit');
  s.clock += 999;
  await s.d.retryPending();
  assert.strictEqual(s.submitted.length, 1, 'one millisecond early: not resent');
  s.clock += 1;
  assert.strictEqual(await s.d.retryPending(), 0);
  assert.strictEqual(s.submitted.length, 2);
  assert.deepStrictEqual(rows(m, s.file).map((r) => [r.id, r.dropped]), [['d1', undefined]], 'counted once as delivered');
});

test('drop: a claimed wake dropped twice is final: one resend, a dropped row, no third submit', async () => {
  const m = await import(MOD);
  const s = harness(m, [{ drop: 'blocked' }, { drop: 'blocked again' }]);
  await s.d.deliver('d1', DEATH);
  s.clock += 1000;
  await s.d.retryPending();
  s.clock += 60000;
  await s.d.retryPending();
  assert.strictEqual(s.submitted.length, 2, 'no third submit');
  assert.deepStrictEqual(rows(m, s.file).map((r) => [r.id, r.dropped]), [['d1', 'blocked again']]);
  assert.strictEqual(s.d.hookDropped().n, 1);
  assert.strictEqual(await s.d.deliver('d1', DEATH), 'skip');
});

// The publisher, with a data dir and a claimed death (a plan in force is not needed for a death with an exit code under an exception):
// a delivered row names the claim, a dropped row does not, so the stop releases it, and the receipt counts it.
for (const variant of ['dropped', 'plain']) {
  test(`drop: the publisher ${variant === 'dropped' ? 'releases a dropped claimed wake at stop and counts it' : 'keeps the claim of a delivered one'}`, async () => {
    const W = require('../../src/run/wake-pipe.cjs');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-hook-drop-')).split(path.sep).join('/');
    const file = `${dataDir}/wakes-delivered.jsonl`;
    const workers = [{ id: 'w1', run_id: 'r1', state: 'running', turns: 0, seq: 1, pid_alive: true, mid_turn: 0 }];
    const core = { run: { get: async () => ({ run: { policy_default: { fix: 'builder' } } }) }, worker: { list: async () => ({ workers: workers.map((r) => ({ ...r })) }) }, task: { list: async () => ({ tasks: [] }) }, integration: { list: async () => ({ integrations: [] }) }, policy: { list: async () => ({ rows: [], last_seq: 0 }) }, memory: { events: async () => ({ events: [] }) } };
    const pub = W.startWakePublisher({ core, runId: 'r1', dataDir, pipeName: W.wakePipeName(dataDir, 'r1', 'n'), pollMs: 20, deliveredFile: file });
    await pub.listening;
    const lines = []; let buf = '';
    const sock = require('node:net').connect(W.wakePipeName(dataDir, 'r1', 'n'));
    sock.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    sock.on('error', () => {});
    try {
      workers[0] = { ...workers[0], state: 'dead', pid_alive: false, exit_code: 1, seq: 2 };
      const t0 = Date.now();
      while (!lines.some((l) => l.text) && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 20)); // the real event: the death line arrives
      const wake = lines.find((l) => l.text);
      assert.ok(wake && / \(ref [0-9a-f]{8}\)/.test(wake.text), 'the death is a claimed wake');
      fs.writeFileSync(file, `${JSON.stringify(variant === 'dropped' ? { id: wake.id, at: 1, dropped: 'blocked' } : { id: wake.id, at: 1 })}\n`); // stop() reads this file itself before it releases claims (sweepOwed(true)), so no wait for a poll is needed
    } finally { sock.destroy(); await pub.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); }
    const st = pub.stats();
    assert.strictEqual(st.released.length, variant === 'dropped' ? 1 : 0);
    assert.strictEqual(st.hook_dropped, variant === 'dropped' ? 1 : 0);
  });
}

test('drop: a submit result with no drop key is a delivery, as before', async () => {
  const m = await import(MOD);
  const s = harness(m, [undefined, {}, { text: 'x', drop: undefined }]);
  assert.strictEqual(await s.d.deliver('a', TURN), 'submitted');
  assert.strictEqual(await s.d.deliver('b', TURN), 'submitted');
  assert.strictEqual(await s.d.deliver('c', DEATH), 'submitted');
  assert.deepStrictEqual(rows(m, s.file).map((r) => [r.id, r.dropped]), [['a', undefined], ['b', undefined], ['c', undefined]]);
  assert.strictEqual(s.d.hookDropped().n, 0);
});
