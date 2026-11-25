'use strict';
require('../helpers/tmp.cjs');
// policy-e8-text.test.cjs — the fix_checks E8 keeps its cause inside the 221-byte wake cap with uuid-length ids (the head, with two uuids, takes most of the room), and a round never
// writes a lease for a worker that is still starting. The worker rows are stubbed: the text and the ordering are what is tested.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RR = require('../../src/run/policy-rounds-run.cjs');
const PW = require('../../src/run/policy-wakes.cjs');
const KM = require('../../src/core/kill-mark.cjs');
const RE = require('../../src/run/release-eval.cjs');

const U = '26e46008-1111-4222-8333-444455556666';
const I = '62c8e364-aaaa-4bbb-8ccc-ddddeeeeffff';
const W = 'bld-60474b72';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e8text-'));
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* none */ } });
const envOf = (row, restart = async () => {}) => ({ dataDir: dir, core: { worker: { list: async () => ({ workers: [{ id: W, substrate: 'claude-code', ...row }] }) }, task: { list: async () => ({ tasks: [] }), get: async () => ({}) }, run: { get: async () => ({ run: {} }) } }, restart, restartOnce: async () => true });
const wakeFor = (error) => PW.wakeOf({ exception: 'E8', task_id: U, trigger: { table: 'integration', id: I, seq: 6 }, field: 'fix_checks', seq: 1, key: 'k', detail: { step: 'fix_checks', error } });

const CAUSES = [
  ['an unrecorded stop', { state: 'stopped', pid: 99999999, pid_alive: false }, undefined, 'stopped by an unrecorded stopper'],
  ['the orchestrator\'s stop', { state: 'stopped', stopped_by: 'orchestrator', pid: 99999999, pid_alive: false }, undefined, 'stopped by orchestrator; task_assign the task'],
  ['an operator\'s kill', { state: 'dead', pid: 99999998, pid_created: '5', pid_alive: false }, 'kill', 'killed by an operator\'s command'],
  ['no spawn to replace it', { state: 'stopped', stopped_by: 'retire', pid: 99999999, pid_alive: false }, 'restart-fails', 'is stopped: the plan has no build s'],
  ['a Codex builder', { state: 'dead', substrate: 'codex', pid: 99999999, pid_alive: false }, 'no-restart', 'is dead: a Codex worker is not repl'],
];
for (const [name, row, mode, want] of CAUSES) {
  test(`the E8 wake keeps the cause (${name}) inside ${RE.WAKE_TEXT_MAX} bytes with uuid ids`, async () => {
    if (mode === 'kill') KM.mark(dir, W, row.pid, row.pid_created);
    const env = envOf(row, mode === 'restart-fails' ? async () => { throw Object.assign(new Error('no session'), { code: 'E_NOT_FOUND' }); } : undefined);
    if (mode === 'no-restart') delete env.restart;
    const r = await RR.readyWorker({ worker: W, build: {}, step: 'fix_checks' }, env, U);
    assert.ok(r.res && r.res.outcome === 'exception', JSON.stringify(r));
    const w = wakeFor(r.res.error);
    assert.ok(Buffer.byteLength(w.text) <= RE.WAKE_TEXT_MAX, `${Buffer.byteLength(w.text)} bytes`);
    assert.ok(w.text.includes(`fix_checks: builder ${W} ${want}`) || w.text.includes(want), `${want} survives: ${w.text}`);
  });
}

test('a worker whose row is starting (a restart\'s relaunch) is retaken before anything is written: E_NOT_NOW', async () => {
  const env = envOf({ state: 'starting', pid: process.pid, pid_alive: true });
  env.core.task.list = async () => { throw new Error('nothing may be read or written for a starting worker'); };
  const r = await RR.readyWorker({ worker: W, build: {}, step: 'fix_checks' }, env, U);
  assert.strictEqual(r.res.outcome, 'skipped');
  assert.match(r.res.error, /^E_NOT_NOW: bld-60474b72 is starting/);
});

test('a starting row whose process has died is not coming up: it falls to the dead path (restart), not an endless E_NOT_NOW', async () => {
  const calls = [];
  const env = envOf({ state: 'starting', pid: 99999999, pid_alive: false }, async () => { calls.push('restart'); });
  env.core.worker.list = async () => ({ workers: [{ id: W, substrate: 'claude-code', state: calls.length ? 'idle' : 'starting', pid: calls.length ? process.pid : 99999999, pid_alive: calls.length ? true : false }] });
  const r = await RR.readyWorker({ worker: W, build: {}, step: 'fix_checks' }, env, U);
  assert.deepStrictEqual(calls, ['restart']);
  assert.deepStrictEqual(r, { worker: W });
});

test('a stopping row left by a restart is retaken for the restart grace only, then it is the normal exception', async () => {
  const run = (written_at) => RR.readyWorker({ worker: W, build: {}, step: 'fix_checks' }, envOf({ state: 'stopping', stopped_by: 'restart', pid: 99999999, pid_alive: false, written_at }), U);
  const recent = await run(Date.now() - 1000);
  assert.match(recent.res.error, /^E_NOT_NOW: bld-60474b72 is being restarted/);
  const old = await run(Date.now() - 10 * 60 * 1000);
  assert.strictEqual(old.res.outcome, 'exception', JSON.stringify(old));
});
