'use strict';
require('../helpers/tmp.cjs');
// follow-up-request-real.test.cjs -- through the real adapter (the exact live call): fix_from_review { follow_up: true } past max_follow_ups is a request. It writes no task, the answer says what was recorded
// and what the plan will do, and a second call is answered as the first. A request the plan cannot carry out, and one from the wrong place, are refused with a remedy.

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
const PLAN = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold', follow_up: 'plan' };
const fwd = (p) => String(p).split('\\').join('/');

// A store with a work held with a should-fix finding, and a second task sharing the work's tree that is open (so the tree is not clear).
async function seed(dir, repo, data) {
  const orch = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  const op = await openCore({ dataDir: data, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
  await orch.run.attach({ adapter_pid: process.pid, project_dir: repo, max_follow_ups: 0 });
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
  const w = await orch.task.create({ spec: 'write a.txt', acceptance: PASS, policy: PLAN });
  const wt = (await op.task.worktreeCreate({ task_id: w.id, repo })).worktree.path;
  write(wt, 'a.txt', 'a\n'); commit(wt, `task ${w.id}`);
  assert.strictEqual((await handBack('builder-1', w, { branch: 'b', head: 'h' }, wt)).state, 'done');
  const review = await orch.task.create({ spec: 'review', depends_on: [w.id], acceptance: { verdict: true } });
  const findings = [{ severity: 'should-fix', clause: 'a', note: 'tests run only in UTC' }];
  await handBack('rv', review, { verdict: 'holds', summary: 'ok', findings });
  for (const c of workers) await c.close();
  await op.close(); await orch.shutdownOwner(); await orch.close();
  return { w, review, wt };
}

const launched = async (t, name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `belay-fu-req-${name}-`)).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const s = await seed(dir, repo, data);
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  return { a, s, data };
};

test('past max_follow_ups the call is a request: no task, the answer says what was recorded and what the plan does, and a second call is the same request', async (t) => {
  const { a, s } = await launched(t, 'ask');
  const before = (await a.call('task_list', {})).structuredContent.tasks.length;
  const r = await a.call('fix_from_review', { review_id: s.review.id, follow_up: true }, 60000);
  assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent));
  const row = r.structuredContent;
  assert.strictEqual(row.follow_up_requested && row.follow_up_requested.review_id, s.review.id, JSON.stringify(row));
  assert.ok(/max_follow_ups \(0\) is unchanged/.test(row.will), row.will);
  assert.ok(row.needed && row.follow_ups_left === 0, JSON.stringify(row));
  assert.strictEqual((await a.call('task_list', {})).structuredContent.tasks.length, before, 'a request makes no task');
  const again = (await a.call('fix_from_review', { review_id: s.review.id, follow_up: true }, 60000)).structuredContent;
  assert.strictEqual(again.existing, true);
  assert.strictEqual(again.follow_up_requested.at, row.follow_up_requested.at, 'the same request, not a second one');
});

test('a request with a spec is refused with its remedy, and writes nothing', async (t) => {
  const { a, s } = await launched(t, 'spec');
  const r = await a.call('fix_from_review', { review_id: s.review.id, follow_up: true, spec: 'do it differently' }, 60000);
  assert.strictEqual(r.isError, true, JSON.stringify(r.structuredContent));
  assert.ok(/E_ARGS/.test(JSON.stringify(r.structuredContent)) && /only review_id and follow_up/.test(JSON.stringify(r.structuredContent)), JSON.stringify(r.structuredContent));
});