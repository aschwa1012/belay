'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// batch-answer-real.test.cjs — the answer the orchestrator actually receives from task_create, through the real adapter with its views, in the
// exact shape of a live call: ONE batch with merge_checks at the top level, four tasks, three with worktree: true and a dependent without it, no
// policy key (the run's default plan). A paid live run found the viewed answer carried only `tasks`: agents and the merge_checks echo were
// built by the core and the adapter and dropped by the view. The core tests (task-schedule.test.cjs) never saw it.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');
const { callerFor } = require('../core/helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/'); // the plan below spawns a coder: it starts this stand-in, never a real session
const DEFAULT_PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, fix: 'builder', integrate: 'on_hold', follow_up: 'plan' };
const CHECKS = [{ argv: ['node', '--test', 'tests/a.test.cjs'] }];
const ACC = { files_within_owned: true };

// A sandbox repository and a data dir whose run `live-1` is attached with the default plan, then the real adapter on it.
async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-batch-answer-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const core = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: repo, policy_default: DEFAULT_PLAN });
  await core.shutdownOwner(); await core.close(); // the adapter below elects its own owner
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir)); // waits for the adapter to exit, then removes the sandbox without ever failing the test on a busy directory
  await a.initialize();
  return a;
}

test('a batch task_create answers agents and the merge_checks echo beside its tasks (the exact live call)', async (t) => {
  const a = await rig(t);
  const r = await a.call('task_create', { merge_checks: CHECKS, tasks: [
    { id: 'one', spec: 'first piece', acceptance: ACC, files_owned: ['one.txt'], worktree: true },
    { id: 'two', spec: 'second piece', acceptance: ACC, files_owned: ['two.txt'], worktree: true },
    { id: 'three', spec: 'third piece', acceptance: ACC, files_owned: ['three.txt'], worktree: true },
    { id: 'four', spec: 'after the others', acceptance: ACC, files_owned: ['four.txt'], depends_on: ['one', 'two', 'three'] },
  ] });
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent));
  const out = r.structuredContent;
  assert.deepStrictEqual(out.tasks.map((x) => x.id), ['one', 'two', 'three', 'four']);
  assert.ok(out.agents, 'agents is in the answer the orchestrator reads: ' + Object.keys(out));
  assert.deepStrictEqual([out.agents.builders, out.agents.reviewers], [4, 4], 'the default plan spawns a builder and a reviewer for each of the four');
  assert.deepStrictEqual(out.agents.per_follow_up, { builders: 1, reviewers: 1 });
  assert.strictEqual(typeof out.agents.live_workers, 'number');
  assert.deepStrictEqual(out.merge_checks, CHECKS, 'the orchestrator is told its merge check was set');
  assert.ok(out.tasks[0].start && out.tasks[3].start.startsWith('after'), 'each row still says when it can start');
});

test('a single create and an amend carry agents too', async (t) => {
  const a = await rig(t);
  const one = (await a.call('task_create', { id: 'solo', spec: 'one piece', acceptance: ACC, files_owned: ['solo.txt'] })).structuredContent;
  assert.deepStrictEqual([one.id, one.agents.builders, one.agents.reviewers], ['solo', 1, 1]);
  const amended = (await a.call('task_create', { id: 'solo', amend: true, policy: { build: { worker: 'w-named' } } })).structuredContent;
  assert.deepStrictEqual([amended.agents.builders, amended.agents.reviewers], [0, 1], 'the stated build names a worker (no builder spawned); the review still comes from the run default');
  const withAcc = (await a.call('task_create', { id: 'solo', amend: true, acceptance: { files_within_owned: true, commands: [{ argv: ['node', '-e', '0'] }] } })).structuredContent;
  assert.ok(Array.isArray(withAcc.replaced) || withAcc.acceptance, 'an acceptance amend answers as before');
});

test('view debug keeps every top-level fact of a batch as well', async (t) => {
  const a = await rig(t);
  const out = (await a.call('task_create', { view: 'debug', merge_checks: CHECKS, tasks: [{ id: 'dbg', spec: 'x', acceptance: ACC, files_owned: ['dbg.txt'] }] })).structuredContent;
  assert.ok(out.agents && out.merge_checks && Array.isArray(out.tasks), Object.keys(out).join(','));
});
