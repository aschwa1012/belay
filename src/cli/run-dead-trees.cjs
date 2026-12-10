'use strict';
// run-dead-trees.cjs — at the start of `belay run`, before any worker exists, remove the task trees of runs proven dead (a crash or a
// power-off left them: ADR 0065 amendment 5, proposed). It removes nothing itself: each candidate run goes through task.worktreePrune
// with yes, the same removal and keep rules as the close and the operator's prune (a run not proven lapsed is kept whole, a tree with
// open, dirty or unmerged work is kept, a pin is never dropped). The whole step, finding the runs included, is bounded by START_BOUND_MS
// and by Ctrl-C; a cut keeps what the call had already done, names the tree whose git was in flight, and tells the sweep to stop. An
// error or a cut never stops the run: the lines say the trees were left and name the manual command. The starting run's own id and the
// run's keep_task_worktrees lever skip it. The lines it prints are counts and at most NAMED names.

const START_BOUND_MS = 30000;
const SETTLE_MS = 5000;
const { keptHint } = require('./prune-hint.cjs');
const NAMED = 5;
const MANUAL = 'belay worktree prune --yes';
const CUT = Symbol('cut');
const LISTS = ['removed', 'failed', 'integration_removed', 'integration_kept'];

const blank = (skipped) => ({ skipped, runs_checked: [], removed: [], kept: [], failed: [], integration_removed: [], integration_kept: [], orphans: [], untouched: 0, left: [], possibly_unrecorded: [], unsettled: false, error: null, ms: 0 });

async function sweepDead({ core, runId, keep = false, landedOn = null, boundMs = START_BOUND_MS, deps = {}, print = null }) {
  const t0 = Date.now();
  if (keep) return blank('keep_task_worktrees');
  const out = blank(null);
  const prune = deps.prune || ((a) => core.task.worktreePrune(a));
  const cancel = deps.cancel || ((a) => core.task.worktreeSweepCancel(a));
  const st = { current: null, stop: false, closed: false, ids: [] };
  const inFlightOf = async (id) => { try { return ((await Promise.resolve().then(() => cancel({ run_id: id }))) || {}).in_flight || null; } catch { return null; } };

  const work = (async () => {
    try {
      st.ids = [...new Set(((await core.task.list({})).tasks || []).filter((t) => t.worktree && t.worktree.path && !t.worktree.removed_at && t.run_id && t.run_id !== runId).map((t) => t.run_id))];
    } catch (e) { if (!st.closed) out.error = (e && e.message) || String(e); return; }
    for (const id of st.ids) {
      if (st.stop) return;
      st.current = id;
      try {
        const got = await prune({ run_id: id, yes: true, ...(landedOn ? { landed_on: landedOn } : {}), budget_ms: Math.max(0, boundMs - (Date.now() - t0)) });
        if (st.closed) return; // the step has been reported: a late result is not added to it
        out.runs_checked.push(id);
        for (const k of LISTS) for (const e of got[k] || []) out[k].push({ run_id: id, ...e });
        // a run that may still be alive is not dead: its trees are counted, not named as kept
        for (const e of got.kept || []) { if (e.reason === 'run_not_lapsed') out.untouched += 1; else out.kept.push({ run_id: id, ...e }); }
        if (got.landed_note && !out.landed_note) out.landed_note = got.landed_note;
        for (const o of got.orphans || []) if (!out.orphans.some((x) => x.path === o.path)) out.orphans.push(o);
        st.current = null;
      } catch (e) {
        // The call failed, but a removal in the owner may still be inside a tree's git: the cancel names that tree.
        const f = await inFlightOf(id);
        if (!st.closed) { out.error = `${id}: ${(e && e.message) || String(e)}`; if (f) out.possibly_unrecorded.push(f); }
        return;
      }
    }
  })();

  let interrupted = false, wake = null, timer = null;
  const stop = new Promise((r) => { wake = r; });
  const onInterrupt = () => { interrupted = true; wake(); };
  for (const sig of ['SIGINT', 'SIGBREAK']) process.on(sig, onInterrupt);
  try {
    const bound = new Promise((r) => { timer = setTimeout(() => r(CUT), boundMs); });
    const got = await Promise.race([work, bound, stop.then(() => CUT)]);
    if (got === CUT) {
      st.stop = true;
      const f = st.current ? await inFlightOf(st.current) : null; // a cut during the lapse judgment sets nothing: the call's own budget ends it
      let st2 = null;
      const settled = await Promise.race([work.then(() => true), new Promise((r) => { st2 = setTimeout(() => r(false), SETTLE_MS); })]);
      clearTimeout(st2);
      out.skipped = interrupted ? 'interrupted' : 'timeout';
      if (!settled) { out.unsettled = true; if (f) out.possibly_unrecorded.push(f); }
      out.left = st.ids.filter((x) => !out.runs_checked.includes(x));
    } else if (out.error) out.left = st.ids.filter((x) => !out.runs_checked.includes(x));
  } finally {
    clearTimeout(timer); st.closed = true;
    for (const sig of ['SIGINT', 'SIGBREAK']) process.off(sig, onInterrupt);
  }
  out.ms = Date.now() - t0;
  // Ctrl-C was the operator's: with the sweep stopped and reported, the signal takes its default course (the run does not start).
  // The signal ends the process at once on Windows, so what was done is printed first (the caller prints nothing more).
  if (interrupted && print) for (const l of lines(out)) print(`${l}\n`);
  if (interrupted) (deps.reraise || (() => process.kill(process.pid, 'SIGINT')))(out);
  return out;
}

// The lines for the operator and the receipt. Nothing when there was nothing to do.
function lines(b) {
  if (!b || b.skipped === 'keep_task_worktrees') return [];
  const out = [];
  const name = (verb, list) => {
    const shown = list.filter((x) => x && x.path).slice(0, NAMED).map((x) => `dead-run tree ${verb}: ${x.path}${x.reason ? ` (${x.reason}${x.detail ? `: ${x.detail}` : ''})` : x.code ? ` (${x.code}: ${x.error})` : ''}${verb === 'kept' ? keptHint(x) : ''}`);
    if (list.length > NAMED) shown.push(`... and ${list.length - NAMED} more ${verb}`);
    return shown;
  };
  const iRem = b.integration_removed || [], iKept = b.integration_kept || [], orphans = b.orphans || [];
  if (b.removed.length || b.kept.length || b.failed.length || iRem.length || iKept.length) {
    out.push(`dead-run trees at start: removed ${b.removed.length}, kept ${b.kept.length}, failed ${b.failed.length}${iRem.length || iKept.length ? `; integration trees: removed ${iRem.length}, kept ${iKept.length}` : ''}`,
      ...name('removed', b.removed), ...name('removed (integration)', iRem), ...name('kept', b.kept), ...name('kept (integration)', iKept), ...name('not removed', b.failed));
  }
  if (orphans.length) out.push(`dead-run trees at start: ${orphans.length} tree(s) recorded by no row, untouched${orphans.slice(0, NAMED).map((o) => `; ${o.path} (${o.branch})`).join('')}`);
  if (b.landed_note) out.push(`dead-run trees at start: ${b.landed_note}`);
  for (const p of b.possibly_unrecorded || []) out.push(`worktree possibly removed but not recorded: ${p}`);
  if (b.error || b.left.length || b.skipped) {
    const why = b.error ? `check failed (${b.error})` : b.skipped === 'interrupted' ? 'interrupted' : 'cut by its time bound';
    out.push(`dead-run trees at start: ${why}; trees were left${b.unsettled ? ' (a removal may still be finishing)' : ''}; ${MANUAL} removes the merged ones, belay worktree remove <task-id> the rest`);
  }
  return out;
}

module.exports = { sweepDead, lines, START_BOUND_MS };
