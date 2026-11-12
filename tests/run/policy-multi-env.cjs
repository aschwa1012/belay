'use strict';
// policy-multi-env.cjs — the scripted core stand-in and the row builders the multi-task review tests share (policy-multi-review.test.cjs).
// The stand-in has the real claim semantics (one row per trigger, a claim finished once, a stamped view only for an open claim) and the
// real fixFromReview rule that a review over several tasks needs `repairs` naming one of them, and that a policy step's claim names the
// review itself or, for several tasks, the judged work at the review's seq (core/methods-task-fix.cjs).

const assert = require('node:assert');
const { createPolicyExecutor } = require('../../src/run/policy-exec.cjs');

const RUN = 'r1';
const PLAN = { review: { worker: 'rv' }, fix: 'builder', re_review: 'refuter', integrate: 'on_hold' };
let nextSeq = 100;
const task = (id, over = {}) => ({ id, seq: nextSeq++, run_id: RUN, state: 'open', policy: null, policy_rev: null, depends_on: [], repairs: null, results: null, handoff: null, lease: null, review: null, integration: null, acceptance: {}, written_at: 50, ...over });
const rel = (over = {}) => ({ trigger: 'release', evaluated_at: 20, executable: true, passed: true, checks: [], ...over });
const by = (w) => ({ by: w, at: 10 });
const BLOCK = [{ severity: 'blocking', clause: 'a', note: 'broken' }];
const verdict = (holds, findings) => ({ kind: 'verdict', executable: true, passed: holds, detail: { verdict: holds ? 'holds' : 'refuted', summary: 's', findings: findings || (holds ? [] : BLOCK) } });
// A review over `works` (an id or a list): done when it holds, released (refuted) when not.
const review = (id, works, { rv = 'rv', holds = false, findings } = {}) => task(id, { state: holds ? 'done' : 'released', depends_on: [].concat(works), acceptance: { verdict: true }, handoff: by(rv), results: rel({ passed: holds, checks: [verdict(holds, findings)] }), spec: 'Review the work.' });
const work = (id, rv, over = {}) => task(id, { state: 'done', policy: PLAN, policy_rev: 1, handoff: by('b1'), results: rel(), review: rv, ...over });
const refuted = (rid = 'R') => ({ state: 'refuted', review_id: rid, rounds_left: 1 });
const holds = (rid = 'R', extra = {}) => ({ state: 'holds', review_id: rid, rounds_left: 1, ...extra });
const idle = (id) => ({ id, state: 'idle', substrate: 'claude-code', pid_alive: true });
const err = (code, message) => Object.assign(new Error(message), { code });

function store({ tasks = [], steps = [], integrations = [], workers = [idle('b1'), idle('b2'), idle('rv')], run = { id: RUN, paused_at: null, ended_at: null } } = {}) {
  const s = { tasks, integrations, workers, run, calls: [], rows: steps.map((r) => ({ ...r })), script: {}, madeSeq: 0 };
  const rec = (m, step = null, args) => s.calls.push({ m, step, args });
  const keyOf = (r) => `${r.step}|${r.trigger_table}|${r.trigger_id}|${r.trigger_seq}`;
  s.row = (seq) => s.rows.find((r) => r.seq === seq);
  const open = (seq) => { const r = s.row(seq); if (!r || r.outcome !== 'started') throw err('E_ARGS', `step ${seq} is not an open claim`); return r; };
  const byId = (id) => s.tasks.find((t) => t.id === id);
  const judging = (step, a) => {
    const R = byId(a.review_id);
    const under = R.depends_on;
    const judged = under.length === 1 ? under[0] : a.repairs;
    if (!judged || !under.includes(judged)) throw err('E_ARGS', `review ${R.id} judged ${under.length} tasks (${under.join(', ')}); name the one to fix as repairs`);
    const claim = s.row(step);
    let original = byId(judged);
    while (original && original.repairs && byId(original.repairs)) original = byId(original.repairs);
    if (claim && claim.trigger_table === 'task' && claim.trigger_id !== R.id && !(original && claim.trigger_id === original.id && Number(claim.trigger_seq) === Number(R.seq))) throw err('E_ARGS', `policy step ${step} was claimed on ${claim.trigger_id}, not ${a.review_id}`);
    return judged;
  };
  const reads = (step) => ({
    task: {
      list: async () => { rec('task.list', step); return { tasks: s.tasks }; },
      get: async (a) => { rec('task.get', step); return byId(a.task_id); },
      fixFromReview: async (a) => { rec('task.fixFromReview', step, a); const judged = judging(step, a); s.madeSeq += 1; return s.script.fix ? s.script.fix(a, judged) : { id: `${a.follow_up ? 'U' : 'F'}-${judged}`, seq: 900 + s.madeSeq }; },
      create: async (a) => { rec('task.create', step, a); return s.script.create ? s.script.create(a) : { id: 'RR1', seq: 901 }; },
      assign: async (a) => { rec('task.assign', step, a); return s.script.assign ? s.script.assign(a) : { delivered: { sent: true }, new_lease: { id: 'L1' } }; },
    },
    integration: { merge: async (a) => { rec('integration.merge', step, a); return s.script.merge ? s.script.merge(a) : { id: `I-${a.task_ids.join('')}`, state: 'merged', passed: true }; } },
    worker: { list: async () => { rec('worker.list', step); return { workers: s.workers }; } },
  });
  s.core = {
    ...reads(null),
    run: { get: async () => { rec('run.get'); return { run: s.run }; } },
    integration: { list: async () => { rec('integration.list'); return { integrations: s.integrations }; }, merge: async () => { throw err('E_ROLE', 'not stamped'); } },
    policy: {
      list: async () => { rec('policy.list'); return { rows: s.rows.slice() }; },
      claim: async (a) => {
        rec('policy.claim', null, a);
        const row = { seq: s.rows.length + 1, run_id: RUN, task_id: a.task_id || null, step: a.step, trigger_table: a.trigger.table, trigger_id: a.trigger.id, trigger_seq: a.trigger.seq, policy_rev: a.policy_rev ?? null, outcome: 'started', at: Date.now(), worker_id: a.worker_id || null, share: a.share || null };
        const there = s.rows.find((r) => keyOf(r) === keyOf(row));
        if (there && there.outcome === 'skipped' && /^E_(PAUSED|NOT_NOW)/.test(there.error || '')) { Object.assign(there, { outcome: 'started', error: null, row_ref: null, finished_at: null, worker_id: a.worker_id || null, share: a.share || null }); return { row: there, existing: false }; }
        if (there) return { row: there, existing: true };
        s.rows.push(row);
        return { row, existing: false };
      },
      finish: async (a) => {
        rec('policy.finish', null, a);
        const r = open(a.seq);
        if ((a.outcome === 'done' || a.outcome === 'superseded') && !a.row_ref) throw err('E_ARGS', 'row_ref needed');
        if ((a.outcome === 'exception' || a.outcome === 'skipped') && !a.error) throw err('E_ARGS', 'error needed');
        Object.assign(r, { outcome: a.outcome, row_ref: a.row_ref || null, error: a.error || null, finished_at: 1000 });
        return { row: r };
      },
    },
    policyAs: (seq) => { open(seq); return Object.freeze(reads(seq)); },
  };
  s.assignFor = (stepCore) => async (a) => stepCore.task.assign(a);
  s.exec = (extra = {}) => { const e = createPolicyExecutor({ core: s.core, runId: RUN, assignFor: s.assignFor, closeWaitMs: 0, identity: { pid: process.pid, created: 't' }, ...extra }); e.arm(); return e; };
  s.noneStarted = () => assert.deepStrictEqual(s.rows.filter((r) => r.outcome === 'started'), [], 'no claim is left started');
  s.exceptions = () => s.rows.filter((r) => r.outcome === 'exception');
  return s;
}

module.exports = { RUN, PLAN, task, rel, by, verdict, review, work, refuted, holds, idle, err, store };
