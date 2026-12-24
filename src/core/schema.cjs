'use strict';
// schema.cjs — every table in one place. The four memory tables are lifted unchanged from
// prototypes/memstore/store-core.cjs (ADR 0002 §4, ADR 0003). The five orchestration tables are new
// and append-only per api.md §1: `seq INTEGER PRIMARY KEY AUTOINCREMENT`, `written_at`, `written_by`,
// and no UPDATE is ever issued against them. The current row of an id is its highest seq.

const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_entries (
  id TEXT PRIMARY KEY, namespace TEXT NOT NULL, worker_id TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'fact',
  text TEXT NOT NULL, text_hash TEXT NOT NULL, embedding BLOB, embedding_model TEXT, embedding_revision TEXT, dim INTEGER,
  tags TEXT, provenance TEXT, supersedes TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  ttl_at INTEGER, accessed_at INTEGER, UNIQUE(namespace, text_hash));
CREATE INDEX IF NOT EXISTS ix_entries_ns ON memory_entries(namespace);
CREATE INDEX IF NOT EXISTS ix_entries_supersedes ON memory_entries(supersedes);
CREATE INDEX IF NOT EXISTS ix_entries_ttl ON memory_entries(ttl_at) WHERE ttl_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS namespace_models (namespace TEXT PRIMARY KEY, embedding_model TEXT NOT NULL, dim INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS owner_heartbeat (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER, pipe TEXT, started_at INTEGER, beat_at INTEGER);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

const ORCHESTRATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS run (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, epoch INTEGER NOT NULL,
  orchestrator_pid INTEGER, adapter_pid INTEGER, started_at INTEGER, ended_at INTEGER,
  exit_reason TEXT, written_at INTEGER NOT NULL, written_by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_run_id ON run(id, seq);

CREATE TABLE IF NOT EXISTS worker (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, run_id TEXT, substrate TEXT,
  pid INTEGER, session_id TEXT, adapter_pid INTEGER, argv_hash TEXT, state TEXT,
  worktree TEXT, task_id TEXT, started_at INTEGER, exited_at INTEGER, exit_code INTEGER,
  exit_signal TEXT, turns INTEGER, input_tokens INTEGER, output_tokens INTEGER,
  cost_usd REAL, last_event_at INTEGER, written_at INTEGER NOT NULL, written_by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_worker_id ON worker(id, seq);

CREATE TABLE IF NOT EXISTS task (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, run_id TEXT, spec TEXT,
  acceptance TEXT, files_owned TEXT, state TEXT NOT NULL, results TEXT, depends_on TEXT,
  written_at INTEGER NOT NULL, written_by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_task_id ON task(id, seq);

CREATE TABLE IF NOT EXISTS lease (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT,
  holder TEXT, holder_role TEXT, granted_at INTEGER, expires_at INTEGER, released_at INTEGER,
  supersedes TEXT, written_at INTEGER NOT NULL, written_by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_lease_task ON lease(task_id, seq);
CREATE INDEX IF NOT EXISTS ix_lease_id ON lease(id, seq);

CREATE TABLE IF NOT EXISTS checkpoint (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, task_id TEXT, worker_id TEXT,
  run_id TEXT, turn INTEGER, files_touched TEXT, tool_digest TEXT, stated TEXT,
  source TEXT NOT NULL, written_at INTEGER NOT NULL, written_by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_ckpt_task ON checkpoint(task_id, seq);
CREATE INDEX IF NOT EXISTS ix_ckpt_worker ON checkpoint(worker_id, seq);

CREATE TABLE IF NOT EXISTS permission (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, run_id TEXT, worker_id TEXT,
  adapter_pid INTEGER, tool TEXT, input TEXT, input_truncated INTEGER, input_sha256 TEXT,
  state TEXT NOT NULL, verdict_by TEXT, reason TEXT, requested_at INTEGER, decided_at INTEGER,
  written_at INTEGER NOT NULL, written_by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_permission_id ON permission(id, seq);

-- ADR 0041 decision 3: a receipt for every harness memory action. Append-only like the tables above.
CREATE TABLE IF NOT EXISTS memory_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, run_id TEXT, worker_id TEXT, task_id TEXT,
  kind TEXT NOT NULL, key TEXT, row_ids TEXT, newest_row_id TEXT, bytes INTEGER, sha256 TEXT,
  ok INTEGER NOT NULL, code TEXT, message TEXT, dropped INTEGER, over_budget INTEGER,
  written_at INTEGER NOT NULL, written_by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_memory_event_id ON memory_event(id, seq);
CREATE INDEX IF NOT EXISTS ix_memory_event_run ON memory_event(run_id, seq);
-- ADR 0043 decision 2: the store, not a check that could race, guarantees one successful wrap-up per (run, key);
-- a failed one (ok 0) is a receipt, not a claim, so a retry may still succeed. migrateOwner upgrades an older index.
CREATE UNIQUE INDEX IF NOT EXISTS ux_memory_event_wrapup ON memory_event(run_id, key) WHERE kind = 'wrapup' AND ok = 1;

-- ADR 0041 decision 6: the usage ledger, one row per turn.
CREATE TABLE IF NOT EXISTS usage (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, run_id TEXT, worker_id TEXT, task_id TEXT,
  turn INTEGER, substrate TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
  cache_read_tokens INTEGER, cache_creation_tokens INTEGER, cost_usd REAL, cost_basis TEXT, at INTEGER,
  written_at INTEGER NOT NULL, written_by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_usage_id ON usage(id, seq);
CREATE INDEX IF NOT EXISTS ix_usage_run ON usage(run_id, seq);
-- 0.4.0: the policy step log prices a step turn by (run, turn, worker) without scanning the run ledger.
CREATE INDEX IF NOT EXISTS ix_usage_turn ON usage(run_id, turn, worker_id);

-- ADR 0053 decision 5: one row per state of an integration (merging, then conflict, failed or evaluated). Append-only like the
-- tables above; the JSON columns are text in SQLite and parsed on the wire.
CREATE TABLE IF NOT EXISTS integration (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, run_id TEXT, repo TEXT, into_branch TEXT, worktree TEXT,
  created_worktree INTEGER, base_sha TEXT, head_sha TEXT, state TEXT NOT NULL, task_ids TEXT, merged TEXT, conflict TEXT,
  error TEXT, checks TEXT, passed INTEGER, junctions TEXT, removed_at INTEGER,
  written_at INTEGER NOT NULL, written_by TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_integration_id ON integration(id, seq);

-- ADR 0072 decisions 2 and 3: one row per policy step, keyed by the trigger fact it acts on, so the run's executor and the orchestrator
-- cannot both take a step for one trigger. The one orchestration table that is updated: a claim is the row, and policy.finish is its single
-- UPDATE (outcome 'started' to a final one). Reads and writes: policy-steps.cjs.
CREATE TABLE IF NOT EXISTS policy_step (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, task_id TEXT, step TEXT NOT NULL,
  trigger_table TEXT NOT NULL, trigger_id TEXT NOT NULL, trigger_seq INTEGER NOT NULL DEFAULT 0, policy_rev INTEGER,
  outcome TEXT NOT NULL, row_ref TEXT, error TEXT, worker_id TEXT, turn INTEGER, at INTEGER NOT NULL, finished_at INTEGER,
  UNIQUE(run_id, trigger_table, trigger_id, trigger_seq, step));
CREATE INDEX IF NOT EXISTS ix_policy_step_run ON policy_step(run_id, seq);

-- The store-wide record of a check command's outcomes on one tree (0.4.0, written by check-flake.cjs in the same write as an evaluation's
-- result). Keyed by the command, its cwd and the tree it ran on (key_kind 'tree'; 'head' when no tree id was known). A counter row, updated
-- in place like policy_step; it holds counts and the last outcome and claims no rate.
CREATE TABLE IF NOT EXISTS check_flake (
  argv TEXT NOT NULL, cwd TEXT NOT NULL, key_sha TEXT NOT NULL, key_kind TEXT NOT NULL,
  pass_n INTEGER NOT NULL DEFAULT 0, fail_n INTEGER NOT NULL DEFAULT 0, flips INTEGER NOT NULL DEFAULT 0,
  last_outcome TEXT, last_concurrent INTEGER, first_at INTEGER, last_at INTEGER,
  PRIMARY KEY (argv, cwd, key_sha, key_kind));
-- The flipped keys, newest first, are what status reads; this keeps that read off the whole table.
CREATE INDEX IF NOT EXISTS ix_check_flake_flipped ON check_flake(last_at) WHERE flips > 0;
`;

// Additive columns so an existing data dir upgrades in place. First (session-3 hardening MS-5): on a
// duplicate text upsert the original worker_id survives and the writer that caused the update is
// recorded apart. Second (ADR 0013 §1): the dependency edges a task was created with. Both are caught
// as duplicates on a store that already has the column, including every freshly created one.
// Third (build step 5b, ADR 0015's open consequence): a worker row carries whether it is mid-turn
// (the harness's own claim, from a stdin write or a Codex launch with a prompt, cleared by that
// worker's next `result`) and, once dead or stopped, what established the death. Both additive and
// caught as duplicates the same way, including on a store that predates the column.
// Fourth (ADR 0021 decisions 3 and 4): the permission mode a Claude Code launch asked for, the one its
// system/init says it got, and the Claude Code version, all three the harness's reading of the init.
// Fifth (build step 6e, ADR 0023 decision 1): who paused a worker and when, cleared to null on every
// row that is not itself paused (methods-run.cjs writeWorker).
// Sixth (build step 6f, ADR 0023 amendment 3 decision 4.1): who paused a RUN and when, written only by
// `run.setPaused` and carried forward by `run.attach` from the previous epoch (methods-run.cjs).
// Seventh (build step 6i, design item 1, closing C2): the worker's own `turns` at a park's acceptance
// (`pause.cjs`'s step 1b `stopping` write), nullable, carried forward by every later row of the same
// park and reset to null by the next `starting`/`running` row (worker.cjs `rowOf`). Null on a plain
// stop's `stopping` row (not a park), so wake.cjs's masking there is unchanged.
// Eighth (build step 6i-2, design item 1, ADR 0023 amendment 4 decision 1): the run row's own record of
// what a `run.pause` parked — `{ parked, already_parked, unconfirmed }` as JSON text, nullable — so
// `run.resume` can match by equality with it instead of comparing two processes' clocks.
const MIGRATIONS = [
  'ALTER TABLE memory_entries ADD COLUMN last_writer_id TEXT',
  // ADR 0044 decision 6: who wrote the row (`worker:<id>`, `orchestrator`, `harness` or `operator`), set by the core on
  // insert and never changed. Null on a row written before the column, and read as unknown; nothing guesses it.
  'ALTER TABLE memory_entries ADD COLUMN written_by TEXT',
  // ADR 0044 decision 3: the first-message index looks up promoted rows by their `promote:<id>` key.
  "CREATE INDEX IF NOT EXISTS ix_memory_event_promote ON memory_event(key) WHERE kind = 'project_write' AND ok = 1",
  // The run's merge-check receipts (merge-checks-log.cjs): `status` reads them on every call, so the read must not walk the run's other events.
  "CREATE INDEX IF NOT EXISTS ix_memory_event_merge_checks ON memory_event(run_id, seq) WHERE kind = 'merge_checks'",
  'ALTER TABLE task ADD COLUMN depends_on TEXT',
  'ALTER TABLE worker ADD COLUMN mid_turn INTEGER',
  'ALTER TABLE worker ADD COLUMN death_established_by TEXT',
  'ALTER TABLE worker ADD COLUMN permission_mode_requested TEXT',
  'ALTER TABLE worker ADD COLUMN permission_mode_effective TEXT',
  'ALTER TABLE worker ADD COLUMN claude_code_version TEXT',
  'ALTER TABLE worker ADD COLUMN paused_at INTEGER',
  'ALTER TABLE worker ADD COLUMN paused_by TEXT',
  'ALTER TABLE run ADD COLUMN paused_at INTEGER',
  'ALTER TABLE run ADD COLUMN paused_by TEXT',
  'ALTER TABLE worker ADD COLUMN park_turns INTEGER',
  'ALTER TABLE run ADD COLUMN pause_parks TEXT',
  // Ninth (build step W2-1, ADR 0025 decision 1): the structured result a worker handed back on release,
  // `{ result, by, lease_id, at }` as JSON text, nullable, carried forward by every later task row.
  'ALTER TABLE task ADD COLUMN handoff TEXT',
  // Tenth (ADR 0025 amendment 1): a lease row's own length in ms, written at grant, take-control and renew.
  'ALTER TABLE lease ADD COLUMN ttl_ms INTEGER',
  // Build step W2-3 (S4a, S4b): per-agent receipts. Worker: the init's model, cache tokens, an uncapped
  // tool_use count, and the worktree's HEAD at spawn and at settle. Run: the orchestrator's usage, set at run.end.
  'ALTER TABLE worker ADD COLUMN model TEXT',
  'ALTER TABLE worker ADD COLUMN cache_read_tokens INTEGER',
  'ALTER TABLE worker ADD COLUMN cache_creation_tokens INTEGER',
  'ALTER TABLE worker ADD COLUMN tool_calls INTEGER',
  'ALTER TABLE worker ADD COLUMN base_sha TEXT',
  'ALTER TABLE worker ADD COLUMN head_sha TEXT',
  'ALTER TABLE run ADD COLUMN orch_model TEXT',
  'ALTER TABLE run ADD COLUMN orch_input_tokens INTEGER',
  'ALTER TABLE run ADD COLUMN orch_output_tokens INTEGER',
  'ALTER TABLE run ADD COLUMN orch_cache_read_tokens INTEGER',
  'ALTER TABLE run ADD COLUMN orch_cache_creation_tokens INTEGER',
  'ALTER TABLE run ADD COLUMN orch_cost_usd REAL',
  'ALTER TABLE run ADD COLUMN orch_turns INTEGER',
  // ADR 0028 decision 3 and 5 (S6b): the effort level asked for at launch, null when not asked. The
  // effective level is not in system/init, so these name the request and claim nothing more.
  'ALTER TABLE worker ADD COLUMN effort_requested TEXT',
  // Build 12b: why a worker row has no head_sha when the adapter's bounded retry never got one (null otherwise).
  'ALTER TABLE worker ADD COLUMN head_error TEXT',
  'ALTER TABLE run ADD COLUMN orch_effort_requested TEXT',
  // ADR 0031 decision 6 (build 12 wave 2): the run's `max_fix_rounds` lever, written by `run.attach`, and the
  // task a fix task repairs, written by `task.create`, so core can refuse a fix task past the cap.
  'ALTER TABLE run ADD COLUMN max_fix_rounds INTEGER',
  // The run's `fix_hard_cap` (null: none): the one case a fix task is refused. `max_fix_rounds` is only a notice threshold.
  'ALTER TABLE run ADD COLUMN fix_hard_cap INTEGER',
  // Where the effective hard cap came from ('run spec' or 'default, no run timeout'); null with no cap.
  'ALTER TABLE run ADD COLUMN fix_hard_cap_source TEXT',
  // The run lever max_parallel_evaluations (null: unlimited): at most this many task evaluations run at once in the owner.
  'ALTER TABLE run ADD COLUMN max_parallel_evaluations INTEGER',
  'ALTER TABLE task ADD COLUMN repairs TEXT',
  // Why a worker row has no base_sha when every base lookup attempt failed (null otherwise); mirrors head_error.
  'ALTER TABLE worker ADD COLUMN base_error TEXT',
  // ADR 0039 decision 1: the creation time (ms since epoch) of the process a row's pid names, read once at spawn from a CIM snapshot; null on an older row or when the read failed (then `pid_created_error` says why). A kill needs it to prove the pid is still the process belay spawned.
  'ALTER TABLE worker ADD COLUMN pid_created INTEGER',
  'ALTER TABLE worker ADD COLUMN pid_created_error TEXT',
  // The executable image name the spawner launched (path.basename of the child's spawnfile), the only thing a null pid_created can be checked against.
  'ALTER TABLE worker ADD COLUMN pid_image TEXT',
  'ALTER TABLE run ADD COLUMN adapter_pid_created INTEGER',
  // ADR 0040 decision 1: structure for a memory row. Every column nullable; a row written before them reads as
  // untitled, unverified and of unknown source. Run, task and turn name who wrote the row (derived, never self-reported).
  'ALTER TABLE memory_entries ADD COLUMN title TEXT',
  'ALTER TABLE memory_entries ADD COLUMN status TEXT',
  'ALTER TABLE memory_entries ADD COLUMN status_receipt TEXT',
  'ALTER TABLE memory_entries ADD COLUMN status_by TEXT',
  'ALTER TABLE memory_entries ADD COLUMN status_at INTEGER',
  'ALTER TABLE memory_entries ADD COLUMN run_id TEXT',
  'ALTER TABLE memory_entries ADD COLUMN task_id TEXT',
  'ALTER TABLE memory_entries ADD COLUMN turn INTEGER',
  'ALTER TABLE memory_entries ADD COLUMN source TEXT',
  'ALTER TABLE memory_entries ADD COLUMN redactions TEXT',
  'ALTER TABLE memory_entries ADD COLUMN body TEXT',
  // ADR 0041 decision 1: the run's memory levers as JSON text, and its project name; written by run.attach, carried forward.
  'ALTER TABLE run ADD COLUMN memory_levers TEXT',
  'ALTER TABLE run ADD COLUMN project TEXT',
  // ADR 0034 amendment 1: the directory the run's belay.config.json lives in (or is created in), so a resume writes the operator's
  // choice of embedder mode into the run's own project and never into whatever folder the CLI was run from.
  'ALTER TABLE run ADD COLUMN project_dir TEXT',
  // The template version of the text a row's vector was made from: v1 is the text as stored, v2 a note's title and When: line
  // (memory-notes.cjs embedText). Null on a row embedded before the column, and read as v1. Set on every embedded row.
  'ALTER TABLE memory_entries ADD COLUMN text_template TEXT',
  // The orchestrator's memory_queries for a worker (JSON text, nullable), kept on its row so a relaunch or a resume in another
  // process embeds the same index queries the spawn did.
  'ALTER TABLE worker ADD COLUMN memory_queries TEXT',
  // The run's CURRENT on_embedder_failure mode (required, keyword or off): written by run.attach at launch and by run.setEmbedderMode when a
  // resume switches it, so a reader without the owner's guard (a copy fallback) sees the live mode. Null reads as the default, required.
  'ALTER TABLE run ADD COLUMN embedder_mode TEXT',
  // Legacy: the folder of a removed eval-only lever. Nothing writes or reads it any more; a row that still holds a value is ignored.
  'ALTER TABLE worker ADD COLUMN native_memory TEXT',
  // Legacy, with the column above: who opted in to that folder. Never read.
  'ALTER TABLE worker ADD COLUMN native_memory_auth TEXT',
  // ADR 0046 decision 1: the epoch of the attach that revived a run whose previous adapter was dead with no run.end, carried by every later
  // row of that life; null for a run that never lapsed. It lets "the run that is live now keeps the paths" order two lapsed runs without a clock.
  'ALTER TABLE run ADD COLUMN revived_epoch INTEGER',
  // The memory notice the launch resolved for this run: the code of the "notes would be on, but ..." notice (memory-notice.cjs), or null when
  // there is none (notes on, notes explicitly off, or memory null). The levers cannot say it (a default block is stored as null, and an
  // explicit off looks like no project), so status and the panel read the run's own answer, never the current config's.
  'ALTER TABLE run ADD COLUMN memory_notice TEXT',
  // The retrieval routing the run was pinned with (retrieval-pin.cjs: the tier of each agent type, the probe's verdict, the notices and the on_heavy_behind choice), as JSON text; null until pinned.
  'ALTER TABLE run ADD COLUMN retrieval_routing TEXT',
  // The agent type a worker was SPAWNED with (worker_spawn's agent_type), written by the harness with the first row and carried by every later one; null for a worker spawned without one. A search's tier is read from here, never from a request.
  'ALTER TABLE worker ADD COLUMN agent_type TEXT',
  // The built-in tool list a Claude Code worker was launched with (JSON array; ADR 0024 amendment 4, proposed): the harness's record, read by a
  // restart, resume, park or adopt in another process, never the worker's argv.json, which the worker can edit. Null for Codex and for a row
  // written before the column.
  'ALTER TABLE worker ADD COLUMN tools TEXT',
  // The cost cap (`--max-budget-usd`) and the model a worker was spawned with, beside `tools` and for the same reason: a relaunch in
  // another process reads them here, never from argv.json, which the worker can edit. Null when not asked and on a row written before.
  'ALTER TABLE worker ADD COLUMN max_budget_usd REAL',
  'ALTER TABLE worker ADD COLUMN model_requested TEXT',
  // ADR 0053 decision 1: the worktree and branch belay made for the task, from a recorded base (JSON text, nullable), carried forward
  // by every later task row; task.evaluate judges from its base_sha.
  'ALTER TABLE task ADD COLUMN worktree TEXT',
  // ADR 0060 decision 5: the review ids a fix task answers (JSON text, nullable), written by task.fixFromReview.
  'ALTER TABLE task ADD COLUMN answers TEXT',
  // try-2 gap 3: the diff base the task's files_within_owned is judged from when task.evaluate names none (a release evaluation).
  'ALTER TABLE task ADD COLUMN base TEXT',
  // ADR 0061 section 1: the acceptances (and specs) an amend replaced, oldest first (JSON text, nullable), carried by every later row.
  'ALTER TABLE task ADD COLUMN amended TEXT',
  // ADR 0064 decision 1: the held review, the judged task and the work a follow-up task follows ({review_id, task_id, root}, JSON
  // text, nullable), written only by task.fixFromReview in follow-up mode; and the run lever max_follow_ups beside max_fix_rounds.
  'ALTER TABLE task ADD COLUMN follows_up TEXT',
  'ALTER TABLE run ADD COLUMN max_follow_ups INTEGER',
  // 0.4.1: the run's bound on merge-conflict fix rounds per work task (conflict-fix.cjs); null reads as the default.
  'ALTER TABLE run ADD COLUMN max_conflict_rounds INTEGER',
  // ADR 0053 amendment 2: the process that runs an integration (its pid and start time), so a row a crash left `merging` reads stale.
  'ALTER TABLE integration ADD COLUMN owner_pid INTEGER',
  'ALTER TABLE integration ADD COLUMN owner_boot INTEGER',
  // ADR 0061, forced merge: who forced a merge of tasks not done, when, why, and what it forced (JSON text, nullable).
  'ALTER TABLE integration ADD COLUMN forced TEXT',
  // A merge into a branch the user owns: the run's merge_into setting and its mode (set by the launching attach, operator only), the permission
  // row's kind (null reads as substrate), and the proof columns an integration row into a user branch carries.
  'ALTER TABLE run ADD COLUMN merge_into TEXT',
  'ALTER TABLE run ADD COLUMN run_mode TEXT',
  // The run's cross_run_merge setting (1 when its spec allows merging another run's tasks, or into another run's integrate branch; null reads as off).
  'ALTER TABLE run ADD COLUMN cross_run_merge INTEGER',
  // The run's merge checks (JSON text: [{ argv, cwd?, timeout_ms? }]), stated by the launching process; every integration of the run runs them on the merged head. Null: none.
  'ALTER TABLE run ADD COLUMN merge_checks TEXT',
  // ADR 0082 decision 1: the belay that wrote the row, as JSON text: { build, schema_version, dirty, prompt_sha, prompt_marker }. Nullable; a row from before it reads as not recorded.
  'ALTER TABLE run ADD COLUMN harness TEXT',
  'ALTER TABLE permission ADD COLUMN kind TEXT',
  'ALTER TABLE integration ADD COLUMN target TEXT',
  'ALTER TABLE integration ADD COLUMN head_before TEXT',
  'ALTER TABLE integration ADD COLUMN head_after TEXT',
  'ALTER TABLE integration ADD COLUMN applied TEXT',
  'ALTER TABLE integration ADD COLUMN approver TEXT',
  'ALTER TABLE integration ADD COLUMN prepared TEXT',
  // ADR 0054 amendment 1: a review lease's snapshot of the reviewer's tree at grant (JSON text, nullable), carried by every
  // later row of the lease; lease.release compares it with the tree at the hand-back.
  'ALTER TABLE lease ADD COLUMN tree TEXT',
  // ADR 0026 amendment 1 (proposed): `holder_dead` on the released row of a lease belay released because its holder died; null otherwise.
  // The worker's first dead row names the leases that death released (JSON array of { lease_id, task_id }), for the death wake.
  'ALTER TABLE lease ADD COLUMN released_reason TEXT',
  'ALTER TABLE worker ADD COLUMN leases_released TEXT',
  // The spend budget (USD) of a run and of a task, and the run's budget record (JSON text: pauses, raises and overrides). Null when none.
  'ALTER TABLE run ADD COLUMN budget_usd REAL',
  'ALTER TABLE run ADD COLUMN budget TEXT',
  'ALTER TABLE task ADD COLUMN budget_usd REAL',
  // ADR 0068 (proposed): a stopped or dead row whose life ended with no `result` event carries what its stream's last turn cost,
  // priced from the per-message usage (JSON text), and `cost_source` names it; both null when the row's figures were all reported.
  // The estimate has its own columns: cost_usd and the token columns stay what Claude Code reported.
  'ALTER TABLE worker ADD COLUMN cost_estimate TEXT',
  'ALTER TABLE worker ADD COLUMN cost_source TEXT',
  // Reported cost of the sessions before the current one: a fresh session's total_cost_usd starts at zero, so the adapter adds this base.
  'ALTER TABLE worker ADD COLUMN cost_base REAL',
  // The session total Claude Code saved at the worker's last graceful exit, which a --resume starts from (src/run/cost-carry.cjs); null before it.
  'ALTER TABLE worker ADD COLUMN cost_saved REAL',
  // 0.4.1: who stopped the worker (retire, idle_stop, orchestrator, operator, run_close, restart, pause, unattributed), written by the harness in the row of the stop; null on rows from before it.
  'ALTER TABLE worker ADD COLUMN stopped_by TEXT',
  // 0.4.0 (ADR 0072 decision 3): who took a row's step and why. `acted_by` ('policy' or null), `trigger` (JSON text {table, id, seq} of the
  // fact the step acted on) and `policy_rev` are written by the core from the harness caller only, never from arguments; all nullable, null on
  // every row written before them. `policy` is a task's resolved plan (JSON text, nullable), carried forward by every later task row.
  'ALTER TABLE task ADD COLUMN acted_by TEXT',
  'ALTER TABLE task ADD COLUMN trigger TEXT',
  'ALTER TABLE task ADD COLUMN policy_rev INTEGER',
  'ALTER TABLE task ADD COLUMN policy TEXT',
  'ALTER TABLE lease ADD COLUMN acted_by TEXT',
  'ALTER TABLE lease ADD COLUMN trigger TEXT',
  'ALTER TABLE lease ADD COLUMN policy_rev INTEGER',
  'ALTER TABLE integration ADD COLUMN acted_by TEXT',
  'ALTER TABLE integration ADD COLUMN trigger TEXT',
  'ALTER TABLE integration ADD COLUMN policy_rev INTEGER',
  // ADR 0071 decision 3: the user's default plan for the run (JSON text of a policy object), stated by the launching process at run.attach; null when none.
  'ALTER TABLE run ADD COLUMN policy_default TEXT',
  // ADR 0072 (fix round): the adapter that claimed a policy step, as its pid and creation time, so only a claim whose claimant is gone is swept.
  'ALTER TABLE policy_step ADD COLUMN claimant_pid INTEGER',
  'ALTER TABLE policy_step ADD COLUMN claimant_created TEXT',
  // A review claim made under a plan's `share` label records it, so "the reviewer of label X" is the worker a claim made under X spawned, whatever an amend does to the plan later.
  'ALTER TABLE policy_step ADD COLUMN share TEXT',
  // A claim reopened from a skipped E_NOT_NOW or E_PAUSED row keeps that row's error here (the claim erases `error`), so a reader can tell a retake of a waiting step from a first take.
  'ALTER TABLE policy_step ADD COLUMN retake_of TEXT',
  // ADR 0074 amendment 4: the cap on a plan's builds in flight (null: belay's default, 10).
  'ALTER TABLE run ADD COLUMN max_parallel_builds INTEGER',
  // ADR 0074 amendment 17: the run's silence threshold in ms (null: belay's default, 300000), and, on a worker row, when its silence began and the last event's kind (null while it is not silent).
  'ALTER TABLE run ADD COLUMN silent_after_ms INTEGER',
  'ALTER TABLE worker ADD COLUMN silent_since INTEGER',
  'ALTER TABLE worker ADD COLUMN silent_kind TEXT',
  // A run that wants Co-Authored-By or "Generated with" lines on its commits: 1 lets task.evaluate pass them; null or 0 refuses them (default).
  'ALTER TABLE run ADD COLUMN allow_commit_attribution INTEGER',
  // The substrate moved the session to another model (model-switch.cjs): JSON text { at, from, to, trigger, scope, category }; null until it does.
  'ALTER TABLE worker ADD COLUMN model_fallback TEXT',
  'ALTER TABLE run ADD COLUMN orch_model_fallback TEXT',
  // ADR 0042 amendment (proposed): the orchestrator's search lines for the task (JSON array of up to 4 short strings, nullable), carried by every later task row; the first-message index of a worker spawned or relaunched for the task embeds them (a task handed to a live worker by task.assign gets no index).
  'ALTER TABLE task ADD COLUMN memory_queries TEXT',
  // A Claude Code turn that ended in an error belay did not cause (turn-error.cjs): JSON text { turn, subtype } for the latest turn; null otherwise.
  'ALTER TABLE worker ADD COLUMN turn_error TEXT',
  // 1 while a background task of the worker is running, from its own stream's task events (background.cjs); 0 otherwise, null on a row written before the column.
  'ALTER TABLE worker ADD COLUMN bg_running INTEGER',
  // What a Claude Code worker's session had (surface-record.cjs): JSON text, bounded; null on a row written before the column and on a Codex row.
  'ALTER TABLE worker ADD COLUMN surface TEXT',
  // The apiKeySource a Claude Code session reported in its system/init ("none" is the subscription); any other value is a billing source the user opted in to (belay run --allow-api-key). A label only, never a credential.
  'ALTER TABLE worker ADD COLUMN api_key_source TEXT',
  // The run's API-key billing facts (run-billing.cjs), JSON text { allowed, from, names, orchestrator_source | orchestrator_reported }; null unless the user opted in.
  'ALTER TABLE run ADD COLUMN api_billing TEXT',
  // The headless run is held open only by its orchestrator's background work (run-background-hold.cjs): JSON text; null while it is not.
  'ALTER TABLE run ADD COLUMN background_hold TEXT',
];

// Indexes over the columns above. They run after MIGRATIONS because a store that predates a column cannot
// index it until the column exists. IF NOT EXISTS makes them safe on every open, including a read copy.
const MEMORY_INDEXES = [
  'CREATE INDEX IF NOT EXISTS ix_entries_run ON memory_entries(run_id)',
  'CREATE INDEX IF NOT EXISTS ix_entries_task ON memory_entries(task_id)',
  'CREATE INDEX IF NOT EXISTS ix_entries_status ON memory_entries(status)',
  'CREATE INDEX IF NOT EXISTS ix_entries_ns_created ON memory_entries(namespace, created_at)',
  'CREATE INDEX IF NOT EXISTS ix_usage_turn ON usage(run_id, turn, worker_id)', // 0.4.0: the policy step log prices a turn through it; an older store gains it on open
  'CREATE INDEX IF NOT EXISTS ix_task_run ON task(run_id, id)', // 0.5.0: status counts a run's tasks and integrations to say whether last_done is current (done-log.cjs); an older store gains them on open
  'CREATE INDEX IF NOT EXISTS ix_integration_run ON integration(run_id, id)',
];

// build step 6b: 'forgotten' is the state worker.forget appends over a dead worker's rows, always last
// so every existing ordinal comparison (there are none today) would see it as the terminal-most state.
// build step 6e: 'paused' is inserted after 'idle' (ADR 0023 decision 1); the list still ends 'forgotten'.
const WORKER_STATES = ['starting', 'running', 'idle', 'paused', 'stopping', 'stopped', 'dead', 'forgotten'];
const TASK_STATES = ['open', 'assigned', 'released', 'done', 'cancelled']; // cancelled: ADR 0058, task.cancel
const SUBSTRATES = ['claude-code', 'codex'];
const ROLES = ['orchestrator', 'worker', 'operator'];
// build step 6d, ADR 0020 decision 2: the four states a permission row's `state` column takes.
const PERMISSION_STATES = ['pending', 'allowed', 'denied', 'expired'];
const DEFAULT_LEASE_TTL_MS = 600000;
// ADR 0003 §2: exact cosine is 108 ms p95 at 100k rows, so the owner refuses above this without opt-in.
const NAMESPACE_SCAN_CEILING = 50000;
// ADR 0027 decision 7: the same scan cost at any width, so the row ceiling falls as dims rise (18,750 at 1024).
let ceilingOverride = null; // tests only: a lower row ceiling, so E_NAMESPACE_TOO_LARGE needs no 18,750 rows
const scanCeiling = dim => (ceilingOverride !== null ? ceilingOverride : Math.floor(NAMESPACE_SCAN_CEILING * 384 / Math.max(1, dim)));
const setScanCeilingForTest = n => { ceilingOverride = n; };

function ensureSchema(db) {
  db.exec(MEMORY_SCHEMA);
  db.exec(ORCHESTRATION_SCHEMA);
  for (const stmt of MIGRATIONS) {
    try { db.exec(stmt); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
  }
  for (const stmt of MEMORY_INDEXES) db.exec(stmt);
}

module.exports = {
  ensureSchema, MEMORY_SCHEMA, ORCHESTRATION_SCHEMA, MIGRATIONS, MEMORY_INDEXES,
  WORKER_STATES, TASK_STATES, SUBSTRATES, ROLES, PERMISSION_STATES, DEFAULT_LEASE_TTL_MS, NAMESPACE_SCAN_CEILING, scanCeiling, setScanCeilingForTest,
};
