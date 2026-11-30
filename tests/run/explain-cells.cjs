'use strict';
// explain-cells.cjs — the real-core cells behind explain.cjs's table: each seed makes one halting exception in one task state on a sandbox store (the real core,
// executor and watcher: policy-matrix-env.cjs), each act is something the orchestrator can do, and `observe` says whether the core accepted the act and whether
// the derived halt read as lifted afterwards. Not a *.test.cjs file, so the runner does not run it.

const fs = require('node:fs');
const { makeRepo, write, commit } = require('../core/worktree-helpers.cjs');
const M = require('./policy-matrix-env.cjs');

const ESC = { kind: 'scope', reason: 'I changed b.txt, outside files_owned' };
const NOFIX = M.without(M.PLAN, 'fix');
const NOREVIEW = M.without(M.PLAN, 'review');
const NOMERGE = M.without(M.PLAN, 'integrate');
// An acceptance that passes while `<dir>/pass` exists: removing the file before a hand-back makes the release evaluation fail, and the `evaluate` act puts it back.
const gate = (e) => {
  const flag = `${e.dir}/pass`, script = `${e.dir}/gate.cjs`;
  fs.writeFileSync(flag, '1');
  fs.writeFileSync(script, `process.exit(require('node:fs').existsSync(${JSON.stringify(flag)}) ? 0 : 1);\n`);
  return { commands: [{ argv: [process.execPath, script], timeout_ms: 20000 }] };
};
const unpass = (e) => fs.rmSync(`${e.dir}/pass`, { force: true });
const ESCAPED = { branch: 'b', head: 'h', escalate: ESC };
const row = (e, id) => M.rowOf(e, id);

// A work in a git tree of its own (so an integration merge is possible), handed back and done.
async function treeWork(e, label, plan, result) {
  const repo = e.repo || (e.repo = makeRepo(e.dir));
  const t = await e.orch.task.create({ spec: `${label} edits ${label}.txt`, acceptance: M.PASS, policy: plan });
  const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
  write(wt, `${label}.txt`, `from ${label}\n`); commit(wt, `task ${t.id}`);
  await M.handBack(e, `build-${label}`, t, result, wt);
  return t;
}
// A work done with a refuted review, its fix made by the plan; the fix's hand-back escalates, filed under the work.
async function onFix(e, released) {
  const acceptance = gate(e);
  const { task } = await M.workDone(e, 'f', { acceptance });
  const { review } = await M.reviewed(e, task, 'f', 'refuted');
  await e.tick();
  const fix = M.fixesOf(e, task.id)[0].id;
  if (released) unpass(e);
  await M.handBackLeased(e, fix, ESCAPED);
  return { root: task.id, origin: fix, review: review.id };
}
// Two works that edit one file differently, both held; the first merges, the second conflicts at the policy integrate.
async function conflicting(e) {
  const repo = makeRepo(e.dir);
  const edit = async (label) => {
    const t = await e.orch.task.create({ spec: `${label} edits a.txt`, acceptance: M.PASS, policy: NOFIX });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    write(wt, 'a.txt', `from ${label}\n`); commit(wt, `task ${t.id}`);
    await M.handBack(e, `build-${label}`, t, undefined, wt);
    await M.reviewed(e, t, label, 'holds');
    return t;
  };
  await edit('a');
  const b = await edit('b');
  await e.tick();
  return { root: b.id, origin: b.id, tree: true };
}
// A review of a work that hands back a verdict with an escalation: filed under the work it judged.
async function onReview(e, verdict) {
  const { task } = await M.workDone(e, 'v');
  const review = await e.orch.task.create({ spec: 'review v', depends_on: [task.id], acceptance: { verdict: true } });
  const findings = verdict === 'refuted' ? [{ severity: 'blocking', clause: 'a', note: 'finding' }] : [];
  await M.handBack(e, 'judge-v', review, { verdict, summary: 's', findings, escalate: ESC });
  return { root: task.id, origin: review.id, review: verdict === 'refuted' ? review.id : null };
}
// Two evaluations at once, one failing beside the other: E6 on the slow one (a plan with no fix step).
async function beside(e) {
  const hold = `${e.dir}/hold.cjs`, release = `${e.dir}/release.cjs`, flag = `${e.dir}/other-ran`;
  fs.writeFileSync(hold, `const fs = require('node:fs'); const end = Date.now() + 25000; (function poll() { if (fs.existsSync(${JSON.stringify(flag)})) process.exit(1); if (Date.now() > end) process.exit(3); setTimeout(poll, 10); })();
`);
  fs.writeFileSync(release, `require('node:fs').writeFileSync(${JSON.stringify(flag)}, '1');
`);
  const mk = (label, script) => e.orch.task.create({ spec: label, acceptance: { commands: [{ argv: [process.execPath, script], timeout_ms: 30000 }] }, policy: NOFIX });
  const slow = await mk('slow', hold), quick = await mk('quick', release);
  await e.worker('rv');
  const lease = async (t, w) => { const wc = await e.worker(w); const a = await e.orch.task.assign({ task_id: t.id, worker_id: w }); await wc.lease.release({ lease_id: a.new_lease.id, reason: 'done', result: { branch: 'b', head: 'h' } }); };
  await lease(slow, 'build-slow'); await lease(quick, 'build-quick');
  await Promise.all([M.evaluate(e, slow.id), M.evaluate(e, quick.id)]);
  return { root: slow.id, origin: slow.id };
}
const refutedWork = async (e) => { const { task, builder } = await M.workDone(e, 'e'); const { review } = await M.reviewed(e, task, 'e', 'refuted'); return { task, builder, review }; };
const stopBuilder = (e, builder) => e.orch.worker.write({ id: builder, substrate: 'claude-code', pid: process.pid, state: 'stopped', session_id: `s-${builder}`, last_event_at: Date.now(), worktree: e.dir });

// A seed -> { root, origin (the task a re-assign, cancel, evaluate or acceptance amend is made on), review (a refuted review of root, or null), tree }
const SEEDS = {
  'escalation/released': { kind: 'escalation', run: async (e) => { const t = await e.orch.task.create({ spec: 'w', acceptance: gate(e), policy: M.PLAN }); unpass(e); await M.handBack(e, 'build-a', t, ESCAPED); return { root: t.id, origin: t.id }; } },
  'escalation/done': { kind: 'escalation', run: async (e) => { const t = await e.orch.task.create({ spec: 'w', acceptance: M.PASS, policy: M.PLAN }); await M.handBack(e, 'build-a', t, ESCAPED); return { root: t.id, origin: t.id }; } },
  'escalation/done-refuted': { kind: 'escalation', run: async (e) => { const t = await e.orch.task.create({ spec: 'w', acceptance: M.PASS, policy: M.PLAN }); await M.handBack(e, 'build-a', t, ESCAPED); const { review } = await M.reviewed(e, t, 'w', 'refuted'); return { root: t.id, origin: t.id, review: review.id }; } },
  'escalation/done-merged': { kind: 'escalation', run: async (e) => { const t = await treeWork(e, 'm', M.PLAN, ESCAPED); const m = await e.orch.integration.merge({ task_ids: [t.id] }); if (!m.passed) throw new Error('the merge did not pass'); return { root: t.id, origin: t.id, tree: true }; } },
  'escalation-on-fix/released': { kind: 'escalation', run: (e) => onFix(e, true) },
  'escalation-on-fix/done': { kind: 'escalation', run: (e) => onFix(e, false) },
  'E1/open': { kind: 'E1', plan: { ...NOMERGE, build: null }, run: async (e) => { const dep = await e.orch.task.create({ spec: 'dep', acceptance: M.PASS, policy: NOMERGE }); const t = await e.orch.task.create({ spec: 'next', acceptance: M.PASS, depends_on: [dep.id], policy: { ...NOMERGE, build: null } }); await M.handBack(e, 'build-d', dep); return { root: t.id, origin: t.id }; } },
  'E1/done': { kind: 'E1', plan: NOREVIEW, run: async (e) => { const { task } = await M.workDone(e, 'n', { plan: NOREVIEW }); return { root: task.id, origin: task.id }; } },
  'E2/done': { kind: 'E2', attach: { fix_hard_cap: 0, fix_hard_cap_source: 'run spec' }, run: async (e) => { const { task, review } = await refutedWork(e); return { root: task.id, origin: task.id, review: review.id }; } },
  'escalation-on-review/released': { kind: 'escalation', run: (e) => onReview(e, 'refuted') },
  'escalation-on-review/done': { kind: 'escalation', run: (e) => onReview(e, 'holds') },
  'E2/done-soft': { kind: 'E2', attach: { max_fix_rounds: 0 }, run: async (e) => { const { task, review } = await refutedWork(e); return { root: task.id, origin: task.id, review: review.id }; } },
  'E2/released': { kind: 'E2', attach: { fix_hard_cap: 0, fix_hard_cap_source: 'run spec' }, run: async (e) => { const { task } = await M.workDone(e, 'x', { acceptance: M.FAIL }); return { root: task.id, origin: task.id }; } },
  'E6/released': { kind: 'E6', plan: NOFIX, run: beside },
  'E3/done': { kind: 'E3', plan: NOFIX, run: conflicting },
  'E5/released': { kind: 'E5', plan: NOFIX, run: async (e) => { const { task } = await M.workDone(e, 'x', { acceptance: M.FAIL, plan: NOFIX }); return { root: task.id, origin: task.id }; } },
  'E7/done': { kind: 'E7', run: async (e) => { const { task } = await M.workDone(e, 's'); await M.reviewed(e, task, 's', 'holds', { findings: [{ severity: 'should-fix', clause: 'a', note: 'tests run only in UTC' }] }); return { root: task.id, origin: task.id }; } },
  'E8/done': { kind: 'E8', run: async (e) => { const { task, builder, review } = await refutedWork(e); await stopBuilder(e, builder); await e.tick(); return { root: task.id, origin: task.id, review: review.id }; } },
  'E8/done-unreviewed': { kind: 'E8', run: async (e) => { const { task } = await M.workDone(e, 'u'); await e.worker('rv'); await stopBuilder(e, 'rv'); await e.tick(); return { root: task.id, origin: task.id }; } }, // the plan's reviewer is stopped: the review step fails, no review exists
  'E8/released': { kind: 'E8', run: async (e) => { const t = await e.orch.task.create({ spec: 'w', acceptance: gate(e), policy: M.PLAN }); unpass(e); await M.handBack(e, 'build-r', t); await stopBuilder(e, 'build-r'); await e.tick(); return { root: t.id, origin: t.id }; } },
  'E8/open': { kind: 'E8', run: async (e) => { await e.worker('bx'); await stopBuilder(e, 'bx'); const t = await e.orch.task.create({ spec: 'w', acceptance: M.PASS, policy: { ...M.PLAN, build: { worker: 'bx' } } }); await e.tick(); return { root: t.id, origin: t.id }; } },
};

const ACTS = {
  reassign: async (e, c) => { await e.worker('rx'); return e.orch.task.assign({ task_id: c.origin, worker_id: 'rx' }); },
  cancel: (e, c) => e.orch.task.cancel({ task_id: c.origin }),
  evaluate: (e, c) => { fs.writeFileSync(`${e.dir}/pass`, '1'); return e.orch.task.evaluate({ task_id: c.origin, worktree: e.dir }); },
  amend_acceptance: (e, c) => e.orch.task.create({ id: c.origin, amend: true, acceptance: M.PASS }),
  amend_plan: (e, c) => e.orch.task.create({ id: c.root, amend: true, policy: c.plan }),
  amend_plan_origin: (e, c) => e.orch.task.create({ id: c.origin, amend: true, policy: c.plan }),
  fix_from_review: (e, c) => { if (!c.review) throw Object.assign(new Error('no refuted review'), { code: 'NO_REVIEW' }); return e.orch.task.fixFromReview({ review_id: c.review }); },
  new_review: (e, c) => e.orch.task.create({ spec: 'a new review', depends_on: [c.root], acceptance: { verdict: true } }),
  merge: async (e, c) => { if (!c.tree) throw Object.assign(new Error('no tree'), { code: 'NO_TREE' }); const m = await e.orch.integration.merge({ task_ids: [c.root] }); if (!m.passed) throw Object.assign(new Error('merge did not pass'), { code: 'NOT_PASSED' }); return m; },
};

// Every act on a seed. A refused act writes nothing, so one store tries all the refused ones; an accepted act changes the store, so the next act gets a new one.
// -> { halt (the halt as explain.halts reads it before any act, or null), acts: { <act>: { accepted, code, lifted } } }; `lifted` is whether the exception no longer
// halts after the act (derived again; a cancelled root counts).
async function observeAll(seed, names = Object.keys(ACTS)) {
  const s = SEEDS[seed], acts = {};
  let halt = null, pending = names.slice();
  while (pending.length) {
    const e = await M.env({ label: `cell-${seed}`.replace('/', '-'), attach: s.attach || {} });
    try {
      const c = { ...(await s.run(e)), kind: s.kind, plan: s.plan || M.PLAN };
      await e.poll();
      const live = () => e.watcher.active().some((x) => x.exception === s.kind && x.task_id === c.root && !x.lifted);
      const EX = require('../../src/run/explain.cjs');
      if (!halt) { const snap = e.watcher.snapshot(); halt = EX.halts(M.PW.derive({ ...snap, failures: snap.failures || [] }), snap.tasks, M.RUN).find((h) => h.kind === s.kind && h.task === c.root) || null; }
      if (!live()) throw new Error(`seed ${seed} did not make a live ${s.kind} on ${c.root}`);
      // The rules that read an act of the orchestrator compare its write with the exception's fact by milliseconds, strictly: an act in the same millisecond as the
      // seed's last write is not read as after it. The first act is made once the clock has passed the seed (a real orchestrator is never that fast).
      for (const t0 = Date.now(); Date.now() <= t0;) await new Promise((r) => setImmediate(r));
      while (pending.length) {
        const act = pending.shift();
        let accepted = true, code = null;
        try { await ACTS[act](e, c); } catch (err) { accepted = false; code = err && err.code ? err.code : String(err && err.message).slice(0, 60); }
        await e.poll();
        acts[act] = { accepted, code, lifted: !live() || (await row(e, c.root)).state === 'cancelled' };
        if (accepted) break;
      }
    } finally { await e.close(); }
  }
  return { halt, acts };
}
// A follow-up the plan made (no plan revision of its own) whose hand-back escalated, evaluated done: one plan amend of it lifts, as for any task.
SEEDS['escalation/done-follow-up'] = { kind: 'escalation', plan: require('./follow-up-tree-env.cjs').PLAN, run: async (e) => {
  const F = require('./follow-up-tree-env.cjs');
  const { wt } = await F.held(e, { cap: 1 });
  await e.tick(); await e.tick(); // the work integrates, then the plan makes the follow-up
  const fu = (await F.followUps(e))[0];
  write(wt, 'f.txt', 'f\n'); commit(wt, 'follow-up work');
  const l = M.leaseOf(e, fu.id);
  await (await e.worker(l.holder)).lease.release({ lease_id: l.id, reason: 'done', result: { ...ESCAPED, head: 'f' } });
  await F.evalIn(e, fu.id, wt);
  return { root: fu.id, origin: fu.id };
} };
// A merged head that is red (a's file breaks b's check) and the builder of the fix_checks step stopped by the orchestrator: E8 on done work that is merged.
SEEDS['E8/done-merged'] = { kind: 'E8', run: async (e) => {
  const repo = makeRepo(e.dir);
  await e.orch.run.attach({ adapter_pid: process.pid, project_dir: repo });
  const work = async (label, files, acceptance) => {
    const t = await e.orch.task.create({ spec: label, acceptance, policy: M.PLAN });
    const wt = (await e.op.task.worktreeCreate({ task_id: t.id, repo })).worktree.path;
    for (const [f, text] of Object.entries(files)) write(wt, f, text);
    commit(wt, `task ${t.id}`);
    await M.handBack(e, `build-${label}`, t, undefined, wt);
    await M.reviewed(e, t, label, 'holds');
    return t;
  };
  await work('a', { 'bad.txt': 'x' }, M.PASS);
  const b = await work('b', { 'check.cjs': "process.exit(require('node:fs').existsSync('bad.txt') ? 1 : 0);" }, { commands: [{ argv: [process.execPath, 'check.cjs'], timeout_ms: 20000 }] });
  await e.tick();
  await e.orch.worker.write({ id: 'build-b', state: 'stopped', pid: require('../core/helpers.cjs').deadPid(), exit_code: 0, death_established_by: 'exit-event', stopped_by: 'orchestrator' });
  await e.exec({ dataDir: `${e.dir}/data`, restartWorker: async () => {} }).tick();
  return { root: b.id, origin: b.id };
} };
module.exports = { SEEDS, ACTS, observeAll };
