'use strict';
require('../helpers/tmp.cjs');
// A retaken step (claim reopened from a skipped E_NOT_NOW, its `retake_of` set) is a wait while it only re-checks, and at work once it passes
// its gate: core clears `retake_of` on its first stamped write (policy-stamp.cjs overrides), and the row reads as a first take, under the same bounds (live claimant, age).

const test = require('node:test');
const assert = require('node:assert');
const { createStallWatcher } = require('../../src/run/stall-wake.cjs');
const Q = require('../../src/run/stall-quiet.cjs');
const { core, sandbox, cleanup, callerFor } = require('../core/helpers.cjs');
const { openCore } = core('index.cjs');

const RUN = 'r1';
const LIVE = 4242;
const WAIT = 'E_NOT_NOW: the tree of X is not clear (a branch on it can still merge); the claim is reopened and the step retaken once it is';
const T = (id, over = {}) => ({ id, seq: 100, run_id: RUN, state: 'open', policy: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, ...over });
const tasks = [T('N'), T('X', { state: 'done', handoff: { by: 'b', at: 1 }, results: { trigger: 'release', evaluated_at: 2, executable: true, passed: true, checks: [] } })];
const row = (over) => ({ seq: 7, run_id: RUN, step: 'follow_up', task_id: 'X', trigger_table: 'task', trigger_id: 'X', trigger_seq: 100, policy_rev: 1, outcome: 'started', error: null, finished_at: null, claimant_pid: LIVE, ...over });
const snapOf = (r) => ({ runId: RUN, tasks, integrations: [], steps: [r], failures: [] });

// One retake claimed at `at`, polled every 2 s for `mins` minutes, the retake_of as given.
function drive(retakeOf, mins, step = 'follow_up') {
  const c = { t: 1000000 }, t0 = c.t, at = c.t, out = [];
  const w = createStallWatcher({ core: {}, runId: RUN, now: () => c.t, pidAlive: (p) => p === LIVE, reminders: false });
  for (; c.t - t0 <= mins * 60000; c.t += 2000) for (const e of w.poll(new Map(), snapOf(row({ step, retake_of: retakeOf, at })), [])) out.push({ min: (c.t - t0) / 60000, text: e.text });
  return out;
}

test('a retake at work (passed its gate) past the stall threshold raises no stall wake while its claimant lives and the bound holds', () => {
  assert.deepStrictEqual(drive(null, 8), []);
});

test('a retake at work is bounded like a first take: past the step bound it is named, not moving', () => {
  const out = drive(null, 12);
  assert.ok(out.length >= 1 && out[0].min > 9, JSON.stringify(out));
});

test('a retake that only waits is still not movement: it wakes within 5 minutes', () => {
  const out = drive(WAIT, 8);
  assert.ok(out.length >= 1 && out[0].min <= 5, JSON.stringify(out));
});

test('a retake at work with a dead claimant is not movement', () => {
  const snap = snapOf(row({ retake_of: null, at: 1000000, claimant_pid: 999999 }));
  const q = Q.stallOf(snap, [], new Map(), { now: 1000000 + 300000, pidAlive: (p) => p === LIVE });
  assert.ok(q && q.open.includes('N'), JSON.stringify(q));
});

test('quietOf, fingerprint and the waiting list agree: a waiting retake is listed waiting, a retake at work is not', () => {
  const ctx = { now: 1000000 + 300000, pidAlive: (p) => p === LIVE };
  const waiting = Q.stallOf(snapOf(row({ retake_of: WAIT, at: 1000000 })), [], new Map(), ctx);
  assert.ok(waiting && waiting.waiting.some((s) => s.startsWith('follow_up X')), JSON.stringify(waiting));
  assert.strictEqual(Q.stallOf(snapOf(row({ retake_of: null, at: 1000000 })), [], new Map(), ctx), null); // at work: the run moves
  assert.strictEqual(Q.fingerprint(snapOf(row({ retake_of: WAIT }))), Q.fingerprint(snapOf(row({ retake_of: null })))); // a started step is counted by its seq alone
});

test('core: a retaken claim keeps retake_of until its first stamped write, which clears it; a step that writes nothing is still a wait', async () => {
  const d = sandbox();
  const orch = await openCore({ dataDir: `${d}/data`, caller: callerFor('orchestrator'), embed: false });
  try {
    await orch.run.attach({ adapter_pid: process.pid });
    const h = orch.harness();
    const trig = { table: 'run', id: 'x' };
    const first = (await h.policy.claim({ step: 'build', trigger: trig, claimant_pid: process.pid })).row;
    await h.policy.finish({ seq: first.seq, outcome: 'skipped', error: WAIT });
    const re = (await h.policy.claim({ step: 'build', trigger: trig, claimant_pid: process.pid })).row;
    assert.strictEqual(re.retake_of, WAIT);
    const get = async () => (await h.policy.list({})).rows.find((r) => r.seq === re.seq);
    assert.strictEqual((await get()).retake_of, WAIT, 'nothing written yet: still a wait');
    await h.policyAs(re.seq).task.create({ spec: 'work the retake does' });
    const at = await get();
    assert.strictEqual(at.retake_of, null);
    assert.strictEqual(at.outcome, 'started');
  } finally { try { await orch.shutdownOwner(); } finally { await orch.close(); cleanup(d); } }
});
