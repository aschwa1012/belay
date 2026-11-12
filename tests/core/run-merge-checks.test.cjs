'use strict';
// run-merge-checks.test.cjs — the run's merge checks (run.attach `merge_checks`): commands every integration of the run must pass on the
// merged head, stated once by the launching process, and one command never run twice in one merge (exact after whitespace normalisation,
// and `node --test` file sets one of which another covers). Real git in throwaway repositories; a command that counts its runs shows what ran.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, rejectsCode, guarded } = require('./worktree-helpers.cjs');
const slow = guarded(test); // real git and a node spawn per check

const { openCore } = core('index.cjs');

let dir, orch, op, n = 0, testCtx;

before(async () => {
  testCtx = process.env.NODE_TEST_CONTEXT; // a `node --test` check run under this runner would otherwise skip its files as a recursive run
  delete process.env.NODE_TEST_CONTEXT;
  dir = sandbox();
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  op = await openCore({ dataDir: `${dir}/data`, caller: callerFor('operator'), embed: false });
});

after(async () => {
  await op.close();
  await orch.shutdownOwner();
  await orch.close();
  cleanup(dir);
  if (testCtx !== undefined) process.env.NODE_TEST_CONTEXT = testCtx;
});

const script = (counter, rel) => `require('fs').appendFileSync(${JSON.stringify(counter)}, process.cwd() + '\\n'); process.exit(require('fs').existsSync(${JSON.stringify(rel)}) ? 0 : 1)`;
const probe = (counter, rel, pad = '') => ({ argv: [process.execPath, '-e', script(counter, rel) + pad] });
const lines = (counter) => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean) : []);
const counterFile = () => path.join(dir, `counter-${++n}.txt`);
const into = () => 'belay/integrate/test-run';
const TRIVIAL = { argv: [process.execPath, '-e', '0'] };

async function work(repo, files, commands = [TRIVIAL]) {
  const t = await orch.task.create({ spec: `write ${Object.keys(files).join(', ')}`, acceptance: { commands } });
  const w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
  for (const [rel, text] of Object.entries(files)) write(w.path, rel, text);
  commit(w.path, `task ${t.id}`);
  return orch.task.evaluate({ task_id: t.id });
}
const setChecks = (list) => op.run.attach({ adapter_pid: process.pid, merge_checks: list });

slow('a run with no merge checks adds none; one with them runs them at every merge, whoever merges, and marks them run_level', async () => {
  const repo = makeRepo(dir), c = counterFile();
  const a = await work(repo, { 'a.txt': 'a\n' });
  const b = await work(repo, { 'b.txt': 'b\n' });
  const none = await orch.integration.merge({ task_ids: [a.id], into: into() });
  assert.strictEqual(lines(c).length, 0);
  assert.ok(none.checks.every((k) => !k.run_level), 'nothing run-level when the run states none');
  const row = (await setChecks([probe(c, 'b.txt')])).run;
  assert.deepStrictEqual(JSON.parse(row.merge_checks), [probe(c, 'b.txt')], 'stored as stated');
  const r = await orch.integration.merge({ task_ids: [a.id, b.id], into: into() }); // no `checks` argument: the run's set applies by itself
  assert.strictEqual(lines(c).length, 1, 'ran once on the merged head');
  assert.strictEqual(r.passed, true);
  const k = r.checks.find((x) => x.run_level);
  assert.deepStrictEqual([k.source, k.task_ids], ['integrate', []]);
  const c2 = counterFile();
  await setChecks([probe(c2, 'missing.txt')]);
  const bad = await orch.integration.merge({ task_ids: [a.id, b.id], into: into(), evaluate: false });
  assert.strictEqual(lines(c2).length, 1, 'evaluate false skips the tasks\' commands, not the run\'s checks');
  assert.strictEqual(bad.passed, false, 'a failing run-level check fails the merge');
  await setChecks(null);
  const off = await orch.integration.merge({ task_ids: [a.id], into: into(), evaluate: false });
  assert.strictEqual(off.checks, null, 'cleared: back to nothing');
});

test('only the launching process states merge_checks, and a bad list is refused with nothing written', async () => {
  const e = await rejectsCode(orch.run.attach({ adapter_pid: process.pid, merge_checks: [{ argv: ['x'] }] }), 'E_ROLE');
  assert.match(e.message, /merge_checks/);
  for (const bad of ['npm test', [{}], [{ argv: [] }], [{ argv: ['x'], timeout_ms: 0 }], [{ argv: ['x'], shell: 1 }]]) {
    const err = await rejectsCode(op.run.attach({ adapter_pid: process.pid, merge_checks: bad }), 'E_ARGS');
    assert.match(err.message, /run\.attach: merge_checks/);
  }
  const cur = (await op.run.get({})).run;
  assert.strictEqual(cur.merge_checks, null);
});

test('a re-attach that does not mention merge_checks keeps them (the orchestrator adapter attaches after the launcher)', async () => {
  const c = counterFile();
  await setChecks([probe(c, 'a.txt')]);
  const again = await orch.run.attach({ adapter_pid: process.pid });
  assert.ok(again.run.merge_checks, 'carried');
  const relaunch = await op.run.attach({ adapter_pid: process.pid }); // the launcher passes no merge_checks when the spec and config state none
  assert.deepStrictEqual(JSON.parse(relaunch.run.merge_checks), [probe(c, 'a.txt')], 'a relaunch keeps the list the orchestrator set');
  await orch.run.setMergeChecks({ merge_checks: [probe(c, 'b.txt')], reason: 'replaces the list the run launched with' });
  const stated = await op.run.attach({ adapter_pid: process.pid, merge_checks: [probe(c, 'c.txt')] });
  assert.deepStrictEqual(JSON.parse(stated.run.merge_checks), [probe(c, 'c.txt')], 'a list the spec or config states wins');
  await setChecks(null);
});

slow('one merge runs one command once: the same command after whitespace normalisation, across the task, the run and the call', async () => {
  const repo = makeRepo(dir), c = counterFile();
  const a = await work(repo, { 'a.txt': 'a\n' }, [probe(c, 'a.txt')]);
  fs.rmSync(c, { force: true });
  await setChecks([probe(c, 'a.txt', '   ')]); // the same script with trailing spaces
  const r = await orch.integration.merge({ task_ids: [a.id], into: into(), checks: [probe(c, 'a.txt', ' ')] });
  assert.strictEqual(lines(c).length, 1, 'three spellings, one run');
  assert.strictEqual(r.checks.length, 1);
  assert.deepStrictEqual([r.checks[0].source, r.checks[0].task_ids, r.checks[0].run_level], ['integrate', [a.id], true]);
  await setChecks(null);
});

slow('node --test commands: a command whose test files another names is not run again, and each task is judged by the run of the larger one', async () => {
  const repo = makeRepo(dir), c = counterFile();
  const body = (name) => `require('node:test').test('${name}', () => { require('fs').appendFileSync(${JSON.stringify(c)}, '${name}\\n'); });\n`;
  const files = { 'a.test.cjs': body('a'), 'b.test.cjs': body('b') };
  const small = { argv: [process.execPath, '--test', 'a.test.cjs'] };
  const big = { argv: [process.execPath, '--test', './b.test.cjs', 'a.test.cjs'] };
  for (const [rel, text] of Object.entries(files)) write(repo, rel, text);
  commit(repo, 'the test files');
  const t1 = await work(repo, { 'y.txt': 'y\n' }, [small]);
  const t2 = await work(repo, { 'x.txt': 'x\n' }, [big]);
  fs.rmSync(c, { force: true });
  const r = await orch.integration.merge({ task_ids: [t1.id, t2.id], into: into() });
  assert.strictEqual(r.passed, true, JSON.stringify(r.checks));
  assert.deepStrictEqual(lines(c).sort(), ['a', 'b'], `a ran once ${r.checks.length}`);
  const tests = r.checks.filter((k) => k.argv.includes('--test'));
  assert.strictEqual(tests.length, 1, 'one check row');
  assert.deepStrictEqual([...tests[0].task_ids].sort(), [t1.id, t2.id].sort());
  assert.strictEqual(tests[0].covered.length, 1);
  assert.deepStrictEqual(tests[0].covered[0].task_ids, [t1.id]);
});

test('node --test commands that cannot be shown to cover each other stay separate runs', async () => {
  const CD = require('../../src/core/check-dedup.cjs');
  const e = (argv, ids = ['t']) => ({ argv: [process.execPath, ...argv], cwd: '/w', timeout_ms: 1000, task_ids: ids });
  const run = (list) => CD.collapse(list).length;
  assert.strictEqual(run([e(['--test', 'a.js']), e(['--test', 'a.js', 'b.js'])]), 1, 'subset');
  assert.strictEqual(run([e(['--test', 'a.js']), e(['--test', 'a.js'])]), 1, 'equal sets');
  assert.strictEqual(run([e(['--test', 'a.js', 'c.js']), e(['--test', 'a.js', 'b.js'])]), 2, 'each names a file the other lacks');
  assert.strictEqual(run([e(['--test', 'a.js']), e(['--test', 'tests/'])]), 2, 'a directory covers nothing');
  assert.strictEqual(run([e(['--test', 'a.js']), e(['--test', 'tests/*.js'])]), 2, 'a glob covers nothing');
  assert.strictEqual(run([e(['--test', '--test-name-pattern=x', 'a.js']), e(['--test', 'a.js', 'b.js'])]), 2, 'a narrowing option is never merged');
  assert.strictEqual(run([e(['--test', 'a.js']), e(['--test', '--require', 'h.cjs', 'a.js', 'b.js'])]), 2, 'a different --require is a different command');
  assert.strictEqual(run([e(['--test', '-r', 'h.cjs', 'a.js']), e(['--test', '--require=h.cjs', 'a.js', 'b.js'])]), 1, 'spellings of one --require');
  assert.strictEqual(run([e(['--test', 'a.js']), { ...e(['--test', 'a.js', 'b.js']), cwd: '/other' }]), 2, 'a different directory');
  assert.strictEqual(run([e(['--test', 'A.js']), e(['--test', 'a.js', 'b.js'])]), 2, 'letter case is not folded');
  assert.strictEqual(run([{ argv: ['npm', 'test'], cwd: '/w', timeout_ms: 1, task_ids: [] }, { argv: ['npm', 'test', 'x'], cwd: '/w', timeout_ms: 1, task_ids: [] }]), 2, 'not node --test');
});

test('check names are the whole command line, cut in the middle when long, and a repeat is numbered', () => {
  const CD = require('../../src/core/check-dedup.cjs');
  const long = (tail) => ({ argv: ['node', '--test', 'tests/mcp/a-very-long-directory-name/another-long-directory-name/some-long-test-file-name.test.cjs', tail] });
  const [x, y] = CD.labels([long('one.test.cjs'), long('two.test.cjs')], 100);
  assert.notStrictEqual(x, y, 'two commands that differ only at the end read differently');
  assert.ok(x.length <= 100 && x.endsWith('one.test.cjs') && y.endsWith('two.test.cjs'));
  assert.deepStrictEqual(CD.labels([{ argv: ['a'] }, { argv: ['a'] }]), ['a #1', 'a #2']);
  assert.strictEqual(CD.label(['C:\\Program Files\\nodejs\\node.exe', '--test', 'a b.js']), 'node.exe --test "a b.js"');
});

slow('the orchestrator sets, replaces and clears the run merge checks; the answer is the stored list, and the next merge runs it', async () => {
  const repo = makeRepo(dir), c = counterFile();
  const a = await work(repo, { 'a.txt': 'a\n' });
  const first = await orch.run.setMergeChecks({ merge_checks: [probe(c, 'a.txt')] });
  assert.deepStrictEqual([first.run_id, first.merge_checks, first.replaced], ['test-run', [probe(c, 'a.txt')], []]);
  assert.deepStrictEqual(JSON.parse((await op.run.get({})).run.merge_checks), [probe(c, 'a.txt')], 'the row holds what the answer says');
  const r = await orch.integration.merge({ task_ids: [a.id], into: into() });
  assert.strictEqual(lines(c).length, 1);
  assert.ok(r.checks.some((k) => k.run_level));
  const second = await orch.run.setMergeChecks({ merge_checks: [probe(c, 'missing.txt')] });
  assert.deepStrictEqual([second.merge_checks, second.replaced], [[probe(c, 'missing.txt')], [probe(c, 'a.txt')]]);
  for (const bad of ['npm test', [{ argv: [] }], [{ argv: ['x'], shell: 1 }]]) {
    const e = await rejectsCode(orch.run.setMergeChecks({ merge_checks: bad }), 'E_ARGS');
    assert.match(e.message, /run\.setMergeChecks: merge_checks/);
  }
  await rejectsCode(orch.run.setMergeChecks({}), 'E_ARGS');
  assert.deepStrictEqual(JSON.parse((await op.run.get({})).run.merge_checks), [probe(c, 'missing.txt')], 'a refused call changed nothing');
  const cleared = await orch.run.setMergeChecks({ merge_checks: [] });
  assert.deepStrictEqual([cleared.merge_checks, cleared.replaced], [[], [probe(c, 'missing.txt')]]);
  assert.strictEqual((await op.run.get({})).run.merge_checks, null);
});
