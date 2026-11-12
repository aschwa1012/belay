'use strict';
require('../helpers/tmp.cjs');
// run-merge-checks-levers.test.cjs — `merge_checks` in the run spec (or `run.merge_checks` in belay.config.json): parsed and checked at launch,
// absent when unset, and named in the orchestrator's run line.

const { test } = require('node:test');
const assert = require('node:assert');
const { parseLevers, substituteLevers } = require('../../src/cli/run-levers.cjs');

const cmd = (...a) => ({ argv: ['node', '--test', ...a] });

test('unset: the levers carry nothing new and the prompt line is unchanged', () => {
  const l = parseLevers({});
  assert.strictEqual(l.merge_checks, undefined);
  assert.strictEqual(l.merge_checks_source, undefined);
  const withLine = substituteLevers('{{run_plan}}', l).text;
  assert.doesNotMatch(withLine, /merge checks/);
});

test('the spec states them; the config supplies a default the spec can replace or turn off', () => {
  const spec = parseLevers({ merge_checks: [cmd('tests/a.test.cjs')] });
  assert.deepStrictEqual(spec.merge_checks, [cmd('tests/a.test.cjs')]);
  assert.strictEqual(spec.merge_checks_source, 'spec');
  const config = { path: '/p/belay.config.json', run: { merge_checks: [cmd('tests/c.test.cjs')] } };
  const fromConfig = parseLevers({}, { config });
  assert.deepStrictEqual(fromConfig.merge_checks, [cmd('tests/c.test.cjs')]);
  assert.strictEqual(fromConfig.merge_checks_source, '/p/belay.config.json');
  assert.deepStrictEqual(parseLevers({ merge_checks: [cmd('x')] }, { config }).merge_checks, [cmd('x')]);
  assert.deepStrictEqual(parseLevers({ merge_checks: null }, { config }).merge_checks, [], 'stated empty: a relaunch clears the stored list');
  assert.deepStrictEqual(parseLevers({ merge_checks: [] }).merge_checks, []);
  assert.strictEqual(parseLevers({}).merge_checks, undefined, 'unstated: a relaunch keeps what the run holds');
});

test('a bad list is refused at launch, naming the field', () => {
  for (const bad of ['npm test', [{}], [{ argv: [] }], [{ argv: ['x'], timeout_ms: -1 }], Array.from({ length: 21 }, () => cmd('a'))]) {
    assert.match(parseLevers({ merge_checks: bad }).error, /spec: merge_checks/);
  }
  assert.match(parseLevers({}, { config: { path: 'c.json', run: { merge_checks: 3 } } }).error, /c\.json: run\.merge_checks/);
});

test('the orchestrator is told, in the run line, which checks run at every integrate and that the orchestrator can replace them', () => {
  const l = parseLevers({ merge_checks: [cmd('tests/a.test.cjs'), cmd('tests/b.test.cjs')] });
  const text = substituteLevers('Plans. {{run_plan}} End.', l).text;
  assert.match(text, /This run has merge checks \(from the spec\): belay runs `node --test tests\/a\.test\.cjs`; `node --test tests\/b\.test\.cjs` on the merged head at every integrate, beside each task's own acceptance/);
  assert.match(text, /replace them with .merge_checks. on .task_create./);
});

test('merge_checks_locked: the spec may lock the list; it needs a list and a boolean; the run line tells the orchestrator', () => {
  const l = parseLevers({ merge_checks: [cmd('tests/a.test.cjs')], merge_checks_locked: true });
  assert.strictEqual(l.merge_checks_locked, true);
  assert.match(substituteLevers('{{run_plan}}', l).text, /The operator locked them: `merge_checks` on `task_create` is refused\./);
  assert.doesNotMatch(substituteLevers('{{run_plan}}', l).text, /You can replace them/);
  assert.strictEqual(parseLevers({ merge_checks: [cmd('x')] }).merge_checks_locked, undefined, 'unlocked: nothing is stated');
  assert.match(parseLevers({ merge_checks_locked: true }).error, /needs merge_checks/);
  assert.match(parseLevers({ merge_checks: [cmd('x')], merge_checks_locked: 'yes' }).error, /true or false/);
  assert.strictEqual(parseLevers({ merge_checks: [], merge_checks_locked: true }).merge_checks_locked, true, 'an empty list can be locked too');
});
