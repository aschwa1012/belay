'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// codex-stop-idle.test.cjs — a Codex worker is one process per turn, so between turns its row is `idle` and it has no process by design. A stop of it
// finishes it (row `stopped`, `stopped_by` named by the caller's code, the thread kept so a restart resumes it) instead of answering "nothing was stopped".
// Real run manager over the fake Codex executable; a death stays a death.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const FAKE_CODEX = path.join(__dirname, 'fakes', 'fake-codex.cjs').split(path.sep).join('/');

async function until(f, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for the event'); await new Promise((r) => setTimeout(r, 25)); }
}

async function withCodex(id, f, { gated = false } = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cxstop-')).split(path.sep).join('/');
  const worktree = `${data}/wt`;
  fs.mkdirSync(worktree, { recursive: true });
  const gate = `${data}/turn.gate`;
  if (gated) process.env.FAKE_CODEX_GATE_FILE = gate;
  const core = createFakeCore({ runId: 'run-cxstop', resumeLineText: 'LINE' });
  const m = createRunManager({ core, dataDir: data, runId: 'run-cxstop', paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  const last = () => core.currentWorker(id);
  try {
    await m.spawn({ substrate: 'codex', worktree, prompt: 'hello', worker_id: id });
    await f({ m, core, last, gate, data });
  } finally { delete process.env.FAKE_CODEX_GATE_FILE; await m.shutdown().catch(() => {}); cleanup(data); }
}
const idle = async (m, last, id) => { await m._waitTurn(id, 15000); await until(() => last() && last().state === 'idle'); await until(() => !m._worker(id).child); }; // the turn's process has exited too: between turns there is none

test('a stop of an idle Codex worker writes `stopped` with the stopper named by the caller, keeps the session, and answers with the row', async () => {
  await withCodex('cx1', async ({ m, last }) => {
    await idle(m, last, 'cx1');
    const before = last();
    assert.strictEqual(before.state, 'idle');
    assert.ok(before.session_id, 'the thread is known');
    const r = await m.stop({ worker_id: 'cx1', mode: 'graceful', timeout_ms: 5000, by: 'operator' });
    assert.strictEqual(r.closed_idle, true);
    assert.strictEqual(r.state_before, 'idle');
    assert.strictEqual(r.stopped_by, 'operator');
    assert.strictEqual(r.row.state, 'stopped');
    assert.strictEqual(r.session_id, before.session_id);
    assert.ok(!r.already_exited, 'not the "nothing was stopped" answer');
    assert.match(r.note, /no process by design/);
    assert.doesNotMatch(r.note, /nothing was stopped/);
    const row = last();
    assert.strictEqual(row.state, 'stopped');
    assert.strictEqual(row.stopped_by, 'operator');
    assert.strictEqual(row.session_id, before.session_id, 'the session is kept in the row');
  });
});

test('every caller of the stop names itself: orchestrator, retire and the idle stop each end the idle Codex worker stopped', async () => {
  for (const [by, guard] of [['orchestrator'], ['retire'], [null, async () => null]]) {
    await withCodex('cx2', async ({ m, last }) => {
      await idle(m, last, 'cx2');
      await m.stop({ worker_id: 'cx2', mode: 'graceful', timeout_ms: 5000, ...(by ? { by } : {}), ...(guard ? { guard } : {}) });
      assert.strictEqual(last().state, 'stopped');
      assert.strictEqual(last().stopped_by, by || 'idle_stop');
    });
  }
});

test('a restart after the stop resumes the thread (the session id is the one the stop kept)', async () => {
  await withCodex('cx3', async ({ m, last, data }) => {
    await idle(m, last, 'cx3');
    const thread = last().session_id;
    await m.stop({ worker_id: 'cx3', mode: 'graceful', timeout_ms: 5000, by: 'retire' }); // belay's own close: the plan revives it
    assert.strictEqual(last().state, 'stopped');
    await m.restart({ worker_id: 'cx3', first_turn_timeout_ms: 15000 });
    await until(() => last().state === 'idle' || last().state === 'running');
    assert.notStrictEqual(last().state, 'stopped');
    assert.strictEqual(last().stopped_by, null, 'a live row again');
    assert.strictEqual(last().session_id, thread, 'the same thread');
    const argv = JSON.parse(fs.readFileSync(`${data}/workers/cx3/argv.json`, 'utf8')).spec.args;
    assert.ok(argv.includes('resume') && argv.includes(thread), 'the relaunch resumed the thread: ' + argv.join(' '));
  });
});

test('a stopped Codex worker takes no task and no message, as a stopped Claude Code worker does', async () => {
  await withCodex('cx4', async ({ m, last }) => {
    await idle(m, last, 'cx4');
    await m.stop({ worker_id: 'cx4', mode: 'graceful', timeout_ms: 5000, by: 'operator' });
    await assert.rejects(() => m.message({ worker_id: 'cx4', text: 'more' }), (e) => e.code === 'E_SUBSTRATE' && /stopped/.test(e.message));
    assert.strictEqual(last().state, 'stopped', 'the message did not revive it');
    const src = fs.readFileSync(path.join(__dirname, '../../src/core/methods-task.cjs'), 'utf8');
    assert.match(src, /LIVE_WORKER_STATES = new Set\(\['starting', 'running', 'idle'\]\)/, 'task.assign refuses a stopped worker (E_WORKER_NOT_LIVE), whatever its substrate');
  });
});

test('a stop in the middle of a turn kills the turn process by its pid and ends the row stopped', async () => {
  await withCodex('cx5', async ({ m, last, gate }) => {
    await until(() => last() && (last().state === 'running' || last().state === 'starting'));
    const pid = last().pid;
    const r = await m.stop({ worker_id: 'cx5', mode: 'graceful', timeout_ms: 5000, by: 'operator' });
    assert.ok(!r.closed_idle, 'a live process was stopped, not an idle row closed');
    assert.strictEqual(r.pid, pid);
    await until(() => last().state === 'stopped');
    assert.strictEqual(last().stopped_by, 'operator');
    assert.ok(!fs.existsSync(gate));
  }, { gated: true });
});

test('a Codex worker whose turn process died stays dead after a stop: a death is not relabelled', async () => {
  await withCodex('cx6', async ({ m, last }) => {
    await until(() => last() && last().state === 'running' && last().pid);
    process.kill(last().pid); // the exact pid belay spawned, as an outside kill would
    await until(() => last().state === 'dead');
    const r = await m.stop({ worker_id: 'cx6', mode: 'graceful', timeout_ms: 5000, by: 'operator' });
    assert.ok(!r.closed_idle);
    assert.strictEqual(last().state, 'dead');
    assert.strictEqual(last().stopped_by, null);
  }, { gated: true });
});

test('a second stop keeps the first stopper, except a deliberate one over belay\'s own close', async () => {
  await withCodex('cx7', async ({ m, last }) => {
    await idle(m, last, 'cx7');
    await m.stop({ worker_id: 'cx7', mode: 'graceful', timeout_ms: 5000, by: 'operator' });
    const r = await m.stop({ worker_id: 'cx7', mode: 'graceful', timeout_ms: 5000, by: 'retire' });
    assert.ok(!r.closed_idle, 'already stopped: the second answer is the old one');
    assert.strictEqual(last().stopped_by, 'operator', 'belay\'s own never replaces a human\'s');
  });
  await withCodex('cx8', async ({ m, last }) => {
    await idle(m, last, 'cx8');
    await m.stop({ worker_id: 'cx8', mode: 'graceful', timeout_ms: 5000, by: 'retire' });
    assert.strictEqual(last().stopped_by, 'retire');
    await m.stop({ worker_id: 'cx8', mode: 'graceful', timeout_ms: 5000, by: 'operator' });
    assert.strictEqual(last().state, 'stopped');
    assert.strictEqual(last().stopped_by, 'operator', 'a deliberate stop replaces belay\'s own');
  });
});

test('the run\'s close finishes no idle Codex row: it writes nothing, so run.end marks it dead, and a worker an operator stopped stays stopped', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cxstop-')).split(path.sep).join('/');
  const worktree = `${data}/wt`;
  fs.mkdirSync(worktree, { recursive: true });
  const core = createFakeCore({ runId: 'run-cxclose', resumeLineText: 'LINE' });
  const m = createRunManager({ core, dataDir: data, runId: 'run-cxclose', paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  try {
    await m.spawn({ substrate: 'codex', worktree, prompt: 'one', worker_id: 'ca' });
    await m.spawn({ substrate: 'codex', worktree, prompt: 'two', worker_id: 'cb' });
    await m._waitTurn('ca', 15000); await m._waitTurn('cb', 15000);
    await until(() => core.currentWorker('ca').state === 'idle' && core.currentWorker('cb').state === 'idle');
    await m.stop({ worker_id: 'cb', mode: 'graceful', timeout_ms: 5000, by: 'operator' });
    await m.shutdown();
    assert.strictEqual(core.currentWorker('ca').state, 'idle', 'the close wrote no stopper over an idle row: run.end marks it dead (src/core/run-close-rows.cjs)');
    assert.strictEqual(core.currentWorker('cb').state, 'stopped');
    assert.strictEqual(core.currentWorker('cb').stopped_by, 'operator');
  } finally { await m.shutdown().catch(() => {}); cleanup(data); }
});

test('stop_idle_on_done closes an idle Codex worker whose task is done (it is settled and idle, which the guard counts as idle for Codex)', async () => {
  await withCodex('cx9', async ({ m, last }) => {
    await idle(m, last, 'cx9');
    const ctx = { stopIdleOnDone: true, core: { task: { list: async () => ({ tasks: [] }) } } };
    const out = await require('../../src/run/idle-stop.cjs').stopIfIdleDone(m, ctx, { state: 'done', handoff: { by: 'cx9' } });
    assert.strictEqual(out.stopped, true, JSON.stringify(out));
    assert.strictEqual(last().state, 'stopped');
    assert.strictEqual(last().stopped_by, 'idle_stop');
  });
});

test('a message already past its stopped check when a stop closes the idle Codex worker starts no turn', async () => {
  await withCodex('cx10', async ({ m, core, last }) => {
    await idle(m, last, 'cx10');
    let release; const held = new Promise((r) => { release = r; }); let reached;
    const inLaunchPrep = new Promise((r) => { reached = r; });
    core.task = { ...(core.task || {}), list: async () => { reached(); await held; return { tasks: [] }; } }; // stalls the message inside its launch preparation
    const msg = m.message({ worker_id: 'cx10', text: 'late' }).then(() => null, (e) => e);
    await inLaunchPrep;
    const r = await m.stop({ worker_id: 'cx10', mode: 'graceful', timeout_ms: 5000, by: 'operator' });
    assert.strictEqual(r.closed_idle, true);
    release();
    const e = await msg;
    assert.ok(e && e.code === 'E_SUBSTRATE' && /stopped while/.test(e.message), String(e && e.message));
    assert.strictEqual(last().state, 'stopped');
    assert.strictEqual(last().stopped_by, 'operator');
    assert.strictEqual(m._worker('cx10').child, null, 'no turn process was started');
  });
});

test('a stopped row the store did not take leaves the record idle, not stopped', async () => {
  await withCodex('cx11', async ({ m, core, last }) => {
    await idle(m, last, 'cx11');
    const write = core.worker.write.bind(core.worker);
    core.worker.write = async (row) => { if (row.state === 'stopped') throw Object.assign(new Error('refused'), { code: 'E_INTERNAL' }); return write(row); };
    const er = await m.stop({ worker_id: 'cx11', mode: 'graceful', timeout_ms: 5000, by: 'operator' }).catch((e) => e);
    core.worker.write = write;
    assert.strictEqual(last().state, 'idle');
    const w = m._worker('cx11');
    assert.ok(!w.stopRequested && w.settledState !== 'stopped');
  });
});

// The plan's own retire (policy-retire.cjs, through the executor) on a worker the plan spawned: the real core, the real run manager over the fake Codex executable,
// the real executor with the adapter's stop (policy-wire.cjs: the manager's stop by 'retire', behind its retire guard).
test('the plan\'s retire finishes a Codex coder the plan spawned, once its work is merged or its review holds: row stopped, stopped_by retire', async () => {
  const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
  const { env, stepRows, waitFor, PASS, RUN } = require('./policy-review-env.cjs');
  const { callerFor } = require('../core/helpers.cjs');
  const { openCore } = require('../core/helpers.cjs').core('index.cjs');
  const wire = require('../../src/mcp/policy-wire.cjs');
  const { spawnFor } = require('../../src/run/policy-steps-run.cjs');
  const e = await env('cx-retire');
  try {
    const m = createRunManager({ core: e.orch, dataDir: `${e.dir}/data`, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
    e.mgrs.push(m);
    const repo = makeRepo(e.dir);
    const t = await e.orch.task.create({ spec: 'write r.txt', acceptance: PASS, policy: { build: { spawn: { agent_type: 'coder', substrate: 'codex' } }, review: { worker: 'rv' } } });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'r.txt', 'r\n'); commit(wt, 'the work');
    await e.worker('rv', wt);
    const x = e.exec({
      spawnFor: spawnFor(m),
      stopWorker: async (id) => m.stop({ worker_id: id, mode: 'graceful', by: 'retire', unless: () => wire.retireGuard(e.h, m._worker(id), id) }),
    });
    await x.tick();
    const [build] = stepRows(e);
    assert.deepStrictEqual([build.step, build.outcome], ['build', 'done'], build.error || '');
    const coder = build.worker_id;
    assert.strictEqual(m._worker(coder).substrate, 'codex');
    await idle(m, () => e.raw('SELECT * FROM worker WHERE id = ? ORDER BY seq DESC LIMIT 1', coder)[0], coder);
    const rowOf = () => e.raw('SELECT * FROM worker WHERE id = ? ORDER BY seq DESC LIMIT 1', coder)[0];
    assert.strictEqual(rowOf().state, 'idle');
    const lease = e.raw('SELECT id FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1', t.id)[0];
    const wc = await openCore({ dataDir: `${e.dir}/data`, caller: callerFor('worker', { worker_id: coder }), embed: false });
    try { await wc.lease.release({ lease_id: lease.id, reason: 'done', result: { branch: 'b', head: 'h' } }); } finally { await wc.close(); }
    assert.strictEqual((await e.h.task.evaluate({ task_id: t.id, trigger: 'release' })).state, 'done');
    await x.tick(); // the review goes to rv; the coder stays while a fix may need it
    assert.strictEqual(rowOf().state, 'idle');
    const rl = e.raw("SELECT l.id, l.task_id FROM lease l JOIN task t ON t.id = l.task_id WHERE l.holder = 'rv' ORDER BY l.seq DESC LIMIT 1")[0];
    await (await e.worker('rv')).lease.release({ lease_id: rl.id, reason: 'done', result: { verdict: 'holds', summary: 'ok', findings: [] } });
    await e.h.task.evaluate({ task_id: rl.task_id, worktree: wt, trigger: 'release' });
    await x.tick();
    await waitFor(() => rowOf().state === 'stopped');
    assert.strictEqual(rowOf().stopped_by, 'retire');
    assert.ok(rowOf().session_id, 'the thread is kept for a revive');
  } finally { await e.close(); }
});
