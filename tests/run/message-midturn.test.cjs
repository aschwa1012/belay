'use strict';
require('../helpers/tmp.cjs');
// worker_message tells the truth about a worker that is mid-turn. A Claude Code worker reads stdin only between turns, so a message sent
// mid-turn is written but not read until the turn ends. The plain answer says which of the two happened. Every case drives the fake
// executables (no real session): FAKE_ANSWER_GATE_FILE holds a turn open until the test writes the file, so "mid-turn" is a fact, not a delay.
// The fake's FAKE_RECV_FILE records, per user text, whether a turn was running when it arrived: the worker's own side of the claim.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const FAKE_CODEX = fwd(path.join(__dirname, 'fakes', 'fake-codex.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));

function setup(t, runId, env = {}, opts = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-msgmid-'));
  fs.mkdirSync(path.join(d, 'wt'));
  const gate = fwd(path.join(d, 'gate'));
  const recv = fwd(path.join(d, 'recv.jsonl'));
  const vars = { FAKE_RECV_FILE: recv, ...(env.gated ? { FAKE_ANSWER_GATE_FILE: gate } : {}), ...env };
  delete vars.gated;
  Object.assign(process.env, vars);
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId, paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS }, ...opts });
  t.after(async () => { await m.shutdown().catch(() => {}); for (const k of Object.keys(vars)) delete process.env[k]; try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } });
  const received = () => (fs.existsSync(recv) ? fs.readFileSync(recv, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { core, m, worktree: fwd(path.join(d, 'wt')), gate, recv, received, release: () => fs.writeFileSync(gate, 'go') };
}
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 20)); }
}
const refusal = (p) => p.then(() => null, (e) => ({ code: e.code, detail: e.detail, message: e.message }));
const spawn1 = (m, worktree, extra = {}) => m.spawn({ substrate: 'claude-code', worktree, prompt: 'hello', worker_id: 'w1', ...extra });

test('between turns, the answer says the message started a turn, and the worker saw it arrive with no turn running', async (t) => {
  const { m, worktree, received } = setup(t, 'run-mid-idle');
  await spawn1(m, worktree);
  await m._waitTurn('w1', 20000);
  const a = await m.message({ worker_id: 'w1', text: 'second' });
  assert.equal(a.channel, 'stdin');
  assert.equal(a.mid_turn, false);
  assert.equal(a.turn_state, 'started');
  assert.equal(a.turn, 2, 'turn is the one this message started');
  assert.match(a.note, /between turns; this message started turn 2/);
  assert.equal((await until(() => received().find((r) => r.text === 'second'))).in_turn, false, 'the worker saw it arrive between turns');
});

test('mid-turn with no tool call open: the answer says the state, promises neither outcome, and the stream later shows the text started turn 2', async (t) => {
  const { m, core, worktree, received, release } = setup(t, 'run-mid-mid', { gated: true, FAKE_QUEUE: '1', FAKE_TOOL_USES: '0' });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  assert.equal(w.turnEnded, false, 'the first turn is held open by the gate');
  const a = await m.message({ worker_id: 'w1', text: 'queued behind' });
  assert.equal(a.channel, 'stdin');
  assert.equal(a.mid_turn, true);
  assert.equal(a.turn_state, 'running');
  assert.equal(a.tool_open, false);
  assert.equal(a.turn, 1, 'turn is the turn running when the text was written (turns ended + 1), not one this message started');
  assert.match(a.note, /mid-turn \(turn 1\) with no tool call open.*read at that call's result.*starts turn 2.*cannot tell which yet/);
  assert.doesNotMatch(a.note, /read when that turn ends/, 'the false promise is gone');
  assert.equal((await until(() => received().find((r) => r.text === 'queued behind'))).in_turn, true, 'the worker saw it arrive mid-turn');
  assert.equal(core.currentWorker('w1').mid_turn, 1);
  release();
  await until(() => w.turns >= 2); // turn 1 ends, then the queued text is read as turn 2
  assert.equal(received().filter((r) => r.text === 'queued behind').length, 1, 'delivered once');
  const MT = require('../../src/run/midturn.cjs');
  const [rec] = await until(() => { const r = MT.read(w.dataDir, 'w1'); return r && r[0].outcome === 'started_new_turn' ? r : null; });
  assert.deepEqual([rec.turn, rec.tool_open, rec.outcome], [1, false, 'started_new_turn']);
  assert.match(rec.basis, /^inferred:/, 'a turn ended and a new one began after the write: an inference');
});

test('mid-turn where the real binary folds the text into the running turn (FAKE_FOLD): one turn, no new init; belay does not claim a new turn', async (t) => {
  const { m, worktree, received, release } = setup(t, 'run-mid-fold', { gated: true, FAKE_FOLD: '1' });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  const a = await m.message({ worker_id: 'w1', text: 'folded in' });
  assert.equal(a.mid_turn, true);
  assert.doesNotMatch(a.note, /read when that turn ends/);
  await until(() => received().find((r) => r.text === 'folded in'));
  release();
  await until(() => w.turns >= 1 && w.turnEnded);
  assert.equal(w.turns, 1, 'one turn, one result: the text did not start turn 2');
  const MT = require('../../src/run/midturn.cjs');
  const rec = await until(() => { const r = MT.read(w.dataDir, 'w1'); return r && r[0].outcome ? r[0] : null; });
  assert.equal(rec.outcome, 'taken_inside_turn', 'a tool result passed after the write and no turn ended before it');
  assert.match(rec.basis, /^inferred:/, 'and belay calls it an inference, since the stream never echoes the text');
});

test('a message to a worker that has not finished starting says it is still starting its first turn', async (t) => {
  const { m, core, worktree } = setup(t, 'run-mid-starting');
  let out = null; let seen = 0;
  const write = core.worker.write;
  core.worker.write = async (r) => {
    const res = await write(r);
    if (r.id === 'w1' && r.state === 'starting' && ++seen === 2 && !out) out = m.message({ worker_id: 'w1', text: 'early' }).then((x) => x, (e) => ({ err: e.code }));
    return res;
  };
  await spawn1(m, worktree);
  const a = await out;
  assert.equal(a.channel, 'stdin');
  assert.equal(a.mid_turn, true);
  assert.match(a.note, /still starting its first turn/);
});

test('a message while the worker compacts is still queued, and says nothing about the turn', async (t) => {
  const { m, worktree } = setup(t, 'run-mid-compact', { FAKE_CTX_START: '500', FAKE_CTX_STEP: '0', FAKE_COMPACT_DELAY_MS: '60000' }, { compactAtTokens: 1 });
  await spawn1(m, worktree);
  const w = m._worker('w1');
  await until(() => w.cp && w.cp.inflight);
  const a = await m.message({ worker_id: 'w1', text: 'during compact' });
  assert.equal(a.channel, 'queued');
  assert.equal(a.queued, true);
  assert.equal(a.mid_turn, undefined);
  assert.equal(a.interrupt, undefined);
});

test('a paused worker still refuses the message E_PAUSED', async (t) => {
  const { m, worktree } = setup(t, 'run-mid-paused');
  await spawn1(m, worktree);
  await m._waitTurn('w1', 20000);
  await m.pause({ worker_id: 'w1', by: 'operator:1' });
  assert.equal((await refusal(m.message({ worker_id: 'w1', text: 'x' }))).code, 'E_PAUSED');
});

test('a worker being stopped still refuses the message E_BUSY (op stop)', async (t) => {
  const { m, core, worktree, received } = setup(t, 'run-mid-stopping');
  await spawn1(m, worktree);
  await m._waitTurn('w1', 20000);
  let got = null;
  const write = core.worker.write;
  core.worker.write = async (r) => { const out = await write(r); if (r.id === 'w1' && r.state === 'stopping' && !got) got = refusal(m.message({ worker_id: 'w1', text: 'late' })); return out; };
  await m.stop({ worker_id: 'w1', mode: 'graceful', timeout_ms: 5000 });
  const e = await got;
  assert.equal(e.code, 'E_BUSY');
  assert.equal(e.detail.op, 'stop');
  assert.ok(!received().some((r) => r.text === 'late'));
});

test('stopped and dead workers refuse the message E_SUBSTRATE (no live stdin)', async (t) => {
  const s1 = setup(t, 'run-mid-stopped');
  await spawn1(s1.m, s1.worktree);
  await s1.m._waitTurn('w1', 20000);
  await s1.m.stop({ worker_id: 'w1', mode: 'graceful', timeout_ms: 5000 });
  assert.equal((await refusal(s1.m.message({ worker_id: 'w1', text: 'x' }))).code, 'E_SUBSTRATE');

  const s2 = setup(t, 'run-mid-dead');
  await spawn1(s2.m, s2.worktree);
  await s2.m._waitTurn('w1', 20000);
  const w = s2.m._worker('w1');
  assert.ok(require('../crash.cjs').crash(w.child), 'the worker is ended by the handle its manager holds');
  assert.ok(await s2.m._waitExit('w1', 20000));
  const e = await refusal(s2.m.message({ worker_id: 'w1', text: 'x' }));
  assert.equal(e.code, 'E_SUBSTRATE');
  assert.equal(s2.core.currentWorker('w1').state, 'dead');
});

test('a plain message to an idle Codex worker is unchanged: a resume process, no mid-turn fields', async (t) => {
  const { m, worktree } = setup(t, 'run-mid-codex', { FAKE_CODEX_TURN_MS: '300' });
  await m.spawn({ substrate: 'codex', worktree, prompt: 'one turn', worker_id: 'w1' });
  await m.wait({ worker_ids: ['w1'], timeout_ms: 20000 });
  assert.ok(await m._waitExit('w1', 20000));
  await m._worker('w1').queue;
  const a = await m.message({ worker_id: 'w1', text: 'again' });
  assert.equal(a.channel, 'codex-resume');
  assert.deepEqual(Object.keys(a).sort(), ['bytes', 'channel', 'pid', 'turn', 'worker_id'].concat(Object.keys(a).filter((k) => k === 'lease' || k === 'lease_held')).sort());
});
