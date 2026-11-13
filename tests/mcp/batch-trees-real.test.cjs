'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// batch-trees-real.test.cjs — a batch of ten tasks that each ask for a tree, through the real adapter (the exact live call). It used to be refused past four
// trees; now it is accepted in one call. When the call's time runs out the trees not yet made are not an error: those tasks are written without one and
// each answer says so. The time is squeezed through MCP_TOOL_TIMEOUT (the call's budget is that less 10 s), so one tree fits and the other nine do not.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');
const { callerFor } = require('../core/helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const DEFAULT_PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder', integrate: 'on_hold', follow_up: 'plan' };
const ACC = { files_within_owned: true };
const ten = () => Array.from({ length: 10 }, (_, i) => ({ id: `tr-${i}`, spec: `piece ${i}`, acceptance: ACC, files_owned: [`tr/${i}.txt`], worktree: true }));

async function rig(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-batch-trees-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const core = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: repo, policy_default: DEFAULT_PLAN });
  await core.shutdownOwner(); await core.close(); // the adapter below elects its own owner
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE, ...env } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  return { a, repo };
}
const belayBranches = (repo) => cp.execFileSync('git', ['-C', repo, 'branch', '--list', 'belay/*'], { encoding: 'utf8' }).split('\n').map((s) => s.replace(/^[*+ ]+/, '').trim()).filter(Boolean);

test('ten tasks that each ask for a tree are accepted in one call, each with its tree', async (t) => {
  const { a, repo } = await rig(t);
  const r = await a.call('task_create', { tasks: ten() }, 120000);
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent));
  const out = r.structuredContent;
  assert.strictEqual(out.tasks.length, 10);
  assert.ok(out.tasks.every((x) => x.worktree && x.worktree.path && x.plan_notice === undefined), 'every task has its tree and none carries a notice');
  assert.strictEqual(belayBranches(repo).length, 10);
});

test('when the call has time for one tree the other nine tasks are written without one and each answer says belay makes it at the build', async (t) => {
  const { a, repo } = await rig(t, { MCP_TOOL_TIMEOUT: '11000' }); // the call's budget is 1 s: one tree, then no time for another
  const r = await a.call('task_create', { tasks: ten() }, 120000);
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent));
  const rows = r.structuredContent.tasks;
  assert.deepStrictEqual(rows.map((x) => x.id), ten().map((x) => x.id));
  assert.ok(rows[0].worktree && rows[0].worktree.path, 'the first task has its tree');
  assert.strictEqual(rows[0].plan_notice, undefined);
  for (const x of rows.slice(1)) {
    assert.ok(!x.worktree, `${x.id} has none`);
    assert.strictEqual(x.plan_notice, `no tree was made for ${x.id} in this call (1 of the 10 trees asked for fit its time); belay makes belay/${x.id}'s tree when its build starts, cut from the repository's head as it is then (the run's integration branch when the task depends on merged work)`);
  }
  assert.deepStrictEqual(belayBranches(repo), ['belay/tr-0'], 'one tree and branch on disk');
  const listed = (await a.call('task_list', {})).structuredContent.tasks;
  assert.strictEqual(listed.length, 10, 'and all ten rows are written');
});
