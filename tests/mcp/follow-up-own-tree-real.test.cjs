'use strict';
require('../helpers/tmp.cjs');
// follow-up-own-tree-real.test.cjs -- through the real adapter (the exact live call): the orchestrator's own fix_from_review { follow_up: true } gets a tree of its own, so the rule that a
// work's tree takes one follow-up at a time (which belongs to the plan's same-tree follow-ups) does not apply to it, even on a tree that is not clear. Pinned: it is answered, not refused.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { callerFor } = require('../core/helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };
const fwd = (p) => String(p).split('\\').join('/');

// A store with a work held with a should-fix finding, and a second task sharing the work's tree that is open (so the tree is not clear).
async function seed(dir, repo, data) {
  const orch = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  const op = await openCore({ dataDir: data, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 3 });
  const h = orch.harness();
  const workers = [];
  const handBack = async (workerId, task, result, tree) => {
    await orch.worker.write({ id: workerId, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${workerId}`, last_event_at: Date.now(), worktree: tree || dir });
    const w = await openCore({ dataDir: data, caller: callerFor('worker', { worker_id: workerId, run_id: 'live-1' }), embed: false });
    workers.push(w);
    const a = await orch.task.assign({ task_id: task.id, worker_id: workerId });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
    return h.task.evaluate({ task_id: task.id, ...(tree ? { worktree: tree } : { worktree: dir }), trigger: 'release' });
  };
  const w = await orch.task.create({ spec: 'write a.txt', acceptance: PASS });
  const wt = (await op.task.worktreeCreate({ task_id: w.id, repo })).worktree.path;
  write(wt, 'a.txt', 'a\n'); commit(wt, `task ${w.id}`);
  assert.strictEqual((await handBack('builder-1', w, { branch: 'b', head: 'h' }, wt)).state, 'done');
  const review = await orch.task.create({ spec: 'review', depends_on: [w.id], acceptance: { verdict: true } });
  const findings = [{ severity: 'should-fix', clause: 'a', note: 'tests run only in UTC' }];
  await handBack('rv', review, { verdict: 'holds', summary: 'ok', findings });
  const v = await orch.task.create({ spec: 'write v.txt', acceptance: PASS, tree_of: w.id }); // open, in the work's tree
  for (const c of workers) await c.close();
  await op.close(); await orch.shutdownOwner(); await orch.close();
  return { w, v, review, wt };
}

test('the orchestrator\'s own follow-up request on a tree that is not clear is answered with a tree of its own', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-fu-own-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const s = await seed(dir, repo, data);
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  const listed = (await a.call('task_list', {})).structuredContent.tasks;
  assert.ok(listed.some((x) => x.id === s.v.id && x.state === 'open'), 'the sharing task is open: the tree is not clear');
  const r = await a.call('fix_from_review', { review_id: s.review.id, follow_up: true }, 60000);
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent));
  const row = r.structuredContent;
  assert.ok(row.follows_up || row.id, JSON.stringify(row));
  const got = (await a.call('task_get', { task_id: row.id, view: 'debug' })).structuredContent;
  const tree = got.worktree || row.worktree;
  assert.ok(tree && tree.path, 'a tree');
  assert.notStrictEqual(fwd(tree.path), fwd(s.wt), 'not the work\'s tree');
  assert.ok(tree.inherited_from == null, 'a tree of its own, not an inherited one');
});
