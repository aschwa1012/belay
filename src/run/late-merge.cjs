'use strict';
// late-merge.cjs — an integrate step that a dead process left open, when the orchestrator has merged the work since: the orchestrator acted first, so the step is
// superseded by that merge (policy-stamp.cjs orchestratorWins) instead of asking for it again. Decided by the commit, not by the task's name. Pure: rows in.

const PW = require('./policy-wakes.cjs');
const { judgedOf } = require('../core/judged.cjs');

const arr = (v) => (Array.isArray(v) ? v : []);
const judgedAt = (t) => Number(t.results.evaluated_at);
const branchOf = (t) => (t.worktree && t.worktree.branch) || null;

// The commits a merge of work `x` takes now: for each branch the work and its fixes stand on, the head its newest judgement was made at. null when that cannot be said:
// one of them is not done, or records no commit (judged with uncommitted changes, or before belay recorded it).
function headsOf(x, tasks, byId) {
  const unit = [x, ...tasks.filter((t) => t.id !== x.id && t.repairs && !t.follows_up && t.state !== 'cancelled' && PW.rootOf(t, byId).id === x.id)];
  const newest = new Map();
  for (const t of unit) {
    const j = t.state === 'done' && branchOf(t) ? judgedOf(t) : null;
    if (!j || !j.head || t.results.uncommitted) return null;
    const cur = newest.get(branchOf(t));
    if (!cur || judgedAt(t) > judgedAt(cur)) newest.set(branchOf(t), t);
  }
  return [...newest.values()].map((t) => judgedOf(t).head);
}

// `s`: the open claim; `ints`: integration.list's rows, a dead merge marked stale. -> { by: the passed merge that carries the work }, { running: true } while another merge
// that names the work runs, or null. Of several merges that ended after the claim and carry it, the newest speaks: one that failed leaves the step as it was.
function of(s, tasks, byId, ints) {
  const x = byId.get(s.task_id);
  if (!x || s.step !== 'integrate') return null;
  const mine = ints.filter((i) => i.run_id === s.run_id && `integration:${i.id}` !== s.partial);
  if (mine.some((i) => i.state === 'merging' && i.stale !== true && arr(i.task_ids).some((id) => PW.rootOf(byId.get(id) || { id }, byId).id === x.id))) return { running: true };
  const heads = headsOf(x, tasks, byId);
  if (!heads) return null;
  const by = mine.filter((i) => i.state === 'evaluated' && Number(i.outcome_at ?? i.written_at) > Number(s.at) && heads.every((h) => arr(i.merged).some((m) => m && m.sha === h)))
    .sort((a, b) => Number(b.began_seq ?? b.seq) - Number(a.began_seq ?? a.seq))[0];
  return by && by.passed === true ? { by } : null;
}

module.exports = { of };
