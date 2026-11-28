'use strict';
require('../helpers/tmp.cjs');
// views-run-scope-real.test.cjs -- the same scoping as views-run-scope.test.cjs, through the real adapter over a real store: two earlier
// runs of 20 tasks and 5 workers each, then a current run of 10 tasks and 2 workers. The core's own run_id on each row and the adapter's
// run meet here, which the pure test cannot show.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const SPEC = 'Add the retry module to lib with its tests, and keep the public API unchanged. '.repeat(4);

async function seed(data, repo, dir, runId, tasks, workers) {
  const core = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: runId }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: repo });
  for (let i = 0; i < tasks; i++) await core.task.create({ id: `${runId}-t${i}`, spec: `${SPEC} ${i}`, files_owned: [`${runId}/${i}.js`] });
  for (let i = 0; i < workers; i++) await core.worker.write({ id: `${runId}-w${i}`, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${runId}-${i}`, last_event_at: Date.now(), worktree: dir });
  await core.shutdownOwner(); await core.close();
}

test('a store with two earlier runs: the compact listing and status are the current run\'s; task_ids and view debug reach the rest', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-scope-real-')).split(path.sep).join('/');
  const data = `${dir}/data`;
  const repo = makeRepo(dir);
  await seed(data, repo, dir, 'old-1', 20, 5);
  await seed(data, repo, dir, 'old-2', 20, 5);
  await seed(data, repo, dir, 'now-1', 10, 2);
  const ad = launch({ role: 'orchestrator', run: 'now-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(ad, dir));
  await ad.initialize();

  const listed = (await ad.call('task_list', {})).structuredContent;
  const ids = listed.tasks.map((x) => x.id).sort();
  assert.deepStrictEqual(ids, Array.from({ length: 10 }, (_, i) => `now-1-t${i}`).sort());
  const size = Buffer.byteLength(JSON.stringify(listed));
  console.log(`run-scope real: compact task_list of 10 tasks beside 40 earlier ones: ${size} bytes`);
  assert.ok(size < 12000, String(size));

  const st = (await ad.call('status', {})).structuredContent;
  assert.deepStrictEqual((st.workers || []).map((w) => w.id || w.worker_id).sort(), ['now-1-w0', 'now-1-w1']);

  const one = (await ad.call('task_list', { task_ids: ['old-1-t3'] })).structuredContent;
  assert.deepStrictEqual(one.tasks.map((x) => x.id), ['old-1-t3'], 'an earlier run\'s task named by id resolves');

  const dbg = (await ad.call('task_list', { view: 'debug' })).structuredContent;
  assert.strictEqual(dbg.tasks.length, 50, 'view debug is the core\'s whole answer');
});
