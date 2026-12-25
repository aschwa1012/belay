'use strict';
// task-schedule.cjs — what task.create says about when a new task can run (F43). Derived from the rows after the write, never stored:
// `start` is "now" or the dependencies it waits for and for what (a dependency whose plan merges it is waited for until its merge is in and its
// checks are green, any other until it is done: the build gate of src/run/policy-exec.cjs depReady); `side_by_side` names the open tasks of the
// run whose owned files overlap and that have no dependency path to or from this one, so nothing makes either wait for the other.

const rows = require('./rows.cjs');
const holds = require('./task-holds.cjs');
const { landed } = require('./follow-up-tree.cjs'); // merged and its checks did not fail: the plan's own test

const OPEN = new Set(['open', 'assigned', 'released']);
const isReview = (t) => !!(t.acceptance && t.acceptance.verdict === true);
const merges = (t) => !!(t.policy && t.policy.integrate);
// A task's lease as the executor counts it: unreleased and not expired, or expired but still its running, live holder's (lease-held.cjs).
const holdsNow = (store, o) => {
  const l = rows.currentLeaseForTask(store, o.id);
  if (!l || l.released_at) return null;
  if (!(Number.isFinite(l.expires_at) && l.expires_at <= Date.now())) return l;
  const w = l.holder_role === 'worker' ? rows.current(store, 'worker', l.holder) : null;
  return require('./lease-held.cjs').heldThroughExpiry(l, o, w, !!w && require('./lock.cjs').pidAlive(w.pid)) ? l : null;
};
const DEFAULT_BUILDS = 10; // the executor's cap on builds in flight when the run states none (policy-exec.cjs MAX_PARALLEL_BUILDS)

// What the whole call reads once: each task's current row by id, and its derived `integration` (task-derived.cjs), which no stored row carries.
const factsOf = (store, all) => ({ byId: new Map(all.map((t) => [t.id, t])), integrationOf: require('./task-derived.cjs').integrations(store, all) });

function startOf(t, facts) {
  const waits = [];
  for (const id of Array.isArray(t.depends_on) ? t.depends_on : []) {
    const d = facts.byId.get(id);
    if (d && d.state === 'cancelled') return `never: ${id} is cancelled and a cancelled dependency does not open; cancel this task and create it again without that dependency`;
  }
  const deps = Array.isArray(t.depends_on) ? t.depends_on : [], get = (id) => facts.byId.get(id);
  const RD = require('./review-deps.cjs');
  for (const id of deps) { const no = RD.refusedText(get(id), get); if (no) return `not yet: review ${id} has to hold, and ${no.text}`; }
  // A review is waited for until it holds, then the works it judged as if this task depended on them (review-deps.cjs).
  for (const id of new Set([...deps, ...RD.worksBehind(deps, get)])) {
    const d = get(id);
    if (!d) continue;
    if (isReview(d)) { if (d.state !== 'done') waits.push(`${id} (holds)`); } else if (merges(d)) { if (!(d.state === 'done' && landed(facts.integrationOf(d)))) waits.push(`${id} (merged, checks green)`); }
    else if (d.state !== 'done') waits.push(`${id} (done)`);
  }
  return waits.length ? `after ${waits.join(', ')}` : 'now';
}

// The builder a build task is queued behind, or null: { worker, task } for a named builder (or a label's) that holds another task, { spawn, share, task } for a label whose builder
// is not up yet and another earlier task spawns it. Such a task spends no build slot (run/builder-wait.cjs, the executor's own rule).
function builderWait(store, t, all) {
  const b = t.policy && t.policy.build;
  if (!b || typeof b !== 'object' || t.state !== 'open' || t.repairs) return null;
  const heldBy = (w) => { const o = all.find((x) => x.id !== t.id && x.run_id === t.run_id && x.state !== 'done' && x.state !== 'cancelled' && (() => { const l = holdsNow(store, x); return !!(l && l.holder === w); })()); return o ? o.id : null; };
  const BS = require('./build-share.cjs');
  const label = BS.labelOfTask(t);
  let w = typeof b.worker === 'string' ? b.worker : null;
  if (label) {
    const lw = BS.serving(store, t.run_id).get(label);
    if (lw) { if (lw.outcome === 'started') return { spawn: true, share: label, task: null }; w = lw.worker; }
    else { const first = BS.queueOf(all, t.run_id, label).find((o) => o.id !== t.id && Number(o.seq) < Number(t.seq)); return first ? { spawn: true, share: label, task: first.id } : null; }
  }
  const task = w ? heldBy(w) : null;
  return task ? { worker: w, task } : null;
}

// The builds the plan may run at once: the run's max_parallel_builds, else 10. A task that could start now but is past the cap waits for a slot.
function slotNote(store, t, all, facts) {
  if (!(t.policy && t.policy.build) || t.state !== 'open' || t.repairs || builderWait(store, t, all)) return null; // a wait on its builder spends no slot
  const run = rows.current(store, 'run', t.run_id);
  const cap = run && Number.isInteger(run.max_parallel_builds) && run.max_parallel_builds > 0 ? run.max_parallel_builds : DEFAULT_BUILDS;
  const mine = all.filter((o) => o.run_id === t.run_id && !isReview(o) && !o.repairs && o.state !== 'cancelled');
  // In flight as the executor counts them: every work task (a fix too) with an unreleased lease that is not done.
  const inUse = all.filter((o) => o.run_id === t.run_id && !isReview(o) && o.state !== 'done' && o.state !== 'cancelled' && !!holdsNow(store, o)).length; // an expired lease holds no slot unless its holder is still running, as the executor reads it
  const ahead = mine.filter((o) => o.state === 'open' && o.policy && o.policy.build && startOf(o, facts) === 'now' && Number(o.seq) < Number(t.seq) && !builderWait(store, o, all)).length;
  return inUse + ahead >= cap ? `after a build slot frees (${cap} build${cap === 1 ? '' : 's'} at a time; ${cap} of ${cap} in use or ahead of it)` : null;
}

// A task on a build share label waits behind the label's earlier open tasks: one builder takes them in turn (build-share.cjs).
function queueNote(t, all, store = null) {
  const bw = store ? builderWait(store, t, all) : null;
  if (bw && !bw.spawn) return `after builder ${bw.worker} is free (busy with task ${bw.task}; no build slot is spent while it waits)`;
  const BS = require('./build-share.cjs');
  const label = BS.labelOfTask(t);
  const ahead = label ? BS.queueOf(all, t.run_id, label).filter((o) => o.id !== t.id && Number(o.seq) < Number(t.seq)).map((o) => o.id) : [];
  if (!ahead.length && bw) return `after the builder of share ${bw.share} is up (its spawn is under way; no build slot is spent while it waits)`;
  return ahead.length ? `after builder share ${label} is free (one builder takes its tasks in turn; ahead of it: ${ahead.slice(0, 4).join(', ')}${ahead.length > 4 ? ` and ${ahead.length - 4} more` : ''})` : null;
}

function sideBySide(store, t, all) {
  if (!Array.isArray(t.files_owned) || !t.files_owned.length) return null;
  const mine = holds.dependencyClosure(store, t.depends_on);
  const peers = all.filter((o) => o.id !== t.id && o.run_id === t.run_id && OPEN.has(o.state) && !isReview(o) && !o.repairs && Array.isArray(o.files_owned)
    && !mine.has(o.id) && !holds.dependencyClosure(store, o.depends_on).has(t.id)
    && o.files_owned.some((f) => t.files_owned.some((g) => holds.overlaps(f, g)))).map((o) => o.id);
  if (!peers.length) return null;
  const tail = merges(t) && t.policy.fix === 'builder' ? '; a merge conflict goes back to the builder of the later one as a fix task' : '';
  return `${peers.slice(0, 4).join(', ')}${peers.length > 4 ? ` and ${peers.length - 4} more` : ''}: owned files overlap, no dependency between them, so none waits for another's work${tail}`;
}

// `made`: the answer of task.create, a row or { tasks: [row] }. Rows that are not new tasks (a standing review, an amend) are returned as they are.
function annotate(E, made) {
  const list = made && Array.isArray(made.tasks) ? made.tasks : [made];
  const all = rows.currentAll(E.store, 'task');
  const facts = factsOf(E.store, all);
  const counted = [];
  const out = list.map((r) => {
    if (!r || typeof r !== 'object' || r.existing === true || r.amended || (isReview(r) && !require('./review-made.cjs').isMade(r)) || r.repairs || r.follows_up) return r; // a review the orchestrator made with a review step of its own is counted: it spawns the reviewer
    const t = rows.current(E.store, 'task', r.id) || r;
    counted.push(t);
    const side = sideBySide(E.store, t, all);
    const start = startOf(t, facts);
    const run = rows.current(E.store, 'run', t.run_id);
    const now = run && run.paused_at != null ? 'after the run resumes (it is paused)' : (slotNote(E.store, t, all, facts) || start);
    const queued = start === 'now' && now === 'now' ? queueNote(t, all, E.store) : null; // one shared builder takes its tasks one after another
    return { ...r, start: start === 'now' ? queued || now : start, ...(side ? { side_by_side: side } : {}) };
  });
  // What the plans of this call spawn if left as they are (facts for sizing the swarm): on the answer of a batch, on the row of a single create.
  const agents = counted.length ? require('./task-agents.cjs').of(E.store, counted, counted[0].run_id) : null;
  if (made && Array.isArray(made.tasks)) return { ...made, tasks: out, ...(agents ? { agents } : {}) };
  return agents ? { ...out[0], agents } : out[0];
}

module.exports = { annotate };
