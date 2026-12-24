'use strict';
// task-shape.test.cjs - the forms of `commands` and `files_owned` belay can use: any other is refused when the task is made, a task stored
// in such a form from before is never done on the strength of checks that did not run, and "." owns the whole tree.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');

const { openCore } = core('index.cjs');
const rows = core('rows.cjs');
const { within } = core('evaluate.cjs');
const { overlaps } = core('task-holds.cjs');

let dir, repo, orch;
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', windowsHide: true });
const PASS = { argv: [process.execPath, '-e', '0'] };

before(async () => {
  dir = sandbox();
  repo = `${dir}/repo`;
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'base');
  orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
});
after(async () => { try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(dir); } });

test('task.create and an amend refuse commands belay cannot run, naming the form, and write nothing', async () => {
  const t = await orch.task.create({ spec: 'work', acceptance: { commands: [PASS] } });
  const count = async () => (await orch.task.list({})).tasks.length;
  const n = await count();
  for (const commands of ['npm test', PASS, ['npm test'], [['npm', 'test']], [{ argv: 'npm test' }], [{ argv: [] }], [PASS, { argv: ['node', 1] }], [{ ...PASS, cwd: 3 }]]) {
    const bad = (e) => e.code === 'E_ARGS' && e.message.includes('commands: [{ argv: [');
    await assert.rejects(orch.task.create({ spec: 'x', acceptance: { commands, files_within_owned: true } }), bad, JSON.stringify(commands));
    await assert.rejects(orch.task.create({ id: t.id, amend: true, acceptance: { commands } }), bad, JSON.stringify(commands));
  }
  assert.strictEqual(await count(), n);
  for (const commands of [[], null, [{ ...PASS, cwd: null, timeout_ms: '5000' }]]) await orch.task.create({ spec: 'x', acceptance: { commands } });
});

test('a pattern in files_owned is refused; names that only look like one are kept', async () => {
  for (const p of ['src/**', '*.js', 'src/a?.js']) {
    await assert.rejects(orch.task.create({ spec: 'x', files_owned: ['lib', p] }), (e) => e.code === 'E_ARGS' && e.message.includes('plain paths'), p);
  }
  const names = ['app/[id]/page.tsx', 'app/[[...slug]]', 'app/(shop)/+page.ts', 'app/@modal', 'app/{x}', '!odd'];
  assert.deepStrictEqual((await orch.task.create({ spec: 'x', files_owned: names })).files_owned, names);
});

test('"." owns every file of the tree, and nothing outside it', () => {
  for (const dot of ['.', './', '.\\']) {
    assert.ok(within('src/a.js', [dot]) && overlaps(dot, 'src') && overlaps('src', dot), dot);
    for (const out of ['C:/other/a.js', '/other/a.js', '../a.js']) assert.ok(!within(out, [dot]) && !overlaps(dot, out), `${dot} ${out}`);
  }
  assert.ok(!within('src/a.js', ['']) && !within('src/a.js', ['/']));
});

test('a task stored in an old form loads, is not done until its commands are amended, and what is made from it may repeat its form', async () => {
  const old = await orch.task.create({ spec: 'old', files_owned: ['keep'], acceptance: { files_within_owned: true } });
  const acceptance = { commands: 'npm test', files_within_owned: true }, files_owned = ['src/**'];
  rows.append(orch.owner.store, 'task', { ...rows.current(orch.owner.store, 'task', old.id), acceptance, files_owned }, 'test');
  assert.deepStrictEqual((await orch.task.get({ task_id: old.id })).files_owned, files_owned);

  const judged = await orch.task.evaluate({ task_id: old.id, worktree: repo });
  assert.deepStrictEqual([judged.state, judged.results.executable], ['open', false]);
  assert.match(judged.results.checks[0].detail.reason, /amend/);

  const fix = await orch.task.create({ spec: 'fix', repairs: old.id, depends_on: [old.id], acceptance, files_owned });
  assert.deepStrictEqual([fix.acceptance, fix.files_owned], [acceptance, files_owned]);
  await assert.rejects(orch.task.create({ spec: 'fix', repairs: old.id, files_owned: ['lib/**'] }), (e) => e.code === 'E_ARGS');

  await orch.task.create({ id: old.id, amend: true, acceptance: { commands: [PASS] } });
  assert.strictEqual((await orch.task.evaluate({ task_id: old.id, worktree: repo })).state, 'done');
});
