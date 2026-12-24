'use strict';
// rows.cjs — append-only row mechanics for the five orchestration tables (api.md §1, §2).
// Rows supersede, never mutate: every write is an INSERT and the current row of an id is its highest
// `seq`. Nothing here issues an UPDATE or a DELETE against these tables.

const crypto = require('node:crypto');

const COLUMNS = {
  run: ['id', 'epoch', 'orchestrator_pid', 'adapter_pid', 'started_at', 'ended_at', 'exit_reason',
    'orch_model', 'orch_input_tokens', 'orch_output_tokens', 'orch_cache_read_tokens', 'orch_cache_creation_tokens',
    'orch_cost_usd', 'orch_turns', 'orch_effort_requested', 'max_fix_rounds', 'max_follow_ups', 'max_conflict_rounds', 'fix_hard_cap', 'fix_hard_cap_source', 'adapter_pid_created', 'max_parallel_evaluations', 'max_parallel_builds', 'silent_after_ms', 'allow_commit_attribution', 'budget_usd', 'policy_default', 'orch_model_fallback'],
  worker: ['id', 'run_id', 'substrate', 'pid', 'session_id', 'adapter_pid', 'argv_hash', 'state',
    'worktree', 'task_id', 'started_at', 'exited_at', 'exit_code', 'exit_signal', 'turns',
    'input_tokens', 'output_tokens', 'cost_usd', 'last_event_at', 'mid_turn', 'death_established_by',
    'permission_mode_requested', 'permission_mode_effective', 'claude_code_version',
    'paused_at', 'paused_by', 'park_turns', 'silent_since', 'silent_kind',
    'model', 'cache_read_tokens', 'cache_creation_tokens', 'tool_calls', 'base_sha', 'head_sha',
    'effort_requested', 'head_error', 'base_error', 'pid_created', 'pid_created_error', 'pid_image', 'memory_queries', 'native_memory', 'native_memory_auth', 'tools', 'max_budget_usd', 'model_requested', 'leases_released', 'cost_estimate', 'cost_source', 'cost_base', 'cost_saved', 'stopped_by', 'agent_type', 'model_fallback', 'turn_error', 'bg_running', 'surface', 'api_key_source'],
  task: ['id', 'run_id', 'spec', 'acceptance', 'files_owned', 'state', 'results', 'depends_on', 'handoff', 'repairs', 'worktree', 'answers', 'base', 'amended', 'follows_up', 'budget_usd', 'policy', 'policy_rev', 'acted_by', 'trigger', 'memory_queries'],
  lease: ['id', 'task_id', 'run_id', 'holder', 'holder_role', 'granted_at', 'expires_at',
    'released_at', 'supersedes', 'ttl_ms', 'released_reason', 'tree'],
  checkpoint: ['id', 'task_id', 'worker_id', 'run_id', 'turn', 'files_touched', 'tool_digest',
    'stated', 'source'],
  permission: ['id', 'run_id', 'worker_id', 'adapter_pid', 'tool', 'input', 'input_truncated',
    'input_sha256', 'state', 'verdict_by', 'reason', 'requested_at', 'decided_at', 'kind'],
  // ADR 0053 decision 5.
  integration: ['id', 'run_id', 'repo', 'into_branch', 'worktree', 'created_worktree', 'base_sha', 'head_sha', 'state',
    'task_ids', 'merged', 'conflict', 'error', 'checks', 'passed', 'junctions', 'removed_at', 'owner_pid', 'owner_boot', 'forced', 'target', 'head_before', 'head_after', 'applied', 'approver', 'prepared'],
};

// Text in SQLite, parsed objects on the wire (api.md §1).
const JSON_COLUMNS = {
  run: ['policy_default', 'orch_model_fallback', 'api_billing', 'background_hold'], worker: ['memory_queries', 'tools', 'leases_released', 'cost_estimate', 'model_fallback', 'turn_error', 'surface'], lease: ['tree'],
  task: ['acceptance', 'files_owned', 'results', 'depends_on', 'handoff', 'worktree', 'answers', 'amended', 'follows_up', 'policy', 'trigger', 'memory_queries'],
  integration: ['task_ids', 'merged', 'conflict', 'error', 'checks', 'junctions', 'forced', 'approver', 'prepared'],
  checkpoint: ['files_touched', 'tool_digest', 'stated'],
  // build step 6d: `input` stays a string on the wire, never parsed here. A truncated JSON text
  // (input_truncated: 1) does not parse as JSON at all, and an operator reading `pending` needs to
  // see the digest as text either way — so it is never in this list, on purpose.
  permission: [],
};

// ADR 0072 decision 3: who took a row's step. Written only by policy-stamp.cjs from the open claim the harness caller names, never from a
// value a writer passes or spreads (so a writer that copies the current row does not carry another writer's stamp). Added here, not in the lists
// above, so each table's own columns stay as their owners wrote them.
const STAMPED = { task: ['acted_by', 'trigger', 'policy_rev', 'policy'], lease: ['acted_by', 'trigger', 'policy_rev'], integration: ['acted_by', 'trigger', 'policy_rev'] };
for (const [t, cs] of Object.entries(STAMPED)) for (const c of cs) if (!COLUMNS[t].includes(c)) COLUMNS[t].push(c);
for (const t of Object.keys(STAMPED)) if (!JSON_COLUMNS[t].includes('trigger')) JSON_COLUMNS[t].push('trigger');
if (!JSON_COLUMNS.task.includes('policy')) JSON_COLUMNS.task.push('policy');

// node:sqlite binds null, numbers, strings, bigints and buffers only: a boolean or an object thrown at
// it is a TypeError at call time, so coerce here rather than at each call site.
function bind(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const t = typeof v;
  if (t === 'number' || t === 'string' || t === 'bigint') return v;
  return JSON.stringify(v);
}

function parseRow(table, r) {
  if (!r) return null;
  const out = { ...r };
  for (const c of JSON_COLUMNS[table]) {
    if (typeof out[c] === 'string') { try { out[c] = JSON.parse(out[c]); } catch { /* leave text */ } }
    if (out[c] === undefined) out[c] = null;
  }
  return out;
}

function append(store, table, values, writtenBy, at = Date.now()) {
  const cols = COLUMNS[table];
  const all = [...cols, 'written_at', 'written_by'];
  const sql = `INSERT INTO ${table}(${all.join(', ')}) VALUES (${all.map(() => '?').join(', ')})`;
  const over = STAMPED[table] ? require('./policy-stamp.cjs').overrides(store, table, values) : null;
  const params = cols.map(c => bind(over && c in over ? over[c] : values[c]));
  params.push(at, String(writtenBy));
  const info = store.p(sql).run(...params);
  const seq = Number(info.lastInsertRowid);
  return parseRow(table, store.p(`SELECT * FROM ${table} WHERE seq = ?`).get(seq));
}

function current(store, table, id) {
  return parseRow(table, store.p(`SELECT * FROM ${table} WHERE id = ? ORDER BY seq DESC LIMIT 1`).get(id));
}

// One row per id, each the highest-seq row for that id.
function currentAll(store, table) {
  const sql = `SELECT t.* FROM ${table} t JOIN (SELECT id, MAX(seq) AS m FROM ${table} GROUP BY id) x
               ON t.seq = x.m ORDER BY t.seq`;
  return store.p(sql).all().map(r => parseRow(table, r));
}

function history(store, table, id) {
  return store.p(`SELECT * FROM ${table} WHERE id = ? ORDER BY seq`).all(id).map(r => parseRow(table, r));
}

// The current lease of a task is the highest-seq lease row for that task, whatever its lease id
// (api.md §2). A row with `released_at` set means the task has no holder.
function currentLeaseForTask(store, taskId) {
  return parseRow('lease', store.p('SELECT * FROM lease WHERE task_id = ? ORDER BY seq DESC LIMIT 1').get(taskId));
}

// The leases a worker holds right now: the current lease row of each task (highest seq), held by this worker
// in role worker, not released and not past its expiry. Memory provenance is derived from this (ADR 0040 §2):
// a worker's task_id is its one held lease's task, else null, never something it says.
function leasesHeldBy(store, workerId, at = Date.now()) {
  const sql = `SELECT l.* FROM lease l JOIN (SELECT task_id, MAX(seq) AS m FROM lease GROUP BY task_id) x ON l.seq = x.m
               WHERE l.holder = ? AND l.holder_role = 'worker' AND l.released_at IS NULL
               AND (l.expires_at IS NULL OR l.expires_at >= ?) ORDER BY l.seq`;
  return store.p(sql).all(workerId, at).map(r => parseRow('lease', r));
}

// How many tasks (fixes and reviews included) each worker last held that are done, in one run when `runId` is given: the worker named on a task's newest lease row, for each task whose newest row is done.
// One pass, a plain read. A Map of worker id to count; a worker with none is absent.
function tasksDoneBy(store, runId = null) {
  const sql = `SELECT l.holder AS holder, COUNT(*) AS n FROM lease l
               JOIN (SELECT task_id, MAX(seq) AS m FROM lease GROUP BY task_id) x ON l.seq = x.m
               JOIN task t ON t.id = l.task_id AND t.seq = (SELECT MAX(seq) FROM task WHERE id = l.task_id)
               WHERE l.holder_role = 'worker' AND l.holder IS NOT NULL AND t.state = 'done'${runId == null ? '' : ' AND t.run_id = ?'} GROUP BY l.holder`;
  return new Map((runId == null ? store.p(sql).all() : store.p(sql).all(runId)).map((r) => [r.holder, Number(r.n)]));
}

// The task each worker is on now, derived on the read side from the leases (the worker row's task_id is set at spawn only, so a
// reused worker would show its first task). One pass over each task's current lease row: a worker's newest lease that is unreleased
// and unexpired wins, else its newest lease by seq, released or expired; a worker with none is absent and the caller falls back to
// the row's task_id. `workerId` limits the scan to one holder.
function workerTasks(store, workerId = null, at = Date.now()) {
  const sql = `SELECT l.holder, l.task_id, l.released_at, l.expires_at FROM lease l JOIN (SELECT task_id, MAX(seq) AS m FROM lease GROUP BY task_id) x ON l.seq = x.m
               WHERE l.holder_role = 'worker' AND l.holder ${workerId == null ? 'IS NOT NULL' : '= ?'} ORDER BY l.seq`;
  const live = new Map(), newest = new Map();
  for (const r of workerId == null ? store.p(sql).all() : store.p(sql).all(workerId)) {
    newest.set(r.holder, r.task_id);
    if (r.released_at == null && (r.expires_at == null || r.expires_at >= at)) live.set(r.holder, r.task_id);
  }
  return new Map([...newest, ...live]);
}

// The task a worker was working on at `at`: the task of its newest lease (in role worker, in this run) granted at or before
// `at`, released or not, since a worker usually releases its lease inside the turn it finishes. null if it held none, and
// null when it holds two or more unreleased leases granted by then, as a worker's own memory row's task is (methods-memory.cjs
// derivedTask): which of them the turn was about is not known.
function leaseTaskAt(store, workerId, runId, at) {
  const run = runId == null ? null : runId;
  const live = `SELECT COUNT(*) AS n FROM lease l JOIN (SELECT id, MAX(seq) AS m FROM lease GROUP BY id) x ON l.seq = x.m
                WHERE l.holder = ? AND l.holder_role = 'worker' AND l.run_id IS ? AND l.granted_at <= ? AND l.released_at IS NULL`;
  if (store.p(live).get(workerId, run, at).n > 1) return null;
  const sql = `SELECT task_id FROM lease WHERE holder = ? AND holder_role = 'worker' AND run_id IS ? AND granted_at <= ?
               ORDER BY granted_at DESC, seq DESC LIMIT 1`;
  const r = store.p(sql).get(workerId, run, at);
  return r ? r.task_id : null;
}

function lastCheckpoint(store, taskId, source) {
  const sql = source
    ? 'SELECT * FROM checkpoint WHERE task_id = ? AND source = ? ORDER BY seq DESC LIMIT 1'
    : 'SELECT * FROM checkpoint WHERE task_id = ? ORDER BY seq DESC LIMIT 1';
  const row = source ? store.p(sql).get(taskId, source) : store.p(sql).get(taskId);
  return parseRow('checkpoint', row);
}

const newId = () => crypto.randomUUID();

module.exports = {
  COLUMNS, JSON_COLUMNS, bind, parseRow, append, current, currentAll, history, tasksDoneBy,
  currentLeaseForTask, workerTasks, leasesHeldBy, leaseTaskAt, lastCheckpoint, newId,
};
