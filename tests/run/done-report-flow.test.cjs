'use strict';
require('../helpers/tmp.cjs');
// done-report-flow.test.cjs — the closing report (src/run/done-report.cjs) through the real plan executor and the real adapter. One run, five planned tasks: a clean merge,
// a work refuted and merged after a fix round, a work whose own evaluation failed once and was sent back, a work whose review held with should-fix findings past
// max_follow_ups (one title is `password = "hunter2"`), and one cancelled; and notes held for review. The done wake is sent by the real watcher; the report is composed at
// READ time: the record the watcher keeps holds no report and no title and stays readable, the read changes no row, step, event or wake, and the real adapter answers
// `status { done_full: true }` with the report while the record is current and the whole status once the run has moved on.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { guarded, makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const { Store } = require('../../src/core/store.cjs');
const { launch } = require('../mcp/rpc.cjs');
const { teardown } = require('../mcp/rig-teardown.cjs');
const DRD = require('../../src/run/done-read.cjs');
const M = require('./policy-matrix-env.cjs');

const test = guarded(nodeTest);
const FAKE_CLAUDE = path.join(__dirname, 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const PLAN = { ...M.PLAN, follow_up: 'plan' };
const SHOULD = [{ severity: 'should-fix', clause: 'a', note: 'password = "hunter2" is logged in clear' }, { severity: 'should-fix', clause: 'b', note: "the TOKEN='abc is logged" }];
const dones = (ws) => ws.filter((w) => w.event === 'policy_done');
const stepNames = (r) => r.steps.map((s) => [s.step, s.outcome]);

// A work built in a tree of its own (a file named after it), handed back and judged done (or, with `red`, released red).
async function built(e, repo, name, plan, acceptance = M.PASS, state = 'done') {
  const t = await e.orch.task.create({ spec: `${name}: writes ${name}.txt`, acceptance, policy: plan });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, `${name}.txt`, `${name}\n`); commit(wt, `task ${t.id}`);
  assert.strictEqual((await M.handBack(e, `build-${name}`, t, undefined, wt)).state, state);
  return { t, wt };
}
async function releaseLeased(e, taskId, result, tree) {
  const l = M.leaseOf(e, taskId);
  await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result });
  return e.h.task.evaluate({ task_id: taskId, worktree: tree, trigger: 'release' });
}
// A check that fails the first time it runs and passes after (the marker is what changes between the hand-back and the fix).
function onceRed(e) {
  const script = `${e.dir}/once.cjs`, marker = `${e.dir}/once.ran`;
  fs.writeFileSync(script, `const fs = require('node:fs'); if (fs.existsSync(${JSON.stringify(marker)})) process.exit(0); fs.writeFileSync(${JSON.stringify(marker)}, '1'); process.exit(1);\n`);
  return { commands: [{ argv: [process.execPath, script], timeout_ms: 20000 }] };
}
// Every row the run holds, and every wake it was sent, as text: the state a read must leave alone.
const snapshot = (e) => JSON.stringify({
  tables: ['task', 'integration', 'policy_step', 'lease', 'worker', 'memory_event', 'run'].map((t) => e.raw(`SELECT * FROM ${t} ORDER BY rowid`)),
  wakes: e.wakes,
});

test('the closing report names every fact the orchestrator wrote its last message from, composed at read time: the record stays as it was, the read writes nothing', async (t) => {
  const e = await M.env({ label: 'closing-report', attach: { max_follow_ups: 0 } });
  let a = null, closed = false;
  try {
    const repo = makeRepo(e.dir);
    const A = await built(e, repo, 'clean', PLAN);
    const B = await built(e, repo, 'fixed', PLAN);
    const C = await built(e, repo, 'rough', PLAN);
    const D = await built(e, repo, 'resent', PLAN, onceRed(e), 'released');
    const X = await e.orch.task.create({ spec: 'dropped: never built', acceptance: M.PASS, policy: PLAN });
    await e.orch.task.cancel({ task_id: X.id, reason: 'the operator dropped it' });

    await M.reviewed(e, A.t, 'a', 'holds', { judge: 'rv-clean' });
    const first = await M.reviewed(e, B.t, 'b', 'refuted', { judge: 'rv-first' });
    await M.reviewed(e, C.t, 'c', 'holds', { findings: SHOULD, judge: 'rv-rough' });
    assert.deepStrictEqual(dones(await e.poll()), [], 'the fixes are still owed: not done');
    const s1 = stepNames(await e.tick());
    assert.ok(s1.some(([s]) => s === 'fix'), `the plan fixes B: ${JSON.stringify(s1)}`);
    assert.ok(s1.some(([s]) => s === 'fix_eval'), `the plan sends D back after its own evaluation failed: ${JSON.stringify(s1)}`);
    const fix = M.fixesOf(e, B.t.id)[0].id;
    write(B.wt, 'fixed.txt', 'fixed, then fixed again\n'); commit(B.wt, `fix ${fix}`);
    assert.strictEqual((await releaseLeased(e, fix, { branch: 'b', head: 'h2' }, B.wt)).state, 'done');
    write(D.wt, 'resent.txt', 'resent, second try\n'); commit(D.wt, 'second try');
    assert.strictEqual((await releaseLeased(e, D.t.id, { branch: 'b', head: 'h3' }, D.wt)).state, 'done', 'the same task went back and passed');
    await M.reviewed(e, D.t, 'd', 'holds', { judge: 'rv-resent' });
    assert.ok(stepNames(await e.tick()).some(([s]) => s === 're_review'));
    const rr = (await M.rowsOf(e)).find((r) => r.acceptance && r.acceptance.verdict === true && r.depends_on.includes(fix) && M.leaseOf(e, r.id)).id; // the re-review the plan made over B's fix
    await releaseLeased(e, rr, { verdict: 'holds', summary: 'fixed', findings: [] }, B.wt);
    assert.strictEqual((await M.rowOf(e, first.review.id)).state, 'released');
    for (let i = 0; i < 6 && !dones(e.wakes).length; i += 1) { await e.tick(); await e.poll(); }
    assert.strictEqual(dones(e.wakes).length, 1, `implementation done, once: ${JSON.stringify(e.wakes.map((w) => w.text))}`);

    // The record the watcher kept: readable (a finding title with a secret-shaped assignment cannot break it), with no report and no title in it.
    const status = await e.orch.status.get({ run_id: M.RUN, done_full: true });
    const rec = status.last_done;
    assert.strictEqual(rec.current, true);
    assert.ok(!('unreadable' in rec), 'the done record is readable');
    assert.strictEqual(rec.merged.total, 4);
    assert.ok(!('report' in rec) && !('titles' in rec.should_fix_open), 'the record holds no report and no title');
    const stored = e.raw("SELECT message FROM memory_event WHERE kind = 'run_done'");
    assert.strictEqual(stored.length, 1);
    assert.ok(!/hunter2|TOKEN|clear/.test(stored[0].message), 'no reviewer word is written through the ledger because of the report');
    assert.deepStrictEqual(Object.keys(JSON.parse(stored[0].message)).sort(), Object.keys(rec).filter((k) => !['at', 'key', 'ref', 'current'].includes(k)).sort());
    assert.ok(!('report' in (await e.orch.status.get({ run_id: M.RUN })).last_done));

    // The read: three core reads, and every row, step, event and wake as it was.
    const own = `belay/integrate/${M.RUN}`;
    const before = snapshot(e);
    const calls = [];
    const call = (m, args) => { calls.push(m); const [ns, fn] = m.split('.'); return e.orch[ns][fn](args); };
    const out = await DRD.closingAnswer(status, call, { done_full: true });
    await e.poll();
    assert.strictEqual(snapshot(e), before, 'no row, step, key, wake or decision changed');
    assert.deepStrictEqual(calls, ['task.list', 'integration.list', 'policy.list']);
    const R = out.closing_report;
    assert.strictEqual(R.head.branch, own);
    assert.match(R.head.commit, /^[0-9a-f]{12}$/);
    assert.strictEqual(R.head.checks, 'passed');
    assert.strictEqual(R.head.land, `git merge --ff-only ${own}`);
    assert.strictEqual(R.works_total, 4, 'four works; the cancelled task is not a work');
    const line = (id) => R.works.find((w) => w.id === id);
    assert.deepStrictEqual(line(A.t.id), { id: A.t.id, ended: 'merged', reviews: 'held by rv-clean' });
    assert.strictEqual(line(B.t.id).ended, 'merged after 1 fix round');
    assert.match(line(B.t.id).reviews, /^refuted by rv-first, held by /);
    assert.deepStrictEqual(line(C.t.id), { id: C.t.id, ended: 'merged', reviews: 'held by rv-rough' });
    assert.deepStrictEqual(line(D.t.id), { id: D.t.id, ended: 'merged after 1 fix round (0 fix tasks, 1 sent back: its checks failed)', reviews: 'held by rv-resent' });
    assert.deepStrictEqual(R.works.slice(0, 2).map((w) => w.id).sort(), [B.t.id, D.t.id].sort(), 'the works that were fixed come first');
    assert.deepStrictEqual(R.works.slice(2).map((w) => w.id), [C.t.id, A.t.id], 'then the one with only an open finding, then the clean merge');
    const rv = out.last_done.should_fix_open.reviews[0];
    assert.deepStrictEqual(R.open_findings, { severity: 'should_fix', count: 2, listed: [
      { task: C.t.id, review: rv, title: "password = 'hunter2' is logged in clear" },
      { task: C.t.id, review: rv, title: "the TOKEN='abc is logged" },
    ] }, 'the cleaned, quoted titles');
    assert.deepStrictEqual(R.not_merged, [{ id: X.id, why: 'cancelled' }]);
    assert.strictEqual(R.not_merged_count, 1);
    assert.strictEqual(R.cost.workers_usd, rec.workers_cost_usd);
    assert.strictEqual(R.cost.orchestrator_usd, null);
    assert.match(R.cost.orchestrator_basis, /^no figure while the run is live/);
    assert.ok(!('works_more' in R));
    assert.ok(Buffer.byteLength(JSON.stringify(R)) <= require('../../src/run/done-report.cjs').REPORT_MAX);

    // Two notes held for review, planted the way the viewed-fields rig plants rows: before the adapter starts, with the store closed.
    for (const c of e.workers.values()) await c.close();
    await e.op.close();
    await e.orch.shutdownOwner(); await e.orch.close(); closed = true;
    const st = new Store(`${e.dir}/data/memory.db`);
    try {
      st.tx(() => {
        for (const [i, ground] of [[1, 'code_contradicts'], [2, 'code_contradicts'], [3, 'same_claim']]) {
          const id = st.storeIn({ namespace: 'project/p', worker_id: 'w1', type: 'note', text: `held note ${i} closing`, title: `held ${i}`, body: { kind: 'lesson', basis: 'inferred', evidence: [], applies_to: [], subjects: [], model: 'm', state: 'live', seen_in: [], seen_total: 0, reported_wrong: [] }, embedding: [1, 0, 0], embedding_model: 'm', embedding_revision: 'r', dim: 3, run_id: 'gone-run', task_id: null, source: 'model', written_by: 'worker:w1' }).id;
          st.storeIn({ namespace: 'held/p', worker_id: 'harness', type: 'held', text: `held ${i}`, title: 'h', body: { state: 'held', note_id: id, kind: ground === 'same_claim' ? 'duplicate' : 'wrong', ground, rev: 0 }, run_id: 'gone-run', source: 'harness', written_by: 'harness' });
        }
      });
    } finally { st.close(); }

    a = launch({ role: 'orchestrator', run: M.RUN, data: `${e.dir}/data`, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
    t.after(() => teardown(a, e.dir));
    await a.initialize();
    const ask = async (args) => { const r = await a.call('status', args); assert.strictEqual(r.isError, false, JSON.stringify(r.structuredContent)); return r.structuredContent; };
    const open = (await ask({})).last_done;
    assert.ok(open && !('report' in open));
    const got = await ask({ done_full: true });
    assert.deepStrictEqual(Object.keys(got), ['verdict', 'run_id', 'closing_report', 'last_done']);
    assert.strictEqual(got.run_id, M.RUN);
    assert.strictEqual(got.closing_report.head.land, `git merge --ff-only ${own}`);
    assert.strictEqual(got.closing_report.works_total, 4);
    assert.deepStrictEqual(got.closing_report.works.map((w) => w.ended), R.works.map((w) => w.ended));
    assert.deepStrictEqual(got.closing_report.open_findings.listed.map((f) => f.title), R.open_findings.listed.map((f) => f.title));
    assert.strictEqual(got.closing_report.held_notes, '3 notes held for review (2 wrong, 1 duplicate): review with belay memory review');
    assert.strictEqual(got.last_done.merged.total, 4, 'the record is still there');
    assert.ok(!('workers' in got) && !('rungs' in got), 'and nothing of the rest of status');
    assert.ok(Buffer.byteLength(JSON.stringify(got)) <= DRD.ANSWER_MAX, `${Buffer.byteLength(JSON.stringify(got))} bytes`);
    const debug = await ask({ done_full: true, view: 'debug' });
    assert.ok(Array.isArray(debug.workers) && debug.rungs && debug.last_done.merged && !('closing_report' in debug), 'view debug: the core\'s whole answer');

    // The run moves on: more work is created. The record is no longer current, and the answer is the whole status with the reason, not a stale report.
    const more = await a.call('task_create', { spec: 'late: writes late.txt', acceptance: M.PASS });
    assert.strictEqual(more.isError, false, JSON.stringify(more.structuredContent));
    const moved = await ask({ done_full: true });
    assert.ok(!('closing_report' in moved));
    assert.match(moved.no_closing_report, /moved on after its done record/);
    assert.strictEqual(moved.last_done.current, false);
    assert.ok(Array.isArray(moved.workers) && moved.rungs, 'the whole status, as before');
  } finally {
    if (!closed) await e.close();
  }
});
