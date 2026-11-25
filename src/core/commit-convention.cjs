'use strict';
// commit-convention.cjs — what can be read mechanically about the commits a task added, as a FACT on the hand-back's results
// (`results.commit_convention`), never a check: nothing here fails an evaluation, opens a task or refuses a merge.
// Two rules, both readable without knowing the repository's own convention: a subject longer than 72 characters, and a message with
// no body (nothing but the subject, so no line saying why). A repository's scopes, its wording and "one change per commit" are not
// mechanical and are not judged here; the worker is pointed at the repository's own instruction file for those (run/handback.cjs).
// Treatment: a merge commit (two parents or more) is counted and not judged, since belay or the orchestrator made it, not the worker;
// the commit belay made for a Codex worker (the task's handoff.commit, committed_by belay) is judged for its subject only, since belay
// writes a subject and nothing else.

const SUBJECT_MAX = 72;
const SHOWN = 5; // commits named on the fact; the rest are counted
const RULES = `subject over ${SUBJECT_MAX} characters; no body`;

// Every commit belay recorded as its own for this task (each hand-back's handoff.commit, in the row history) and for the task whose tree it inherited
// (a fix works on its judged task's tree and base, so that task's belay commit is in its range).
function belayHeads(store, task) {
  const rows = require('./rows.cjs');
  const heads = new Set();
  // Every task that shares this tree: the root it inherited, and every fix, follow-up or amend that inherited the same root or runs in the same folder
  // (a second fix's range holds the first fix's belay commit too).
  const wt = task.worktree || {}, root = wt.inherited_from != null ? wt.inherited_from : task.id;
  const ids = new Set([task.id, root]);
  try {
    for (const t of rows.currentAll(store, 'task')) {
      const w = t.worktree; if (!w) continue;
      if (w.inherited_from === root || (wt.path && w.path === wt.path)) ids.add(t.id);
    }
  } catch { /* the tasks could not be listed: this task and its root only */ }
  for (const id of ids) {
    try {
      for (const r of rows.history(store, 'task', id)) { const h = r.handoff; if (h && h.committed_by === 'belay' && h.commit && h.commit.made && h.commit.head) heads.add(h.commit.head); }
    } catch { /* unreadable history: those commits are judged as any other */ }
  }
  return [...heads];
}

// records: [{ sha, parents, message }]; belayHeads: the shas belay committed for a Codex worker.
function evaluate(records, belayHeads = []) {
  const belay = new Set(Array.isArray(belayHeads) ? belayHeads : belayHeads ? [belayHeads] : []);
  const breaking = []; let merges = 0, judged = 0, belayMade = 0;
  for (const r of records) {
    if (r.parents > 1) { merges += 1; continue; }
    judged += 1;
    const lines = String(r.message).split(/\r?\n/);
    const subject = lines[0].trim();
    const byBelay = belay.has(r.sha);
    if (byBelay) belayMade += 1;
    const breaks = [];
    if (subject.length > SUBJECT_MAX) breaks.push('subject_over_72');
    if (!byBelay && !lines.slice(1).some((l) => l.trim())) breaks.push('no_body');
    if (breaks.length) breaking.push({ sha: r.sha, subject: subject.slice(0, 80), breaks });
  }
  return {
    judged, count: breaking.length, rules: RULES,
    ...(merges ? { merges_not_judged: merges } : {}), ...(belayMade ? { belay_commit_subject_only: belayMade } : {}),
    ...(breaking.length ? { commits: breaking.slice(0, SHOWN), ...(breaking.length > SHOWN ? { more: breaking.length - SHOWN } : {}) } : {}),
  };
}

module.exports = { evaluate, belayHeads, SUBJECT_MAX, RULES };
