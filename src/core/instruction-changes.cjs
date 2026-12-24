'use strict';
// instruction-changes.cjs: which files that steer an agent a task's work changes: CLAUDE.md, CLAUDE.local.md, AGENTS.md, .mcp.json and anything under a
// .claude folder, at any depth and in any letter case. A fact and never a check: it fails no evaluation, opens no task and refuses no merge.
//
// Written once per evaluation as `results.instruction_files` (ofEvaluation), against the commit the task's branch was cut from, less the work it merged in
// from the run (evaluate.cjs filesWithinOwned decides that). A forced merge of work no evaluation judged writes the same record on its `merged` entry
// (ofMerge). `changesOf` is the read side, pure over rows: `belay notices`, the panel and a planned run's wake all show what it returns.

const PATHS_MAX = 20;
const isInstruction = (p) => /(^|\/)(claude\.md|claude\.local\.md|agents\.md|\.mcp\.json|\.claude)$|(^|\/)\.claude\//i.test(String(p));

// -> { paths (at most 20), removed? (those of `paths` that are gone), count, digest, base, head, at }, or null when nothing of the kind changed or the diff
// could not be read. `digest` is of the content left behind, so two records are equal when the files end up the same, whatever the commits between.
async function between(cwd, base, head) {
  const r = await require('./git.cjs').run(cwd, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', base, head, '--']);
  if (!r.ok) return null;
  const parts = r.stdout.split('\0');
  const found = [];
  for (let i = 0; i + 1 < parts.length; i += 2) { // `:<mode> <mode> <blob> <blob> <status>` then the path
    const f = parts[i].split(' ');
    if (isInstruction(parts[i + 1])) found.push({ path: parts[i + 1], blob: f[4] === 'D' ? '' : f[3] });
  }
  if (!found.length) return null;
  found.sort((a, b) => (a.path < b.path ? -1 : 1));
  const shown = found.slice(0, PATHS_MAX), removed = shown.filter((x) => !x.blob).map((x) => x.path);
  const digest = require('node:crypto').createHash('sha1').update(found.map((x) => `${x.path}\0${x.blob}`).join('\n')).digest('hex').slice(0, 12);
  return { paths: shown.map((x) => x.path), ...(removed.length ? { removed } : {}), count: found.length, digest, base, head, at: Date.now() };
}

// `at`: { worktree, base, baseSource } (evaluateTarget); `judged`: the content this evaluation judged (judged.cjs), uncommitted changes included. The list of
// a files check that ran is used again; without one the same function makes it. `before`: the task's results so far, whose record keeps its time when the
// content is the same (the task was handed back again).
async function ofEvaluation(at, integration, judged, checks, before = null) {
  const E = require('./evaluate.cjs');
  const had = (checks || []).find((c) => c && c.kind === 'files_within_owned' && c.executable);
  const c = had || await E.filesWithinOwned(at.worktree, [], at.base, at.baseSource, integration);
  if (!c.executable || !c.detail.changed.some(isInstruction)) return null;
  const head = judged && judged.uncommitted && judged.tree_sha ? judged.tree_sha : c.detail.head_sha;
  const now = await between(at.worktree, c.detail.merged_head || c.detail.base_sha, head), was = recordOf(before);
  return now && was && was.digest === now.digest ? { ...now, at: was.at } : now;
}

// What the merge commit at HEAD of `tree` brought in.
async function ofMerge(tree) {
  const r = await require('./git.cjs').run(tree, ['rev-parse', 'HEAD^1', 'HEAD']);
  const [before, head] = r.stdout.trim().split(/\s+/);
  return r.ok && head ? between(tree, before, head) : null;
}

const recordOf = (x) => (x && x.instruction_files && Array.isArray(x.instruction_files.paths) && x.instruction_files.paths.length ? x.instruction_files : null);
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);

// -> the changes to show, one per branch and content: { task_id, worker_id, branch, paths, removed, count, digest, base, head, ts, merged_into, review_held }.
// Of a branch's evaluations the newest counts, and any whose judged commit a merge landed: a fix round that changes nothing more adds nothing, a fix that undoes
// the change before the merge takes it away, and a change that landed stays, unless its task is evaluated again without it (only a forced merge leaves a task
// that can be: a done one is not evaluated twice). `ts` is the earliest record of that content. `merged_into` is null while no merge
// has landed it; `review_held` is whether its review held at that merge, null when no merge recorded it. `tasks`: task.list rows; `integrations`: integration.list rows
// of every run, since a merge the user makes by hand is on a row of its own.
function changesOf(tasks, integrations, runId) {
  const work = (tasks || []).filter((t) => t.run_id === runId && !isReview(t));
  const byId = new Map(work.map((t) => [t.id, t]));
  const seqOf = (r) => Number(r.began_seq ?? r.seq) || 0;
  const landings = new Map(); // the task whose judgement was merged -> its newest landing, one that recorded the review before one that did not
  const seen = [], earlier = []; // { t, rec, landing }: shown, and superseded by a later evaluation of the branch
  for (const r of (integrations || []).filter((i) => i && Array.isArray(i.merged)).sort((a, b) => seqOf(a) - seqOf(b))) {
    for (const m of r.merged) {
      if (!m || m.carried_from) continue;
      const landing = { into: r.into_branch, held: m.review_at_merge ? m.review_at_merge.state === 'holds' : null };
      const id = m.judged_by || m.task_id, had = landings.get(id);
      if (!m.empty && (!had || landing.held !== null || had.held === null)) landings.set(id, landing);
      if (recordOf(m) && byId.has(m.task_id)) seen.push({ t: byId.get(m.task_id), rec: recordOf(m), landing });
    }
  }
  const branchOf = (t) => (t.worktree && t.worktree.branch ? `${t.worktree.repo}|${t.worktree.branch}` : `task|${t.id}`);
  const newest = new Map();
  for (const t of work) {
    if (t.state === 'cancelled' || !t.results || t.results.evaluated_at == null) continue;
    const had = newest.get(branchOf(t));
    if (!had || Number(t.results.evaluated_at) >= Number(had.results.evaluated_at)) newest.set(branchOf(t), t);
  }
  for (const t of work) {
    const rec = recordOf(t.results), last = newest.get(branchOf(t)) === t;
    const landing = landings.get(t.id) || null;
    if (rec) (last || landing ? seen : earlier).push({ t, rec, landing });
  }
  const groups = new Map(), keyOf = (s) => `${branchOf(s.t)}|${s.rec.digest}`;
  for (const s of seen) { if (!groups.has(keyOf(s))) groups.set(keyOf(s), []); groups.get(keyOf(s)).push(s); }
  for (const s of earlier) if (groups.has(keyOf(s))) groups.get(keyOf(s)).push(s); // it shows nothing itself, and says who made the change first, and when
  return [...groups.values()].map((g) => {
    g.sort((a, b) => Number(a.rec.at) - Number(b.rec.at));
    const { t } = g[0], { rec } = g[g.length - 1];
    const landed = g.map((s) => s.landing).filter(Boolean), landing = landed.filter((l) => l.held !== null).pop() || landed.pop() || null;
    return {
      task_id: t.id, worker_id: (t.handoff && t.handoff.by) || null, branch: (t.worktree && t.worktree.branch) || null,
      paths: rec.paths, removed: rec.removed || [], count: rec.count, digest: rec.digest, base: rec.base, head: rec.head, ts: Number(g[0].rec.at) || null,
      merged_into: landing ? landing.into : null, review_held: landing ? landing.held : null,
    };
  });
}

module.exports = { isInstruction, ofEvaluation, ofMerge, changesOf };
