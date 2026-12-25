'use strict';
// notices-merges.cjs — the merges a run made, as notices. Derived on read from the run's `integration` rows (core.integration.list, a plain
// read): nothing is written and nothing wakes. Pure over the rows, so it imports nothing.
//
// The rows are cumulative: a later integration carries the earlier ones' landings again (an entry with `carried_from`), so only the entries a row
// itself made are shown. The time of an event is the row's `outcome_at`, the core's own reading of when the integration ended (the last row before
// a removal of its tree; src/core/integration-state.cjs newestFirst), and events come in the order the integrations began (`began_seq`).
//
//   merge  state `merged`    one per task a row landed on its branch: task_id, branch, into, judged_commit (the commit of the task's branch that
//                            merged; `judged_by` is the task whose judgement it carries, and differs from task_id for a work merged with its fix),
//                            merged_head (the head after the row), rechecked (true / false / null when no check ran), checks_failing, already
//                            (the commit was on the branch before), empty (the branch was at its base: no change landed), forced
//          state `prepared` a merge onto a branch the user has checked out was built and kept for the user: ff_command is the line to run
//          state `prepared_taken` / `prepared_discarded` the prepared commit's ref was deleted: a later head contains it (landed on the user's branch), or its integration was removed (discarded)
//          state `conflict` the merge stopped on a conflict: task_id, branch, files
//          state `failed`   the merge or its checks could not be done, or a check failed on the merged head so the branch was not moved: reason
//          state `abandoned` the merge was abandoned: the row's own reason
//          state `merging`  the merge is running (stale true when the process that began it is gone)

const num = (x) => (x == null ? null : Number(x));
const cut = (s, n) => { const x = String(s == null ? '' : s); return x.length > n ? `${x.slice(0, n - 3)}...` : x; };

// The re-check of the head this row recorded: every check that ran on it, so false when any failed, null when none ran (`evaluate: false`).
function recheck(r) {
  const checks = Array.isArray(r.checks) ? r.checks.filter((c) => c && Array.isArray(c.argv)) : [];
  if (!checks.length) return { rechecked: null, checks_failing: [] };
  const failing = checks.filter((c) => c.passed === false).map((c) => cut(c.argv.join(' '), 100));
  const unfinished = checks.filter((c) => c.not_finished === true).map((c) => cut(c.argv.join(' '), 100));
  return { rechecked: failing.length ? false : unfinished.length ? null : true, checks_failing: failing, ...(unfinished.length ? { checks_unfinished: unfinished } : {}) }; // a check that did not finish is no re-check: not passed, not failed
}

const idsOf = (r) => (Array.isArray(r.task_ids) ? r.task_ids : []);

function mergeEvents(integrations, runId, opts = {}) {
  const mine = (integrations || []).filter((r) => r && r.run_id === runId)
    .sort((a, b) => (num(a.began_seq ?? a.seq) || 0) - (num(b.began_seq ?? b.seq) || 0));
  const out = [];
  for (const r of mine) {
    const ts = num(r.outcome_at ?? r.written_at);
    const base = { kind: 'merge', ts, run_id: runId, into: r.into_branch ?? null, integration_id: r.id, source: `integration ${r.id}` };
    const rc = recheck(r);
    if (opts.checksChanged) { const ran = (Array.isArray(r.checks) ? r.checks : []).filter((c) => c && c.run_level === true).length; rc.merge_checks_ran = ran; } // the run's merge checks that ran on this head; said only in a run whose list was changed
    const own = (Array.isArray(r.merged) ? r.merged : []).filter((m) => m && !m.carried_from); // a carried entry is an earlier integration's landing, shown at its own row
    // A work merged with its fix lands one commit and the row lists it twice: once for the work (judged as the fix's) and once for the fix, whose commit
    // "was already on the branch". That is one landing, so the second entry is folded into the first and named there (`merged_with`).
    // With several fix rounds the row lists the work and each fix, all judged by the newest fix: the lead is the entry that is not `already`, and every
    // `already` entry at its commit that is the judging fix, or is judged by it, folds into it.
    const joins = (lead, b) => b !== lead && !lead.already && b.already && b.sha === lead.sha && lead.task_id !== b.task_id && lead.judged_by != null && (b.judged_by === lead.judged_by || b.task_id === lead.judged_by);
    const foldedInto = (m) => (m.already ? own.find((a) => joins(a, m)) : null);
    let left = r.check_leftovers ? { check_leftovers: r.check_leftovers } : {}; // said once for a row, at the first landing it shows
    for (const m of own) {
      if (foldedInto(m)) continue;
      const folded = own.filter((b) => joins(m, b));
      const forcedIds = r.forced && Array.isArray(r.forced.task_ids) ? r.forced.task_ids : [];
      out.push({
        ...base, state: 'merged', task_id: m.task_id, branch: m.branch ?? null, judged_commit: m.sha ?? null, judged_by: m.judged_by ?? null,
        merged_head: r.head_sha ?? null, ...rc, already: !!m.already, empty: !!m.empty || folded.some((b) => b.empty), ...(folded.length ? { merged_with: folded.map((b) => b.task_id) } : {}),
        forced: [m, ...folded].some((x) => forcedIds.includes(x.task_id)), // forcing the fix alone forces the one landing they share
        ...left,
      });
      left = {};
    }
    const p = r.prepared;
    if (r.applied === 'prepared' && p && p.deleted_at) {
      // The ref that kept the commit was deleted: "contained in a later head" means a later head holds it (the user took it, or a later merge carried it); "removed" means the integration was removed, so the commit was discarded.
      const taken = p.deleted_why === 'contained in a later head';
      out.push({ ...base, ts: num(p.deleted_at), state: taken ? 'prepared_taken' : 'prepared_discarded', task_id: null, task_ids: Array.isArray(p.task_ids) ? p.task_ids : idsOf(r), prepared_sha: p.sha ?? null, deleted_why: p.deleted_why ?? null, ...rc, reason: taken ? 'a later head contains it' : 'its integration was removed, which deleted the ref that kept it' });
    } else if (r.applied === 'prepared' && p) {
      out.push({ ...base, state: 'prepared', task_id: null, task_ids: Array.isArray(p.task_ids) ? p.task_ids : idsOf(r), prepared_sha: p.sha ?? null, checkout: p.checkout ?? null, ff_command: p.ff_command ?? null, ...rc, reason: 'built and checked but not applied: the branch is checked out' });
    } else if (r.state === 'conflict') {
      const c = r.conflict || {};
      out.push({ ...base, state: 'conflict', task_id: c.task_id ?? null, task_ids: idsOf(r), branch: c.branch ?? null, files: Array.isArray(c.files) ? c.files : [], reason: `merge conflict in ${(c.files || []).length} file${(c.files || []).length === 1 ? '' : 's'}` });
    } else if (r.state === 'failed' || (r.state === 'evaluated' && r.error && !(r.merged || []).length && r.applied !== 'prepared' && idsOf(r).length)) {
      const e = r.error || {};
      out.push({ ...base, state: 'failed', task_id: e.task_id ?? null, task_ids: idsOf(r), ...rc, reason: cut(e.message || e.code || 'no reason recorded', 400) });
    } else if (r.state === 'abandoned') {
      out.push({ ...base, state: 'abandoned', task_id: null, task_ids: idsOf(r), reason: cut((r.error && r.error.message) || 'abandoned; what it merged is unrecorded', 400) });
    } else if (r.state === 'merging') {
      const stale = r.stale === true;
      out.push({ ...base, state: 'merging', task_id: null, task_ids: idsOf(r), stale, reason: stale ? 'the process that began it is gone' : 'still running' });
    }
  }
  return out;
}

// What the checks left in the integration tree and what became of it (core check-leftovers.cjs), for a notice and for `belay worktree merge`.
function leftWords(l) {
  const some = (list, more) => `${list.slice(0, 5).join(', ')}${more || list.length > 5 ? ', ...' : ''}`;
  const kept = l.kept || [], gone = (l.paths || []).filter((p) => !kept.includes(p));
  const what = `the checks left ${l.count} changed or new file${l.count === 1 ? '' : 's'} in the merge's worktree`;
  if (!kept.length) return `${what} (${some(l.paths || [], l.count > 5)}): deleted, or put back as merged`;
  return `${what}. Still there, and the next merge is refused until they are gone: ${some(kept)} (${l.why})${gone.length ? `. The others were deleted, or put back as merged: ${some(gone)}` : ''}`;
}

const short = (x) => String(x ?? 'not recorded').slice(0, 12);

function summaryOf(e) {
  const t = e.task_id ? `task ${e.task_id}` : `tasks ${(e.task_ids || []).slice(0, 5).join(', ') || 'not recorded'}`;
  const into = e.into ? ` into ${e.into}` : '';
  if (e.state === 'merged') {
    const re = e.rechecked === true ? 're-check passed' : e.rechecked === false ? `re-check FAILED (${e.checks_failing.slice(0, 3).join('; ')})` : 'not re-checked';
    const commit = e.judged_by && e.judged_by !== e.task_id ? `commit ${short(e.judged_commit)} (judged as task ${e.judged_by}'s work, merged with it)` : `judged commit ${short(e.judged_commit)}`;
    const mc = e.merge_checks_ran === 0 ? ', NO run merge checks ran on it' : '';
    return `${t} merged${into}: branch ${e.branch ?? 'not recorded'}, ${commit}, merged head ${short(e.merged_head)}, ${re}${mc}${e.empty ? ', EMPTY: the branch was at its base, so no change landed' : ''}${e.already ? ', was already on the branch' : ''}${e.forced ? ', forced' : ''}${e.check_leftovers ? `; ${leftWords(e.check_leftovers)}` : ''}`;
  }
  const re = e.rechecked === true ? 're-check passed' : e.rechecked === false ? `re-check FAILED (${(e.checks_failing || []).slice(0, 3).join('; ')})` : 'not re-checked';
  if (e.state === 'prepared') return `${t} merge PREPARED${into}, waiting for you if not yet taken: commit ${short(e.prepared_sha)} (${re}) is kept, and the branch is checked out${e.checkout ? ` at ${e.checkout}` : ''}; run ${e.take_command ?? e.ff_command ?? 'git merge --ff-only <commit>'}${e.branch_moved ? ' (the branch has moved since, so belay has not checked the result)' : ''}`;
  if (e.state === 'prepared_taken') return `${t} prepared merge${into} LANDED: commit ${short(e.prepared_sha)} (${re}) is on the branch, ${e.reason}`;
  if (e.state === 'prepared_discarded') return `${t} prepared merge${into} DISCARDED: commit ${short(e.prepared_sha)} (${re}) was never applied; ${e.reason}`;
  if (e.state === 'conflict') return `${t} CONFLICT${into}: ${e.reason}${e.files.length ? ` (${e.files.slice(0, 5).join(', ')}${e.files.length > 5 ? ', ...' : ''})` : ''}`;
  if (e.state === 'failed') return `${t} merge FAILED${into}: ${e.reason}`;
  if (e.state === 'abandoned') return `${t} merge ABANDONED${into}: ${e.reason}`;
  return `${t} merge ${e.stale ? 'INTERRUPTED' : 'running'}${into}: ${e.reason}`;
}

module.exports = { mergeEvents, summaryOf, leftWords };
