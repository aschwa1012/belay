'use strict';
// run-close-rows.cjs — run.end's two passes over its own workers' rows (ADR 0029 decision 1, amendments 1 and 2), moved out of
// methods-run.cjs to keep that file under its line budget: the life-claiming rows whose pid is dead are closed `dead` (releasing
// their leases, ADR 0026 amendment 1), and terminal rows with no head get one. Both read the worktree's HEAD, bounded.

const fs = require('node:fs');
const rows = require('./rows.cjs');
const { pidAlive } = require('./lock.cjs');
const { runCommand } = require('./evaluate.cjs');
const { appendDead } = require('./lease-holder-dead.cjs');

// ADR 0029 decision 1: HEAD of a worker's worktree, bounded, argv with no shell. Never throws.
const HEAD_BOUND_MS = 5000;
async function headOf(worktree) {
  if (!worktree) return { sha: null, error: 'the worker row names no worktree' };
  if (!fs.existsSync(String(worktree))) return { sha: null, error: `worktree ${worktree} does not exist` };
  const r = await runCommand(['git', 'rev-parse', 'HEAD'], String(worktree), HEAD_BOUND_MS, { register: 'check' });
  if (!r.executable) return { sha: null, error: `git could not be run: ${r.spawn_error}` };
  if (r.timed_out) return { sha: null, error: `git rev-parse HEAD timed out after ${HEAD_BOUND_MS} ms` };
  const sha = String(r.stdout || '').trim();
  if (r.exit_code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
    return { sha: null, error: `git rev-parse HEAD in ${worktree} exited ${r.exit_code}: ${String(r.stderr || '').trim().slice(0, 200)}` };
  }
  return { sha, error: null };
}

// ADR 0029 decision 1 and amendment 1 item 1: the ending epoch's own workers, closed by the rule run.attach
// applies to the previous one. A claim is dead only by a pid check (invariant 4), except a Codex `idle`
// row: its process exits between turns by design (api.md §2), so its pid proves nothing and the row is
// closed with the run whatever the pid says. The rows are re-read after the git calls and nothing is written
// over one that moved on, or (for a pid-checked row) whose pid came back, in the meantime: a pid that answers
// again is the row's process only by the same identity check, with one snapshot taken then.
const CODEX_IDLE_BY = 'run.end: a Codex worker between turns has no process by design; its run ended';
const isCodexIdle = (w) => w.substrate === 'codex' && w.state === 'idle';
// A pid that answers is the worker only if it is the process the row recorded (pid_created, checked against one snapshot taken for the
// rows that need it): a pid another process now holds is not a life, and the row closes. A row with no recorded time, or a snapshot that
// cannot be read, keeps the pid check as it was (live-as.cjs).
// `treeKill` ({ signalled_at, pids }, from methods-run-life): the orchestrator tree kill the run process made. A row whose pid it
// signalled was ended by that kill, which took the adapter with it before any exit was written: it says so, and its exit time is the signal's.
async function closeEpochWorkers(E, runId, by, lifeClaiming, treeKill = null) {
  const marked = [];
  const t = Date.now();
  const mine = rows.currentAll(E.store, 'worker').filter((w) => w.run_id === runId && lifeClaiming.has(w.state) && !isCodexIdle(w));
  const LA = require('./live-as.cjs');
  const ready = await LA.prepare(mine.flatMap(LA.pairsWithImage));
  const closing = []; // rows whose process was gone at the check above, each with its worktree's head
  for (const w of rows.currentAll(E.store, 'worker')) {
    if (w.run_id !== runId || !lifeClaiming.has(w.state)) continue;
    const codexIdle = isCodexIdle(w);
    if (!codexIdle && ready.runsAs(w.pid, w.pid_created, w.pid_image || null)) continue;
    closing.push({ w, codexIdle, head: await headOf(require('./work-tree.cjs').workTreeOf(E.store, w)) }); // the tree the worker's work is in (ADR 0089 piece 1: a home folder is no tree)
  }
  // A pid that answers after the git calls though it did not run as the row's process before them: Windows hands a freed pid out
  // within seconds, and the snapshot above was not taken for a pid that was dead then. One snapshot, taken now, judges them all. A pid
  // that only began to answer while that snapshot was taken was not asked about: the row's process had gone before, so it is another.
  const asked = new Set(closing.filter((c) => !c.codexIdle && pidAlive(c.w.pid)).map((c) => c.w.pid));
  const again = await LA.prepare(closing.filter((c) => asked.has(c.w.pid)).flatMap((c) => LA.pairsWithImage(c.w)));
  for (const { w, codexIdle, head } of closing) {
    const cur = rows.current(E.store, 'worker', w.id);
    if (!cur || cur.seq !== w.seq) continue;
    const held = !codexIdle && pidAlive(cur.pid); // the pid answers, and is not the row's process unless the snapshot says so
    if (held && asked.has(cur.pid) && again.runsAs(cur.pid, cur.pid_created, cur.pid_image || null)) continue;
    // The head the row carries: git's answer, else the head the row already had (never overwritten with null).
    const headSha = head.sha == null ? (cur.head_sha == null ? null : cur.head_sha) : head.sha;
    const killedByTree = !codexIdle && treeKill && cur.pid_created != null && treeKill.pids.get(cur.pid) === cur.pid_created; // pid and creation time, as every kill (ADR 0039); a row with no creation time keeps the plain wording
    const reusedImage = held && cur.pid_created == null && !!cur.pid_image; // alive, yet not the row's process: judged by its image
    const values = {
      ...cur, state: 'dead', exited_at: cur.exited_at == null ? (killedByTree ? treeKill.signalled_at : t) : cur.exited_at,
      death_established_by: codexIdle ? CODEX_IDLE_BY
        : killedByTree ? `run.end: pid ${cur.pid} was in the orchestrator's process tree that belay killed at ${treeKill.signalled_at} (named by the snapshot taken before the signal); the adapter died with it, so no adapter wrote its exit`
          : reusedImage ? `run.end: pid ${cur.pid} is held by another image than the ${cur.pid_image} the row recorded, so the worker's process had exited and the pid was reused; no adapter wrote its exit`
            : held ? `run.end: pid ${cur.pid} is held by another process than the one the row recorded${cur.pid_created != null ? ` (created at ${cur.pid_created})` : ''}, so the worker's process had exited and the pid was reused; no adapter wrote its exit`
              : cur.state === 'stopping' ? `run.end: a stop was in flight (the row was stopping) and pid ${cur.pid} was not alive when the run ended; no adapter wrote the exit that would say how it ended`
                : `run.end: pid ${cur.pid} not alive when the run ended; no adapter wrote its exit`,
      head_sha: headSha, head_error: headSha != null ? null : (cur.head_error == null ? null : cur.head_error), paused_at: null, paused_by: null,
    };
    require('./cost-estimate.cjs').apply(E.dataDir, values); // no adapter wrote this life's end: its unreported last turn comes from the stream
    const { released } = appendDead(E, values, by, t);
    // The adapter that would have unregistered this pid never saw it exit (it died with the run), so its spawn register record is
    // retired here, at the last moment it was seen alive; left, it would cover whatever started after the worker as its descendants.
    const registerRetired = Number.isInteger(cur.pid) && require('./spawn-register.cjs').retire(cur.pid, t, cur.last_event_at, { checked: true, expect: { workerId: cur.id, dataDir: E.dataDir, created: cur.pid_created } });
    marked.push({ worker_id: w.id, from_state: w.state, head_sha: headSha, ...(head.error ? { head_error: head.error } : {}), ...(released.length ? { leases_released: released } : {}), ...(registerRetired ? { register_retired: true } : {}) });
  }
  return marked;
}

// ADR 0029 amendment 2: a terminal (stopped or dead) row of the run that has a worktree and no head gets one
// appended row restating it with the worktree's head. Nothing but head_sha changes. Same seq re-read guard as
// closeEpochWorkers; git failing appends nothing and the entry names why. Rows closeEpochWorkers just wrote
// already carry a head (or a git error it reported) and are skipped, so nothing is double-written.
async function fillMissingHeads(E, runId, by, skip) {
  const filled = [];
  const t = Date.now();
  for (const w of rows.currentAll(E.store, 'worker')) {
    if (w.run_id !== runId || (w.state !== 'stopped' && w.state !== 'dead')) continue;
    if (w.head_sha != null || !w.worktree || skip.has(w.id)) continue;
    const head = await headOf(require('./work-tree.cjs').workTreeOf(E.store, w));
    if (head.sha == null) { filled.push({ worker_id: w.id, state: w.state, head_sha: null, head_error: head.error }); continue; }
    const cur = rows.current(E.store, 'worker', w.id);
    if (!cur || cur.seq !== w.seq) continue;
    rows.append(E.store, 'worker', { ...cur, head_sha: head.sha, head_error: null }, by, t);
    filled.push({ worker_id: w.id, state: w.state, head_sha: head.sha });
  }
  return filled;
}

// A merge request waits for the user's approval only while its run is open: once the run has ended, an approval could not be used
// (integrate needs a live run), so each still-pending one is closed `expired` with a reason that says the run ended. It is neither
// approved nor denied. Rows of other kinds and of other runs are left alone.
function expirePendingMerges(E, runId, by) {
  const expired = [];
  const t = Date.now();
  for (const r of rows.currentAll(E.store, 'permission')) {
    if (r.kind !== 'merge' || r.run_id !== runId || r.state !== 'pending') continue;
    rows.append(E.store, 'permission', { ...r, state: 'expired', verdict_by: 'run.end', reason: 'the run ended before this merge was approved; the work stays on the run\'s integration branch', decided_at: t }, by, t);
    expired.push(r.id);
  }
  return expired;
}

module.exports = { closeEpochWorkers, fillMissingHeads, headOf, expirePendingMerges };
