'use strict';
require('../helpers/tmp.cjs');
// The line a headless run prints when it is paused: each cause gets its own resume command. The budget pause end to end, in a real run's
// window, is in run-budget-pause.test.cjs.

const { test } = require('node:test');
const assert = require('node:assert');

const { pausedLine } = require('../../src/cli/run-paused-line.cjs');
const { createRunPauseControl } = require('../../src/run/run-pause.cjs');

test('each cause of a run pause names the command that resumes it', () => {
  const line = (by, dataDir) => pausedLine({ runId: 'r1', by, dataDir });
  assert.match(line('operator:5 [budget (task t1, $1.90 of $2.00 reported + in flight (estimate))]'), /task t1 reached its budget \(\$1\.90 of \$2\.00 reported \+ in flight \(estimate\)\).*belay resume r1 --task-budget t1 <usd>/);
  const task = (id) => line(`operator:5 [budget (task ${id}, $1.90 of $2.00 reported)]`);
  assert.ok(task('two words, and a comma').includes('--task-budget "two words, and a comma" <usd>'));
  for (const id of ['a\u201d; calc; \u201cb', 'a!b', 'a&b', '/x', '-x', '\u00e9']) assert.match(task(id), /^(?!.*--task-budget).*belay resume r1 --over-budget$/, `not safe to paste: ${id}`);
  assert.match(line('operator:5 [embedder-failure (w1, memory.embedQuery, E_MODEL_ABSENT, dead)]'), /E_MODEL_ABSENT.*belay resume r1, or .*belay resume r1 --embedder keyword$/);
  assert.match(line('operator:5', 'C:/a b/.belay'), /by belay pause \(operator:5\).*belay resume r1 --data "C:\/a b\/\.belay"$/);
  assert.match(line('operator:5', 'C:/a & b/.belay'), /belay resume r1 \(add --data and the data folder/, 'a folder that is not safe to paste is left out');
});

test('a pause is told once, when a resume is accepted, also when its last step failed; not while the run is being stopped', async () => {
  const build = ({ failParks = false } = {}) => {
    const s = { paused: false, stopping: false, told: [] };
    const row = { id: 'r1', paused_at: null };
    const core = {
      run: { get: async () => ({ run: { ...row } }), setPaused: async (a) => { if (a.parks && failParks) throw new Error('the store did not answer'); row.paused_at = a.paused ? a.at : null; return row; } },
      worker: { list: async () => ({ workers: [] }) },
    };
    const hook = { exited: () => false, finishing: () => false, isPaused: () => s.paused, pause: async () => { s.paused = true; return { interrupt: null, timeout: null }; }, resume: () => { s.paused = false; return { held: [], line: '', timeout: null }; } };
    const ctl = createRunPauseControl({ runId: 'r1', core, hook, pauseWorker: async () => ({}), resumeWorker: async () => ({}), stopInFlight: () => s.stopping, onPaused: (by) => s.told.push(by) });
    return { s, ctl };
  };
  const p = { run_id: 'r1', caller: { role: 'operator', pid: 9 } };
  const a = build();
  await a.ctl.pause(p, 'budget (run, x)');
  await a.ctl.pause(p); // already paused
  assert.deepStrictEqual(a.s.told, ['operator:9 [budget (run, x)]']);
  await a.ctl.resume(p);
  await a.ctl.pause(p);
  assert.deepStrictEqual(a.s.told.slice(1), ['operator:9']);

  const b = build({ failParks: true });
  await assert.rejects(b.ctl.pause(p));
  assert.deepStrictEqual(b.s.told, ['operator:9'], 'the run is held, so it is said');

  const c = build();
  const pausing = c.ctl.pause(p);
  c.s.stopping = true;
  await pausing;
  assert.deepStrictEqual(c.s.told, []);
});
