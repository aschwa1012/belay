'use strict';
// unlanded-work.cjs — task.create as its caller sees it: the create (methods-task.cjs), then one line, `unlanded_notice`, when the run has merged work on its own
// branch that a new task's tree does not start from. A task that names no base is cut from what the repository has checked out, and until the user has landed the
// run's work that is code without it: the builder would not see the work, and nobody would be told. A preview carries the line too, since a task's dependencies
// cannot be changed once it is written.
// A fact beside the answer, never a refusal: the task is written before anything here runs, every failure is silence, and the git reads begin only once the run has
// merged something and stop being waited for after WAIT_MS. Said once per call. Silent for a task that names its base (a ref, another task's tree), for a fix, a
// follow-up and a review, for one the plan will cut from the run's branch (it depends on merged work) or from its one dependency's branch, and for one with neither
// a tree nor a build step, whose base nobody has chosen yet.

const rows = require('./rows.cjs');

const WAIT_MS = 3000;
const NAMED = 4;
const arr = (v) => (Array.isArray(v) ? v : []);
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
const seam = { git: null, waitMs: null }; // tests, honoured only when BELAY_TEST_SEAMS=1: `git` is awaited before the git reads, `waitMs` replaces WAIT_MS
const seamOn = () => process.env.BELAY_TEST_SEAMS === '1';

// The plan's build step cuts this task's tree (run/policy-steps-run.cjs: a spawned builder's, and a named one's when the plan merges or the builder is shared).
const cutByPlan = (p) => !!(p && p.build && (p.build.spawn || p.build.share || p.integrate));

// The run's merged work: { into, repo, tip, red, ids (its done work tasks, oldest first), byId, on(id), green(id) }, or null when the run has merged nothing.
function mergedWork(E, runId) {
  const into = `belay/integrate/${runId}`;
  const newest = require('./integration-state.cjs').newestFirst(E.store).find((r) => r.into_branch === into && r.head_sha && arr(r.merged).some((m) => m && !m.empty));
  if (!newest) return null;
  const all = rows.currentAll(E.store, 'task'), byId = new Map(all.map((t) => [t.id, t]));
  const factOf = require('./task-derived.cjs').integrations(E.store, all);
  const on = (id) => { const t = byId.get(id), f = t && factOf(t); return !!f && f.state === 'merged' && [f, ...arr(f.elsewhere)].some((x) => x.into === into && x.state === 'merged'); };
  const done = all.filter((t) => t.run_id === runId && t.state === 'done' && !isReview(t) && on(t.id)).sort((a, b) => Number(a.seq) - Number(b.seq));
  return { into, repo: newest.repo, tip: newest.head_sha, red: arr(newest.checks).some((c) => c && c.passed === false), ids: done.filter((t) => !t.repairs).map((t) => t.id), byId, on, green: (id) => require('./follow-up-tree.cjs').landed(factOf(byId.get(id))) };
}

// The new tasks of the call that start from what is checked out: [{ id, base (the commit its tree was cut from, or null: not cut yet), planned }].
function fromCheckout(E, caller, args, out, work) {
  const run = rows.current(E.store, 'run', caller.run_id), PP = require('./policy-plan.cjs');
  const items = (Array.isArray(args.tasks) ? args.tasks : [args]).map((a, i) => {
    const row = Array.isArray(out.tasks) ? out.tasks[i] : out;
    return { a, row, plan: PP.forCreate(run, a, { repairs: a.repairs, acceptance: a.acceptance }).policy };
  });
  const get = (id) => { const it = items.find((x) => x.a.id === id); return it ? { ...it.a, policy: it.plan } : work.byId.get(id) || null; }; // an item of the same call, or a task there is
  const planOf = (id) => { // a fix or a follow-up with no plan of its own is merged under its work's
    let t = get(id);
    for (let n = 0; t && !t.policy && t.policy_rev == null && (t.repairs || t.follows_up) && n < 100; n += 1) t = get(t.repairs || t.follows_up.task_id);
    return (t && t.policy) || {};
  };
  const hasBranch = (id) => { const t = get(id); return !!t && (!!(t.worktree && (t.worktree === true || typeof t.worktree === 'string' || t.worktree.branch)) || !!t.tree_of || cutByPlan(planOf(id))); };
  return items.filter(({ a, row, plan }) => {
    if (!row || row.existing === true || a.repairs || a.tree_of || isReview(a)) return false;
    if (a.worktree) return a.worktree === true || String(a.worktree).trim() === 'HEAD';
    if (!cutByPlan(plan)) return false;
    const deps = require('./review-deps.cjs').worksBehind(a.depends_on, get); // as run/policy-due.cjs reads them: a review stands for the works it judged
    if (deps.some((d) => work.on(d) || planOf(d).integrate)) return false; // merged by the time it is built: cut from the run's branch
    return !(deps.length === 1 && !plan.integrate && hasBranch(deps[0])); // cut from its one dependency's branch
  }).map(({ a, row, plan }) => ({ id: row.id || null, base: a.worktree && row.worktree ? row.worktree.base_sha : null, planned: cutByPlan(plan) }));
}

const known = new Map(); // a preview and the create after it ask about the same two commits

// Does `base` lack what the branch head `tip` holds? Work that came in by a squash or a copy is found by its content (landed.cjs). false when the first reads fail; a
// content check that git cuts short or fails reads as "not landed", so the line is then given.
async function lacks(repo, base, tip) {
  const key = `${repo}|${base}|${tip}`;
  if (known.has(key)) return known.get(key);
  const G = require('./git.cjs');
  const n = await G.run(repo, ['rev-list', '--left-right', '--count', `${base}...${tip}`]);
  if (!n.ok) return false;
  const [ahead, missing] = n.stdout.trim().split(/\s+/).map(Number);
  let answer = missing > 0;
  if (answer && ahead === 0) { // the plain case: the branch holds the base and more
    const t = await G.run(repo, ['rev-parse', `${base}^{tree}`, `${tip}^{tree}`]);
    if (!t.ok) return false;
    const [x, y] = t.stdout.trim().split(/\s+/);
    answer = x !== y;
  } else if (answer) {
    const l = await require('./landed.cjs').landed(repo, base, tip);
    if (l.error) return false;
    answer = !l.landed;
  }
  if (known.size > 100) known.clear();
  known.set(key, answer);
  return answer;
}

const some = (ids) => `${ids.slice(0, NAMED).join(', ')}${ids.length > NAMED ? ` and ${ids.length - NAMED} more` : ''}`;

function lineOf(tasks, base, work, { batch, preview }) {
  const ids = tasks.map((t) => t.id);
  const who = !batch ? 'This task starts' : ids.every(Boolean) ? `${some(ids)} start${ids.length === 1 ? 's' : ''}` : 'These tasks start';
  const newestFirst = [...work.ids].reverse();
  const holds = work.red ? newestFirst.find((id) => ((work.byId.get(id) || {}).policy || {}).integrate && !work.green(id)) : null; // on a red head: a dependency whose failing checks hold the new task back (run/build-gate.cjs depBlock)
  const dep = holds || newestFirst[0];
  const byDep = dep ? `"${dep}" added to its depends_on and no worktree (belay then cuts its tree from that branch${holds ? ', once its failing checks pass' : work.red ? ', whose checks fail now' : ''})` : null;
  const byRef = `worktree: "${work.into}"${work.red ? ' (first get the failing checks of that branch to pass)' : ''}`;
  const ways = [...new Set(tasks.map((t) => (t.planned && byDep ? byDep : byRef)))];
  const how = ways.length === 1 ? ways[0] : `${byDep} when its plan has a build step, else ${byRef}`;
  const redo = preview ? 'create it with' : 'cancel it and create it again, under a new id, with';
  return `${who} from what the repository has checked out (${String(base).slice(0, 12)}), without work this run has merged on ${work.into}${work.ids.length ? ` (${some(work.ids)})` : ''}. ${batch ? 'If one' : 'If it'} builds on that work, ${redo} ${how}.`;
}

async function noticeOf(E, caller, args, out) {
  if (!out || typeof out !== 'object' || out.refused || out.existing === true || (args.amend !== undefined && args.amend !== null && args.amend !== false)) return null;
  if (require('./policy-stamp.cjs').stepOf(caller) !== null) return null;
  const work = mergedWork(E, caller.run_id);
  if (!work) return null;
  const preview = args.preview === true, batch = Array.isArray(args.tasks);
  const tasks = fromCheckout(E, caller, args, preview && !batch ? out.tasks[0] : out, work);
  if (!tasks.length) return null;
  if (seamOn() && seam.git) await seam.git();
  const cut = tasks.find((t) => t.base);
  const base = cut ? cut.base : await require('./git.cjs').commitOf(work.repo, 'HEAD');
  return (await lacks(work.repo, base, work.tip)) ? lineOf(tasks, base, work, { batch, preview }) : null;
}

async function create(E, caller, args) {
  const out = await require('./methods-task.cjs').create(E, caller, args);
  let timer = null, line = null;
  try {
    line = await Promise.race([noticeOf(E, caller, args, out), new Promise((r) => { timer = setTimeout(r, seamOn() && seam.waitMs != null ? seam.waitMs : WAIT_MS, null); })]);
  } catch { /* not told: the task is written, and its answer stands */ } finally { clearTimeout(timer); }
  return line ? { ...out, unlanded_notice: line } : out;
}

module.exports = { create, seam };
