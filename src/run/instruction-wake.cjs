'use strict';
// instruction-wake.cjs: the words that tell the orchestrator that a task's work changes files that steer an agent (src/core/instruction-changes.cjs). With
// no plan they ride on the hand-back's own wake when they fit (release-eval.cjs); under a plan that hand-back wakes nobody, so they are a wake of their own
// (policy-watcher.cjs). task_list shows the count, except for the rows a long listing cuts to stubs or leaves out by id.

const reviewWake = require('./review-wake.cjs');
const { CAP } = require('./wake-fit.cjs');
const bytes = (s) => Buffer.byteLength(s, 'utf8');

// The fact on an evaluation's summary, or null.
function factOf(row) {
  const f = row.results && row.results.instruction_files;
  return f && Array.isArray(f.paths) && f.paths.length ? { paths: f.paths.slice(0, 3), n: Number(f.count) || f.paths.length } : null;
}

// The tail of the evaluation clause, at most `spare` bytes: the first whole paths, quoted, then the count alone.
function tail(e, spare) {
  const f = e.instructions;
  if (!f) return '';
  for (let k = f.paths.length; k > 0; k -= 1) {
    const t = `; changes instruction files ${f.paths.slice(0, k).map((p) => reviewWake.qPath(p, Infinity)).join(', ')}${f.n > k ? ` +${f.n - k}` : ''}`;
    if (bytes(t) <= spare) return t;
  }
  const t = `; changes ${f.n} instruction file${f.n === 1 ? '' : 's'}`;
  return bytes(t) <= spare ? t : '';
}

// The wake's text, inside the wake cap with its delivery ref: the names give way to the count, never the task or what follows from it.
function textOf(c) {
  const head = `belay: task ${c.task_id} changes`, rest = 'Nothing is halted, and a later coder may start from them: task_list task_ids names all.';
  for (let k = Math.min(3, c.paths.length); k > 0; k -= 1) {
    const t = `${head} instruction files ${c.paths.slice(0, k).map((p) => reviewWake.qPath(p, Infinity)).join(', ')}${c.count > k ? ` +${c.count - k}` : ''}. ${rest}`;
    if (bytes(t) <= CAP) return t;
  }
  return `${head} ${c.count} instruction file${c.count === 1 ? '' : 's'}. ${rest}`;
}

// The wakes for work under a plan, whose hand-backs wake nobody: one per branch and content, at the evaluation. `snap`: the policy watcher's rows;
// `ownedBy`: the hand-backs whose own wake goes to the orchestrator (handback-owned.cjs), which carries the tail above. An evaluation the orchestrator
// asked for, and a forced merge, told it in their answers. The key is the delivery claim (run-digest.cjs), so a restarted run does not repeat one.
function planWakes(snap, ownedBy = null) {
  const PW = require('./policy-wakes.cjs');
  const byId = new Map(snap.tasks.map((t) => [t.id, t]));
  return require('../core/instruction-changes.cjs').changesOf(snap.tasks, snap.integrations, snap.runId).filter((c) => {
    const t = byId.get(c.task_id);
    return t.results && t.results.trigger === 'release' && PW.policyOf(t, byId) && !(ownedBy && t.handoff && ownedBy.get(`${t.id}:${t.handoff.at}`) === true);
  }).map((c) => ({ event: 'instructions_changed', worker_id: `instructions:${c.branch || c.task_id}`, turn: 0, seq: null, key: c.digest, task_id: c.task_id, text: textOf(c) }));
}

module.exports = { factOf, tail, planWakes };
