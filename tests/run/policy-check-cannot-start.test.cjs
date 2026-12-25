'use strict';
require('../helpers/tmp.cjs');
// policy-check-cannot-start.test.cjs — a check whose command cannot start (core/check-start.cjs) spends no fix round and is no builder's: E5 names the command and the way out at
// once, for a task's own check and for a merge check. Real core, executor and watcher (policy-matrix-env.cjs); a command no machine has.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');
const CS = require('../../src/core/check-start.cjs');
const EX = require('../../src/run/explain.cjs');

const test = guarded(nodeTest);
const NO = { argv: ['belay-no-such-tool', 'test'], timeout_ms: 20000 };
const names = (out) => out.steps.map((s) => [s.step, s.task_id, s.outcome]);

test('which failures are a command that cannot start: a bare name not found and a .cmd file, not a path the work may make', () => {
  const c = (argv0, spawn_error, over = {}) => ({ kind: 'command', argv: [argv0, 'x'], executable: false, passed: false, detail: { spawn_error }, ...over });
  assert.deepStrictEqual([c('pnpm', 'ENOENT'), c('bin/tool.cmd', 'EINVAL'), { ...c('tsc', null), spawn_error: 'ENOENT' }].map(CS.noStart), ['pnpm', 'bin/tool.cmd', 'tsc'], 'a results row and an integration row');
  assert.deepStrictEqual([c('./build/tool', 'ENOENT'), c('pnpm', 'cwd does not exist: C:/gone'), c('node', null, { executable: true, exit_code: 1 })].map(CS.noStart), [null, null, null]);
});

// What Node v24.19.0 on Windows answers, measured with a spawn like belay's (no shell, hidden window); the rule in check-start.cjs is written from it:
//   command                          code     how it comes      errno
//   ./tool  (sh script, no suffix)   ENOENT   'error' event     -4058
//   ./test.sh                        EFTYPE   thrown by spawn   -4028
//   ./run.cmd                        EINVAL   thrown by spawn   -4071
//   ./run.ps1                        EFTYPE   thrown by spawn   -4028
//   ./not-there                      ENOENT   'error' event     -4058   (told from ./tool only by looking for the file)
//   belay-no-such-tool               ENOENT   'error' event     -4058
test('a script given by a path does not start on Windows, and the check records it; a path with nothing there is left to the builder', async () => {
  const at = (there, platform = 'win32') => CS.scriptError('node_modules/.bin/vitest', 'C:/t', 'ENOENT', platform, (p) => there.some((x) => p.replace(/\\/g, '/').endsWith(x)));
  assert.deepStrictEqual([at(['.bin/vitest']), at(['.bin/vitest.cmd']), at([]), at(['.bin/vitest'], 'linux')], [CS.SCRIPT, CS.SCRIPT, 'ENOENT', 'ENOENT']);
  const ext = (name, code, there = true) => CS.scriptError(name, 'C:/t', code, 'win32', () => there);
  assert.deepStrictEqual([ext('scripts/test.sh', 'EFTYPE'), ext('build/tool.exe', 'EFTYPE'), ext('scripts/test.sh', 'EFTYPE', false)], [CS.SCRIPT, 'EFTYPE', 'EFTYPE'], 'a broken program is the builder\'s');
  if (process.platform !== 'win32') return;
  const { sandbox, cleanup } = require('../core/helpers.cjs'), fs = require('node:fs'), dir = sandbox();
  try { // the real spawn: what npm puts in node_modules/.bin
    fs.mkdirSync(`${dir}/node_modules/.bin`, { recursive: true });
    fs.writeFileSync(`${dir}/node_modules/.bin/tool`, '#!/bin/sh\nexit 0\n'); fs.writeFileSync(`${dir}/node_modules/.bin/tool.cmd`, '@exit /b 0\r\n');
    fs.writeFileSync(`${dir}/test.sh`, '#!/bin/sh\nexit 0\n'); fs.writeFileSync(`${dir}/run.ps1`, 'exit 0\r\n');
    const argv0 = ['node_modules/.bin/tool', './test.sh', './run.ps1', 'node_modules/.bin/tool.cmd', './not-there'];
    const checks = await require('../../src/core/evaluate.cjs').runAcceptance({ commands: argv0.map((a) => ({ argv: [a], timeout_ms: 20000 })) }, dir, null);
    assert.deepStrictEqual(checks.map(CS.noStart), [...argv0.slice(0, 4), null], JSON.stringify(checks.map((c) => [c.argv, c.executable, c.detail.spawn_error])));
  } finally { cleanup(dir); }
});

test('a task check that cannot start wakes the orchestrator at once, and an amended acceptance lets the plan go on', async () => {
  const e = await M.env({ label: 'check-no-start' });
  try {
    const { task, row } = await M.workDone(e, 'w', { acceptance: { commands: [NO] } });
    assert.strictEqual(row.state, 'released');
    const w = M.expectOne(await e.poll(), { exception: 'E5', field: 'none', task_id: task.id, trigger: await M.tref(e, task.id), key: `${task.id}@${await M.evaluatedAt(e, task.id)}` });
    assert.match(w.text, /Check "belay-no-such-tool" cannot start.*Amend the acceptance, then task_evaluate\./);
    assert.match(EX.reason(EX.halts(e.watcher.active(), await M.rowsOf(e), M.RUN)), /acceptance amend to a command that can start/);
    assert.deepStrictEqual(names(await e.tick()), [], 'no round for the builder');
    await e.orch.task.create({ id: task.id, amend: true, acceptance: M.PASS });
    assert.strictEqual((await e.orch.task.evaluate({ task_id: task.id, worktree: e.dir })).state, 'done');
    await e.worker('rv');
    assert.deepStrictEqual(names(await e.tick()), [['review', task.id, 'done']]);
  } finally { await e.close(); }
});

test('a merge check that cannot start makes no fix task; once it is replaced, the same integrate call runs the new one and lifts the halt', async () => {
  const e = await M.env({ label: 'merge-check-no-start' });
  try {
    const repo = makeRepo(e.dir);
    await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
    await e.orch.run.setMergeChecks({ merge_checks: [NO] });
    const t = await e.orch.task.create({ id: 'W', spec: 'write a.txt', acceptance: M.PASS, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', 'a\n'); commit(wt, 'the work');
    assert.strictEqual((await M.handBack(e, 'build-w', t, undefined, wt)).state, 'done');
    await M.reviewed(e, t, 'w', 'holds');
    assert.deepStrictEqual(names(await e.tick()), [['integrate', 'W', 'done']]);
    const [i] = (await e.h.integration.list({})).integrations;
    const w = M.expectOne(await e.poll(), { exception: 'E5', field: 'merge', task_id: 'W', trigger: { table: 'integration', id: i.id }, key: i.id });
    assert.match(w.text, /Check "belay-no-such-tool" cannot start.*Replace merge_checks.*, then integrate\./);
    assert.deepStrictEqual([names(await e.tick()), M.fixesOf(e, 'W')], [[], []], 'no fix task');
    const words = async () => { await e.poll(); return EX.reason(EX.halts(e.watcher.active(), await M.rowsOf(e), M.RUN)); };
    assert.match(await words(), /once merge_checks .*can start/);
    await e.orch.run.setMergeChecks({ merge_checks: M.FAIL.commands });
    assert.strictEqual((await e.orch.integration.merge({ task_ids: ['W'] })).passed, false);
    assert.match(await words(), /task_create tree_of it, task_assign, then integrate/, 'the new check failed: the repair is the orchestrator\'s');
    await e.orch.run.setMergeChecks({ merge_checks: M.PASS.commands });
    const again = await e.orch.integration.merge({ task_ids: ['W'] });
    assert.deepStrictEqual([again.existing === true, again.passed], [false, true], 'checked again, not answered with the old merge');
    await e.poll();
    assert.ok(!(await M.halted(e)).has('W'), 'the halt is lifted');
  } finally { await e.close(); }
});
