'use strict';
require('../helpers/tmp.cjs');
// silent-lever.test.cjs — the run lever `silent_after_ms` and the worker row's two columns (ADR 0074 amendment 17): the spec parses it, run.attach
// records it on the run row and carries it across a pause, worker.write stores silent_since and silent_kind and a write that carries null clears them,
// and `belay agents` shows a silent worker as such, whatever its mid_turn says.

const { test } = require('node:test');
const assert = require('node:assert');
const { parseLevers } = require('../../src/cli/run-levers.cjs');
const { KNOWN_KEYS } = require('../../src/cli/run-spec.cjs');
const D = require('../../src/cli/agents-derive.cjs');
const A = require('../../src/cli/cmd-agents.cjs');
const { env } = require('./policy-review-env.cjs');

test('the spec lever: a whole number of ms from three minutes to an hour, recorded with the other levers; anything else is refused', () => {
  assert.strictEqual(parseLevers({ silent_after_ms: 180000 }).silent_after_ms, 180000);
  assert.strictEqual(parseLevers({}).silent_after_ms, undefined, 'absent unless the spec says it');
  for (const bad of [179999, 3600001, 1.5, '300000', null, -1, 0]) assert.match(parseLevers({ silent_after_ms: bad }).error, /silent_after_ms must be a whole number of milliseconds from 180000 to 3600000/, String(bad));
  assert.ok([].concat(KNOWN_KEYS instanceof Set ? [...KNOWN_KEYS] : KNOWN_KEYS).includes('silent_after_ms'), 'the spec key is known');
});

test('run.attach records the lever on the run row and refuses a bad one; the row reads it back', async () => {
  const e = await env('silent-lever', { silent_after_ms: 90000 });
  try {
    assert.strictEqual((await e.orch.run.get({})).run.silent_after_ms, 90000);
  } finally { await e.close(); }
  const f = await env('silent-lever-unset');
  try {
    assert.strictEqual((await f.orch.run.get({})).run.silent_after_ms, null, 'unset reads null: belay\'s default');
    await assert.rejects(() => f.orch.run.attach({ adapter_pid: process.pid, silent_after_ms: 0 }), /silent_after_ms must be null or a positive integer/);
  } finally { await f.close(); }
});

test('worker.write stores the mark; a write that carries null clears it, and one that leaves it out keeps it', async () => {
  const e = await env('silent-columns');
  try {
    const base = { id: 'w1', substrate: 'claude-code', pid: process.pid, state: 'running', session_id: 's', last_event_at: 5000 };
    await e.orch.worker.write({ ...base, silent_since: 5000, silent_kind: 'tool_result' });
    const marked = (await e.orch.worker.get({ worker_id: 'w1' }));
    assert.deepStrictEqual([marked.silent_since, marked.silent_kind], [5000, 'tool_result']);
    assert.strictEqual((await e.orch.worker.list({})).workers.find((w) => w.id === 'w1').silent_since, 5000, 'worker.list carries it for the wake poll');
    await e.orch.worker.write({ ...base, last_event_at: 6000 }); // a write that leaves the two out keeps what the row said
    assert.strictEqual((await e.orch.worker.get({ worker_id: 'w1' })).silent_since, 5000);
    await e.orch.worker.write({ ...base, silent_since: null, silent_kind: null });
    const cleared = await e.orch.worker.get({ worker_id: 'w1' });
    assert.deepStrictEqual([cleared.silent_since, cleared.silent_kind], [null, null]);
  } finally { await e.close(); }
});

test('belay agents: a silent worker is shown as stalled with how long and why, even when mid_turn is 0; a worker that is not silent is shown as before', () => {
  const NOW = 2000000;
  const row = (o) => ({ id: 'w', substrate: 'claude-code', state: 'running', pid: 4242, pid_alive: true, mid_turn: 0, ...o });
  const quiet = D.workerDisplay(row({}), { pending: false, stall: null, now: NOW });
  assert.strictEqual(quiet.display_state, 'idle', 'the worker row that said running and idle for 13 minutes, before the mark');
  assert.strictEqual(quiet.silent_for_ms, undefined);
  const s = D.workerDisplay(row({ silent_since: NOW - 13 * 60000, silent_kind: 'tool_result' }), { pending: false, stall: null, now: NOW });
  assert.strictEqual(s.display_state, 'stalled');
  assert.strictEqual(s.silent_for_ms, 13 * 60000);
  assert.strictEqual(s.silent_since_ms, NOW - 13 * 60000);
  assert.match(s.display_state_established_by, /silent_since .*no tool call open and no event since; last event tool_result/);
  assert.strictEqual(D.workerDisplay(row({ silent_since: null }), { pending: false, stall: null, now: NOW }).silent_for_ms, undefined, 'a null column is not a silence');
  // A dead pid or a stop outranks the mark: a stale mark on a row that is no longer running says nothing.
  assert.strictEqual(D.workerDisplay(row({ silent_since: NOW - 1000, pid_alive: false }), { pending: false, stall: null, now: NOW }).display_state, 'dead');
  assert.strictEqual(D.workerDisplay(row({ silent_since: NOW - 1000, state: 'stopping' }), { pending: false, stall: null, now: NOW }).display_state, 'stopping');
  assert.strictEqual(D.workerDisplay(row({ silent_since: NOW - 1000, state: 'paused' }), { pending: false, stall: null, now: NOW }).display_state, 'parked');
  // The text row says it in words.
  const text = A.renderText({ agents: [{ id: 'w', role: 'builder', model: 'm', effort: 'high', state: 'running', display_state: s.display_state, silent_for_ms: s.silent_for_ms, task: null, cache: { state: 'unknown' }, cost_usd: null, context_tokens: null }], footer: { total_cost_usd: null } });
  assert.match(text, /state running {2}display stalled {2}silent 13 min/);
});

// What api.md says of a lease at expiry, on the real core: nothing sweeps it, its holder may renew it while nobody else was given the task, and the hand-back lands.
test('an expired lease stays unreleased and the task assigned; its holder may renew it and a hand-back lands', async () => {
  const e = await env('silent-expired-lease');
  try {
    const { PASS } = require('./policy-review-env.cjs');
    const t = await e.orch.task.create({ spec: 'write a.txt', acceptance: PASS });
    const w = await e.worker('w1');
    const a = await e.orch.task.assign({ task_id: t.id, worker_id: 'w1', ttl_ms: 1 });
    const end = Date.now() + 10000;
    let view;
    do { view = (await e.orch.task.get({ task_id: t.id })); } while (!view.lease.expired && Date.now() < end && await new Promise((r) => setTimeout(r, 5)) === undefined);
    assert.strictEqual(view.lease.expired, true, 'the read says expired');
    assert.strictEqual(view.lease.id, a.new_lease.id);
    assert.strictEqual(view.state, 'assigned', 'nothing moved the task at expiry');
    assert.strictEqual(e.raw('SELECT released_at FROM lease WHERE id = ? ORDER BY seq DESC LIMIT 1', a.new_lease.id)[0].released_at, null, 'nothing released it');
    const renewed = await w.lease.renew({ lease_id: a.new_lease.id });
    assert.strictEqual(renewed.id, a.new_lease.id, 'the holder\'s renew restates the same lease');
    assert.strictEqual((await e.orch.task.get({ task_id: t.id })).lease.expired, false);
    const out = await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual(out.state, 'released', 'the hand-back landed under the renewed lease');
    assert.strictEqual((await e.orch.task.get({ task_id: t.id })).handoff.by, 'w1');
  } finally { await e.close(); }
});
