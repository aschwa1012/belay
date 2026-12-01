'use strict';
require('../helpers/tmp.cjs');
// pause-authority.test.cjs — who may lift a pause, and how long the pause tools may take. Over a real RunManager and the fake Claude:
//   - the orchestrator resumes only a worker the orchestrator paused; a worker the operator parked, and any worker under a paused run
//     (the operator's, a budget's, an embedder failure's), stay parked, with a refusal that names who holds the pause and what the operator does;
//   - the operator's own call (the manager's resume as the CLI reaches it) may resume anything;
//   - worker_pause of a worker the operator already parked is a no-op that says so;
//   - the tools' own bound sits under MCP_TOOL_TIMEOUT.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRunManager } = require('../../src/run/index.cjs');
const { createPauseTools } = require('../../src/mcp/pause-tools.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));
const CALLER = { role: 'orchestrator', pid: 4242 };

async function rig(t, { runPaused = null } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pauth-'));
  fs.mkdirSync(path.join(d, 'wt'));
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId: 'run-pauth', paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS } });
  t.after(async () => { await m.shutdown().catch(() => {}); try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } });
  const calls = [];
  const state = { runPaused };
  const callCore = async (name, args) => {
    calls.push(name);
    if (name === 'worker.get') return core.worker.get(args);
    if (name === 'task.get') return core.task.get(args);
    if (name === 'run.get') return { run: { id: 'run-pauth', paused_at: state.runPaused ? 1 : null, paused_by: state.runPaused, ended_at: null } }; // the row, so an interactive run is refused too
    throw new Error(`unexpected ${name}`);
  };
  const tools = createPauseTools({ manager: async () => m, caller: CALLER, callCore });
  await m.spawn({ substrate: 'claude-code', worktree: fwd(path.join(d, 'wt')), prompt: 'one', worker_id: 'w1' });
  await m._waitTurn('w1', 20000);
  return { m, core, tools, state, calls };
}
const refusal = (p) => p.then((x) => ({ unexpected: x }), (e) => ({ code: e.code, detail: e.detail, message: e.message }));

test('a worker the operator parked is not resumed by the orchestrator; the operator\'s own resume works', async (t) => {
  const { m, core, tools } = await rig(t);
  await m.pause({ worker_id: 'w1', by: 'operator:77' });
  const e = await refusal(tools.resume({ worker_id: 'w1' }));
  assert.equal(e.code, 'E_PAUSED');
  assert.match(e.message, /was paused by operator:77.*resumes only a worker it paused itself.*belay resume w1/);
  assert.deepEqual([e.detail.paused_by, e.detail.resumable_by], ['operator:77', 'operator']);
  assert.equal((await core.worker.get({ worker_id: 'w1' })).state, 'paused', 'nothing was relaunched');
  assert.equal((await m.resume({ worker_id: 'w1', by: 'operator:77' })).resumed, true, 'the operator may resume anything');
});

test('worker_pause of a worker the operator already parked is a no-op that says who holds it and that only the operator resumes it', async (t) => {
  const { m, tools } = await rig(t);
  await m.pause({ worker_id: 'w1', by: 'operator:77' });
  const a = await tools.pause({ worker_id: 'w1' });
  assert.deepEqual([a.paused, a.already, a.paused_by], [true, true, 'operator:77']);
  assert.match(a.note, /already paused by operator:77; nothing was done\. Only the operator can resume it \(belay resume w1\)/);
  assert.equal((await refusal(tools.resume({ worker_id: 'w1' }))).code, 'E_PAUSED', 'and the pause call did not make it the orchestrator\'s');
});

test('a worker the orchestrator paused is resumed by the orchestrator, and its own repeat pause says already without the operator wording', async (t) => {
  const { tools } = await rig(t);
  const a = await tools.pause({ worker_id: 'w1' });
  assert.equal(a.paused_by, 'orchestrator:4242');
  const again = await tools.pause({ worker_id: 'w1' });
  assert.equal(again.already, true);
  assert.doesNotMatch(again.note, /Only the operator/);
  assert.equal((await tools.resume({ worker_id: 'w1' })).resumed, true);
});

for (const cause of ['operator:1', 'operator:1 [budget (run $5.00)]', 'operator:1 [embedder-failure (kaput)]']) {
  test(`a paused run (${cause}) is never lifted from worker_resume, even for a worker the orchestrator paused; nothing is relaunched`, async (t) => {
    const { m, core, tools, state } = await rig(t);
    await tools.pause({ worker_id: 'w1' }); // the orchestrator's own pause, before the run was paused
    state.runPaused = cause;
    const e = await refusal(tools.resume({ worker_id: 'w1' }));
    assert.equal(e.code, 'E_PAUSED');
    assert.match(e.message, new RegExp(`the run is paused \\(${cause.replace(/[$()[\]]/g, '\\$&')}\\).*does not lift a run pause.*The operator lifts it: belay resume run-pauth`));
    assert.deepEqual([e.detail.paused_by, e.detail.resumable_by, e.detail.run_id], [cause, 'operator', 'run-pauth']);
    assert.equal((await core.worker.get({ worker_id: 'w1' })).state, 'paused');
    assert.equal(m._worker('w1').child, null, 'no process');
    state.runPaused = null; // the operator lifted it: the orchestrator's own pause is resumable again
    assert.equal((await tools.resume({ worker_id: 'w1' })).resumed, true);
  });
}

test('the pause tools\' bound sits under MCP_TOOL_TIMEOUT: a park that outlives it answers in_flight at the bound, not at 100 s', async () => {
  const never = new Promise(() => {});
  const manager = async () => ({ _worker: () => null, pause: () => never, resume: () => never });
  const tools = createPauseTools({ manager, caller: CALLER, env: { MCP_TOOL_TIMEOUT: '11500' } }); // 11.5 s - 10 s margin = 1.5 s
  const t0 = Date.now();
  const p = await tools.pause({ worker_id: 'w1' });
  const ms = Date.now() - t0;
  assert.deepEqual([p.paused, p.in_flight], [false, true]);
  assert.ok(ms >= 1400 && ms < 5000, `answered after ${ms} ms, under the client's limit`);
  const r = await tools.resume({ worker_id: 'w1' });
  assert.deepEqual([r.resumed, r.in_flight], [false, true]);
});

test('without MCP_TOOL_TIMEOUT the bound is the tool\'s own 100 s; a short client limit never goes under 1 s', async () => {
  const never = new Promise(() => {});
  const manager = async () => ({ _worker: () => null, pause: () => never });
  const tools = createPauseTools({ manager, caller: CALLER, budgetMs: 1200, env: { MCP_TOOL_TIMEOUT: '5000' } });
  const t0 = Date.now();
  await tools.pause({ worker_id: 'w1' });
  assert.ok(Date.now() - t0 >= 950, 'the floor is 1 s');
});

test('a Codex wording replaces only the refusals a Codex substrate explains; another error stands', async () => {
  const codexWorker = { substrate: 'codex', state: 'idle' };
  const busy = Object.assign(new Error('worker w1 is busy'), { code: 'E_BUSY', detail: { op: 'stop' } });
  const manager = async () => ({ _worker: () => (calls++ ? codexWorker : null), resume: async () => { throw busy; } });
  let calls = 0;
  const tools = createPauseTools({ manager, caller: CALLER });
  const e = await refusal(tools.resume({ worker_id: 'w1' }));
  assert.equal(e.code, 'E_BUSY', 'an E_BUSY for a Codex worker is not rewritten to advice that would be refused too');
});

test('worker_stop then worker_restart cannot lift a pause that is not the orchestrator\'s: the stop is refused, the worker stays parked, the restart names the operator', async (t) => {
  const { m, core, tools } = await rig(t);
  await m.pause({ worker_id: 'w1', by: 'operator:77' });
  const s = await refusal(tools.guardStop('w1'));
  assert.equal(s.code, 'E_PAUSED');
  assert.match(s.message, /paused by operator:77, not by the orchestrator.*belay resume w1.*belay worker stop w1/);
  assert.deepEqual([s.detail.paused_by, s.detail.resumable_by], ['operator:77', 'operator']);
  const r = await refusal(m.restart({ worker_id: 'w1' }));
  assert.equal(r.code, 'E_PAUSED');
  assert.match(r.message, /not the orchestrator's pause: the operator resumes it first \(belay resume w1\)/);
  assert.equal((await core.worker.get({ worker_id: 'w1' })).state, 'paused');
  assert.equal((await m.stop({ worker_id: 'w1', mode: 'graceful' })).worker_id, 'w1', 'the operator\'s own stop (the CLI) still works');
});

test('a worker parked by a run pause (budget) is guarded the same way; the orchestrator\'s own pause may be stopped', async (t) => {
  const { m, tools } = await rig(t);
  await m.pause({ worker_id: 'w1', by: 'operator:1 [budget (run $5.00)]' });
  assert.equal((await refusal(tools.guardStop('w1'))).code, 'E_PAUSED');
  await m.resume({ worker_id: 'w1', by: 'operator:1' });
  await tools.pause({ worker_id: 'w1' });
  assert.equal(await tools.guardStop('w1'), undefined, 'its own pause: the stop may go ahead');
});

test('the resumed task note states only what is known about the lease', async () => {
  const lease = (o) => ({ id: 'l1', holder: 'w1', holder_role: 'worker', released_at: null, expires_at: Date.now() + 60000, ...o });
  const say = async (l, unreadable = false) => {
    const manager = async () => ({ _worker: () => ({ taskId: 't1', substrate: 'claude-code', state: 'running' }), resume: async () => ({ resumed: true }) });
    const callCore = async (n) => {
      if (n === 'run.get') return { run: { id: 'r', paused_at: null } };
      if (n === 'worker.get') return { state: 'paused', paused_by: 'orchestrator:4242' };
      if (unreadable) throw new Error('x');
      return { lease: l };
    };
    return (await createPauseTools({ manager, caller: CALLER, callCore }).resume({ worker_id: 'w1' })).task.note;
  };
  assert.match(await say(lease({})), /holds the task's lease \(it renews it while it runs\)/);
  assert.match(await say(lease({ expires_at: 1 })), /expired at 1; it is still the task's lease.*renewed on the worker's next keepalive tick.*hand-back is accepted/);
  assert.match(await say(lease({ released_at: 5 })), /released \(a hand-back may already have landed\)/);
  assert.match(await say(lease({ holder: 'w2' })), /held by worker w2, not this worker/);
  assert.match(await say(null), /has no lease now/);
  assert.match(await say(null, true), /could not be read/);
});
