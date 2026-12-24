'use strict';
// run-unmerged.cjs — the run's finished tasks whose work was to go onto the run's branch and is not on it when the run ends: a run stopped, or
// out of time, before its last merge. Whoever lands the run's branch gets everything but that work, so the end of the run names it.
//
// Named: a done work task whose plan merges it, or that somebody tried to merge into the run's branch (the merge stopped or never finished); and
// a done fix the plan made, whose work is on the branch without it. Not named, because leaving it out was a choice or there is nothing to land: a
// cancelled task, a task whose plan merges nothing or that has no plan, a review, work its review refuted with no done fix that answers it (with one,
// the run stopped before the re-review, and the work is named), a task with no commit of its own (research), and work that is already on a branch of
// the user's own or landed on the ref the user names with `landed_on`.
// The rows say what was merged; git decides the rest (a merge made by hand is in no row). The run's receipt is written after this, so all of it
// together has BUDGET_MS; a task git gave no answer about, or that was not reached in time, is `unchecked`, never read as merged.

const G = require('../core/git.cjs');
const { commitOf } = require('../core/judged.cjs');
const PW = require('../run/policy-wakes.cjs');

const BUDGET_MS = 15000;
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);

// Every branch fact of a task: the main one and those of the other branches it was merged or tried on (core integration-state.cjs).
const facts = (t) => (t.integration ? [t.integration, ...(t.integration.elsewhere || [])] : []);

// Is the task's commit missing from the run's branch and from every branch that is not belay's? `made`: the branches of the tasks' own trees.
// -> true, false, or null when git did not say.
async function missing(t, { own, made, landedOn, left }) {
  let unsure = false;
  const run = async (cwd, args) => { // git within the time left; exit 1 is an answer ("no such branch", "not an ancestor"), any other failure is none
    if (left() <= 0) { unsure = true; return { ok: false, stdout: '' }; }
    const r = await G.run(cwd, args, { timeoutMs: left() });
    if (!r.ok && (r.timed_out || r.exit_code !== 1)) unsure = true;
    return r;
  };
  const { repo, branch, base_sha: base } = t.worktree;
  const head = await run(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  const tip = head.ok ? head.stdout.trim() : t.results && t.results.head_sha; // a deleted branch: the commit it was judged at
  if (unsure || !tip) return null;
  const sha = (await commitOf(repo, t, tip, run)) || tip;
  if (unsure) return null;
  if (sha === base) return false; // it added nothing
  const on = await run(repo, ['for-each-ref', '--format=%(refname:short)', `--contains=${sha}`, 'refs/heads/']);
  if (!on.ok) return null;
  if (on.stdout.split('\n').map((l) => l.trim()).filter(Boolean).some((b) => b === own || (!b.startsWith('belay/') && !made.has(b)))) return false;
  if (!landedOn) return true;
  let timer; // the squash check runs several git calls of its own: cut as one
  const cut = new Promise((r) => { timer = setTimeout(r, Math.max(0, left()), null); });
  const l = await Promise.race([require('../core/landed.cjs').landed(repo, landedOn, sha), cut]);
  clearTimeout(timer);
  return l === null ? null : !l.landed;
}

// -> { named: [{ task, branch }], unchecked: [task ids] }; `unchecked: true` when the tasks themselves could not be read.
async function unmergedOf(core, runId, { landedOn = null, budgetMs = BUDGET_MS } = {}) {
  try {
    const end = Date.now() + budgetMs;
    const { tasks: all } = await core.task.list({});
    const byId = new Map(all.map((t) => [t.id, t]));
    const own = `belay/integrate/${runId}`;
    const onOwn = (t) => facts(t).some((f) => f.into === own && f.state === 'merged');
    const meant = (t) => !!(PW.policyOf(t, byId) || {}).integrate || facts(t).some((f) => f.into === own);
    const refused = (t) => !!t.review && t.review.state === 'refuted' && !all.some((f) => f.repairs && f.state === 'done' && Array.isArray(f.answers) && f.answers.includes(t.review.review_id));
    const ctx = { own, landedOn, made: new Set(all.map((t) => t.worktree && t.worktree.branch).filter(Boolean)), left: () => end - Date.now() };
    const out = { named: [], unchecked: [] };
    for (const t of all) {
      if (t.run_id !== runId || t.state !== 'done' || isReview(t) || !t.worktree || !t.worktree.repo || !t.worktree.branch) continue;
      if (onOwn(t) || !meant(t) || refused(t)) continue;
      if (t.repairs && !onOwn(PW.rootOf(t, byId))) continue; // its work is not on the branch either: the work is named, not each of its fixes
      const m = await missing(t, ctx).catch(() => null);
      if (m === null) out.unchecked.push(t.id); else if (m) out.named.push({ task: t.id, branch: t.worktree.branch });
    }
    return out;
  } catch { return { named: [], unchecked: true }; }
}

module.exports = { unmergedOf };
