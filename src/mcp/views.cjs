'use strict';
// views.cjs — the compact default answers of the orchestrator's task tools (ADR 0058 amendment 3). Every byte of an answer is
// read into the orchestrator's context, and a task row carries its full spec, its acceptance, its worktree record with the
// junctions, and every check's output tails: about 2.9 KB a task once evaluated, so task_list grew by that for each task, on
// every call. The default keeps what the orchestrator acts on; `view: "debug"` returns the core's rows unchanged. Pure.

const SPEC_HEAD = 80;
const head = (s) => (typeof s !== 'string' ? s : s.length <= SPEC_HEAD ? s : `${s.slice(0, SPEC_HEAD - 3)}...`);

// One line per check, as the release wake names them: `command npm test exit 1`, `files_within_owned`, `verdict`; a check that
// timed out or is marked flaky says so, so neither fact is lost from a listing.
const timedOut = (c) => c.timed_out === true || !!(c.detail && c.detail.timed_out === true);
const label = (c) => `${c.kind === 'command' ? `command ${Array.isArray(c.argv) ? c.argv.slice(0, 3).join(' ') : '?'}${c.exit_code != null ? ` exit ${c.exit_code}` : ''}` : c.kind}${timedOut(c) ? ` ${require('../core/failing-check.cjs').limitWords(c)}` : ''}${c.flaky ? ' flaky' : ''}${Array.isArray(c.concurrent) && c.concurrent.length ? ` (ran beside ${c.concurrent.length} other evaluation${c.concurrent.length === 1 ? '' : 's'})` : ''}`;

// The fields of a check's detail that are receipts rather than reasons: where it ran, what was null, the full file lists.
// `cwd` is the worktree the answer already names; a null says nothing. A passing check also loses what only a failure needs:
// the output tails (their byte counts stay) and the full file lists (changed_count and outside stay).
const DETAIL_DROP = new Set(['cwd']);
const PASSED_DROP = new Set(['stdout_tail', 'stderr_tail', 'changed', 'files_owned']);

// A verdict check's detail without its receipts: which lease and when the hand-back came, who judged, what it depended on, the scratch
// folder's cap, and the tree record while the tree did not change (the prompt reads `tree.changed_paths` only when `tree_changed` is true).
// Every fact a finding rests on stays; a false or a 0 that means something stays too.
const VERDICT_RECEIPTS = new Set(['lease_id', 'handoff_at', 'judged_by', 'depends_on']);
function verdictDetail(detail) {
  const d = {};
  for (const [k, v] of Object.entries(detail)) {
    if (VERDICT_RECEIPTS.has(k) || v === null || v === undefined) continue; // an empty findings list is a fact (the check cut them, or there were none)
    if (k === 'tree' && detail.tree_changed !== true) continue;
    if (k === 'scratch' && v && typeof v === 'object' && !Array.isArray(v)) { const { limit_bytes, ...s } = v; d[k] = s; continue; }
    d[k] = v;
  }
  return d;
}

// A check: kind, passed, executable, the command's argv and exit code, and its detail less the drops above. A failing check's
// tails and lists stay, because they say why. A verdict or hand-back check keeps its detail whole: it is small, and the prompt
// reads it.
function compactCheck(c) {
  if (!c || typeof c !== 'object') return c;
  const { detail, ...rest } = c;
  if (c.kind === 'verdict') return detail && typeof detail === 'object' ? { ...rest, detail: verdictDetail(detail) } : c;
  if (!detail || typeof detail !== 'object' || c.kind === 'handoff') return c;
  const d = {};
  for (const [k, v] of Object.entries(detail)) {
    if (DETAIL_DROP.has(k) || v === null || v === undefined || (c.passed && PASSED_DROP.has(k))) continue;
    d[k] = v;
  }
  return { ...rest, detail: d };
}

const leaseOf = (l) => (l && typeof l === 'object' ? Object.fromEntries(Object.entries({ id: l.id, holder: l.holder, holder_role: l.holder_role, expires_at: l.expires_at, expired: l.expired, held_through_expiry: l.held_through_expiry }).filter(([, v]) => v !== undefined)) : l);
// `inherited_from` stays: it says a fix shares the tree of the work it fixes (task.fixFromReview), so its coder can be reused.
const worktreeOf = (w) => (w && typeof w === 'object' ? { path: w.path, branch: w.branch, ...(w.inherited_from ? { inherited_from: w.inherited_from } : {}), ...(w.removed_at ? { removed_at: w.removed_at } : {}) } : w);
const handoffFields = (h) => (h && typeof h === 'object' ? { by: h.by, at: h.at, ...(h.stood_down ? { lease_id: h.lease_id, stood_down: h.stood_down } : {}), ...(h.foreign_writes && h.foreign_writes.changed && h.foreign_writes.changed.length ? { foreign_writes: h.foreign_writes } : {}), fields: h.result && typeof h.result === 'object' ? Object.keys(h.result) : [] } : h);

// One task's detail gives a review's hand-back once, with the verdict beside its findings: the hand-back's result keeps
// {verdict, summary, findings}, and the verdict check of the same hand-back (its lease), which carries the summary and the
// findings verbatim, leaves each one that is equal out of its detail and names them in `in_handoff`. The tree record, which the
// prompt reads in the check, is left out of the hand-back and named in its `in_verdict_check`. Whatever differs (findings cut to
// the check's maximum) stays in both. Returns the hand-back and the checks as they are to be shown.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function handoffOnce(h, checks) {
  if (!h || typeof h !== 'object' || !h.result || typeof h.result !== 'object') return { handoff: h, checks };
  const at = checks.findIndex((c) => c && c.kind === 'verdict' && c.detail && c.detail.lease_id === h.lease_id);
  if (at < 0) return { handoff: h, checks };
  const v = checks[at];
  const dup = ['summary', 'findings'].filter((k) => k in h.result && same(h.result[k], v.detail[k]));
  const out = { ...h };
  const moved = [];
  // An unchanged tree is `tree_changed: false` and nothing more: the record is dropped from both (verdictDetail drops it from the check).
  for (const k of ['tree', 'scratch']) {
    if (!(k in out) || !same(out[k], v.detail[k])) continue;
    delete out[k];
    if (k !== 'tree' || v.detail.tree_changed === true) moved.push(k);
  }
  if (moved.length) out.in_verdict_check = moved;
  if (!dup.length) return { handoff: moved.length ? out : h, checks };
  const detail = { ...v.detail };
  for (const k of dup) delete detail[k];
  const shown = checks.slice();
  shown[at] = { ...v, detail: { ...detail, in_handoff: dup } };
  return { handoff: out, checks: shown };
}

// The row keys a compact answer drops or replaces. Anything else the core adds passes through, so a new field is never lost here.
const ROW_DROP = new Set(['acceptance', 'spec', 'results', 'handoff', 'lease', 'last_lease', 'worktree']); // last_lease (the core's task view: who held the newest, released lease) is for belay's own reads, not the orchestrator's listing
// A listing row also leaves out what the task's own detail carries: its files, who wrote it, the reason for a hold.
// A listing the orchestrator scans for what to do next also leaves out the row version (`seq`, shown as `rev` in detail), the last
// checkpoint's id and time, and an integration's id and time: no tool takes any of them.
const SUMMARY_DROP = new Set(['memory_queries', 'seq', 'run_id', 'written_at', 'written_by', 'files_owned', 'holds_reason', 'last_checkpoint_id', 'last_checkpoint_at']);

// A listing's results: the verdict facts (`flaky` and `timed_out` too, when the core sets them), the checks counted, the failing
// ones named, and the passing ones marked flaky named apart, since `failing` does not list them.
function summaryResults(facts, checks) {
  const out = { passed: facts.passed, executable: facts.executable };
  for (const k of ['trigger', 'flaky', 'timed_out', 'uncommitted', 'stale']) if (facts[k] !== undefined && facts[k] !== null) out[k] = facts[k];
  if (facts.env && facts.env.env_fp) { out.env_fp = facts.env.env_fp; if (Array.isArray(facts.env.changed) && facts.env.changed.length) out.env_changed = facts.env.changed.length > 8 ? [...facts.env.changed.slice(0, 8), `and ${facts.env.changed.length - 8} more`] : facts.env.changed; }
  if (facts.commit_convention && facts.commit_convention.count > 0) out.commit_convention = facts.commit_convention.count; // commits that break what is mechanical (a fact, never a check); task_ids names them
  if (facts.instruction_files && facts.instruction_files.count > 0) out.instruction_files = facts.instruction_files.count; // files that steer an agent, changed by this work (a fact, never a check); task_ids names them
  out.checks = checks.length;
  out.failing = checks.filter((c) => c && !c.passed).map(label);
  const flaky = checks.filter((c) => c && c.passed && c.flaky).map(label);
  if (flaky.length) out.flaky_checks = flaky;
  return out;
}

// A listing row leaves out what says nothing: a null, an empty list, and `holds_files: false`. An absent `lease`, `depends_on`,
// `repairs`, `answers`, `base`, `review` or `integration` is none; the task's own detail (task_ids) keeps every field.
const empty = (v) => v === null || v === undefined || (Array.isArray(v) && v.length === 0);
function lean(out) {
  for (const k of Object.keys(out)) if (empty(out[k]) || (k === 'holds_files' && out[k] === false)) delete out[k];
  if (out.results && typeof out.results === 'object' && empty(out.results.failing)) delete out.results.failing;
  return out;
}

// `detail`: the shape of one task the orchestrator is reading (task_evaluate's row, task_list with task_ids): the hand-back
// whole and every check. Otherwise the row of a listing: the hand-back's field names and the checks counted, failing named.
// `collapse` (task_list's task_ids): a passing command check is one line (its command, ms); every failing check, and a verdict or hand-back check, stays whole. view debug has every check.
const lite = (c) => ({ kind: 'command', command: require('../core/failing-check.cjs').commandLine(c.argv, 100), passed: true, ms: c.ms, ...(c.flaky ? { flaky: true } : {}) });
function compactTask(row, { detail = false, collapse = false } = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) if (!ROW_DROP.has(k) && (detail || !SUMMARY_DROP.has(k))) out[k] = v;
  // ADR 0060: `review` (where the work stands with its reviewers) is kept in both shapes; null, work no review names, is dropped.
  if (out.review === null) delete out.review;
  else if (out.review && typeof out.review === 'object' && 'review_id' in out.review) out.review = require('./views-lean.cjs').review(out.review); // one compact shape in every answer (views-lean.cjs)
  if (row.fix_past_default_cap > 0 && out.review && typeof out.review.fix === 'string') { out.review.fix += `, past belay's default of ${row.fix_default_cap} (no cap set)`; delete out.fix_past_default_cap; delete out.fix_default_cap; } // work with no review keeps the two fields on its row
  if (Array.isArray(row.amended)) { if (!detail) out.amended = row.amended.length; } else delete out.amended; // ADR 0061: a listing counts the revisions, detail has them; none, nothing
  out.spec_head = head(row.spec);
  if (row.policy && typeof row.policy === 'object' && !detail) out.policy = require('../core/policy-plan.cjs').tag(row.policy); // ADR 0071 decision 5: a listing shows the plan as a tag, the task's own detail whole
  if (row.lease !== undefined) out.lease = leaseOf(row.lease);
  if (detail) { if (row.worktree !== undefined) out.worktree = worktreeOf(row.worktree); } else if (row.worktree && row.worktree.branch) out.branch = row.worktree.branch;
  let allChecks = row.results && Array.isArray(row.results.checks) ? row.results.checks : [];
  if (row.handoff !== undefined) {
    if (detail) { const once = handoffOnce(row.handoff, allChecks); out.handoff = once.handoff; allChecks = once.checks; } else out.handoff = handoffFields(row.handoff);
  }
  const r = row.results;
  if (r && typeof r === 'object') {
    const checks = Array.isArray(r.checks) ? (detail ? allChecks : r.checks) : [];
    const { checks: _c, ...facts } = r;
    if (facts.env && typeof facts.env === 'object') { const { inputs: _i, ...shown } = facts.env; facts.env = shown; } // ADR 0080: the fingerprint, the facts and the names that changed; the per-input digests stay in the store
    out.results = detail ? { ...facts, checks: checks.map((c) => (collapse && c && c.kind === 'command' && c.passed === true && Array.isArray(c.argv) ? lite(c) : compactCheck(c))) }
      : summaryResults(facts, checks);
  } else if (r !== undefined) out.results = r;
  if (!detail && out.integration && typeof out.integration === 'object') { const { id: _i, at: _a, ...i } = out.integration; out.integration = i.head ? { ...i, head: String(i.head).slice(0, 10) } : i; }
  if (detail) { for (const k of Object.keys(out)) if (empty(out[k])) delete out[k]; return out; } // a null or an empty list says nothing; a false or a 0 stays
  return lean(out);
}

// `task_ids` narrows a listing to those tasks; an id with no task (in the states asked for) is named in `not_found`.
function narrow(answer, ids, shape) {
  const want = new Set(ids);
  const tasks = answer.tasks.filter((t) => want.has(t.id));
  const found = new Set(tasks.map((t) => t.id));
  const missing = [...want].filter((id) => !found.has(id));
  return { ...answer, tasks: tasks.map(shape), ...(missing.length ? { not_found: missing } : {}) };
}

// task_list: summary rows; `task_ids` narrows the listing to those tasks and answers each in the detail shape.
function taskList(answer, { task_ids = null } = {}) {
  if (!answer || !Array.isArray(answer.tasks)) return answer;
  if (Array.isArray(task_ids) && task_ids.length) return narrow(answer, task_ids, (t) => compactTask(t, { detail: true, collapse: true }));
  return { ...answer, tasks: answer.tasks.map((t) => compactTask(t)) };
}

const taskEvaluate = (row) => compactTask(row, { detail: true });

// integrate (compact, the default): what this call merged, a count of the tasks carried from earlier rows on the same branch, the
// conflict, `task_checks` (a line for each task this call merged, and for any task on the branch whose checks changed: an amend or a
// fix that differs from the task it repairs), the checks (a passing one by name, a reused one marked with the row that ran it, a failing one whole), `forced` and
// `not_carried` when set. The repository path, the junctions and the base are the receipt (view debug: the whole row).
const INTEGRATION_DROP = new Set(['repo', 'junctions', 'created_worktree', 'base_sha', 'written_at', 'written_by', 'run_id', 'owner_pid', 'owner_boot', 'reused_checks']);
const checkNames = (list) => require('../core/check-dedup.cjs').labels(list.map((c) => (c && Array.isArray(c.argv) ? c : { argv: [] })), 100); // one label each, the whole command line cut in the middle, repeats numbered
function mergedEntry(m) {
  const e = { task_id: m.task_id, branch: m.branch, sha: m.sha };
  if (m.empty) e.empty = true;
  if (m.already === true) e.already = true;
  if (m.judged_by != null) e.judged_by = m.judged_by;
  if (Array.isArray(m.covers) && m.covers.some((id) => id !== m.task_id)) e.covers = m.covers;
  if (m.instruction_files) e.instruction_files = m.instruction_files.paths; // forced work no evaluation read: this answer is where its instruction changes are told
  return e; // left_out and hook_changed_tree are on the row's own fields
}
function integrate(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) if (!INTEGRATION_DROP.has(k)) out[k] = v;
  if (Array.isArray(row.merged)) {
    const entries = row.merged.filter((m) => m && typeof m === 'object');
    const carried = entries.filter((m) => m.carried_from != null);
    out.merged = entries.filter((m) => m.carried_from == null).map(mergedEntry);
    if (carried.length) out.carried = carried.length;
  }
  if (Array.isArray(row.task_checks)) {
    const own = (Array.isArray(row.merged) ? row.merged : []).filter((m) => m && m.carried_from == null).map((m) => m.task_id);
    const kept = row.task_checks.filter((l) => (row.task_checks_changed || []).some((id) => String(l).startsWith(`${id} checks`)) || own.some((id) => String(l).startsWith(`${id} checks`)));
    if (kept.length) out.task_checks = kept; else delete out.task_checks;
    delete out.task_checks_changed;
  }
  if (Array.isArray(row.checks)) {
    const names = checkNames(row.checks);
    out.checks = row.checks.map(({ cwd, left_files, ...c }, i) => { // left_files is the row's own check_leftovers
      if (c.passed === true) return { check: names[i], passed: true, ...(c.task_ids && c.task_ids.length ? { task_ids: c.task_ids } : {}), ...(c.source ? { source: c.source } : {}), ...(c.run_level ? { run_level: true } : {}), ...(Array.isArray(c.covered) && c.covered.length ? { also_covers: checkNames(c.covered) } : {}), ...(c.reused_from ? { reused_from: c.reused_from } : {}) };
      const k = { check: names[i] };
      for (const [f, v] of Object.entries(c)) if (!(v === null && f === 'spawn_error')) k[f] = v;
      return k;
    });
  }
  return out;
}

// task_assign and task_cancel answer with the task beside the leases: the task is the summary row.
const withTask = (answer) => (answer && typeof answer === 'object' && answer.task && typeof answer.task === 'object' ? { ...answer, task: compactTask(answer.task) } : answer);

// task_assign: the task as task_list shows it, and the lease taken as a lease (id, holder, expiry), not the stored row.
const assignView = (answer) => {
  const out = withTask(answer);
  return out && typeof out === 'object' && out.new_lease && typeof out.new_lease === 'object' ? { ...out, new_lease: leaseOf(out.new_lease) } : out;
};

// The orchestrator's listings are its run's: a row of another run is left out when the adapter knows its run; a row with no run_id stays.
const ofRun = (rows, runId) => (runId == null || !Array.isArray(rows) ? rows : rows.filter((r) => !r || typeof r !== 'object' || r.run_id == null || r.run_id === runId));

// status: a store with no note held says so by saying nothing (notes_held is 20 keys of zero otherwise).
function statusView(answer, facts = null, args = null) {
  if (args && args.done_full === true) return require('../run/done-read.cjs').closingAnswer(answer, facts && facts.call, args).then((a) => (a && a.closing_report ? a : statusView(a, facts))); // a run that is done now: the closing report, composed from the rows at this read (done-read.cjs); otherwise the whole status
  const h = answer && typeof answer === 'object' ? answer.notes_held : null;
  let out = !h || typeof h !== 'object' || h.total > 0 || h.malformed > 0 ? answer : (({ notes_held, ...rest }) => rest)(answer);
  const paused = out && out.run ? require('../core/paused-run.cjs').pausedLine(out.run) : null; // the row is in the answer; this says what the pause means
  if (paused) out = { run_paused: paused, ...out };
  if (facts && facts.runId != null && out && Array.isArray(out.workers)) out = (({ other_workers, ...rest }) => ({ ...rest, workers: ofRun(rest.workers, facts.runId) }))(out); // other_workers is for the user: these are other runs'
  return facts && facts.dataDir ? require('./status-context.cjs').add(out, facts.dataDir, facts.runId) : out; // the orchestrator's status adds each worker's role and context (status-context.cjs)
}

// task_create: the new task's id, rev, state and spec head. The row's other columns are the caller's own arguments (spec,
// acceptance, files, dependencies) or empty on a new task, so they are left out; anything else the core adds to the answer (a
// `warning` for a task with no checks, `overlaps` for a file held by a task in another tree) stays.
const CREATED_DROP = new Set(['memory_queries', 'spec', 'acceptance', 'files_owned', 'depends_on', 'repairs', 'answers', 'results', 'handoff', 'worktree', 'run_id', 'written_at', 'written_by']);
function created(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const out = { id: row.id, seq: row.seq, state: row.state, spec_head: head(row.spec) };
  for (const [k, v] of Object.entries(row)) if (!(k in out) && !CREATED_DROP.has(k) && !(k === 'amended' && v == null) && !((k === 'acted_by' || k === 'trigger') && v == null) && !((k === 'policy' || k === 'policy_rev') && row.policy_rev == null)) out[k] = v; // an amend's answer names what it replaced; the plan is shown back whole (a null one only after a hand-back)
  return out;
}

// task_create's answer to an amend: the task as created answers it, the NEW acceptance, and what it replaced under `replaced`,
// so the old acceptance is not read as the current one.
function amendedView(row) {
  if (row && row.preview === true) return row; // a preview is not a task row: it is answered as it is (task-preview.cjs)
  if (row && Array.isArray(row.tasks)) return { ...row, ...buildFirst(row.tasks), tasks: row.tasks.map((r) => { const { build_first, ...one } = amendedView(r); return one; }) }; // a batch, ADR 0062: every top-level fact the core or the adapter added (agents, merge_checks, ...) stays; only the rows are viewed
  const amends = !!row && Array.isArray(row.amended) && row.amended.length > 0;
  if (!amends && row && row.worktree && row.worktree.path && !row.worktree.inherited_from && !row.worktree.removed_at) return taskWorktree(row); // a tree this call made
  const out = created(row);
  if (!amends) return out;
  const { amended, ...rest } = out;
  return { ...rest, acceptance: row.acceptance, replaced: amended };
}

// fix_from_review: the task as task_create answers it, plus what belay inferred for it (the task it repairs, what it waits for, the
// files it owns), since the orchestrator did not write those. The spec, acceptance and tree records are the findings' and the base's own.
function fixCreated(row) {
  const out = row && row.follows_up && row.worktree && row.worktree.path && !row.worktree.inherited_from && !row.worktree.removed_at ? taskWorktree(row) : created(row); // a follow-up's tree is its own, and the call just made it
  if (out && row && typeof row === 'object') for (const k of ['repairs', 'depends_on', 'files_owned']) if (!empty(row[k])) out[k] = row[k];
  return out;
}

// A removal's receipt names every link it unlinked, and an installed node_modules can hold thousands: the first LINKS_SHOWN and the count.
const LINKS_SHOWN = 20;
const removalOf = (r) => (r && Array.isArray(r.links_unlinked) && r.links_unlinked.length > LINKS_SHOWN ? { ...r, links_unlinked: r.links_unlinked.slice(0, LINKS_SHOWN), links_unlinked_count: r.links_unlinked.length } : r);

// task_worktree: the task as task_create answers it, its tree (path, branch, base, any junction skipped, any ignored Claude Code
// file left out of a tree that stands) and a removal's receipt.
// `build_first`: the workspace packages to build in the new trees (unbuilt-packages.cjs), once in the answer that makes them.
function buildFirst(list) {
  const line = require('../core/unbuilt-packages.cjs').orchestratorLine(list.filter((r) => r && r.worktree && !r.worktree.inherited_from && !(Array.isArray(r.amended) && r.amended.length)).map((r) => r.worktree));
  return line ? { build_first: line } : {};
}
function taskWorktree(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const w = row.worktree && typeof row.worktree === 'object' ? row.worktree : null;
  const left = w && w.claude_files && !w.removed_at ? require('../core/claude-files.cjs').leftOut(w.claude_files) : null;
  const shared = w && !w.removed_at ? (w.junctions || []).find((j) => j.reason) : null; // no copy could be made: installs in the tree can reach the user's folder
  const tree = w ? { ...worktreeOf(w), base_sha: w.base_sha, ...(shared ? { node_modules_shared: `a link to the user's own, not a copy: ${shared.reason}` } : {}),...(Array.isArray(w.junctions_skipped) && w.junctions_skipped.length ? { junctions_skipped: w.junctions_skipped } : {}), ...(left ? { claude_files_left_out: left } : {}),...(w.long_paths ? { long_paths: w.long_paths } : {}) } : w;
  return { ...created(row), worktree: tree, ...buildFirst([row]), ...(row.removal !== undefined ? { removal: removalOf(row.removal) } : {}) };
}

// git_read: belay's fixed argv is a receipt, not an answer; the output and its facts stay.
const gitRead = (r) => {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return r;
  const { argv, ...rest } = r;
  return rest;
};

// The tools whose default answer is a view, and how. `view` and `task_ids` are the adapter's, never the core's: they are taken
// off the arguments here, checked, and the call runs without them.
// memory_report: the hold it made or joined, the hold's state, and what happened to the note (withheld or not, and why). The core's answer also
// carries the hold row and the note row whole, about 4 KB; view debug returns it unchanged.
function memoryReport(a) {
  if (!a || typeof a !== 'object') return a;
  const h = a.held && typeof a.held === 'object' ? a.held : null;
  const holdState = h && h.body && typeof h.body === 'object' ? h.body.state : undefined;
  return {
    id: a.id, state: a.state, ...(a.reason ? { reason: a.reason } : {}),
    ...(a.hold ? { hold: { ...a.hold, ...(holdState ? { state: holdState } : {}) } } : {}),
    withheld: a.withheld, withheld_why: a.withheld_why, report: a.report ? { seq: a.report.seq } : undefined, reports: a.reports,
    ...(a.breaker ? { breaker: a.breaker } : {}), ...(a.redacted ? { redacted: a.redacted } : {}),
  };
}

// lease_release (the worker's answer): the worker has just sent its own hand-back, so the row repeats what it wrote, with the spec,
// the tree and scratch records and the reason a memory id was or was not recorded. What it acts on: the task's state, the lease
// it released, the notes written, any pending note it must settle (whole, with its matches and the `next` line), what the core
// recorded of its memory ids, and any warning. A second call that only adds notes answers the same way.
function leaseRelease(row, args) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const notes = Array.isArray(row.notes) ? row.notes : null;
  const out = { id: row.id, state: row.state, lease_id: (args && args.lease_id) || (row.handoff && row.handoff.lease_id) || null };
  if (notes) {
    const stored = notes.filter((n) => n && n.state === 'stored');
    out.notes_written = stored.length;
    if (stored.length) out.notes_stored = stored.map((n) => ({ index: n.index, id: n.id })); // proof of what was written
    const dup = notes.filter((n) => n && n.state === 'duplicate');
    if (dup.length) out.notes_duplicate = dup; // not written, and the row each one repeats
    const pending = notes.filter((n) => n && n.state === 'pending');
    if (pending.length) { out.pending = row.pending !== undefined ? row.pending : pending.length; out.pending_notes = pending; }
    if (row.next !== undefined) out.next = row.next;
  }
  // A report that was withheld (and why) or skipped (not a live note) is a fact the worker needs; a plain mark is not.
  const wrong = Array.isArray(row.reported_wrong) ? row.reported_wrong.filter((w) => w && (w.skipped || w.withheld_why)) : [];
  if (wrong.length) out.reported_wrong = wrong;
  if (row.memory_ids && typeof row.memory_ids === 'object') out.memory_ids = { recorded: row.memory_ids.recorded };
  if (row.handoff && Array.isArray(row.handoff.memory_ids_missing) && row.handoff.memory_ids_missing.length) out.memory_ids_missing = row.handoff.memory_ids_missing;
  for (const k of ['warning', 'notes_dropped', 'lease_released_by', 'note']) if (row[k] !== undefined && row[k] !== null) out[k] = row[k];
  return out;
}

const VIEWED = { task_list: taskList, task_evaluate: taskEvaluate, integrate, task_assign: assignView, task_cancel: withTask, task_create: amendedView, fix_from_review: fixCreated, status: statusView, task_worktree: taskWorktree, git_read: gitRead, memory_report: memoryReport };
const isViewed = (name) => typeof name === 'string' && Object.prototype.hasOwnProperty.call(VIEWED, name);
const bad = (message, detail) => Object.assign(new Error(message), { code: 'E_ARGS', detail });

async function viewed(name, args, run, facts = null) { // `facts`: { call, dataDir, runId }, for task_list's blocked_by (task-facts.cjs)
  const shape = isViewed(name) ? VIEWED[name] : null;
  if (!shape || !args || typeof args !== 'object' || Array.isArray(args)) return run(args);
  const { view, ...rest } = args;
  if (view !== undefined && view !== null && view !== 'debug') throw bad(`${name}: view must be debug, or absent for the compact answer`, { tool: name, field: 'view', expected: ['debug'] });
  let ids = null;
  if (name === 'task_list') {
    ids = rest.task_ids;
    delete rest.task_ids;
    if (ids !== undefined && ids !== null && (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string'))) throw bad('task_list: task_ids must be an array of task ids', { tool: name, field: 'task_ids', expected: 'array' });
  }
  let stepsSince = null;
  if (name === 'status' && rest.steps_since !== undefined) { // the core's status knows no such argument: it is read after the answer (status-steps.cjs)
    stepsSince = rest.steps_since;
    delete rest.steps_since;
    if (!Number.isInteger(stepsSince) || stepsSince < 0) throw bad('status: steps_since must be a non-negative integer (0 for the whole log)', { tool: name, field: 'steps_since', expected: 'integer >= 0' });
  }
  if (stepsSince !== null && !(facts && typeof facts.call === 'function')) throw bad('status: steps_since needs the adapter\'s run to read its steps', { tool: name, field: 'steps_since' }); // never answered without the steps
  let answer = await run(rest);
  // view debug is the core's answer as it is (deep and done_full are honoured there), and steps_since is honoured with it: the steps are added to that answer
  if (stepsSince !== null) return require('./status-steps.cjs').add(view === 'debug' ? answer : await shape(answer, facts, rest), facts.call, facts.runId, stepsSince);
  if (view === 'debug') {
    if (!Array.isArray(ids) || !ids.length || !answer || !Array.isArray(answer.tasks)) return answer;
    return narrow(answer, ids, (t) => t);
  }
  if (name !== 'task_list') return shape(answer, facts, rest);
  // task_ids names tasks of any run and is not scoped; the listing without it is this run's (view debug is the core's whole answer, above).
  if (facts && facts.runId != null && !(Array.isArray(ids) && ids.length) && answer && Array.isArray(answer.tasks)) answer = { ...answer, tasks: ofRun(answer.tasks, facts.runId) };
  // A filtered listing (states, or any other narrowing the core applies) holds only some of a work's fixes and reviews: the work's fix_round is read from the whole list.
  const all = Object.keys(rest).length && answer && Array.isArray(answer.tasks) && answer.tasks.length ? await run({}) : answer;
  const out = require('./views-lean.cjs').lean(taskList(answer, { task_ids: ids }), answer, facts && facts.runId, all); // the plan, search lines, environment facts and run caps are left out of every row (views-lean.cjs); view debug has them
  const detail = Array.isArray(ids) && ids.length > 0;
  const full = facts ? await require('./task-facts.cjs').add(out, { ...facts, detail }) : out;
  return detail ? full : require('./views-settled.cjs').collapse(full); // a finished task is one short row and a long free text is cut; task_ids gives the row whole
}

module.exports = { compactTask, compactCheck, taskList, taskEvaluate, integrate, withTask, memoryReport, leaseRelease, viewed, isViewed, VIEWED, SPEC_HEAD };
