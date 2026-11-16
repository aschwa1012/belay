'use strict';
// views-lean.cjs — what the orchestrator's task answers leave out by default, once the rows are compact (views.cjs). The orchestrator reads a
// listing to act on it: id, state, the hand-back and review findings, integration, why a task waits (blocked_by, evaluating, merging) and the
// round counters. It does not need, on every row: the search lines and the environment facts of its checks, the plan beyond its short tag, the
// run's fix caps, the checkpoint, the author, a run id equal to the run's, or a passing check's detail. Those are on the task's row in
// `view: debug`; the caps appear once per listing under `run_caps`, and a plan tag every row shares is stated once as `plan`.
// Pure: rows in, rows out, nothing read or written.

// The review block, one shape in every answer that carries it (task_list, task_evaluate, task_assign, task_cancel):
//   { state, id, fix: "used/max" + ", hard cap C (L left under it)" when a hard cap exists, conflict: "used/max", follow_ups?, follow_ups_left?, ... }
// `used` is fix_rounds_used (a merge-conflict fix is not one), `max` is max_fix_rounds (the limit that stops the plan; core review-state.cjs),
// C is fix_hard_cap and L fix_hard_cap_left (the separate refusal past which no fix can be made). Any other field the core adds passes through.
const REVIEW_KNOWN = new Set(['state', 'review_id', 'rounds', 'rounds_left', 'fix_hard_cap_left', 'fix_rounds_used', 'conflict_rounds_used', 'max_conflict_rounds', 'conflict_rounds_left', 'max_fix_rounds', 'fix_hard_cap', 'fix_hard_cap_source', 'fix_default_cap']);
const pair = (used, max) => `${used == null ? 0 : used}/${max == null ? '-' : max}`;

const panelCounts = (p) => ({ of: p.of, holds: p.holds, ...(p.pending ? { pending: p.pending.length } : {}), ...(p.refuted ? { refuted: p.refuted.length } : {}) });

function review(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return r;
  const cap = r.fix_hard_cap == null ? '' : `, hard cap ${r.fix_hard_cap} (${r.fix_hard_cap_left == null ? 0 : r.fix_hard_cap_left} left under it)`; // the hard cap is a cap, not rounds left before the plan stops
  const block = { state: r.state, id: r.review_id, fix: `${pair(r.fix_rounds_used, r.max_fix_rounds)}${cap}`, conflict: pair(r.conflict_rounds_used, r.max_conflict_rounds) };
  for (const [k, v] of Object.entries(r)) if (!REVIEW_KNOWN.has(k)) block[k] = k === 'panel' && v && typeof v === 'object' ? panelCounts(v) : v; // the ids are in view debug; the row carries counts
  return block;
}

const capsOf = (r) => {
  const c = { max_fix_rounds: r.max_fix_rounds, fix_hard_cap: r.fix_hard_cap, fix_hard_cap_source: r.fix_hard_cap_source, fix_default_cap: r.fix_default_cap, max_conflict_rounds: r.max_conflict_rounds };
  for (const k of Object.keys(c)) if (c[k] === null || c[k] === undefined) delete c[k];
  return c;
};

const ROW_LEFT_OUT = ['policy_rev', 'policy_made', 'made_for', 'created_seq', 'memory_queries', 'last_checkpoint_id', 'last_checkpoint_at', 'written_by'];
// A passing check on a done row, slimmed to what the prompts tell the orchestrator to read (tests/mcp/lean-task-list-cuts.test.cjs holds the list and
// checks it against the prompt text): a verdict check stays whole (executable, passed, detail.verdict, detail.tree_changed, detail.tree.changed_paths);
// a files_within_owned check keeps executable and detail.head_sha; any other check (a command) keeps kind, command, executable, passed, ms, flaky.
// A failing check keeps all it has.
function slimCheck(c) {
  if (!c || c.passed !== true || c.kind === 'verdict') return c;
  const base = { kind: c.kind, ...(c.executable !== undefined ? { executable: c.executable } : {}), passed: true, ...(c.ms !== undefined ? { ms: c.ms } : {}), ...(c.flaky ? { flaky: true } : {}) };
  if (c.kind === 'files_within_owned') return { ...base, ...(c.detail && c.detail.head_sha !== undefined ? { detail: { head_sha: c.detail.head_sha } } : {}) };
  return { ...base, ...(c.command !== undefined ? { command: c.command } : {}) };
}

function row(t, runId) {
  const out = { ...t };
  for (const k of ROW_LEFT_OUT) delete out[k];
  if (out.holds_files === false) delete out.holds_files;
  if (runId != null && out.run_id === runId) delete out.run_id;
  if (out.policy && typeof out.policy === 'object') out.policy = require('../core/policy-plan.cjs').tag(out.policy); // a detail read shows the plan as its short tag too; view debug has the whole plan
  if (out.results && typeof out.results === 'object') {
    const { env, env_fp, env_changed, ...rest } = out.results; // the environment facts of the checks
    out.results = rest;
    if (out.state === 'done' && Array.isArray(rest.checks)) out.results = { ...rest, checks: rest.checks.map(slimCheck) };
  }
  return out;
}

// -> the listing with lean rows. `raw` is the core's answer the compact rows came from (their review blocks hold the run's caps). `run_caps`
// is stated once when every row's run agrees; a row whose caps differ keeps its own under `caps`.
function lean(answer, raw, runId = null, all = raw) {
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.tasks)) return answer;
  const rawById = new Map(((raw && raw.tasks) || []).map((t) => [t.id, t]));
  const keys = new Set();
  const parts = answer.tasks.map((t) => {
    const rv = (rawById.get(t.id) || {}).review;
    const caps = rv && typeof rv === 'object' ? capsOf(rv) : null;
    if (caps && Object.keys(caps).length) keys.add(JSON.stringify(caps));
    const fr = require('./fix-round.cjs').of(rawById.get(t.id), (all && all.tasks) || (raw && raw.tasks) || []);
    return { r: fr ? { ...row(t, runId), fix_round: fr } : row(t, runId), caps };
  });
  const uniform = keys.size <= 1;
  let tasks = parts.map(({ r, caps }) => (caps && !uniform && Object.keys(caps).length ? { ...r, caps } : r));
  const tags = tasks.map((t) => t.policy);
  const same = tasks.length > 1 && typeof tags[0] === 'string' && tags.every((x) => x === tags[0]);
  if (same) tasks = tasks.map(({ policy, ...rest }) => rest);
  return { ...answer, tasks, ...(same ? { plan: tags[0] } : {}), ...(uniform && keys.size === 1 ? { run_caps: JSON.parse([...keys][0]) } : {}) };
}

module.exports = { lean, review, row, capsOf };
