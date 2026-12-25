'use strict';
// check-default-limit.test.cjs — a check that states no timeout_ms and runs out of time is recorded as stopped by belay's default limit, in a
// task's evaluation and in a merge; one that states its own is not. The command itself is a stand-in that reports a timeout at once: no process.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { core } = require('./helpers.cjs');

const CB = core('check-bash.cjs');
const { runAcceptance } = core('evaluate.cjs');
const { rerun } = core('methods-integration.cjs');
const real = CB.runCheck;
before(() => { CB.runCheck = async (argv, cwd, ms) => ({ executable: true, exit_code: 1, ms, timed_out: true, stdout: '', stderr: '' }); });
after(() => { CB.runCheck = real; });

const PLAIN = { argv: ['suite'] }, OWN = { argv: ['quick'], timeout_ms: 5000 };

test('an evaluation says which limit stopped a command', async () => {
  const checks = await runAcceptance({ commands: [PLAIN, OWN] }, process.cwd(), null);
  assert.deepStrictEqual(checks.map((c) => [c.ms, c.detail.timeout_ms, c.detail.default_timeout]), [[120000, 120000, true], [5000, 5000, undefined]]);
  const [cut] = await runAcceptance({ commands: [PLAIN] }, process.cwd(), null, { budgetMs: 1000 });
  assert.strictEqual(cut.detail.default_timeout, undefined, 'the evaluation\'s shared budget is another limit');
});

test('a merge does too, and a command that one of its askers gave a longer limit is not at the default', async () => {
  const run = (tasks, extra) => rerun(tasks, process.cwd(), () => null, 'h', null, extra);
  assert.deepStrictEqual((await run([], [PLAIN, OWN])).map((c) => [c.passed, c.timeout_ms, c.default_timeout]), [[false, 120000, true], [false, 5000, undefined]]);
  const task = { id: 'T', acceptance: { commands: [{ ...PLAIN, timeout_ms: 300000 }] } };
  assert.deepStrictEqual((await run([task], [PLAIN])).map((c) => [c.timeout_ms, c.default_timeout]), [[300000, undefined]]);
});
