'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// pause-tool-states.test.cjs — what worker_pause and worker_resume answer in each worker state, over a real RunManager and the fake Claude
// and fake Codex executables (the park*.test.cjs rig). The tools are driven through createPauseTools with the adapter's own caller, so the
// answer is the one the MCP tool sends. Every wait is on the event itself.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRunManager } = require('../../src/run/index.cjs');
const { createPauseTools } = require('../../src/mcp/pause-tools.cjs');
const { createFakeCore, FakeCoreError } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');
const P = require('../../src/run/process.cjs');
const G = require('../helpers/proc-gone.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const FAKE_CODEX = path.join(__dirname, 'fakes', 'fake-codex.cjs').replace(/\\/g, '/');
const CALLER = { role: 'orchestrator', pid: 4242 };
const BY = 'orchestrator:4242';

function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-pts-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  return { data: d.replace(/\\/g, '/'), worktree: path.join(d, 'wt').replace(/\\/g, '/') };
}
function mgr(sb, core, { exe = FAKE, adapterPid, compactAtTokens } = {}) {
  return createRunManager({
    core, dataDir: sb.data, runId: 'run-pts', ...(compactAtTokens ? { compactAtTokens } : {}),
    paths: { claudeExe: exe, codexExe: exe, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json'), ...(adapterPid ? { adapterPid } : {}) },
  });
}
const toolsOf = (m, extra = {}) => createPauseTools({ manager: async () => m, caller: CALLER, ...extra });
async function until(fn, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; process.env[k] = vars[k]; }
  try { return await fn(); } finally {
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}
async function rig(fn, opts = {}) {
  const sb = sandbox();
  const core = createFakeCore();
  const m = mgr(sb, core, opts);
  const extra = [];
  try { await fn({ sb, core, m, t: toolsOf(m, opts.tools), extra, mgr: (o) => { const x = mgr(sb, core, o); extra.push(x); return x; } }); } finally {
    for (const x of extra) await x.shutdown().catch(() => {});
    await m.shutdown().catch(() => {});
    cleanup(sb.data);
  }
}
const spawnOne = async (m, sb, id = 'w1', more = {}) => { await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'one', worker_id: id, ...more }); };
const fails = (p, code, re) => assert.rejects(p, (e) => { assert.strictEqual(e.code, code, e.message); if (re) assert.match(e.message, re); return true; });

test('idle between turns: paused, no turn cut, session kept, the caller is the adapter; a second pause says already; resume relaunches on the same session', () => rig(async ({ sb, core, m, t }) => {
  await spawnOne(m, sb);
  await m._waitTurn('w1', 8000);
  const pid = m._worker('w1').pid;
  const pidId = await G.identify(pid);
  const a = await t.pause({ worker_id: 'w1' });
  assert.deepStrictEqual([a.paused, a.already, a.state, a.paused_by], [true, false, 'paused', BY]);
  assert.deepStrictEqual([a.interrupt.sent, a.interrupt.response, a.interrupt.turn_cut], [true, 'success', false]);
  assert.strictEqual(a.session_id, m._worker('w1').sessionId);
  assert.strictEqual((await core.worker.get({ worker_id: 'w1' })).paused_by, BY, 'the row carries the same caller');
  await G.assertGone(pidId, 'the parked worker has no process');
  const b = await t.pause({ worker_id: 'w1' });
  assert.deepStrictEqual([b.paused, b.already, b.state, b.session_id], [true, true, 'paused', a.session_id]);
  assert.strictEqual(b.interrupt, undefined, 'a second pause interrupts nothing and says nothing of an interrupt');
  const r = await t.resume({ worker_id: 'w1', message: 'carry on' });
  assert.deepStrictEqual([r.resumed, r.state, r.branch, r.session_id, r.paused_by, r.resumed_by, r.message_sent], [true, 'running', 'resume', a.session_id, BY, BY, true]);
  assert.notStrictEqual(r.new_pid, r.old_pid);
  assert.strictEqual(P.pidAlive(r.new_pid), true, 'the relaunched process is alive');
}));

test('mid-turn: the interrupt cut the running turn, and the answer says so', () => withEnv({ FAKE_ANSWER_DELAY_MS: '8000' }, () => rig(async ({ sb, m, t }) => {
  await spawnOne(m, sb);
  await until(() => m._worker('w1').child && m._worker('w1').readyAt && m._worker('w1').turnEnded === false);
  const a = await t.pause({ worker_id: 'w1' });
  assert.deepStrictEqual([a.paused, a.state, a.interrupt.sent, a.interrupt.response, a.interrupt.turn_cut], [true, 'paused', true, 'success', true]);
  const r = await t.resume({ worker_id: 'w1' });
  assert.deepStrictEqual([r.resumed, r.turn_was_cut, r.message_sent], [true, true, false]);
})));

test('compacting: the pause ends the harness /compact, which is no turn, and the answer says a compaction was in flight', () => withEnv({ FAKE_CTX_START: '1200', FAKE_CTX_STEP: '0', FAKE_COMPACT_DELAY_MS: '20000' }, () => rig(async ({ sb, core, m, t }) => {
  await spawnOne(m, sb);
  await until(() => m._worker('w1').cp && m._worker('w1').cp.inflight);
  const a = await t.pause({ worker_id: 'w1' });
  assert.deepStrictEqual([a.paused, a.state, a.interrupt.sent], [true, 'paused', true]);
  assert.strictEqual(a.compaction.in_flight, true);
  assert.match(a.compaction.note, /did not finish.*not counted as a turn/);
  assert.doesNotMatch(a.compaction.note, /interrupt ended/, 'the interrupt is not claimed to have ended it: the fake ignores it and the close ends the process');
  assert.strictEqual(a.compaction.note.includes('dropped'), false, 'nothing was queued by this pause');
  assert.strictEqual((await core.worker.get({ worker_id: 'w1' })).turns, 1, 'the compaction was no turn');
}, { compactAtTokens: 1000 })));

test('starting: a pause during a launch answers pending and not paused; the worker is parked once it is up', () => rig(async ({ sb, core, m, t }) => {
  let release; const gate = new Promise((res) => { release = res; });
  let entered; const stalled = new Promise((res) => { entered = res; });
  const write = core.worker.write; let first = true;
  core.worker.write = async (row) => { if (first && row.state === 'starting' && row.pid) { first = false; entered(); await gate; } return write(row); };
  const sp = m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: 'one', worker_id: 'w1' }).then((x) => ({ ok: x }), (e) => ({ err: e }));
  await stalled;
  const a = await toolsOf(m, { pendMs: 50 }).pause({ worker_id: 'w1' });
  assert.deepStrictEqual([a.paused, a.pending, a.state], [false, true, 'starting']);
  assert.match(a.note, /not paused yet.*E_PAUSED/);
  assert.notStrictEqual((await core.worker.get({ worker_id: 'w1' })).state, 'paused');
  release();
  const out = await sp;
  assert.ok(out.ok && out.ok.parked_by_run_pause, `the spawn reports it was parked: ${JSON.stringify(out)}`);
  assert.strictEqual(out.ok.parked_by_run_pause.paused_by, BY);
  assert.strictEqual((await core.worker.get({ worker_id: 'w1' })).state, 'paused');
}));

test('stopping: a pause during a stop in flight is refused E_BUSY naming the stop, and writes nothing', () => rig(async ({ sb, core, m, t }) => {
  await spawnOne(m, sb);
  await m._waitTurn('w1', 8000);
  let release; const gate = new Promise((res) => { release = res; });
  let entered; const stalled = new Promise((res) => { entered = res; });
  const write = core.worker.write; let armed = true;
  core.worker.write = async (row) => { if (armed && row.state === 'stopping') { armed = false; entered(); await gate; } return write(row); };
  const st = m.stop({ worker_id: 'w1', mode: 'graceful' });
  await stalled;
  const p = t.pause({ worker_id: 'w1' }).then((x) => ({ ok: x }), (e) => ({ err: e }));
  const out = await p; // refused at once: the stop holds the worker's operation slot, and a pause does not queue behind it
  release();
  await st;
  assert.ok(out.err && out.err.code === 'E_BUSY' && out.err.detail.op === 'stop', JSON.stringify(out));
  assert.strictEqual((await core.worker.get({ worker_id: 'w1' })).state, 'stopped', 'a refused pause wrote no paused row');
}));

test('stopped: refused E_WORKER_NOT_LIVE, nothing written; resume says it is not paused', () => rig(async ({ sb, core, m, t }) => {
  await spawnOne(m, sb);
  await m._waitTurn('w1', 8000);
  await m.stop({ worker_id: 'w1', mode: 'graceful' });
  const before = core.rowsFor('w1').length;
  await fails(t.pause({ worker_id: 'w1' }), 'E_WORKER_NOT_LIVE', /not live/);
  await fails(t.resume({ worker_id: 'w1' }), 'E_ARGS', /not paused/);
  assert.strictEqual(core.rowsFor('w1').length, before);
}));

test('dead: a worker whose process ended on its own is refused E_WORKER_NOT_LIVE', () => rig(async ({ sb, m, t }) => {
  await spawnOne(m, sb);
  await m._waitTurn('w1', 8000);
  const w = m._worker('w1');
  process.kill(w.pid); // the exact pid of the process this test's manager spawned
  await until(() => w.settled === true);
  await w.queue;
  await fails(t.pause({ worker_id: 'w1' }), 'E_WORKER_NOT_LIVE', /not live/);
  await fails(t.resume({ worker_id: 'w1' }), 'E_ARGS', /not paused/);
}));

test('adopted: a worker another adapter runs is refused, naming that this adapter holds no stdin to interrupt', () => rig(async ({ sb, core, m, mgr: other }) => {
  await spawnOne(m, sb);
  await m._waitTurn('w1', 8000);
  const m2 = other({ adapterPid: 900099 });
  await fails(toolsOf(m2).pause({ worker_id: 'w1' }), 'E_SUBSTRATE', /did not spawn worker w1/);
  assert.strictEqual((await core.worker.get({ worker_id: 'w1' })).state, 'running', 'the other adapter\'s worker is untouched');
}));

test('Codex: both tools refuse, say pause is not built for Codex and name worker_stop then worker_restart (not the CLI verbs); nothing is written', () => rig(async ({ sb, core, m, t }) => {
  await m.spawn({ substrate: 'codex', worktree: sb.worktree, prompt: 'one', worker_id: 'c1' });
  await m._waitTurn('c1', 8000);
  const before = core.rowsFor('c1').length;
  for (const [name, call] of [['worker_pause', () => t.pause({ worker_id: 'c1' })], ['worker_resume', () => t.resume({ worker_id: 'c1' })]]) {
    await assert.rejects(call(), (e) => {
      assert.strictEqual(e.code, 'E_SUBSTRATE');
      assert.match(e.message, /pause is not built for Codex/);
      assert.match(e.message, /worker_stop.*worker_restart/);
      assert.doesNotMatch(e.message, /belay |worker kill|worker stop/, `${name} names tools, not CLI verbs`);
      assert.strictEqual(e.detail.substrate, 'codex');
      return true;
    });
  }
  assert.strictEqual(core.rowsFor('c1').length, before);
}, { exe: FAKE_CODEX }));

test('Codex adopted by another adapter: both tools refuse in the tool wording, resume included (the manager alone says "not paused")', () => rig(async ({ sb, core, m, mgr: other }) => {
  await m.spawn({ substrate: 'codex', worktree: sb.worktree, prompt: 'one', worker_id: 'c1' });
  await m._waitTurn('c1', 8000);
  const before = core.rowsFor('c1').length;
  await assert.rejects(toolsOf(other({ exe: FAKE_CODEX, adapterPid: 900097 })).resume({ worker_id: 'c1' }), (e) => { assert.strictEqual(e.code, 'E_SUBSTRATE'); assert.match(e.message, /pause is not built for Codex.*worker_stop.*worker_restart/); return true; });
  assert.strictEqual(core.rowsFor('c1').length, before, 'nothing written');
  const m2 = other({ exe: FAKE_CODEX, adapterPid: 900098 });
  await assert.rejects(toolsOf(m2).pause({ worker_id: 'c1' }), (e) => { assert.match(e.message, /pause is not built for Codex.*worker_stop.*worker_restart/); assert.doesNotMatch(e.message, /pause is docked/); return true; });
}, { exe: FAKE_CODEX }));

test('resume of a worker that is not paused (running): E_ARGS naming its state, no relaunch', () => rig(async ({ sb, core, m, t }) => {
  await spawnOne(m, sb);
  await m._waitTurn('w1', 8000);
  const pid = m._worker('w1').pid;
  await fails(t.resume({ worker_id: 'w1' }), 'E_ARGS', /not paused \(state (running|idle)\)/);
  assert.strictEqual((await core.worker.get({ worker_id: 'w1' })).pid, pid);
}));

test('stale record: a park another adapter has since resumed is refused for both tools, naming the row', () => rig(async ({ sb, core, m, t, mgr: other }) => {
  const m1 = mgr(sb, core, { adapterPid: 900011 }); // the parking adapter
  const t1 = toolsOf(m1);
  try {
    await spawnOne(m1, sb);
    await m1._waitTurn('w1', 8000);
    assert.strictEqual((await t1.pause({ worker_id: 'w1' })).paused, true);
    const m2 = other({ adapterPid: 900012 });
    assert.strictEqual((await toolsOf(m2).resume({ worker_id: 'w1' })).resumed, true);
    await assert.rejects(t1.pause({ worker_id: 'w1' }), (e) => { assert.strictEqual(e.code, 'E_SUBSTRATE'); assert.strictEqual(e.detail.row_state, 'running'); return true; });
    await assert.rejects(t1.resume({ worker_id: 'w1' }), (e) => e.code === 'E_SUBSTRATE');
    assert.strictEqual((await core.worker.get({ worker_id: 'w1' })).state, 'running', 'the other adapter\'s row stands');
  } finally { await m1.shutdown().catch(() => {}); }
}));

test('a resume whose start fails: the tool rejects, the worker reads paused again and nothing is alive', () => rig(async ({ sb, core, m, t }) => {
  await spawnOne(m, sb);
  await m._waitTurn('w1', 8000);
  await t.pause({ worker_id: 'w1' });
  const write = core.worker.write.bind(core.worker); let failOnce = true; let born = null;
  core.worker.write = async (r) => { if (failOnce && r.id === 'w1' && r.state === 'starting') { failOnce = false; born = await G.identify(r.pid); throw new FakeCoreError('E_TIMEOUT', 'simulated starting-row write failure'); } return write(r); };
  await assert.rejects(t.resume({ worker_id: 'w1' }));
  core.worker.write = write;
  assert.ok(born, 'the relaunched child was identified while alive');
  await G.assertGone(born, 'the failed start ended the relaunched process');
  await until(() => !m._worker('w1').child && m._worker('w1').state === 'paused');
  assert.strictEqual((await t.pause({ worker_id: 'w1' })).already, true, 'still paused, and the tool says so');
}));

test('debug view carries the whole receipt; the compact answer does not', () => rig(async ({ sb, m, t }) => {
  await spawnOne(m, sb);
  await m._waitTurn('w1', 8000);
  const a = await t.pause({ worker_id: 'w1', view: 'debug' });
  assert.ok(a.receipt && a.receipt.row && a.receipt.interrupt && a.receipt.cache_deadline);
  const r = await t.resume({ worker_id: 'w1' });
  assert.strictEqual(r.receipt, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) < 800, 'compact');
}));
