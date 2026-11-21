'use strict';
require('../helpers/tmp.cjs');
// sd-rig.cjs — the rig the stand-down tests on the REAL core share: the real core in a sandbox, the real run manager and the real compose, with the fake Claude Code
// executable. FAKE_TURN_LOG_FILE makes the fake append {pid, kind, turn, at} for every turn it starts (a message's or a background task's own), every turn it ends
// (turn_end) and every background-task end, so "the old holder's last turn ended before the new holder was sent the task" and "nothing of it ran afterwards" are asserted
// from the fake's own record. Bounds are shortened with BELAY_INTERRUPT_MS (test mode).

const fs = require('node:fs');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createCompose } = require('../../src/mcp/compose.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { sandbox, cleanup, callerFor } = require('../core/helpers.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const USER_SETTINGS = fwd(path.join(__dirname, 'fixtures', 'user-settings.json'));
const RUN = 'sd-real-run';

// env.gated: the fake holds every answer until `open()`. mgrOpts: more arguments for the run manager (compactAtTokens).
async function rig(t, env = {}, mgrOpts = {}) {
  const dir = sandbox();
  const recv = fwd(path.join(dir, 'recv.jsonl'));
  const gate = fwd(path.join(dir, 'gate'));
  const turns = fwd(path.join(dir, 'turns.jsonl'));
  const vars = { FAKE_RECV_FILE: recv, FAKE_TURN_LOG_FILE: turns, BELAY_TEST_MODE: '1', ...(env.gated ? { FAKE_ANSWER_GATE_FILE: gate } : {}), ...env };
  delete vars.gated;
  Object.assign(process.env, vars);
  require('../helpers/no-real-session-guard.cjs').checkEnv(process.env, 'rig()'); // the manager's workers must launch a fake
  const core = await openCore({ dataDir: dir, caller: callerFor('orchestrator', { run_id: RUN }), embed: false });
  const wt = path.join(dir, 'wt'); fs.mkdirSync(wt, { recursive: true });
  await core.run.attach({ adapter_pid: process.pid });
  const m = createRunManager({ core: core.harness(), dataDir: dir, runId: RUN, paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS }, ...mgrOpts });
  const callCore = async (dotted, a) => { const [ns, fn] = dotted.split('.'); return core[ns][fn](a); };
  const compose = createCompose({ callCore, manager: () => m, openManager: async () => m, dataDir: dir, runId: RUN });
  const atEnd = [];
  t.after(async () => {
    for (const f of atEnd) { try { await f(); } catch { /* the rig is going away */ } }
    try { await m.shutdown(); } catch { /* */ }
    try { await core.shutdownOwner(); } catch { /* */ }
    await core.close(); cleanup(dir);
    for (const k of Object.keys(vars)) delete process.env[k];
  });
  const rd = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l, i) => ({ ...JSON.parse(l), seq: i })) : []); // seq: the line's place in the file; appends are ordered, so seq orders events across processes with no clock
  const spawn = (id, task_id, prompt = 'go', worktree = wt) => m.spawn({ substrate: 'claude-code', worktree: fwd(worktree), prompt, worker_id: id, ...(task_id ? { task_id } : {}) });
  const task = (spec, files) => core.task.create({ spec, files_owned: [files] });
  const holder = async (id) => { const x = await core.task.get({ task_id: id }); return x.lease && !x.lease.released_at ? x.lease.holder : null; };
  const lease = async (id) => { const x = await core.task.get({ task_id: id }); return x.lease ? { holder: x.lease.holder, id: x.lease.id, released: !!x.lease.released_at, state: x.state } : { state: x.state }; };
  const linesOf = (id) => rd(turns).filter((l) => l.pid === m._worker(id).pid); // the lines the fake wrote for one worker's process
  const open = () => fs.writeFileSync(gate, 'go');
  const close = () => { try { fs.unlinkSync(gate); } catch { /* not there */ } };
  const mark = () => rd(turns).length; // how many lines the fake's log has now
  return { dir, wt, mark, core, m, compose, spawn, task, holder, lease, linesOf, received: () => rd(recv), open, close, atEnd: (f) => atEnd.push(f) };
}
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 20)); }
}
// Lines of `lines` appended after line `seq` of the log.
const noneAfter = (lines, seq) => lines.filter((l) => l.seq > seq);
// Every turn the old holder started before the new holder's message was written (the new holder's turn line: its turn number, or a pattern its text matches) had ended by then.
const endedBefore = (oldLines, newLines, n) => {
  const start = newLines.find((l) => l.kind === 'turn' && (typeof n === 'number' ? l.turn === n : n.test(l.text || '')));
  if (!start) return false;
  const started = oldLines.filter((l) => l.kind === 'turn' && l.seq < start.seq).length;
  const ended = oldLines.filter((l) => l.kind === 'turn_end' && l.seq < start.seq).length;
  return started === ended;
};

// w1 holds T with its first turn held open by the gate; w2 and w3 are idle workers that have answered their first turn. `wedge`: w1 alone ignores the end of its stdin (the
// fake's FAKE_IGNORE_STDIN_END), so a graceful close of it times out and the kill is what ends it; the others close as they should.
async function held(t, { wedge = false, ...env } = {}) {
  const r = await rig(t, { gated: true, BELAY_INTERRUPT_MS: '5000', ...env });
  r.open();
  const T = await r.task('do T', 'a.js');
  await r.spawn('w2', null, 'wait'); await r.spawn('w3', null, 'wait');
  await r.m._waitTurn('w2', 20000); await r.m._waitTurn('w3', 20000);
  r.close();
  if (wedge) process.env.FAKE_IGNORE_STDIN_END = '1';
  await r.spawn('w1', T.id);
  delete process.env.FAKE_IGNORE_STDIN_END;
  await until(() => r.m._worker('w1').readyAt && r.m._worker('w1').turnEnded === false);
  return { r, T };
}


module.exports = { rig, until, noneAfter, endedBefore, held, fwd, RUN };
