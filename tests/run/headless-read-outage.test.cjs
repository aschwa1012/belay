'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// A headless run tells its orchestrator when the store cannot be read: failed polls in a row for the stall threshold give ONE wake (then reminders), a poll whose
// reads all worked ends the outage. Injected clock and fault injection; the loop case sets the test-only threshold of 0 so no time has to pass.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HO = require('../../src/run/headless-outage.cjs');
const SQ = require('../../src/run/stall-quiet.cjs');
const { wakeText } = require('../../src/run/wake.cjs');
const { runOrchestrator } = require('../../src/run/orchestrator.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const TH = SQ.STALL_WAKE_MS;
const rig = () => {
  const clock = { t: 1000000 }, wakes = [];
  const o = HO.create({ runId: 'r1', now: () => clock.t, writeWake: (ev) => wakes.push(ev) });
  return { clock, wakes, o, listFails: () => o.failed(Object.assign(new Error('pipe wedged at some-location'), { code: 'E_PIPE' })), ok: () => o.read(null) };
};

test('a store that does not answer for the threshold gives one wake whose text is the outage text', () => {
  const r = rig();
  r.listFails();
  r.clock.t += TH - 1; r.listFails();
  assert.strictEqual(r.wakes.length, 0);
  r.clock.t += 1; r.listFails();
  r.clock.t += 1000; r.listFails();
  assert.strictEqual(r.wakes.length, 1);
  assert.strictEqual(r.wakes[0].event, 'read_outage');
  assert.match(r.wakes[0].worker_id, /^read-outage:r1:\d+$/);
  const text = wakeText(r.wakes[0]);
  assert.match(text, /^belay: cannot read its store for 120s \(worker\.list E_PIPE\)/);
  assert.doesNotMatch(text, /some-location/);
});

test('an outage shorter than the threshold gives none', () => {
  const r = rig();
  r.listFails(); r.clock.t += TH - 1; r.listFails(); r.clock.t += 1; r.ok(); r.clock.t += TH; r.ok();
  assert.deepStrictEqual(r.wakes, []);
});

test('a healthy run over the same span gives none', () => {
  const r = rig();
  for (let i = 0; i < 20; i += 1) { r.ok(); r.clock.t += TH / 4; }
  assert.deepStrictEqual(r.wakes, []);
});

test('recovery ends the outage and a later outage is a new wake with a new id', () => {
  const r = rig();
  r.listFails(); r.clock.t += TH; r.listFails();
  assert.strictEqual(r.wakes.length, 1);
  r.clock.t += 5000; r.ok();
  r.clock.t += 5000; r.listFails();
  r.clock.t += TH; r.listFails();
  assert.strictEqual(r.wakes.length, 2);
  assert.notStrictEqual(r.wakes[0].worker_id, r.wakes[1].worker_id);
});

test('a failed policy snapshot alone counts as a failed poll, and a usable one does not', () => {
  const r = rig();
  r.o.read({ failed: true }); r.clock.t += TH; r.o.read({ readFailed: true });
  assert.strictEqual(r.wakes.length, 1);
  assert.match(wakeText(r.wakes[0]), /policy\.snapshot E_READ/);
  const q = rig();
  q.o.read({ tasks: [] }); q.clock.t += TH; q.o.read({ tasks: [] });
  assert.deepStrictEqual(q.wakes, []);
});

// The loop itself: a core whose worker.list rejects, the threshold set to 0 (test-only), the fake orchestrator.
async function loop(listOk, snapshotOk = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-headless-outage-'));
  fs.mkdirSync(path.join(root, 'wt')); fs.mkdirSync(path.join(root, '.belay'));
  const core = createFakeCore();
  if (!snapshotOk) core.task = { ...core.task, list: async () => { throw Object.assign(new Error('owner pipe wedged'), { code: 'E_PIPE' }); } };
  core.worker = { ...core.worker, list: async () => { if (listOk) return { workers: [] }; throw Object.assign(new Error('owner pipe wedged'), { code: 'E_PIPE' }); } };
  const saved = { exe: process.env.BELAY_CLAUDE_EXE, mode: process.env.BELAY_TEST_MODE, th: process.env.BELAY_STALL_WAKE_MS };
  process.env.BELAY_CLAUDE_EXE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
  process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_STALL_WAKE_MS = '0';
  try {
    return await runOrchestrator({
      core, runId: 'run-ho', dataDir: path.join(root, '.belay').split(path.sep).join('/'),
      spec: { worktree: path.join(root, 'wt').split(path.sep).join('/'), promptText: 'hello', orchestratorDir: path.join(root, 'orch').split(path.sep).join('/'), model: 'claude-sonnet-5', allowedTools: null, ...(snapshotOk ? {} : { policy: {} }), startupTimeoutMs: 8000, timeoutMs: 4000, mcpToolTimeoutMs: 60000, pollMs: 50, closeGraceMs: 3000 },
      onAttached: async () => ({ ok: true }),
    });
  } finally {
    for (const [k, v] of [['BELAY_CLAUDE_EXE', saved.exe], ['BELAY_TEST_MODE', saved.mode], ['BELAY_STALL_WAKE_MS', saved.th]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    cleanup(root);
  }
}

test('the headless loop writes the outage wake to its orchestrator when worker.list fails', async () => {
  const result = await loop(false);
  const w = result.wakes.filter((x) => x.event === 'read_outage');
  assert.strictEqual(w.length, 1, JSON.stringify(result.wakes));
});

test('the headless loop writes none when the reads work', async () => {
  const result = await loop(true);
  assert.deepStrictEqual(result.wakes.filter((x) => x.event === 'read_outage'), []);
});

test('the headless loop writes the outage wake when only the policy snapshot cannot be read', async () => {
  const result = await loop(true, false);
  const w = result.wakes.filter((x) => x.event === 'read_outage');
  assert.strictEqual(w.length, 1, JSON.stringify(result.wakes));
});
