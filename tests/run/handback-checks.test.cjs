'use strict';
require('../helpers/tmp.cjs');
// handback-checks.test.cjs — the first message and task_assign tell a worker the checks its task is judged by (handback.cjs rule), and a
// fix round's message names a failing check by its whole command line.

const { test } = require('node:test');
const assert = require('node:assert');
const HB = require('../../src/run/handback.cjs');
const PR = require('../../src/run/policy-rounds.cjs');

const task = (acceptance, extra = {}) => ({ id: 'T1', acceptance, worktree: { path: 'C:/w/t1', branch: 'belay/t1' }, ...extra });
const assigned = (t) => ({ task: t, new_lease: { id: 'L1' } });

test('a worker is shown the commands it will be judged by, before the hand-back rule', () => {
  const t = task({ commands: [{ argv: ['node', '--test', 'tests/a.test.cjs'] }, { argv: ['npm', 'run', 'lint'], cwd: 'pkg' }], files_within_owned: true });
  const text = HB.rule(assigned(t));
  assert.match(text, /belay judges your hand-back in your worktree by these commands, each of which must exit 0: 1\) node --test tests\/a\.test\.cjs; 2\) npm run lint \(cwd pkg\); and every file you change must be within the task's owned paths\./);
  assert.ok(text.indexOf('belay judges') < text.indexOf('When you are finished'));
  assert.match(HB.rule(assigned(t), '', 'codex'), /belay judges your hand-back in your worktree by these commands/, 'a Codex worker is told too');
});

test('a long list is cut and counted, a long command is cut in the middle, and the line stays small', () => {
  const cmds = Array.from({ length: 9 }, (_, i) => ({ argv: ['node', '--test', `tests/${'d'.repeat(200)}/f${i}.test.cjs`] }));
  const text = HB.rule(assigned(task({ commands: cmds })));
  assert.match(text, /; and 3 more\./);
  const line = text.slice(0, text.indexOf('When you are finished'));
  assert.ok(Buffer.byteLength(line) < 1400, `${Buffer.byteLength(line)} bytes`);
});

test('no commands and no owned-paths check: nothing is added; a verdict task and a task without a worktree read truthfully', () => {
  assert.doesNotMatch(HB.rule(assigned(task({ handoff: { required: ['summary'] } }))), /belay judges/);
  assert.doesNotMatch(HB.rule(assigned(task({ verdict: true, commands: [{ argv: ['x'] }] }, { depends_on: [] }))), /belay judges/, 'a reviewer is judged by its verdict');
  const noTree = HB.rule(assigned(task({ commands: [{ argv: ['x'] }] }, { worktree: null })));
  assert.match(noTree, /belay judges your hand-back by this command, which must exit 0: 1\) x\./);
});

test('a fix round names the failed command by its whole line, not three words', () => {
  const failed = { kind: 'command', argv: ['node', '--test', '--require', './tests/helpers/tmp.cjs', 'tests/mcp/schema-budget.test.cjs'], exit_code: 1, passed: false };
  assert.match(PR.checkName(failed), /^command node --test --require \.\/tests\/helpers\/tmp\.cjs tests\/mcp\/schema-budget\.test\.cjs exit 1$/);
  const bad = (a, b) => ({ state: 'evaluated', passed: false, task_ids: ['T'], checks: [{ argv: a, passed: false, exit_code: 1, task_ids: ['T'] }, { argv: b, passed: false, exit_code: 1, task_ids: ['T'] }] });
  const spec = PR.mergeSpec({ kind: 'checks', task: { id: 'T' }, integration: bad(['node', '--test', 'tests/mcp/a-listing.test.cjs'], ['node', '--test', 'tests/mcp/b-listing.test.cjs']) }, 'r');
  assert.match(spec, /node --test tests\/mcp\/a-listing\.test\.cjs exit 1; node --test tests\/mcp\/b-listing\.test\.cjs exit 1/);
});

test('a builder in its own tree is also told the run\'s merge checks, with the branch it merges, in the same size limits; nobody else', async () => {
  const t = { ...task({ commands: [{ argv: ['x'] }] }), run_id: 'r1' };
  const run = (list) => async () => ({ run: { merge_checks: list == null ? null : JSON.stringify(list) } });
  const list = [{ argv: ['node', '--test', 'tests/mcp/a-listing.test.cjs'] }, { argv: ['npm', 'run', 'lint'], cwd: 'pkg' }];
  const fact = await HB.facts(async () => null, assigned(t), run(list));
  assert.match(fact, /The run's merge checks are commands belay runs on the merged integration head \(belay\/integrate\/r1\) at every integrate, and again when you hand back if your tree holds that head; each must exit 0 there\. You can run them in your own tree first for an early answer \(some may be slow\)\. In a tree without that head one can fail on work not merged into it yet: report that in your findings rather than change what your task does not own: 1\) node --test tests\/mcp\/a-listing\.test\.cjs; 2\) npm run lint \(cwd pkg\)\.$/);
  assert.doesNotMatch(fact, /If your tree holds the merged integration head/, 'the old conditional wording, which read as "you cannot run them", is gone');
  const text = HB.rule(assigned(t), fact);
  assert.ok(text.indexOf('belay judges') < text.indexOf("The run's merge checks") && text.indexOf("The run's merge checks") < text.indexOf('When you are finished'));
  assert.ok(text.endsWith(HB.ESCALATE_LINE) || text.includes(HB.COMMIT_LINE), 'belay\'s own rule follows the line whole');
  assert.match(HB.rule(assigned(t), fact, 'codex'), /You can run them in your own tree first for an early answer/, 'a Codex builder is told the same line');
  assert.doesNotMatch(fact, /whether or not it holds that head/, 'the earlier phrasing is gone');
  const many = Array.from({ length: 9 }, (_, i) => ({ argv: ['node', '--test', `tests/${'d'.repeat(200)}/f${i}.test.cjs`] }));
  const big = await HB.facts(async () => null, assigned(t), run(many));
  assert.match(big, /; and 3 more, not shown here \(belay runs every one at integrate\)\.$/);
  assert.doesNotMatch(big, /orchestrator has the full list/, 'a worker cannot ask the orchestrator for it: the pointer is gone');
  assert.ok(Buffer.byteLength(big) < 1700, `${Buffer.byteLength(big)} bytes`);
  const bigText = HB.rule(assigned(t), big);
  assert.ok(bigText.includes(HB.ESCALATE_LINE) && bigText.includes(HB.COMMIT_LINE) && bigText.includes('lease_release with lease_id L1'), 'a long list cuts nothing of belay\'s own rule');
  assert.strictEqual(await HB.facts(async () => null, assigned(t), run(null)), '', 'no merge checks, no line');
  assert.strictEqual(await HB.facts(async () => null, assigned(t), async () => { throw new Error('down'); }), '', 'a failed read adds nothing');
  assert.strictEqual(await HB.facts(async () => null, assigned({ ...t, worktree: null }), run(list)), '', 'no tree of its own, no merge');
  assert.strictEqual(await HB.facts(async () => null, assigned({ ...t, acceptance: { verdict: true }, depends_on: [] }), run(list)), '', 'a reviewer is judged by its verdict');
});
