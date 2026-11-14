'use strict';
require('../helpers/tmp.cjs');
// hand-fix-real.test.cjs -- what the orchestrator reads, through the real adapter (the fake executable stands in for Claude Code; no real
// session starts), when it made a fix by hand (task_create with repairs) after the work's review held and nobody reviewed the fix: task_list shows the work
// `pending` with the fix named, not `holds`, and the fix's own row reads the same.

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
const { randomUUID } = require('node:crypto');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const X = randomUUID(), R1 = randomUUID();
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-hand-fix-')).split('\\').join('/');
  const data = `${dir}/data`;
  const repo = makeRepo(dir);
  const core = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, project_dir: repo });
  let n = 0;
  const handBack = async (taskId, result) => {
    const id = `w-${++n}`;
    await core.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: dir });
    const c = await openCore({ dataDir: data, caller: callerFor('worker', { worker_id: id, run_id: 'live-1' }), embed: false });
    try { await c.lease.release({ lease_id: (await core.task.assign({ task_id: taskId, worker_id: id })).new_lease.id, reason: 'done', result }); } finally { await c.close(); }
    return core.task.evaluate({ task_id: taskId, worktree: dir });
  };
  const verdict = (id, v) => handBack(id, { verdict: v, summary: 's', findings: v === 'holds' ? [] : [{ severity: 'blocking', clause: 'a', note: 'finding' }] });
  await core.task.create({ id: X, spec: 'x', acceptance: PASS });
  await handBack(X, { branch: 'b' });
  await core.task.create({ id: R1, spec: 'review x', depends_on: [X], acceptance: { verdict: true } });
  await verdict(R1, 'holds');
  const fix = await core.task.create({ spec: 'hand fix', repairs: X, depends_on: [X], acceptance: PASS }); // by hand: no plan, no recorded answer
  await handBack(fix.id, { branch: 'b' });  await core.shutdownOwner(); await core.close();
  const ad = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(ad, dir));
  await ad.initialize();
  return { ad, fixId: fix.id };
}

const rowOf = async (ad, id) => { const r = (await ad.call('task_list', {})).structuredContent; return (r.tasks || r).find((x) => x.id === id); };

test('a fix made by hand with no review reads pending with the fix named, on the work and on the fix', async (t) => {
  const { ad, fixId } = await rig(t);
  const rv = (await rowOf(ad, X)).review;
  assert.strictEqual(rv.state, 'pending', JSON.stringify(rv));
  assert.strictEqual(rv.id, R1, 'the review that held before the fix is the one named, never read as covering it');
  assert.strictEqual(rv.unreviewed_fix, fixId);
  assert.strictEqual((await rowOf(ad, fixId)).review.unreviewed_fix, fixId);
});