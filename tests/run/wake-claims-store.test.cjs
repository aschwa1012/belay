'use strict';
require('../helpers/tmp.cjs');
// wake-claims-store.test.cjs — a REAL sandbox store: one planned task refuted by its review, the policy step that makes the fix, then a second
// planned task whose evaluation fails. The wake publisher over the real core publishes that failure as one exception wake, claims it, and
// rides the digest of the step on it; the receipt a checker reads (digests[]) shows every step once. No model, no sleep.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { core, sandbox, callerFor } = require('../core/helpers.cjs');
const { guarded } = require('../core/worktree-helpers.cjs');
const { createPolicyExecutor } = require('../../src/run/policy-exec.cjs');
const { startWakePublisher } = require('../../src/run/wake-pipe.cjs');
const D = require('../../src/run/run-digest.cjs');

const test = guarded(nodeTest);
const { openCore } = core('index.cjs');
const RUN = 'test-run';
const PLAN = { fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

test('a planned task, a refuted review, the policy fix, then a failed evaluation: one exception wake, claimed, the step in one digest', async () => {
  const dir = sandbox();
  const orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  await orch.run.attach({ adapter_pid: process.pid });
  const h = orch.harness();
  const workers = [];
  const worker = async (id) => {
    await orch.worker.write({ id, substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: `s-${id}`, last_event_at: Date.now(), worktree: dir });
    const c = await openCore({ dataDir: `${dir}/data`, caller: callerFor('worker', { worker_id: id }), embed: false });
    workers.push(c);
    return c;
  };
  const handBack = async (workerId, task, result) => {
    const w = await worker(workerId);
    const a = await orch.task.assign({ task_id: task.id, worker_id: workerId });
    await w.lease.release({ lease_id: a.new_lease.id, reason: 'done', result });
    return h.task.evaluate({ task_id: task.id, worktree: dir, trigger: 'release' });
  };
  let pub = null; let sock = null;
  try {
    const work = await orch.task.create({ spec: 'work', acceptance: PASS, policy: PLAN });
    assert.strictEqual((await handBack('builder-1', work, { branch: 'b', head: 'h' })).state, 'done');
    const review = await orch.task.create({ spec: 'review', depends_on: [work.id], acceptance: { verdict: true } });
    await handBack('judge-1', review, { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'finding' }] });
    const exec = createPolicyExecutor({ core: h, runId: RUN, assignFor: (stepCore) => async (a) => stepCore.task.assign(a), closeWaitMs: 0, identity: { pid: process.pid, created: 'own' } });
    exec.arm();
    assert.deepStrictEqual((await exec.tick()).steps.map((s) => [s.step, s.outcome]), [['fix', 'done']]);

    // A second planned task whose evaluation fails: an E5 exception, derived from the rows, which the wake delivers.
    const FAIL = { commands: [{ argv: [process.execPath, '-e', 'process.exit(1)'], timeout_ms: 20000 }] };
    const bad = await orch.task.create({ spec: 'bad', acceptance: FAIL, policy: { integrate: 'on_hold' } }); // no fix step: a failed evaluation is the E5 wake
    assert.strictEqual((await handBack('builder-2', bad, { branch: 'b2', head: 'h2' })).state, 'released');

    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\belay-test-wcs-${crypto.randomBytes(5).toString('hex')}` : path.join(dir, `wcs-${crypto.randomBytes(5).toString('hex')}.sock`);
    pub = startWakePublisher({ core: orch, runId: RUN, dataDir: `${dir}/data`, pipeName: pipe, pollMs: 50 });
    await pub.listening;
    const lines = []; let buf = '';
    sock = net.connect(pipe);
    sock.on('data', (d) => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    sock.on('error', () => {});
    const E5 = () => lines.filter((l) => l.text && /exception E5/.test(l.text));
    for (let n = 0; n < 200 && !E5().length; n += 1) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(E5().length, 1, JSON.stringify(lines));
    assert.match(E5()[0].text, /\(ref [0-9a-f]{8}\)|\| belay did: /, 'the claimed wake carries its ref or the digest of the step');
    const marker = pub.receipt().find((r) => r.exception === 'E5');
    assert.ok(marker && marker.task_id === bad.id, JSON.stringify(pub.receipt()));
    assert.ok(D.isClaimed({ dataDir: `${dir}/data`, runId: RUN, uid: `${marker.worker_id}:${marker.key}` }), 'claimed when published');

    const receipt = await D.receiptField(h, `${dir}/data`, RUN);
    const steps = orch.owner.engine.store.p('SELECT seq FROM policy_step').all().map((r) => r.seq);
    const shown = receipt.digests.flatMap((d) => d.lines.map((l) => l.step_seq));
    const owed = (await D.listFresh(h, `${dir}/data`, RUN)).filter((r) => D.finished(r) && !shown.includes(Number(r.seq))).map((r) => Number(r.seq));
    assert.deepStrictEqual([...shown, ...owed].sort(), steps.sort(), 'every step is in exactly one digest or still owed, never twice');
    assert.strictEqual(new Set(shown).size, shown.length, 'none twice');
    assert.ok(receipt.digests.every((d) => d.via === 'wake'));
  } finally {
    if (sock) sock.destroy();
    if (pub) await pub.stop();
    for (const w of workers) await w.close();
    try { await orch.shutdownOwner(); } finally { await orch.close(); }
  }
});
