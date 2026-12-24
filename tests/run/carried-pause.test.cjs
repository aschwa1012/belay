'use strict';
require('../helpers/tmp.cjs');
// A run process that attaches over a row an earlier process left paused: it holds the pause until a resume, whatever the cause, and in the
// moments before it holds it nothing is changed. Fakes only; the real processes are in tests/cli/run-continue-paused.test.cjs.

const { test } = require('node:test');
const assert = require('node:assert');

const { createRunPauseControl } = require('../../src/run/run-pause.cjs');
const { createLateRelaunch } = require('../../src/run/carried-pause.cjs');

const EMBEDDER = 'operator:1 [embedder-failure (w1, memory.search, E_MODEL_ABSENT, dead)]';
const caller = { role: 'operator', pid: 9 };
const p = { run_id: 'r1', caller };

function build(by, { interactive = false } = {}) {
  const s = { row: { id: 'r1', ended_at: null, paused_at: 5, paused_by: by, pause_parks: null }, held: false, told: [] };
  const core = {
    run: { get: async () => ({ run: { ...s.row } }), setPaused: async (a) => { Object.assign(s.row, { paused_at: a.paused ? a.at : null, paused_by: a.paused ? a.by : null }); return { ...s.row }; } },
    worker: { list: async () => ({ workers: [] }) },
  };
  const hook = { exited: () => null, finishing: () => false, isPaused: () => s.held, adopt: () => { s.held = true; }, pause: async () => { s.held = true; return {}; }, resume: () => { s.held = false; return { held: [], line: '', timeout: null }; } };
  s.ctl = createRunPauseControl({ runId: 'r1', core, hook, pauseWorker: async () => ({}), resumeWorker: async () => ({}), onPaused: (x) => s.told.push(x), interactive });
  return s;
}

test('a pause for a failed search model stays after --continue, is told once, and a plain resume frees it', async () => {
  const s = build(EMBEDDER);
  s.ctl.adopt({ ...s.row });
  assert.deepStrictEqual([s.row.paused_by, s.held, s.told], [EMBEDDER, true, [EMBEDDER]]);
  await s.ctl.resume(p);
  assert.deepStrictEqual([s.row.paused_at, s.held, s.told.length], [null, false, 1]);
});

test('an interactive run holds the user\'s own pause after --continue, and the resume frees it', async () => {
  const s = build('operator:1', { interactive: true });
  s.ctl.adopt({ ...s.row });
  assert.strictEqual(s.ctl.isPaused(), true);
  await s.ctl.resume(p);
  assert.deepStrictEqual([s.ctl.isPaused(), s.row.paused_at], [false, null]);
});

test('a pause or resume that lands before the process has taken the pause over changes nothing and is asked to try again', async () => {
  const s = build('operator:1 [budget (run, $9.50 of $10.00 reported)]');
  await assert.rejects(s.ctl.resume(p), { code: 'E_BUSY' });
  await assert.rejects(s.ctl.pause(p), { code: 'E_BUSY' });
  assert.match(s.row.paused_by, /budget/, 'the reason is still the budget');
});

test('a worker the late relaunch cannot bring back is told, and not tried for ever', async () => {
  const up = { success: false, ladder: [{ rung: 5, ok: false }], reason: 'the session is gone' };
  const answers = [{ success: false, ladder: [{ rung: 4, ok: false }], error: { code: 'E_INTERNAL' } }, up];
  let calls = 0;
  const left = await new Promise((resolve) => {
    createLateRelaunch({ core: { worker: { get: async () => ({ state: 'paused' }) } }, resumeWorker: async () => answers[calls++], ended: () => false, held: () => false, onLeft: (id, why) => resolve([id, why]), retryMs: 5 }).add(['w1'], caller);
    setTimeout(() => resolve(null), 10000).unref();
    const keep = setInterval(() => { if (calls >= 2) clearInterval(keep); }, 5); // the relaunch's own timer does not hold the process
  });
  assert.deepStrictEqual([left, calls], [['w1', 'the session is gone'], 2]);
});
