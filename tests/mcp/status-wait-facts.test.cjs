'use strict';
require('../helpers/tmp.cjs');
// status-wait-facts.test.cjs: the orchestrator's `status` carries, per worker, the facts worker_wait's answer also carries
// (idle_without_task, queued_dropped, previous_row_dropped): exactly when worker_wait would return them, absent otherwise, from a run
// manager the adapter already has open and never by opening one. Through the built adapter with the fake Claude Code, and the merge
// itself against rows shaped as the manager writes them.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const { launch, sandboxDir, ROOT } = require('./rpc.cjs');
const SF = require('../../src/mcp/status-facts.cjs');
const WF = require('../../src/run/wait-facts.cjs');

const FAKE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const USER_SETTINGS = `${ROOT}/tests/run/fixtures/user-settings.json`;

async function start(t, env = {}) {
  const data = sandboxDir('statusfacts');
  fs.mkdirSync(`${data}/wt`, { recursive: true });
  const a = launch({ role: 'orchestrator', data, fake: false, noEmbed: true, env: { BELAY_FAKE_PATHS: JSON.stringify({ claudeExe: FAKE, codexExe: FAKE, userSettings: USER_SETTINGS }), ...env } });
  t.after(async () => { await a.close(); a.kill(); });
  await a.initialize();
  return { a, data };
}
const spawnW1 = async (a, data) => {
  const s = await a.call('worker_spawn', { substrate: 'claude-code', worktree: `${data}/wt`, prompt: 'go', worker_id: 'w1' });
  assert.strictEqual(s.isError, false, JSON.stringify(s.structuredContent));
};
const worker = async (a) => (await a.call('status', {})).structuredContent.workers.find((w) => w.id === 'w1');
const FACTS = ['idle_without_task', 'queued_dropped', 'previous_row_dropped'];

test('adapter: status names an idle worker with no task exactly when worker_wait does', { timeout: 120000 }, async (t) => {
  const { a, data } = await start(t, { BELAY_TEST_MODE: '1', BELAY_IDLE_REMIND_MS: '0' });
  await spawnW1(a, data);
  const waited = (await a.call('worker_wait', { worker_ids: ['w1'], timeout_ms: 20000 })).structuredContent; // its first turn ended
  const again = (await a.call('worker_wait', { worker_ids: ['w1'], timeout_ms: 5000 })).structuredContent;
  assert.deepStrictEqual(again.idle_without_task, ['w1'], JSON.stringify([waited, again]));
  const w = await worker(a);
  assert.strictEqual(w.idle_without_task, true, JSON.stringify(w));
  assert.deepStrictEqual(FACTS.filter((k) => k in w), ['idle_without_task'], 'only the fact that holds is present');
});

test('adapter: under the idle threshold neither worker_wait nor status says anything, and the worker entry has no extra field', { timeout: 120000 }, async (t) => {
  const { a, data } = await start(t);
  await spawnW1(a, data);
  const waited = (await a.call('worker_wait', { worker_ids: ['w1'], timeout_ms: 20000 })).structuredContent;
  assert.strictEqual(waited.idle_without_task, undefined, JSON.stringify(waited));
  const w = await worker(a);
  assert.deepStrictEqual(FACTS.filter((k) => k in w), [], JSON.stringify(w));
});

test('adapter: a status call opens no run manager, and says nothing of workers before one is open', { timeout: 60000 }, async (t) => {
  const { a } = await start(t, { BELAY_TEST_MODE: '1', BELAY_IDLE_REMIND_MS: '0' });
  const s = await a.call('status', {});
  assert.strictEqual(s.isError, false, JSON.stringify(s.structuredContent));
  assert.ok(!/worker control pipe/.test(a.stderr), 'status started a run manager');
  for (const w of s.structuredContent.workers || []) assert.deepStrictEqual(FACTS.filter((k) => k in w), []);
});

const dropRec = { event: 'dropped', count: 2, bytes: 10, reason: 'pause', at: 5 };
const rec = (o) => ({ id: 'x', launches: 2, child: null, settled: false, ...o });

test('the facts of a manager\'s records: queued_dropped, and previous_row_dropped for the current life only', async () => {
  const prior = { state: 'dead', exit_code: 3, exit_signal: null, established_by: 'exit-event', launch: 2 };
  const out = await WF.byWorker(null, [rec({ id: 'a', queuedDropped: [dropRec] }), rec({ id: 'b', droppedRow: prior }), rec({ id: 'c', droppedRow: { ...prior, launch: 1 } }), rec({ id: 'd', queuedDropped: [] })]);
  assert.deepStrictEqual(out, { a: { queued_dropped: [dropRec] }, b: { previous_row_dropped: prior } }, 'a worker with nothing to say is absent');
});

test('status-facts adds a fact to its worker only, leaves an answer with nothing to say as it was, and survives a failing derivation', async () => {
  const answer = { verdict: 'alive', workers: [{ id: 'a', state: 'running' }, { id: 'b', state: 'running' }] };
  assert.strictEqual(await SF.add(answer, null), answer, 'no open manager: the answer as it was');
  assert.strictEqual(await SF.add(answer, { waitFacts: async () => ({}) }), answer, 'nothing to say: the same object');
  assert.strictEqual(await SF.add(answer, { waitFacts: async () => { throw new Error('boom'); } }), answer, 'a failed derivation leaves the ladder alone');
  const out = await SF.add(answer, { waitFacts: async () => ({ a: { queued_dropped: [dropRec] }, gone: { idle_without_task: true } }) });
  assert.deepStrictEqual(out.workers, [{ id: 'a', state: 'running', queued_dropped: [dropRec] }, { id: 'b', state: 'running' }]);
  assert.strictEqual(out.verdict, 'alive');
  const noWorkers = { verdict: 'stopped' };
  assert.strictEqual(await SF.add(noWorkers, { waitFacts: async () => ({ a: { idle_without_task: true } }) }), noWorkers);
});

test('a fact goes onto an entry of this run only: another run that reuses the id is left as it is', async () => {
  const answer = { workers: [{ id: 'coder-1', run_id: 'runB', state: 'running' }, { id: 'coder-1', run_id: 'runA', state: 'idle' }] };
  const manager = { waitFacts: async () => ({ 'coder-1': { idle_without_task: true, queued_dropped: [dropRec] } }) };
  const out = await SF.add(answer, manager, 'runA');
  assert.deepStrictEqual(out.workers[0], { id: 'coder-1', run_id: 'runB', state: 'running' }, 'the other run\'s worker is not labelled idle');
  assert.deepStrictEqual(out.workers[1], { id: 'coder-1', run_id: 'runA', state: 'idle', idle_without_task: true, queued_dropped: [dropRec] });
  const onlyOther = { workers: [{ id: 'coder-1', run_id: 'runB' }] };
  assert.deepStrictEqual((await SF.add(onlyOther, manager, 'runA')).workers, onlyOther.workers);
});

test('the routine row of a Codex worker (idle, clean exit) is left out of status, and a row that is news is shown; worker_wait still carries both', async () => {
  const EX = require('../../src/run/exit.cjs');
  const { priorRow } = WF;
  const codexLife = (id, exitCode, stopped) => {
    const w = { id, substrate: 'codex', launches: 1, queue: Promise.resolve(), child: null, settled: false, turnEnded: true, turnWaiters: [], exitWaiters: [], readyWaiters: [], stopRequested: !!stopped };
    EX.settle(w, exitCode, null, 'exit-event', { writeRow: async () => ({}) }); // the process ended after its turn
    return w;
  };
  const clean = codexLife('clean', 0, false);
  const failed = codexLife('failed', 3, false);
  const stopped = codexLife('stopped', 0, true);
  for (const w of [clean, failed, stopped]) w.launches += 1; // the next message launched the next process before the row was written
  await Promise.all([clean, failed, stopped].map((w) => w.queue));
  assert.strictEqual(clean.droppedRow.state, 'idle', 'a clean Codex turn end is the routine drop');
  assert.deepStrictEqual(await WF.byWorker(null, [clean]), {}, 'status says nothing of it');
  assert.ok(priorRow(clean).previous_row_dropped, 'worker_wait\'s derivation still carries it');
  assert.deepStrictEqual(Object.keys(await WF.byWorker(null, [failed, stopped])).sort(), ['failed', 'stopped'], 'a failed or stopped life is news');
});
