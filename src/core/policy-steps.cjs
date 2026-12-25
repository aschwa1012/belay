'use strict';
// policy-steps.cjs -- the policy step store (ADR 0072 decisions 2 and 3, storage only). One row per (run, trigger, step): the claim
// is the INSERT, and the table's UNIQUE key is what serializes the run's executor and the orchestrator, so a second claim of one
// trigger cannot write a second row whoever makes it and however the two interleave. The executor that acts on a claim lives in
// src/run; this module only records.
//   policy.claim   { task_id?, step, trigger: { table, id, seq (required for task, lease, integration) }, policy_rev?, worker_id?, turn? } -> { row, existing }
//   policy.finish  { seq, outcome, row_ref? | error?, worker_id? }                                              -> { row }
//   policy.list    { run_id?, since_seq?, limit? | seqs? }                                          -> { rows, last_seq }
// claim and finish are the harness channel's (the run manager's executor), never a tool call; list is a read. The run is the
// caller's own, never an argument (invariant 3). A claim opens at outcome `started`; finish moves it once, to one of OUTCOMES, and
// names what the step wrote (`row_ref`) or why it did not (`error`): no step is a success without an effect (invariant 5).
// This is the one orchestration table that is updated: its UNIQUE key allows one row per trigger, so the row is the claim and
// finish is its single UPDATE (guarded by `outcome = 'started'`, so a second finish changes nothing and is refused).

const { err } = require('./errors.cjs');

const OUTCOMES = ['done', 'exception', 'superseded', 'skipped'];
const NEEDS_REF = new Set(['done', 'superseded']); // the row the step (or the orchestrator, when it acted first) wrote
const NEEDS_WHY = new Set(['exception', 'skipped']);
// The tables a trigger or a row_ref may name. A row of the first three is versioned (every write is a new seq of its id), so a trigger on
// one names the exact version it acted on; `worker` and `run` rows are named by id alone.
const TABLES = ['task', 'lease', 'integration', 'worker', 'run'];
const VERSIONED = new Set(['task', 'lease', 'integration']);
const STEP_RE = /^[a-z][a-z_]{0,31}$/;
const TEXT_MAX = 1000;
const LIST_DEFAULT = 500;
const LIST_MAX = 2000;

// Fault injection (tests only): awaited after a claim has been validated and before its INSERT, so a test can stall one claimant while
// another claims the same trigger. The INSERT's UNIQUE key, not any check made before it, is what the tests prove.
const hooks = { beforeInsert: null };
const setHooksForTest = (h) => { hooks.beforeInsert = h && h.beforeInsert ? h.beforeInsert : null; };

const isStr = (v) => typeof v === 'string' && v.length > 0;
const isInt = (v) => Number.isInteger(v);

function harnessOnly(caller, method) {
  if (caller.channel !== 'harness') throw err('E_ROLE', `${method} is the run manager's: a policy step is claimed and finished by belay, never by a tool call`, { role: caller.role, channel: caller.channel || 'tool' });
}

function unknownFields(a, allowed, method) {
  for (const k of Object.keys(a)) if (!allowed.includes(k)) throw err('E_ARGS', `${method}: ${k} is not an argument`, { field: k });
}

// row_ref grammar: `table:id` or `table:id:seq` (ids hold no colon). Returns { table, id, seq|null }.
function parseRef(ref) {
  const p = typeof ref === 'string' ? ref.split(':') : [];
  const ok = (p.length === 2 || (p.length === 3 && /^[0-9]+$/.test(p[2]))) && TABLES.includes(p[0]) && p[1];
  if (!ok) throw err('E_ARGS', `row_ref must be table:id or table:id:seq with table one of ${TABLES.join(', ')}; got ${JSON.stringify(ref)}`, { field: 'row_ref' });
  return { table: p[0], id: p[1], seq: p.length === 3 ? Number(p[2]) : null };
}
// The row a step says it wrote must be in the store (invariant 5) and be this run's; checked inside finish's transaction. -> the row's
// run id (null when the row carries none), or undefined when there is no such row. A run row is its own run.
function refRun(E, r) {
  if (r.table === 'run') return E.store.p('SELECT id FROM run WHERE id = ? LIMIT 1').get(r.id) ? r.id : undefined;
  const row = r.seq === null ? E.store.p(`SELECT run_id FROM ${r.table} WHERE id = ? ORDER BY seq DESC LIMIT 1`).get(r.id) : E.store.p(`SELECT run_id FROM ${r.table} WHERE id = ? AND seq = ?`).get(r.id, r.seq);
  return row ? row.run_id : undefined;
}

const byKey = (E, run_id, t, step) => E.store.p('SELECT * FROM policy_step WHERE run_id = ? AND trigger_table = ? AND trigger_id = ? AND trigger_seq = ? AND step = ?').get(run_id, t.table, t.id, t.seq, step);

// The row a step wrote under a claim, found by the stamp the core put on it (policy-stamp.cjs overrides): 'table:id', or null. A step that made a task
// or a review is named by the task, one that merged by the integration, else by the lease it took.
// -> { effect, partial }. `effect`: the row a step that was finished wrote (integrate: the integration; fix and re_review: the task, but only once the
// step's lease for it is stamped too, since the assignment is the step's last write). `partial`: a row a step wrote before it died, short of its
// last write, so the claim is an exception that still names it. A merge is read by policy-merge-effect.cjs, which can also answer `in_flight` and `ended`.
function effectOf(E, r) {
  const trig = JSON.stringify({ table: r.trigger_table, id: r.trigger_id, seq: r.trigger_seq });
  const find = (table) => {
    try { const row = E.store.p(`SELECT id FROM ${table} WHERE run_id = ? AND acted_by = 'policy' AND "trigger" = ? ORDER BY seq LIMIT 1`).get(r.run_id, trig); return row ? row.id : null; } catch { return null; } // an old store without the columns has none
  };
  if (r.step === 'integrate' || r.step === 'rerun_merge') { try { return require('./policy-merge-effect.cjs').mergeEffect(E, r, trig); } catch { return { effect: null, partial: null }; } }
  const t = find('task'); const l = find('lease');
  if (t && l) return { effect: `task:${t}`, partial: null };
  if (t) return { effect: null, partial: `task:${t}` };
  return { effect: l ? `lease:${l}` : null, partial: null };
}

// Whether a trigger names a version of a row that has a newer version. Only when the trigger's seq IS a row of that id: a step on one work of a multi-task review is keyed by
// the work's id and the REVIEW's seq (run/review-trigger.cjs), which is no version of the work, so a write to the work never ends it. Worker and run triggers have no versions.
function pastVersion(E, trig) {
  if (!VERSIONED.has(trig.table) || !(Number(trig.seq) > 0)) return false;
  if (!E.store.p(`SELECT 1 AS x FROM ${trig.table} WHERE id = ? AND seq = ?`).get(trig.id, trig.seq)) return false;
  return (E.store.p(`SELECT MAX(seq) AS s FROM ${trig.table} WHERE id = ?`).get(trig.id) || {}).s > trig.seq;
}

async function claim(E, caller, args) {
  harnessOnly(caller, 'policy.claim');
  const a = args || {};
  unknownFields(a, ['task_id', 'step', 'trigger', 'policy_rev', 'worker_id', 'turn', 'claimant_pid', 'claimant_created', 'share', 'caller'], 'policy.claim');
  if (typeof a.step !== 'string' || !STEP_RE.test(a.step)) throw err('E_ARGS', 'policy.claim needs a step name (lower-case letters and underscores)', { field: 'step' });
  const t = a.trigger;
  if (!t || typeof t !== 'object' || !isStr(t.table) || !isStr(t.id) || (t.seq !== undefined && !isInt(t.seq))) throw err('E_ARGS', 'policy.claim needs trigger: { table, id, seq? }, the store row that is the fact the step acts on', { field: 'trigger' });
  for (const k of ['task_id', 'worker_id', 'share']) if (a[k] !== undefined && a[k] !== null && !isStr(a[k])) throw err('E_ARGS', `policy.claim ${k} must be a non-empty string`, { field: k });
  if (a.claimant_pid !== undefined && a.claimant_pid !== null && (!isInt(a.claimant_pid) || a.claimant_pid <= 0)) throw err('E_ARGS', 'policy.claim claimant_pid must be a positive integer', { field: 'claimant_pid' });
  if (a.claimant_created !== undefined && a.claimant_created !== null && (typeof a.claimant_created !== 'string' || !a.claimant_created || a.claimant_created.length > 100)) throw err('E_ARGS', 'policy.claim claimant_created must be a short non-empty string', { field: 'claimant_created' });
  for (const k of ['policy_rev', 'turn']) if (a[k] !== undefined && a[k] !== null && !isInt(a[k])) throw err('E_ARGS', `policy.claim ${k} must be an integer`, { field: k });
  if (!TABLES.includes(t.table)) throw err('E_ARGS', `policy.claim trigger.table must be one of ${TABLES.join(', ')}`, { field: 'trigger' });
  if (VERSIONED.has(t.table) && t.seq === undefined) throw err('E_ARGS', `a trigger on a ${t.table} row needs its seq: the step acts on that version of the row, and a later version is a new trigger`, { field: 'trigger' });
  if (!VERSIONED.has(t.table) && t.seq !== undefined && t.seq !== 0) throw err('E_ARGS', `a trigger on a ${t.table} row has no version: seq is 0 or absent`, { field: 'trigger' });
  const trig = { table: t.table, id: t.id, seq: t.seq === undefined ? 0 : t.seq };
  const run_id = caller.run_id;
  if (!isStr(run_id)) throw err('E_ARGS', 'policy.claim needs a caller with a run_id', { field: 'run_id' });
  if (hooks.beforeInsert) await hooks.beforeInsert({ run_id, step: a.step, trigger: trig });
  return E.store.tx(() => {
    const info = E.store.p('INSERT OR IGNORE INTO policy_step(run_id, task_id, step, trigger_table, trigger_id, trigger_seq, policy_rev, outcome, worker_id, turn, at, claimant_pid, claimant_created, share) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(run_id, a.task_id || null, a.step, trig.table, trig.id, trig.seq, a.policy_rev === undefined ? null : a.policy_rev, 'started', a.worker_id || null, a.turn === undefined ? null : a.turn, Date.now(), a.claimant_pid || null, a.claimant_created || null, a.share || null);
    let existing = Number(info.changes) === 0;
    // A step the executor skipped because the run was paused (error E_PAUSED) or because it was not due at that moment (E_NOT_NOW: another merge in flight, the plan re-stated) took nothing, so its claim is reopened for the retake after the resume.
    const there = existing ? byKey(E, run_id, trig, a.step) : null;
    // A skipped claim whose trigger is a version of a row that has since been written again is final (pastVersion): nothing is due on that version again, readers let the claim go (the
    // `final` flag of policy.list), and a claim from a pass that read the old version is answered with the existing row and writes nothing.
    if (there && there.outcome === 'skipped' && /^E_(PAUSED|NOT_NOW)/.test(there.error || '') && !pastVersion(E, trig)) {
      E.store.p("UPDATE policy_step SET outcome = 'started', error = NULL, retake_of = ?, row_ref = NULL, finished_at = NULL, at = ?, claimant_pid = ?, claimant_created = ?, worker_id = ?, turn = ?, task_id = ?, policy_rev = ?, share = ? WHERE seq = ? AND outcome = 'skipped'").run(String(there.error).slice(0, 600), Date.now(), a.claimant_pid || null, a.claimant_created || null, a.worker_id || null, a.turn === undefined ? null : a.turn, a.task_id || null, a.policy_rev === undefined ? null : a.policy_rev, a.share || null, there.seq); // a skipped claim took nothing: the retake's worker, turn, task and plan revision are the step's, so the log joins the cost to the worker that ran
      existing = false;
    }
    const row = existing ? byKey(E, run_id, trig, a.step) : E.store.p('SELECT * FROM policy_step WHERE seq = ?').get(there && !existing ? there.seq : Number(info.lastInsertRowid));
    if (!row) throw err('E_INTERNAL', 'policy.claim wrote no row and found none for its trigger', { run_id, step: a.step, trigger: trig });
    if (!existing) E.noteWrite();
    return { row, existing };
  });
}

async function finish(E, caller, args) {
  harnessOnly(caller, 'policy.finish');
  const a = args || {};
  unknownFields(a, ['seq', 'outcome', 'row_ref', 'error', 'worker_id', 'caller'], 'policy.finish');
  if (a.worker_id !== undefined && a.worker_id !== null && !isStr(a.worker_id)) throw err('E_ARGS', 'policy.finish worker_id must be a non-empty string', { field: 'worker_id' }); // the worker that actually took the step, when it was not the one named at the claim (a dead builder replaced)
  if (!isInt(a.seq) || a.seq <= 0) throw err('E_ARGS', 'policy.finish needs the seq of the claim it finishes', { field: 'seq' });
  if (!OUTCOMES.includes(a.outcome)) throw err('E_ARGS', `policy.finish outcome must be one of ${OUTCOMES.join(', ')}`, { field: 'outcome' });
  if (NEEDS_REF.has(a.outcome) && !isStr(a.row_ref)) throw err('E_ARGS', `a step finished ${a.outcome} must name the row it wrote (row_ref)`, { field: 'row_ref' });
  if (NEEDS_WHY.has(a.outcome) && !isStr(a.error)) throw err('E_ARGS', `a step finished ${a.outcome} must say why (error)`, { field: 'error' });
  for (const k of ['row_ref', 'error']) if (a[k] !== undefined && a[k] !== null && (typeof a[k] !== 'string' || a[k].length > TEXT_MAX)) throw err('E_ARGS', `policy.finish ${k} must be a string of at most ${TEXT_MAX} characters`, { field: k });
  const ref = a.row_ref ? parseRef(a.row_ref) : null;
  if (!isStr(caller.run_id)) throw err('E_ARGS', 'policy.finish needs a caller with a run_id', { field: 'run_id' });
  return E.store.tx(() => {
    if (ref) {
      const owner = refRun(E, ref);
      if (owner === undefined) throw err('E_NOT_FOUND', `row_ref ${a.row_ref} names a row that is not in the store, so the step has no effect to record`, { row_ref: a.row_ref });
      if (owner !== null && owner !== caller.run_id) throw err('E_ARGS', `row_ref ${a.row_ref}: row belongs to another run`, { field: 'row_ref', row_run_id: owner });
    }
    const cur = E.store.p('SELECT * FROM policy_step WHERE seq = ?').get(a.seq);
    if (!cur || cur.run_id !== caller.run_id) throw err('E_NOT_FOUND', `no policy step ${a.seq} in this run`, { seq: a.seq });
    if (cur.outcome !== 'started') throw err('E_BUSY', `policy step ${a.seq} is already finished (${cur.outcome}); a step is finished once`, { seq: a.seq, outcome: cur.outcome, reason: 'already_finished' });
    const info = E.store.p("UPDATE policy_step SET outcome = ?, row_ref = ?, error = ?, finished_at = ?, worker_id = COALESCE(?, worker_id) WHERE seq = ? AND outcome = 'started'")
      .run(a.outcome, a.row_ref || null, a.error || null, Date.now(), a.worker_id || null, a.seq);
    if (Number(info.changes) !== 1) throw err('E_INTERNAL', `policy step ${a.seq} was not changed`, { seq: a.seq });
    E.noteWrite();
    return { row: E.store.p('SELECT * FROM policy_step WHERE seq = ?').get(a.seq) };
  });
}

// A read: the run's steps in claim order after `since_seq`. A store from before the table answers empty.
async function list(E, caller, args) {
  const a = args || {};
  unknownFields(a, ['run_id', 'since_seq', 'limit', 'seqs', 'caller'], 'policy.list');
  if (a.seqs !== undefined && (!Array.isArray(a.seqs) || a.seqs.length > LIST_MAX || !a.seqs.every((n) => isInt(n) && n > 0))) throw err('E_ARGS', `policy.list seqs must be a list of at most ${LIST_MAX} positive integers`, { field: 'seqs' });
  if (a.run_id !== undefined && !isStr(a.run_id)) throw err('E_ARGS', 'policy.list run_id must be a non-empty string', { field: 'run_id' });
  if (a.since_seq !== undefined && (!isInt(a.since_seq) || a.since_seq < 0)) throw err('E_ARGS', 'policy.list since_seq must be a non-negative integer', { field: 'since_seq' });
  if (a.limit !== undefined && (!isInt(a.limit) || a.limit < 1 || a.limit > LIST_MAX)) throw err('E_ARGS', `policy.list limit must be 1 to ${LIST_MAX}`, { field: 'limit' });
  const run_id = a.run_id || caller.run_id;
  let rows = [];
  try { // `seqs`: exactly those rows of the run (a reader that keeps the log re-reads the few rows that can still change by seq, not everything after the oldest of them)
    rows = a.seqs ? (a.seqs.length ? E.store.p(`SELECT * FROM policy_step WHERE run_id = ? AND seq IN (${a.seqs.map(() => '?').join(',')}) ORDER BY seq`).all(run_id, ...a.seqs) : [])
      : E.store.p('SELECT * FROM policy_step WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(run_id, a.since_seq || 0, a.limit || LIST_DEFAULT);
  }
  catch (e) { if (!/no such table/i.test(e.message)) throw e; }
  for (const r of rows) if (r.outcome === 'skipped' && /^E_(PAUSED|NOT_NOW)/.test(r.error || '')) r.final = pastVersion(E, { table: r.trigger_table, id: r.trigger_id, seq: r.trigger_seq }); // a reopenable skip that can never reopen: the reader holds it no more
  for (const r of rows) if (r.outcome === 'started') Object.assign(r, effectOf(E, r)); // what a claim left started wrote, if anything: the row stamped with its trigger
  return { rows, last_seq: rows.length ? rows[rows.length - 1].seq : (a.since_seq || 0) };
}

module.exports = { claim, finish, list, OUTCOMES, setHooksForTest };
