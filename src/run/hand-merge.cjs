'use strict';
// hand-merge.cjs — a merge the user made by hand into the run's own branch (`belay worktree merge`), as the run's end reads it. The user sees its result at
// the command line; the plan does not carry it, so what it did to the branch must neither hold the run in silence nor be missed.

const IC = require('../core/integration-checks.cjs');
const began = (i) => Number(i.began_seq ?? i.seq);
const byHand = (i) => i.made_by === 'operator'; // who began it (integration.list): a later removal of its tree rewrites `written_by`, never this

// What an integration row says about the branch's head: the row, or null for a hand merge that stopped with the head where it was (the row before it still
// speaks). One that stopped after it had landed something says what the checks of that work said: `passed: false` on its row means only that it stopped.
function reading(i) {
  if (!byHand(i) || !['conflict', 'failed'].includes(i.state)) return i;
  if (!i.head_sha || i.head_sha === i.base_sha) return null;
  return { ...i, state: 'evaluated', passed: IC.headPassed(i.checks || []) };
}

// The newest integration into the run's own branch that says something about its head, or null.
function newestOf(integrations, runId) {
  const own = `belay/integrate/${runId}`;
  return (integrations || []).filter((i) => i.run_id === runId && i.into_branch === own).map(reading).filter(Boolean).reduce((a, b) => (!a || began(b) > began(a) ? b : a), null);
}

// A hand merge that left the branch red and that no later merge has moved past: -> { integration, task (the one whose check failed), commands } | null.
function redByHand(integrations, runId) {
  const i = newestOf(integrations, runId);
  if (!i || !byHand(i) || i.state !== 'evaluated' || i.passed !== false) return null;
  const ids = (i.merged || []).map((m) => m.task_id);
  return { integration: i, task: require('./policy-rounds.cjs').failedTask(i, ids), commands: i.checks.filter((c) => c && c.passed === false).map((c) => require('../core/check-dedup.cjs').label(c.argv, 40)) };
}

module.exports = { newestOf, redByHand };
