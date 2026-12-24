'use strict';
// merge-attention.cjs: which of a run's merge notices still ask for a look. The rows never change once written, so a conflict that was merged long ago
// still reads `conflict` on its own row; this compares each row with the ones that came after it and marks only what is still open. The panel draws
// the marked ones and no other; `belay notices` lists every merge, marked or not. A read of rows and, for an open prepared merge, of the branch's log
// file in .git: no process, no write.
//
//   attention 'waiting'  a merge belay prepared for a branch the user has checked out. Gone when that log shows the user merged the commit, when belay
//                        records it taken or removed, or when a later merge lands or prepares its tasks again. The log cannot show a squash, a
//                        cherry-pick or a merge of the task's own branch: the line stays, and says so. `take_command` works for the branch as it is now
//   attention 'failed'   a conflict, a merge that failed, was abandoned or whose process is gone: gone when, for each task it left out, a later merge into
//                        that branch landed it or tried it again (that merge speaks for itself), or the task was cancelled.
//                        Also a merge whose checks failed on the merged head: gone when a later merge into that branch ran its checks
//   absent               merged, running, taken, discarded, or settled as above

const fs = require('node:fs');
const path = require('node:path');

const list = (x) => (Array.isArray(x) ? x : []);
const order = (r) => Number(r.began_seq ?? r.seq) || 0;
const own = (r) => list(r.merged).filter((m) => m && !m.carried_from); // a carried entry is an earlier merge's landing
const running = (r) => r.state === 'merging' && r.stale !== true;
const checksRan = (r) => list(r.checks).some((c) => c && Array.isArray(c.argv) && c.not_finished !== true);

// The branch's log, oldest first: `<old id> <new id> <who and when>\t<what>` a line. Taken: an entry's new id is the prepared commit, or it is a merge that
// names it (`git merge <sha>` writes that, a conflicted one in its commit's subject). Undone: the branch is back at an id from
// before that, or was reset to one it has not had since (an upstream that moved): a line too many is better than hidden work. -> { taken, head }
function logOf(r) {
  let text = '';
  try {
    const at = require('./repo-state.cjs').locate(r.repo);
    text = fs.readFileSync(path.join(at.common, 'logs', 'refs', 'heads', r.into_branch), 'utf8');
  } catch { /* no log to read: nothing is claimed from it */ }
  const before = new Set();
  const since = new Set();
  let taken = false;
  let head = null;
  for (const line of text.split('\n').filter(Boolean)) {
    const [old, now] = line.split(' ');
    const what = line.slice(line.indexOf('\t') + 1);
    if (now === r.prepared.sha || (/^(merge |commit \(merge\))/.test(what) && what.includes(r.prepared.sha))) taken = true;
    else if (before.has(now) || (/^(reset: |branch: Reset to )/.test(what) && !since.has(now))) { taken = false; since.clear(); }
    if (taken) since.add(now); else before.add(old).add(now);
    head = now;
  }
  return { taken, head };
}

// The tasks a row was asked to merge and did not.
function leftOut(r) {
  const held = new Set(list(r.merged).map((m) => m && m.task_id));
  const stop = (r.conflict && r.conflict.task_id) || (r.error && r.error.task_id);
  return [...new Set([...list(r.task_ids).filter((id) => !held.has(id)), ...(stop ? [stop] : [])])];
}

function mark(events, integrations, tasks) {
  const rows = list(integrations).filter(Boolean);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const taskOf = new Map(list(tasks).map((t) => [t.id, t]));
  const branchOf = (id) => { const t = taskOf.get(id); return (t && t.worktree && t.worktree.branch) || null; };
  const same = (a, b) => a === b || (branchOf(a) !== null && branchOf(a) === branchOf(b)); // a work and its fixes share one branch and land together
  const later = (r) => rows.filter((x) => order(x) > order(r) && x.into_branch === r.into_branch && (x.repo ?? null) === (r.repo ?? null));
  const landed = (x, id) => own(x).some((m) => !m.empty && (same(m.task_id, id) || list(m.covers).includes(id)));
  const tried = (x, id) => {
    const carried = new Set(list(x.merged).filter((m) => m && m.carried_from).map((m) => m.task_id));
    return !running(x) && list(x.task_ids).some((t) => !carried.has(t) && same(t, id));
  };
  const offered = (x, id) => !!x.prepared && (!x.prepared.deleted_at || x.prepared.deleted_why === 'contained in a later head') && list(x.prepared.task_ids).some((t) => same(t, id));
  const settled = (r, ids, again) => {
    const after = later(r);
    if (!ids.length) return after.some((x) => !running(x));
    return ids.every((id) => (taskOf.get(id) || {}).state === 'cancelled' || after.some((x) => landed(x, id) || again(x, id)));
  };
  const said = new Set(); // failed checks belong to the merged head, so a merge of several tasks says them once
  return events.map((e) => {
    const r = byId.get(e.integration_id);
    if (!r) return e;
    if (e.state === 'prepared') {
      if (settled(r, list(e.task_ids), offered)) return e;
      const { taken, head } = logOf(r);
      if (taken) return { ...e, state: 'prepared_taken', reason: 'the branch\'s log in git names it' };
      const still = head !== null && head === r.prepared.into_head; // only then can the branch be fast-forwarded to the prepared commit
      return { ...e, attention: 'waiting', branch_moved: head === null ? null : !still, take_command: still ? e.ff_command : `git merge ${e.prepared_sha}` };
    }
    if (e.state === 'merged') {
      if (e.rechecked !== false || said.has(r.id)) return e;
      said.add(r.id);
      return later(r).some((x) => checksRan(x) && (own(x).length > 0 || x.passed === true)) ? e : { ...e, attention: 'failed', task_ids: own(r).map((m) => m.task_id) };
    }
    const open = ['conflict', 'failed', 'abandoned'].includes(e.state) || (e.state === 'merging' && e.stale === true);
    return open && !settled(r, leftOut(r), tried) ? { ...e, attention: 'failed' } : e;
  });
}

module.exports = { mark };
