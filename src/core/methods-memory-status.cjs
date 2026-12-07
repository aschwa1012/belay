'use strict';
// methods-memory-status.cjs — memory.setStatus (ADR 0040 §2). A worker cannot verify a claim, its own or a
// peer's, so the engine admits only the orchestrator and the operator; this module holds the evidence rule.
// A status other than unverified needs a receipt that follows the grammar in memory-rows.cjs and, where it
// names a row, names one that exists. Setting unverified clears the receipt (the claim is back to unproven,
// so it keeps no evidence); who reset it and when are still recorded.
//
// A status change is carried to the copies an older run made of the row (provenance copy-of:<id>); no copy is made here any more.

const fs = require('node:fs');
const { err } = require('./errors.cjs');
const rows = require('./rows.cjs');
const { parseReceipt, STATUSES } = require('./memory-rows.cjs');
const HG = require('./held-guard.cjs');

const COPY_PREFIX = 'copy-of:';
const GIT_BOUND_MS = 10000;
const WORKTREES_MAX = 5;
const TEST_CLAIM = 'a test: receipt is the verifier\'s own statement that a test ran and passed; belay did not run it';
const noReceipt = (receipt, reason) => err('E_RECEIPT', `memory.setStatus: receipt ${JSON.stringify(receipt)} refused: ${reason}`, { receipt, reason });

// Existence checks for the receipt kinds that name a row. commit: is checked against git below; test: is the
// verifier's claim, and the answer says so.
function checkRef(E, parsed, receipt, id, status) {
  if (parsed.kind === 'checkpoint') {
    if (!rows.current(E.store, 'checkpoint', parsed.ref)) throw noReceipt(receipt, `no checkpoint ${parsed.ref}`);
  } else if (parsed.kind === 'task') {
    const task = rows.current(E.store, 'task', parsed.ref);
    if (!task) throw noReceipt(receipt, `no task ${parsed.ref}`);
    if (status === 'verified' && task.state !== 'done') throw noReceipt(receipt, `task ${parsed.ref} is ${task.state}, and a task receipt for verified needs it done`);
  } else if (parsed.kind === 'memory') {
    // A row cannot vouch for itself: that would be a receipt that proves nothing.
    if (parsed.ref === id) throw noReceipt(receipt, 'a row cannot be its own receipt');
    if (!E.store.p('SELECT 1 FROM memory_entries WHERE id = ?').get(parsed.ref)) throw noReceipt(receipt, `no memory row ${parsed.ref}`);
  }
}

// The worktrees a commit receipt can be checked in: the row's own worker's, then the other workers' of the row's run.
// Read from the worker rows, never from the caller.
function worktreesOf(E, row) {
  const out = [];
  const add = (w) => { if (w && typeof w === 'string' && !out.includes(w)) out.push(w); };
  try {
    if (row.worker_id) { const w = rows.current(E.store, 'worker', row.worker_id); if (w && w.run_id === row.run_id) add(require('./work-tree.cjs').workTreeOf(E.store, w)); }
    if (row.run_id) for (const r of E.store.p('SELECT DISTINCT worktree FROM worker WHERE run_id = ? AND worktree IS NOT NULL ORDER BY seq DESC LIMIT 20').all(row.run_id)) if (!require('./home-folder.cjs').isAnyHome(r.worktree)) add(r.worktree); // a home folder is no tree
  } catch { /* a store copy without the worker table knows no worktree */ }
  return out.slice(0, WORKTREES_MAX);
}

// ADR 0040 §2, commit receipts: a commit the row's run can see in git, when the run has a worktree that git answers
// in. git rev-parse --verify exits 1 for a name that is no commit there (refused), and otherwise (no repository, no
// git, a timeout) the worktree is passed over; when none answered, the answer says the commit was not checked.
async function checkCommit(E, row, sha, receipt) {
  const trees = worktreesOf(E, row);
  const misses = [];
  const { runCommand } = require('./evaluate.cjs');
  for (const wt of trees) {
    if (!fs.existsSync(wt)) continue;
    const r = await runCommand(['git', 'rev-parse', '--verify', '--quiet', `${sha}^{commit}`], wt, GIT_BOUND_MS);
    if (r.exit_code === 0) return { kind: 'commit', checked: true, found: true, worktree: wt, commit: String(r.stdout || '').trim() };
    if (r.exit_code === 1) misses.push(wt);
  }
  if (misses.length) throw noReceipt(receipt, `no commit ${sha} in ${misses.join(', ')}`);
  return { kind: 'commit', checked: false, reason: trees.length ? 'git did not answer in any worktree of the row\'s run' : 'no worktree is known for the row\'s run; the receipt was checked by syntax only' };
}

// The receipt for a status change carried to a copy: a memory_event of kind project_write, ok or failed with its code. A store that has no
// ledger table cannot take one, and that does not undo the change.
async function recordCopy(E, caller, row, ev) {
  try {
    await require('./methods-ledger.cjs').recordEvent(E, caller, {
      kind: 'project_write', run_id: row.run_id, worker_id: row.worker_id || undefined, task_id: row.task_id || undefined, key: `${COPY_PREFIX}${row.id}`, ...ev,
    });
  } catch { /* the copy's own result below still names what happened */ }
}

async function setStatus(E, caller, args) {
  const { id, status, receipt } = args;
  if (typeof id !== 'string' || !id) throw err('E_ARGS', 'memory.setStatus needs an id', { field: 'id' });
  if (!STATUSES.includes(status)) throw err('E_ARGS', `memory.setStatus status must be one of ${STATUSES.join(', ')}`, { field: 'status', value: status });
  const target = E.store.p('SELECT type FROM memory_entries WHERE id = ?').get(id);
  if (!target) throw err('E_NOT_FOUND', `no memory row ${id}`, { id });
  if (caller.role === 'orchestrator') {
    // A status change, and its carry to older copies, is a write: the orchestrator's reaches only its own run, project and summary (memory-reach.cjs).
    const ns = E.store.p('SELECT namespace FROM memory_entries WHERE id = ?').get(id).namespace;
    require('./memory-reach.cjs').checkOrchestratorWrite(E, caller, ns, ns.startsWith('summary/') ? 'summary' : undefined);
  }
  // ADR 0047 amendment (2026-10-22), decision 5: in a notes run a note is disputed by a report, never by a status. Only the operator's own command sets
  // a note's status; the orchestrator's `refuted` becomes a report (below, once its receipt has passed), and its `unverified` is refused because a
  // reset could bring back a note an earlier verdict refuted.
  const noteRoute = target.type === 'note' && !HG.explicitOperator(caller) && !!require('./methods-memory-notes.cjs').notesLevers(E, caller);
  if (noteRoute && status === 'unverified') throw err('E_ROLE', `memory.setStatus: ${id} is a note, and in a notes run it is never reset to unverified; dispute it with memory_report`, { id, role: caller.role });
  if (noteRoute && status === 'refuted' && !(caller.role === 'orchestrator' && caller.channel !== 'harness')) throw err('E_ROLE', `memory.setStatus: ${id} is a note, and only the orchestrator (as a report) or the operator refutes one`, { id, role: caller.role });
  let kept = null, check = null;
  if (status !== 'unverified') {
    // Before any write: a refused receipt changes nothing.
    if (typeof receipt === 'string' && receipt.startsWith('review:')) throw noReceipt(receipt, 'a review: receipt is written only by belay, when it applies a reviewer\'s verdict whose citations it has checked (memory.noteVerdicts)');
    // A note is verified only by a review: belay applies a reviewer's verdict after checking its citations (memory.noteVerdicts,
    // which writes the review: receipt itself). A test: or commit: receipt the caller supplies proves nothing about a note, and the
    // index would show it as verified fact. Refuting or resetting a note stays open to the orchestrator and the operator.
    if (target.type === 'note' && status === 'verified') {
      throw err('E_RECEIPT', `memory.setStatus: ${id} is a note, and a note becomes verified only through a review (memory.noteVerdicts); a receipt supplied by the caller cannot make it so`, { id, reason: 'note_needs_review' });
    }
    const parsed = parseReceipt(receipt);
    if (parsed.error) throw noReceipt(receipt, parsed.error);
    checkRef(E, parsed, receipt, id, status);
    if (parsed.kind === 'commit') check = await checkCommit(E, E.store.p('SELECT id, worker_id, run_id FROM memory_entries WHERE id = ?').get(id), parsed.ref, receipt);
    else if (parsed.kind === 'test') check = { kind: 'test', checked: false, claim: TEST_CLAIM };
    kept = receipt;
  }
  // checkCommit awaited git: run.end may have committed meanwhile (audit D42). Checked in the tick of the first write. Once the status
  // has landed, its project copies follow it to the end (a copy must never keep a status its source lost), so they are not re-checked.
  E.assertRunOpen(caller, 'memory.setStatus');
  if (noteRoute && status === 'refuted') return require('./methods-memory-note-report.cjs').reportByStatus(E, caller, id, kept);
  const at = Date.now();
  const out = E.store.setStatus(id, { status, receipt: kept, by: E.writtenBy(caller), at });
  E.noteWrite();
  if (check) out.receipt_check = check;
  const row = E.store.p('SELECT * FROM memory_entries WHERE id = ?').get(id);
  const followed = await followCopies(E, caller, row, { status, receipt: kept, at });
  if (followed.length) out.copies = followed;
  return out;
}

// A copy outlives its run, so it must never keep a status its source has lost: a row refuted (or set back to
// unverified) after it was verified would otherwise stay verified in the project namespace, and the index
// would go on serving it. Every row that names this one as its source (copy-of:<id>, written by an older run) takes the same status and receipt, and each change is a project_write event.
async function followCopies(E, caller, row, change) {
  const copies = E.store.p('SELECT id, namespace, status FROM memory_entries WHERE provenance = ? AND id <> ?').all(`${COPY_PREFIX}${row.id}`, row.id);
  const out = [];
  for (const c of copies) {
    try {
      const s = E.store.setStatus(c.id, { status: change.status, receipt: change.receipt, by: E.writtenBy(caller), at: change.at });
      E.noteWrite();
      await recordCopy(E, caller, row, { ok: true, row_ids: [c.id], newest_row_id: c.id, message: `set copy ${c.id} in ${c.namespace} to ${change.status}, as its source ${row.id}` });
      out.push({ ok: true, id: c.id, namespace: c.namespace, status: s.status, source_id: row.id });
    } catch (e) {
      const code = e && typeof e.code === 'string' && e.code.startsWith('E_') ? e.code : 'E_INTERNAL';
      const message = String((e && e.message) || e).slice(0, 300);
      await recordCopy(E, caller, row, { ok: false, code, row_ids: [c.id], message });
      out.push({ ok: false, id: c.id, namespace: c.namespace, code, message, source_id: row.id });
    }
  }
  return out;
}

module.exports = { setStatus };
