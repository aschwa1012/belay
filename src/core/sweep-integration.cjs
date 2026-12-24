'use strict';
// sweep-integration.cjs — the close's judgement of a run's integration trees and of whether a done task's work is merged (ADR 0065
// amendment 4). Read-only except `removeOne`, which removes through integration.remove (the one removal: no force, the branch never
// deleted, the head pinned, junctions unlinked first, one attempt). Nothing is killed, signalled or retried. Every fact is read at the
// call from rows, pid checks and git, never from a worker's word.

const fs = require('node:fs');
const rows = require('./rows.cjs');
const G = require('./git.cjs');
const W = require('./methods-worktree.cjs');
const TH = require('./tree-holder.cjs');
const { placeOf, judgedAt, stillListed } = require('./tree-aside.cjs');

const NAMED = 20;
const LANDED_BUDGET_MS = 10000; // what the landed checks of one clean-up pass may take in all; trees after that are kept, unchecked, and it is said once
const key = (p) => G.fwd(p).toLowerCase();

// The run's integration rows that record a tree not removed, grouped by path. `made` is the row whose call made the tree.
function groups(integrations, runId) {
  const out = new Map();
  for (const i of integrations) {
    if (i.run_id !== runId || !i.worktree) continue;
    if (!out.has(key(i.worktree))) out.set(key(i.worktree), { path: i.worktree, rows: [] });
    out.get(key(i.worktree)).rows.push(i);
  }
  for (const g of out.values()) {
    g.made = g.rows.find((r) => r.created_worktree) || null;
    const first = g.made || g.rows[0];
    g.id = first.id; g.branch = first.into_branch; g.repo = first.repo;
  }
  return [...out.values()];
}

// The key a merge into this branch holds. Taking it and letting it go at once writes nothing: it only shows whether a merge holds it.
async function mergeHeld(g) {
  const MUG = require('./merge-user-gate.cjs');
  const fold = await MUG.folder(g.repo);
  try { await W.exclusive(`integrate:${g.repo}:${fold(g.branch)}`, `an integration call for ${g.branch}`, async () => null); return false; } catch (e) { if (e.code === 'E_BUSY') return true; throw e; }
}

// Why this integration tree stays, or null when it is safe to remove.
async function keepReason(E, g, ctx) {
  if (!g.made && !fs.existsSync(g.path)) return { reason: 'already_gone', detail: 'the path is not on disk; a removed tree whose later rows were not marked' };
  if (!g.made) return { reason: 'not_made_by_belay', detail: `integration ${g.id} merged in a tree belay did not make` };
  const merging = ctx.allIntegrations.find((r) => r.state === 'merging' && !r.removed_at && r.into_branch === g.branch && G.samePath(r.repo || '', g.repo || ''));
  if (merging) return { reason: 'merging', detail: `integration ${merging.id} is merging into ${g.branch}; if that merge's process ended, belay worktree remove --integration ${g.made.id} removes this tree (refused while a merge holds the branch; add --take-over when a merging row's pid runs but is not proven to be the merge)` };
  if (await mergeHeld(g)) return { reason: 'merge_in_flight', detail: `a merge into ${g.branch} holds the branch lock` };
  const w = W.liveWorkerIn(E, g.path);
  if (w && !(ctx.closePending && w.state !== 'paused')) return { reason: w.state === 'paused' ? 'parked_worker' : 'live_worker', detail: `worker ${w.id} (${w.state})` };
  const idle = ctx.closePending ? null : ctx.workers.find((x) => x.state === 'idle' && x.run_id === ctx.runId && x.worktree && W.under(x.worktree, g.path));
  if (idle) return { reason: 'codex_resumable', detail: `worker ${idle.id} (idle) can be resumed in this tree` };
  const unproven = ctx.workers.find((x) => ctx.unproven.has(x.id) && TH.workerIn(ctx.views, x, g.path));
  if (unproven) return { reason: 'kill_unproven', detail: `worker ${unproven.id} was not proven ended by the close` };
  const p = await placeOf(g);
  if (p.reason) return { reason: p.reason, detail: p.reason === 'already_gone' ? 'the path is not on disk' : 'the path is on disk but git no longer lists it as a worktree; belay deletes nothing' };
  const dir = judgedAt(g, p.cut, ctx.dryRun), where = p.cut ? `; an earlier removal was cut and left the tree at ${p.cut}` : '';
  if (dir) {
    const dirty = await G.dirtyPaths(dir);
    if (dirty.length) return { reason: 'dirty', detail: `${dirty.length} uncommitted path(s)${where}`, paths: dirty.slice(0, NAMED) };
    const head = await W.symbolicHead(dir);
    if (head !== `refs/heads/${g.branch}` || !(await G.branchExists(g.repo, g.branch))) return { reason: 'head_off_branch', detail: `${head ? `HEAD is ${head}` : 'HEAD is detached'}${where}` };
  }
  const otherRow = ctx.allIntegrations.find((r) => r.run_id !== ctx.runId && !r.removed_at && r.worktree && G.samePath(r.worktree, g.path) && ctx.liveness(r.run_id).live);
  const otherTask = ctx.allTasks.find((t) => t.run_id !== ctx.runId && W.active(t) && G.samePath(W.active(t).path, g.path) && ctx.liveness(t.run_id).live);
  const other = otherRow || otherTask;
  if (other) return { reason: 'shared_with_live_run', detail: `${otherRow ? 'integration' : 'task'} ${other.id} of run ${other.run_id}` };
  return null;
}

// Later rows that merged into the same tree (created_worktree false) name a path that is gone now: marked removed, as the made row is.
function markRest(E, caller, g) {
  const rest = g.rows.filter((x) => x.id !== g.made.id && !x.removed_at);
  if (!rest.length) return;
  E.store.tx(() => { for (const x of rest) rows.append(E.store, 'integration', { ...rows.current(E.store, 'integration', x.id), removed_at: Date.now() }, E.writtenBy(caller), Date.now()); });
  E.noteWrite();
}

// Removes the tree through integration.remove. Returns { removed } | { kept } | { failed }, shaped as the task trees' entries.
async function removeOne(E, caller, g, base) {
  const t1 = Date.now();
  const head = fs.existsSync(g.path) ? await G.commitOf(g.path, 'HEAD') : null;
  let row;
  try { row = await require('./methods-integration.cjs').remove(E, caller, { id: g.made.id }); } catch (e) {
    if (e.code === 'E_PRECONDITION' && e.detail && Array.isArray(e.detail.dirty)) return { kept: { ...base, reason: 'dirty', detail: `${e.detail.dirty.length} uncommitted path(s)`, paths: e.detail.dirty.slice(0, NAMED) } };
    if (e.code === 'E_BUSY') return { kept: { ...base, reason: 'merge_in_flight', detail: e.message } };
    if (e.code === 'E_WORKER_LIVE') return { kept: { ...base, reason: 'live_worker', detail: e.message } };
    const why = ['pin_failed', 'walk_failed', 'in_use'].find((k) => e.detail && e.detail[k]);
    if (why) return { kept: { ...base, reason: why, detail: e.message } };
    const listed = await stillListed(g.repo, g.path);
    return { failed: { ...base, code: e.code || 'E_INTERNAL', error: e.message, git_still_lists: listed, leftover: false } };
  }
  const r = row.removal;
  markRest(E, caller, g);
  if (r.leftover) return { failed: { ...base, code: 'LEFTOVER', error: r.leftover_note, git_still_lists: false, leftover: true, row_recorded: true, remedy: 'delete the directory by hand' } };
  const after = await G.run(g.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${g.branch}`]);
  const branchAfter = after.ok ? after.stdout.trim() : null;
  const pathGone = !fs.existsSync(g.path);
  if (!pathGone || (head && branchAfter !== head)) return { failed: { ...base, code: 'E_PROOF', error: pathGone ? 'the branch head is not the tree\'s head' : 'the path is still on disk', git_still_lists: false, leftover: false, branch_head_after: branchAfter } };
  return { removed: { ...base, head, kept_by: r.kept_by || null, branch_head_after: branchAfter, path_gone: pathGone, junctions_unlinked: r.junctions_unlinked, links_unlinked: r.links_unlinked, ms: Date.now() - t1 } };
}

// Is a done task's work on a branch the run merged into? From rows: an integration row names the task in `merged`. From git: the
// tree's branch head is an ancestor of one of the run's integration branches, or is the task's own base (it added nothing).
async function workMerged(group, ctx, E = null) {
  const done = group.tasks.filter((t) => t.state === 'done');
  if (!done.length) return { merged: true };
  const rec = group.rec;
  const head = (await G.run(rec.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${rec.branch}^{commit}`]));
  if (!head.ok) return { merged: false, detail: `the branch ${rec.branch} does not resolve` };
  const sha = head.stdout.trim();
  // The rows answer only while the branch head is the commit the merge took: a merge takes the judged commit, and later commits on
  // the branch are recorded as left out and never land. Any other head is decided by ancestry below.
  const landedAt = (t) => ctx.allIntegrations.some((r) => (r.merged || []).some((m) => m && m.task_id === t.id && m.sha === sha));
  if (done.every(landedAt)) return { merged: true };
  if (rec.base_sha && sha === rec.base_sha) return { merged: true };
  const into = [...new Set(ctx.allIntegrations.filter((r) => r.run_id === ctx.runId && r.into_branch).map((r) => r.into_branch))];
  if (!into.includes(`belay/integrate/${ctx.runId}`)) into.push(`belay/integrate/${ctx.runId}`);
  let checkError = null;
  const existing = [];
  for (const b of into) {
    if (!(await G.branchExists(rec.repo, b))) continue;
    existing.push(b);
    const r = await G.run(rec.repo, ['merge-base', '--is-ancestor', sha, `refs/heads/${b}`]);
    if (r.ok) return { merged: true };
    if (r.exit_code !== 1 && !checkError) checkError = `git merge-base against ${b} failed (exit ${r.exit_code}): ${String(r.stderr || '').trim().slice(0, 200)}`;
  }
  // Work that landed another way (a squash pull request) is on a ref the user names, when they name one (landed.cjs).
  let landedNote = null;
  const st = ctx.landedState;
  if (ctx.landedOn && st && !st.skip) {
    if (st.ms > LANDED_BUDGET_MS) { st.skip = true; st.note = `landed_on ${ctx.landedOn}: the checks took more than ${LANDED_BUDGET_MS / 1000} s, so the remaining trees were not checked against it and are kept`; }
    else {
      const t0 = Date.now();
      const l = await require('./landed.cjs').landed(rec.repo, ctx.landedOn, sha);
      st.ms += Date.now() - t0;
      if (l.landed) return { merged: true, landed_on: ctx.landedOn, how: l.how };
      if (l.error) { st.skip = true; st.note = `${l.error}; nothing was treated as landed`; } else landedNote = `not landed on ${ctx.landedOn}`;
    }
  }
  if (checkError) return { merged: false, detail: `done task ${done.map((t) => t.id).join(', ')} could not be checked: ${checkError}` };
  const own = `belay/integrate/${ctx.runId}`;
  const u = await unmergedDetail(E, rec, done, sha, existing.includes(own) ? own : existing[0] || null, ctx);
  return { merged: false, detail: landedNote ? `${u.detail}; ${landedNote}` : u.detail };
}

// Which done tasks of the tree no integration row names (as merged, or inside another task's merge, at any head), and how many commits of the branch are not on `target`
// (the run's own integration branch when it exists, else the first branch the run merged into). A task a row names was merged at the head it was judged at, so commits
// beyond it are named as commits, not as tasks. For each unmerged task the core's own held-work rule (sharer-held.cjs, the one task.get's review state feeds) says whether its work is
// held or why not, in a few words, and no merge command is named: whether the operator's merge should run the run's own merge checks is not settled here.
async function unmergedDetail(E, rec, done, sha, target, ctx) {
  const named = (t) => ctx.allIntegrations.some((r) => (r.merged || []).some((m) => m && (m.task_id === t.id || (Array.isArray(m.covers) && m.covers.includes(t.id)))));
  const unmerged = done.filter((t) => !named(t)), landed = done.filter(named);
  const whys = new Map();
  if (E && unmerged.length) {
    const SH = require('./sharer-held.cjs'), TD = require('./task-derived.cjs');
    try {
      const tdc = TD.context(E);
      for (const t of unmerged) {
        const row = tdc.all.find((x) => x.id === t.id) || t;
        const why = SH.whyNot(E, row, tdc); // null: held (the core's rule)
        const rv = why ? null : TD.of(row, tdc).review;
        const cancelled = tdc.all.filter((x) => x.state === 'cancelled' && x.acceptance && x.acceptance.verdict === true && (x.depends_on || []).includes(t.id)).map((x) => x.id);
        whys.set(t.id, why || (rv && rv.state === 'holds' ? `its review ${rv.review_id} holds` : cancelled.length ? `its review ${cancelled.join(', ')} was cancelled` : 'no review is planned or made'));
      }
    } catch { whys.clear(); }
  }
  const ids = (l) => l.map((t) => `${t.id}${whys.get(t.id) ? ` (${whys.get(t.id)})` : ''}`).join(', ');
  const own = target === `belay/integrate/${ctx.runId}`;
  let left = null;
  if (target) {
    const c = await G.run(rec.repo, ['rev-list', '--reverse', '--abbrev-commit', `refs/heads/${target}..${sha}`]);
    const list = c.ok ? c.stdout.split('\n').map((x) => x.trim()).filter(Boolean) : [];
    if (list.length) left = { n: list.length, first: list[0] };
  }
  const who = unmerged.length ? `done task ${ids(unmerged)} ${unmerged.length === 1 ? 'is' : 'are'} not merged${landed.length ? ` (${ids(landed)} ${landed.length === 1 ? 'is' : 'are'})` : ''}` : `done task ${ids(done)} merged at an earlier head`;
  const tail = left ? `; ${left.n} commit${left.n === 1 ? '' : 's'} not on ${own ? "the run's integration branch " : ''}${target}: ${left.first}` : `: the branch ${rec.branch} holds commits that are not on the run's integration branch`;
  return { detail: `${who}${tail}` };
}

module.exports = { groups, keepReason, removeOne, workMerged };
