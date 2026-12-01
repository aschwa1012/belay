'use strict';
require('../helpers/tmp.cjs');
// shutdown-flag-early.test.cjs - the adapter refuses every worker start from the first moment of its own shutdown, not only once the run
// manager's shutdown is entered. The adapter closes its worker control pipe first, and that close waits on a call still in flight; the pipe
// keeps accepting connections meanwhile, so a start made in that window must already be refused. Driven through the built adapter
// (tests/mcp/rpc.cjs) over the fake executable, with no sleeps and no race against the close's own time bound:
//   - w1 and w2 are parked; w1's resume is made in flight and held by the fake's init gate (a worker written its message and not ready);
//   - the close is held open by that call for as long as the test says (BELAY_CONTROL_CLOSE_MS, honoured under BELAY_TEST_MODE alone), so
//     the window ends on an event of the test's own and never on the close's fixed five seconds;
//   - the adapter's stdin ends, and its log says it has refused worker starts (the line after the flag is set);
//   - the resume of w2 is then made over the same pipe. It must be refused E_SHUTDOWN, and no process may be started for w2.
// The fake records every message text it reads, so "a process was started for w2" is a line in that file, and the wait for the refusal
// ends early if that line appears (a start that was let through), so a failure is a result and not a hang. Every wait has a 60 s guard and
// looks once more after its deadline.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const { launch, sandboxDir, ROOT } = require('./rpc.cjs');

const FAKE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const USER_SETTINGS = `${ROOT}/tests/run/fixtures/user-settings.json`;
const GUARD_MS = 60000;

const cli = (args, data) => new Promise((resolve) => {
  const p = spawn(process.execPath, [`${ROOT}/src/cli/belay.cjs`, ...args, '--data', data, '--json'], { windowsHide: true, env: { ...process.env } });
  let out = ''; let err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.once('exit', (status) => { let j = null; try { j = JSON.parse(status === 0 ? out : err); } catch { /* left null */ } resolve({ status, j, out, err }); });
});
const until = async (fn, what, ms = GUARD_MS) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn(); if (v) return v;
    if (Date.now() - t0 > ms) { const last = await fn(); if (last) return last; throw new Error(`gave up waiting for ${what} after ${ms} ms`); } // one more look after the deadline
    await new Promise((r) => setTimeout(r, 25));
  }
};
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
const logHas = (f, s) => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes(s);

test('adapter: a resume made over the control pipe while its close waits on another call is refused, and starts no process', { timeout: 240000 }, async (t) => {
  const dir = sandboxDir('flagearly');
  const data = `${dir}/data`; // the adapter's log may not live inside its data dir
  const gate = `${dir}/gate`; const recv = `${dir}/recv.jsonl`; const log = `${dir}/adapter.log`;
  fs.writeFileSync(gate, 'open');
  for (const id of ['w1', 'w2']) fs.mkdirSync(`${dir}/${id}-wt`, { recursive: true });
  const a = launch({ role: 'orchestrator', data, log, fake: false, noEmbed: true, env: { BELAY_FAKE_PATHS: JSON.stringify({ claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS }), FAKE_INIT_GATE_FILE: gate, FAKE_RECV_FILE: recv, BELAY_TEST_MODE: '1', BELAY_CONTROL_CLOSE_MS: '600000' } });
  t.after(async () => { try { fs.writeFileSync(gate, 'open'); } catch { /* sandbox gone */ } await a.close(); a.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  await a.initialize();
  for (const id of ['w1', 'w2']) {
    const s = await a.call('worker_spawn', { substrate: 'claude-code', worktree: `${dir}/${id}-wt`, prompt: 'go', worker_id: id }, 60000);
    assert.strictEqual(s.isError, false, JSON.stringify(s.structuredContent));
  }
  await a.call('worker_wait', { worker_ids: ['w1', 'w2'], timeout_ms: 30000 });
  for (const id of ['w1', 'w2']) { const p = await cli(['pause', id], data); assert.strictEqual(p.j && p.j.paused, true, p.out + p.err); }
  const before = lines(recv).length;
  fs.rmSync(gate); // from here a newly started worker is written its first message and is not ready

  const first = cli(['resume', 'w1'], data); // held in flight: the pipe's close will wait on it
  await until(() => lines(recv).length > before, 'the resume of w1 to reach its process');
  a.child.stdin.end(); // the client detaches: the adapter's shutdown begins
  await until(() => logHas(log, 'worker starts refused'), 'the adapter log to say it has refused worker starts');

  let late = null;
  const second = cli(['resume', 'w2'], data).then((r) => { late = r; return r; });
  await until(() => late !== null || lines(recv).length > before + 1, 'the resume of w2 to be answered or to start a process');
  const started = lines(recv).length - before - 1; // lines past w1's own: a process was written a message for w2
  fs.writeFileSync(gate, 'open'); // let everything held finish
  await Promise.all([first, second]);
  assert.strictEqual(started, 0, 'no process was started for w2 once the adapter shut down');
  assert.strictEqual(late && late.status !== 0, true, `the late resume was refused: ${JSON.stringify(late && { out: late.out, err: late.err })}`);
  const said = late.err + late.out;
  const noConnect = /E_NO_ADAPTER|ECONN|ENOENT|EPIPE|connect/i.test(said) ? ' (the call could not connect to the control pipe, so the refusal was never exercised)' : '';
  assert.ok(/E_SHUTDOWN/.test(said), `the late resume was refused for the shutdown, but the answer was: ${said}${noConnect}`);
  const gone = await Promise.race([a.exited, new Promise((r) => setTimeout(() => r('timeout'), GUARD_MS))]);
  assert.notStrictEqual(gone, 'timeout', `the adapter exited once the held resume finished, within ${GUARD_MS} ms`);
});
