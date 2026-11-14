'use strict';
require('../helpers/tmp.cjs');
// sharer-held-real.test.cjs -- what the orchestrator reads, through the real adapter (the fake executable stands in for Claude Code; no real session
// starts), when it integrates task A whose branch carries the commits of task B, B's review refuted: integrate is refused with a text that names B, its
// state, why it is not held and the way out; nothing is merged; task_list shows A done and not merged and B refuted and not merged via A.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');
const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const { randomUUID } = require('node:crypto');
const A = randomUUID(), B = randomUUID(), RB = randomUUID(); // full-length ids, as a run has
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-sharer-held-')).split('\\').join('/');
  const data = `${dir}/data`;
  const repo = makeRepo(dir);
  const core = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: repo });
  let n = 0;
  const handBack = async (taskId, worktree, result) => {
    const id = `w-${++n}`;
    await core.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree });
    const c = await openCore({ dataDir: data, caller: callerFor('worker', { worker_id: id, run_id: 'live-1' }), embed: false });
    try { await c.lease.release({ lease_id: (await core.task.assign({ task_id: taskId, worker_id: id })).new_lease.id, reason: 'done', result }); } finally { await c.close(); }
  };
  const a = await core.task.worktreeCreate({ task_id: (await core.task.create({ id: A, spec: 'a', acceptance: PASS })).id });
  const tree = a.worktree.path;
  write(tree, 'a.txt', 'a\n'); commit(tree, A);
  await handBack(A, tree, { branch: 'b' });
  await core.task.evaluate({ task_id: A });
  await core.task.create({ id: B, spec: 'b', acceptance: PASS, tree_of: A, depends_on: [A] });
  write(tree, 'b.txt', 'b\n'); commit(tree, B);
  await handBack(B, tree, { branch: 'b' });
  await core.task.evaluate({ task_id: B });
  await core.task.create({ id: RB, spec: 'review b', depends_on: [B], acceptance: { verdict: true } });
  await handBack(RB, dir, { verdict: 'refuted', summary: 'no', findings: [] });
  await core.task.evaluate({ task_id: RB, worktree: dir });
  await core.shutdownOwner(); await core.close();
  const ad = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(ad, dir));
  await ad.initialize();
  return ad;
}

test('integrate of A is refused naming B, and task_list shows neither merged', async (t) => {
  const ad = await rig(t);
  const r = await ad.call('integrate', { task_ids: [A] });
  assert.strictEqual(r.isError, true);
  const text = JSON.stringify(r.structuredContent || r.content);
  assert.match(text, /E_PRECONDITION/);
  assert.ok(text.includes(B), 'names the sharer');
  assert.match(text, /not held/);
  assert.match(text, /refuted/);
  assert.match(text, /list it in task_ids/); assert.doesNotMatch(text, /cancel/, 'a done task cannot be cancelled'); assert.ok(text.includes('; sharer ' + B), 'the sharer id is the last word, whole');
  const forced = await ad.call('integrate', { task_ids: [A], force: true, reason: 'merge anyway' });
  assert.strictEqual(forced.isError, true, 'force admits a task that is not done, never a sharer that is not held');
  const rows = (await ad.call('task_list', {})).structuredContent;
  const all = rows.tasks || rows;
  const row = (id) => (Array.isArray(all) ? all.find((x) => x.id === id) : null);
  assert.ok(row(A) && row(B), JSON.stringify(rows));
  for (const id of [A, B]) assert.doesNotMatch(JSON.stringify(row(id)), /merged via|"state":"merged"|"via"/);
  assert.match(JSON.stringify(row(B)), /refuted/);
});
