'use strict';
require('../helpers/tmp.cjs');
// policy-wakes-run-checks.test.cjs — E13: the run's merge checks did not finish in a hand-back's evaluation budget. The task is done on its own
// checks (it is not a failed round for the builder), the orchestrator is woken once with the commands and the remedy, and the wake does not halt.

const test = require('node:test');
const assert = require('node:assert');
const PW = require('../../src/run/policy-wakes.cjs');
const HB = require('../../src/run/handback.cjs');
const { levers } = { levers: require('../../src/cli/run-merge-checks-levers.cjs') };

const PLAN = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const task = (id, over = {}) => ({ id, seq: 100, run_id: 'r1', state: 'open', policy: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, written_at: 50, ...over });
const snap = (tasks) => ({ runId: 'r1', tasks, integrations: [], steps: [], failures: [] });
const done = (extra) => task('W', { state: 'done', policy: PLAN, handoff: { by: 'w1', at: 10 }, results: { trigger: 'release', evaluated_at: 20, executable: true, passed: true, checks: [{ kind: 'command', argv: ['node', '-e', '0'], passed: true }], ...extra } });

test('a done hand-back whose run-level checks did not finish wakes E13, once, naming the commands, without halting', () => {
  const none = PW.derive(snap([done({})]));
  assert.deepStrictEqual(none.map((e) => e.exception), [], 'nothing unfinished: no wake');
  const ev = PW.derive(snap([done({ run_level_unfinished: [{ argv: ['node', '--test', 'tests/mcp/a.test.cjs'] }, { argv: ['npm', 'run', 'lint'] }] })]));
  assert.deepStrictEqual(ev.map((e) => e.exception), ['E13']);
  const text = PW.wakeOf(ev[0]).text;
  assert.match(text, /exception E13, task W/);
  assert.match(text, /Task W done; its run merge checks did not finish: node --test tests\/mcp\/a\.test\.cjs; npm run lint\. The merge runs them; if too slow, narrow them\./);
  assert.ok(Buffer.byteLength(text) <= 221, `${Buffer.byteLength(text)} bytes`);
  assert.doesNotMatch(text, /Halted/);
  assert.strictEqual(PW.exceptionOf(PW.wakeOf(ev[0])), 'E13');
});

test('the run line says a config list is restated at every relaunch; a spec list does not', () => {
  const l = (src) => ({ merge_checks: [{ argv: ['node', '-e', '0'] }], merge_checks_source: src });
  assert.match(levers.mergeChecksLine(l('/p/belay.config.json')), /\(from belay\.config\.json\).*stated again at every relaunch of the run, and replaces what you set\./);
  assert.doesNotMatch(levers.mergeChecksLine(l('spec')), /relaunch/);
});

test('a builder is told which of its commands are covered by the run, and that they come back', () => {
  const t = { id: 'T', acceptance: { commands: [{ argv: ['node', '-e', '2'] }], covered_by_run_checks: [{ argv: ['node', '-e', '1'] }] }, worktree: { path: 'C:/w' } };
  const text = HB.rule({ task: t, new_lease: { id: 'L' } });
  assert.match(text, /these commands are covered by the run's merge checks, and run for you again if those stop covering them: node -e 1\./);
});
