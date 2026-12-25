'use strict';
// cmd-notices.cjs — ADR 0036 decision 5, build step U1. Mode R: run.list, worker.list, task.list and
// permission.list, all store reads through the core's copy-then-read path, plus one stat of each
// running Claude Code worker's stream.jsonl (its mtime, never its content): no stream is read, no
// process is started, no model is involved. Every event is a fact derived from
// rows (invariant 4), cites the ids it concerns and the row it came from, and carries a timestamp.
//
//   permission_pending  a pending permission request of the run
//   worker_dead         a worker row in `dead`, with death_established_by
//   worker_stopped      a worker row in `stopped`
//   worker_stalled      a worker mid-turn whose last event is older than the stall threshold, with its pid check
//   merge               a merge the run made, from its integration rows (src/cli/notices-merges.cjs): one per landing, a work merged with its fix being one (`merged_with` names the fix) (branch, judged commit, merged head, whether the re-check of the head passed), and a conflict, failure, abandoned or running merge with its reason
//   instructions_changed  a task's work changes files that steer an agent (CLAUDE.md, AGENTS.md, .mcp.json, .claude): the files, whether it is merged and its review held, the diff to read (src/cli/notices-instructions.cjs)
//   researcher_changed  files changed while a researcher ran commands: the files and the researchers, never who changed them (src/cli/notices-researcher.cjs)
//   review_verdict      a verdict check on a review task's results (ADR 0025)
//   fix_past_default_cap  a work task whose fixes went past belay's default hard cap (5) in a run with no cap set: one per task, a fact, nothing refused
//   step_queued         a worker that plan steps have waited behind for longer than 30 minutes (ADR 0074 amendment 21): the worker, what it is busy with, how many steps wait; derived
//                       from the steps' wait rows, so it is one per queue and is gone when the steps are taken. Not a wake, and nothing is halted
//   review_unassigned  a review the orchestrator made with no review step of its own, over tasks that are all done, held by no worker for longer than 30 minutes: derived from the rows, one per review,
//                       gone when a worker holds it. Not a wake, and nothing is halted (a plan hands out no review you made; task_list shows the same fact at once as blocked_by)
//   run_paused          the run row's paused_at while the run has not ended
//   run_ended           the run row's ended_at
//   gpu_probe_refused, model_corrupt, retrieval_warmup_failed, heavy_behind, heavy_drain_failed, reranker_warm_failed, heavy_tier_fallback
//                       the retrieval failures the run row records (the pin's notices, a failed reranker warm-up, the heavy fallback in force): what failed, the profile served, the next step
//   search_semantic_failed, search_rerank_failed, search_keyword_failed, search_heavy_behind_failed, search_heavy_embed_failed, search_refused_failed
//                       a stage of the run's searches that failed, or a search refused, as the search log records it (src/cli/notices-searchlog.cjs): count, first and last time, what belay did, the next step; none when the search_log lever is off
//   memory_wrapup       the run-end give-up record (a wrapup memory_event keyed run:gave-up): the run's end
//                       stopped before it finished; the wrap-ups an older run wrote are not listed
//   scrub_alarm         the run-close scrub took more notes out of sight (holds and archiving relations) than is normal (scrub_alarm_holds): look before the archive reviewer runs
//   scrub_owed          items the run-close scrub did not reach (a crash, a timeout, a cost over the cap or the item cap); the next scrub takes them first
//   stage_overrun       a run-close scrub or archive review that spent its cost cap: nothing was applied, the next attempt takes half the items, and the line names the lever to raise
//   scrub_dropped       items a scrub child gave no entry in two scrubs: named here, and not offered again until a new report, sighting or nomination
//   scrub_failed        a run-close scrub or archive review that failed, with its code
//   notes_held          notes held for the on-demand Opus archive reviewer (a hold of any kind): `count` (every queued note), `unsupported` (the part with no warning), `by_project`, `oldest_age_runs`, `oldest_at` (when the oldest hold was marked), the command that dispatches it
//   run_disputed        a run whose reports hit the circuit breaker (it disputed more notes than its limit): the run, project, `disputed` and `limit`; "run <id> disputed N notes; review before trusting"
//   reports_unjudged    reports that a note is wrong with no verdict applied (the review or job may have run and left it out; a verdict applied is the only way off the list): listed for the operator
//   notes_stranded      notes with an unsettled open scrub proposal or pending after their run ended (`count` is distinct notes): `count`, `open_proposals`, `pending`, `by_project`, `note_ids`
//   review_running     an archive review of a project holds its claim (memory.reviewState): the pid, the job, the claim, and whether a pid check
//                       answers; a claim whose process is gone says so (the next review takes it over)
//   review_ended        the newest archive review of a project ended in the last 24 hours: ok, or the code that failed it, and its summary
//   notes_unembedded    notes stored without a vector (on_embedder_failure keyword), in any project namespace: a count from
//                       the rows, whatever the run. Only `belay memory embed` embeds them. Its ts is the newest such note's
//                       creation time.

const fs = require('node:fs');
const C = require('./config.cjs');
const P = require('./panel-common.cjs');
const U = require('./notices-unread.cjs'); // `not_read` beside the events: the notes could not be read, and why
const { openCore } = require('../core/index.cjs');

const USAGE = 'usage: belay notices [run-id] [--since <ms|iso>] [--stall-ms <n>] [--without-notes] [--data <dir>] [--json]\n';
const DEFAULT_STALL_MS = 300000; // ADR 0036 decision 5: five minutes, operator 2026-10-04
const STALL_STATES = ['starting', 'running'];

function usageError(message) {
  return { code: 2, text: `belay notices: ${message}\n\n${USAGE}`, json: { error: message } };
}

// An epoch millisecond integer or an ISO 8601 timestamp.
function parseSince(raw) {
  if (/^\d+$/.test(raw)) return Number(raw);
  const t = Date.parse(raw);
  return Number.isFinite(t) && /^\d{4}-\d{2}-\d{2}/.test(raw) ? t : null;
}

function parseArgs(argv) {
  let since = null, stallMs = DEFAULT_STALL_MS, leaveOut = false;
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--without-notes') { leaveOut = true; continue; } // the panel's reads between its full ones (notices-unread.cjs)
    if (a === '--since') {
      const raw = argv[i += 1];
      const t = raw === undefined ? null : parseSince(raw);
      if (t === null) return { error: `--since needs an epoch millisecond integer or an ISO 8601 timestamp; got ${raw}` };
      since = t; continue;
    }
    if (a === '--stall-ms') {
      const raw = argv[i += 1]; const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) return { error: `--stall-ms needs a positive integer number of milliseconds; got ${raw}` };
      stallMs = n; continue;
    }
    if (typeof a === 'string' && a.startsWith('-')) return { error: `unknown option ${a}` };
    rest.push(a);
  }
  if (rest.length > 1) return { error: `belay notices takes zero or one argument, a run id; got ${rest.length}` };
  if (rest.length === 1 && rest[0] === '') return { error: 'the run id is an empty string' };
  return { runId: rest[0], since, stallMs, leaveOut };
}

const num = (x) => (x == null ? null : Number(x));

// ---- events --------------------------------------------------------------------------------------

function permissionEvents(requests, runId) {
  return requests.map((r) => ({
    kind: 'permission_pending', ts: num(r.requested_at), run_id: runId, worker_id: r.worker_id ?? null, request_id: r.id,
    tool: r.tool ?? null, adapter_alive: r.adapter_alive ?? null, age_ms: r.age_ms ?? null,
    source: `permission row seq ${r.seq}`,
  }));
}

// The row's last_event_at can lag a Claude Code stream by up to about a minute (the adapter rewrites it
// mid-turn only when its last row write is that old, src/run/worker.cjs), so the age is taken from the
// newer of the row and the stream file's mtime, as `status` does (src/core/status.cjs). A stat, not a read.
function stallAge(w, dataDir, now) {
  const rowAge = w.last_event_age_ms != null ? Number(w.last_event_age_ms) : null;
  let streamAge = null;
  if (w.substrate === 'claude-code' && dataDir && !/[\\/]/.test(String(w.id)) && w.id !== '..' && w.id !== '.') {
    try { streamAge = Math.max(0, now - fs.statSync(`${dataDir}/workers/${w.id}/stream.jsonl`).mtimeMs); } catch { /* no stream yet */ }
  }
  if (streamAge != null && (rowAge == null || streamAge < rowAge)) return { age: Math.round(streamAge), source: 'stream mtime' };
  return { age: rowAge, source: 'row' };
}

function workerEvents(workers, runId, stallMs, dataDir = null) {
  const out = [];
  const now = Date.now();
  for (const w of workers) {
    const src = `worker row seq ${w.seq}`;
    if (w.state === 'dead' || w.state === 'stopped') {
      out.push({
        kind: w.state === 'dead' ? 'worker_dead' : 'worker_stopped', ts: num(w.exited_at ?? w.written_at), run_id: runId, worker_id: w.id,
        exit_code: w.exit_code ?? null, exit_signal: w.exit_signal ?? null, death_established_by: w.death_established_by ?? null, source: src,
      });
    } else if (STALL_STATES.includes(w.state) && w.mid_turn) {
      const { age, source } = stallAge(w, dataDir, now);
      if (age != null && age > stallMs) {
        out.push({
          kind: 'worker_stalled', ts: source === 'row' ? num(w.last_event_at) : Math.round(now - age), run_id: runId, worker_id: w.id, state: w.state,
          last_event_age_ms: age, last_event_age_source: source, stall_ms: stallMs, pid: w.pid ?? null, pid_alive: w.pid_alive ?? null, source: src,
        });
      }
    }
  }
  return out;
}

// The verdict check of a review task's results (src/core/verdict.cjs): `detail` carries the verdict,
// who judged it and when the handoff landed. A check that was not executable says why instead.
function verdictEvents(tasks, runId) {
  const out = [];
  for (const t of tasks) {
    const checks = t.results && Array.isArray(t.results.checks) ? t.results.checks : [];
    for (const c of checks) {
      if (!c || c.kind !== 'verdict') continue;
      const d = c.detail && typeof c.detail === 'object' ? c.detail : {};
      out.push({
        kind: 'review_verdict', ts: num(d.handoff_at ?? (t.handoff && t.handoff.at)), run_id: runId, task_id: t.id,
        executable: c.executable ?? null, passed: c.passed ?? null, verdict: d.verdict ?? null, judged_by: d.judged_by ?? null,
        reason: c.executable === false ? (d.reason ?? null) : null, depends_on: Array.isArray(d.depends_on) ? d.depends_on : null,
        source: `task ${t.id} results, verdict check`,
      });
    }
  }
  return out;
}

// A work task whose fixes went past belay's default hard cap, in a run nobody gave a cap (hard-cap.cjs): one standing event per task, from the task view
// (`fix_past_default_cap` is how many fixes are past the default; it needs no review). A fact: nothing was refused, and a declared cap never shows here.
function fixCapEvents(tasks, runId) {
  return tasks.filter((t) => !t.repairs && t.fix_past_default_cap > 0).map((t) => ({
    kind: 'fix_past_default_cap', ts: null, run_id: runId, task_id: t.id, fix_rounds_used: t.fix_default_cap + t.fix_past_default_cap, default_cap: t.fix_default_cap, past: t.fix_past_default_cap,
    source: `task ${t.id} fix rows, fix_past_default_cap`,
  }));
}

// Retrieval failures the run row records (retrieval-view.cjs failures): one event per pin notice, failed warm-up and heavy fallback in force.
// A run that pinned nothing has none. The message says what failed, the profile served and the next step, as the row recorded it.
const { searchLogEvents, searchLogState, searchWasInPlay, SEARCH_LOG_OFF_FOOTER } = require('./notices-searchlog.cjs');
function retrievalEvents(run) {
  const v = require('../core/retrieval-view.cjs').describe(run);
  return require('../core/retrieval-view.cjs').failures(v).map((f) => ({
    kind: f.code, retrieval: true, ts: num(f.ts), run_id: run.id, profile: f.profile, fallback_from: f.fallback_from, reason: f.reason, agent_types: f.agent_types,
    text: f.message, options: f.options, cause_code: f.cause_code || null, source: `run row seq ${run.seq}, retrieval_routing`,
  }));
}

// A worker some plan steps have queued behind for a long time (queue-notice.cjs). One event per worker; a read of the step log, which a store from before it lacks.
function queueEvents(steps, runId, now = Date.now(), still = null) {
  return require('../run/queue-notice.cjs').queued(steps, now, undefined, still).map((q) => ({
    kind: 'step_queued', ts: q.since, run_id: runId, worker_id: q.worker, busy_task: q.busy, paused_by: q.paused_by, steps: q.steps, step_seqs: q.step_seqs.slice(0, 20), waiting_ms: q.waiting_ms,
    text: require('../run/queue-notice.cjs').text(q), source: `policy steps ${q.step_seqs.slice(0, 5).join(', ')}`,
  }));
}

// A review the orchestrator made without a review step of its own that has waited, covered tasks all done and held by no worker, past the long-wait threshold. Only under a plan (made-review.cjs unassigned).
function unassignedEvents(tasks, runId, now = Date.now()) {
  const MR = require('../run/made-review.cjs');
  const mine = tasks.filter((t) => t.run_id === runId && t.state !== 'cancelled');
  if (!mine.some((t) => t.policy)) return [];
  const byId = new Map(mine.map((t) => [t.id, t]));
  return mine.map((t) => ({ t, u: MR.unassigned(t, byId) })).filter((x) => x.u && now - x.u.since > require('../run/queue-notice.cjs').THRESHOLD_MS).map(({ t, u }) => ({
    kind: 'review_unassigned', ts: u.since, run_id: runId, task_id: t.id, covers: (t.depends_on || []).slice(0, 20), waiting_ms: Math.max(0, now - u.since),
    text: `review ${t.id} (over ${(t.depends_on || []).slice(0, 4).join(', ')}${(t.depends_on || []).length > 4 ? ', ...' : ''}): ${MR.NOTICE}; waiting ${Math.round((now - u.since) / 60000)} min`, source: `task ${t.id} row seq ${t.seq}`,
  }));
}

async function queueFor(core, run, tasks) {
  if (run.ended_at != null) return []; // an ended run's waits will never be taken
  const QN = require('../run/queue-notice.cjs');
  let steps;
  try { steps = await require('../run/step-log.cjs').createStepLog((a) => core.policy.list({ run_id: run.id, ...a })).read(); } catch { return []; }
  const now = Date.now();
  if (!QN.queued(steps, now).length) return []; // nothing has waited long: the executor's gates are not loaded
  const { integrations } = await core.integration.list({}).catch(() => ({ integrations: [] }));
  const RF = require('../run/policy-rounds.cjs');
  const dueNow = require('../run/gate-facts.cjs').dueOf({ runId: run.id, tasks, integrations, steps, rounds: { caps: RF.capsOf(run) }, failures: [], now });
  return queueEvents(steps, run.id, now, QN.stillDue(dueNow));
}

function runEvents(run) {
  const out = [];
  if (run.paused_at != null && run.ended_at == null) {
    const embedder = /embedder-failure [(]/.test(run.paused_by || '');
    out.push({ kind: 'run_paused', ts: num(run.paused_at), run_id: run.id, paused_by: run.paused_by ?? null, ...(embedder ? { embedder_failure: true } : {}), source: `run row seq ${run.seq}` });
  }
  if (run.ended_at != null) {
    out.push({ kind: 'run_ended', ts: num(run.ended_at), run_id: run.id, exit_reason: run.exit_reason ?? null, source: `run row seq ${run.seq}` });
  }
  return out;
}

// ADR 0043 decision 2. The run-end give-up record (a `wrapup` event keyed run:gave-up) is the only wrap-up event listed: the per-task and
// per-run wrap-ups an older run wrote stay in the store and are not shown. One notice per key, so a hand-planted duplicate shows once.
function wrapupEvents(events, runId) {
  const seen = new Set();
  const out = [];
  for (const e of events) {
    if (e.kind !== 'wrapup' || e.key !== 'run:gave-up') continue;
    const key = e.key ?? e.id;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: 'memory_wrapup', ts: num(e.written_at), run_id: runId, task_id: e.task_id ?? null, key: e.key ?? null,
      ok: !!e.ok, code: e.code ?? null, text: e.message ?? null, bytes: num(e.bytes), row_ids: e.row_ids ?? null,
      source: `memory_event ${e.id}`,
    });
  }
  return out;
}

// The run-close stages' receipts (the scrubber and the archive reviewer): the alarm, the owed items and a failed stage. A stage that
// worked is a receipt in `belay memory proposals` and the store, not a notice.
const STAGE_KINDS = ['scrub_alarm', 'scrub_owed', 'scrub_job', 'review_stage', 'stage_overrun'];
function stageEvents(events, runId) {
  // An owed receipt is shown only while an id it names is still owed: the last owed receipt for the id, with no later ok scrub_job.
  const stillOwed = new Map();
  events.forEach((e, i) => {
    const ids = Array.isArray(e.row_ids) ? e.row_ids : [];
    if (e.kind === 'scrub_owed' && e.code !== 'E_DROPPED') ids.forEach((id) => stillOwed.set(id, i));
    else if (e.kind === 'scrub_owed') ids.forEach((id) => stillOwed.delete(id));
    else if (e.kind === 'scrub_job' && e.ok) ids.forEach((id) => stillOwed.delete(id));
  });
  const out = [];
  events.forEach((e, i) => {
    const ok = !!e.ok;
    if (e.kind === 'scrub_owed' && e.code !== 'E_DROPPED' && !(Array.isArray(e.row_ids) && e.row_ids.some((id) => stillOwed.get(id) === i))) return;
    const kind = e.kind === 'scrub_alarm' ? 'scrub_alarm' : e.kind === 'scrub_owed' && e.code === 'E_DROPPED' ? 'scrub_dropped' : e.kind === 'scrub_owed' ? 'scrub_owed' : e.kind === 'stage_overrun' ? 'stage_overrun' : !ok ? 'scrub_failed' : null;
    if (!kind) return;
    out.push({ kind, ts: num(e.written_at), run_id: runId, stage: e.kind, ok, code: e.code ?? null, text: e.message ?? null, row_ids: e.row_ids ?? null, source: `memory_event ${e.id}` });
  });
  return out;
}

// The standing count of notes with no vector, one event while there are any (memory.unembedded, a plain read).
function unembeddedEvents(u, runId) {
  if (!u || !(u.total > 0)) return [];
  return [{ kind: 'notes_unembedded', ts: num(u.newest_at), run_id: runId, count: u.total, by_project: u.by_project || {}, command: 'belay memory embed', source: 'memory_entries rows of type note with no vector' }];
}

// The standing count of notes held for the on-demand Opus archive reviewer (memory.held, a plain read), modelled on notes_unembedded.
// `decided`: how many held notes the orchestrator decided in the last DECIDED_SHOWN_MS and the operator can take back; they alone also make the event.
const DECIDED_SHOWN_MS = 24 * 3600 * 1000;
function heldEvents(h, runId, now = Date.now()) {
  // A held row the read filter cannot read is withheld from workers closed; the operator is told while one stands (memory.held `malformed`).
  const bad = h && h.malformed > 0 ? [{ kind: 'holds_unreadable', ts: num(h.newest_at), run_id: runId, count: h.malformed, closed_projects: h.closed_projects || [], command: 'belay memory held', source: 'held rows whose body or reports the read filter cannot read' }] : [];
  const decided = ((h && h.decided_at) || []).filter((t) => now - t < DECIDED_SHOWN_MS);
  if (!h || !(h.total > 0 || decided.length)) return bad;
  return [...bad, { kind: 'notes_held', ts: num(h.total > 0 ? h.newest_at : Math.max(...decided)), run_id: runId, count: h.total, ...(decided.length ? { decided: decided.length } : {}), queued: h.queued || 0, unsupported: h.unsupported || 0, by_project: h.by_project || {}, by_ground: h.by_ground || {}, awaiting_operator: h.awaiting_operator || 0, oldest_age_runs: h.oldest_age_runs || 0, oldest_at: num(h.oldest_at), command: 'belay memory review', source: 'memory_entries rows of type held, state held or queued' }];
}

// A run whose reports tripped the circuit breaker (notes-held.cjs `breakers`): one event per run and project while its holds stand.
function breakerEvents(list, runId) {
  return (list || []).map((b) => ({ kind: 'run_disputed', ts: num(b.at), run_id: runId, disputed_run: b.run_id, project: b.project, disputed: b.disputed, limit: b.limit ?? null, command: 'belay memory review', source: 'standing reports on live notes that the breaker did not withhold' }));
}

// The archive reviews (memory.reviewState, a plain read of the claim receipts): one event per project while its newest review runs, and
// for REVIEW_SHOWN_MS after one ended. `pid_alive` is a pid check (not an identity proof); the launcher and the next review prove identity.
const REVIEW_SHOWN_MS = 24 * 3600 * 1000;
function reviewEvents(reviews, runId, now = Date.now()) {
  const out = [];
  for (const [project, st] of Object.entries((reviews && reviews.reviews) || {})) {
    if (st.state === 'running' && st.claim) out.push({ kind: 'review_running', ts: num(st.claim.at), run_id: runId, project, pid: st.claim.pid, job: st.claim.job, claim_id: st.claim.id, pid_alive: !!st.pid_alive, source: st.established_by });
    else if (st.state === 'ended' && st.release && now - (num(st.release.at) || 0) < REVIEW_SHOWN_MS) out.push({ kind: 'review_ended', ts: num(st.release.at), run_id: runId, project, ok: !!st.release.ok, code: st.release.code || null, text: st.release.summary || null, job: st.release.job, claim_id: st.claim ? st.claim.id : null, source: st.established_by });
  }
  return out;
}

// Reports of "wrong" with no verdict applied, one standing event while any exist (the operator looks: belay memory proposals).
function unjudgedEvents(list, runId) {
  if (!list || !list.length) return [];
  return [{ kind: 'reports_unjudged', ts: Math.max(0, ...list.map((r) => num(r.at) || 0)) || null, run_id: runId, count: list.length, note_ids: list.slice(0, 20).map((r) => r.id), command: 'belay memory proposals', source: 'reported_wrong entries no verdict has been applied to' }];
}

// Work the default propose mode leaves for the operator (notes-held.cjs `stranded`): proposals whose mark is still unsettled and pending notes whose run ended; `count` is distinct notes.
function strandedEvents(s, runId) {
  if (!s || !(s.total > 0)) return [];
  return [{ kind: 'notes_stranded', ts: num(s.newest_at), run_id: runId, count: s.total, open_proposals: s.open_proposals || 0, pending: s.pending || 0, by_project: s.by_project || {}, note_ids: s.note_ids || [], command: 'belay memory proposals', source: 'memory_entries rows: open proposals whose mark is unsettled, pending notes of ended runs' }];
}

// Oldest first; an event with no timestamp sorts last, and `--since` keeps it, since nothing proves it is old.
function ordered(events, since) {
  const kept = since == null ? events : events.filter((e) => e.ts == null || e.ts >= since);
  return kept.map((e, i) => [e, i]).sort(([a, i], [b, j]) => {
    if (a.ts == null && b.ts == null) return i - j;
    if (a.ts == null) return 1;
    if (b.ts == null) return -1;
    return a.ts - b.ts || i - j;
  }).map(([e]) => e);
}

// ---- text ----------------------------------------------------------------------------------------

// The summary of a finished archive review is `ran as <job>: {"verdicts":1,"applied":1,...}`; words for it, or null when it is not that.
function reviewOutcome(text) {
  const m = typeof text === 'string' && /^ran as \S+: (\{.*\})$/.exec(text);
  if (!m) return null;
  let c;
  try { c = JSON.parse(m[1]); } catch { return null; }
  if (!c || typeof c !== 'object') return null;
  const n = (k) => (typeof c[k] === 'number' && c[k] > 0 ? c[k] : 0);
  const parts = ['applied', 'refused', 'undecided', 'refused_stale'].filter((k) => n(k) > 0).map((k) => `${n(k)} ${k === 'refused_stale' ? 'stale' : k}`);
  const v = typeof c.verdicts === 'number' ? `${c.verdicts} verdict${c.verdicts === 1 ? '' : 's'}` : null;
  return [v, parts.join(', ') || null].filter(Boolean).join(': ') || null;
}

function summaryOf(e) {
  const id = (label, x) => `${label} ${P.v(x, 60)}`;
  if (e.retrieval) return `${P.v(e.text, 700)}${e.options && e.options.length ? ` Next: ${e.options.map((o) => P.v(o, 200)).join('; ')}` : ''}`;
  switch (e.kind) {
    case 'permission_pending':
      return `${id('request', e.request_id)} ${id('worker', e.worker_id)} tool ${P.v(e.tool, 40)} adapter_alive ${P.v(e.adapter_alive)} age ${P.v(e.age_ms)}ms`;
    case 'worker_dead':
    case 'worker_stopped':
      return `${id('worker', e.worker_id)} exit ${P.v(e.exit_code)}${e.exit_signal ? ` signal ${P.v(e.exit_signal, 20)}` : ''} established by ${P.v(e.death_established_by, 220)}`;
    case 'worker_stalled':
      return `${id('worker', e.worker_id)} ${P.v(e.state, 12)} mid-turn, last event ${e.last_event_age_ms}ms ago by ${P.v(e.last_event_age_source, 20)} (over ${e.stall_ms}ms), pid ${P.v(e.pid)} pid_alive ${P.v(e.pid_alive)}`;
    case 'merge':
      return require('./notices-merges.cjs').summaryOf(e);
    case 'merge_checks_changed':
      return require('./notices-checks.cjs').summaryOf(e);
    case 'instructions_changed':
      return require('./notices-instructions.cjs').summaryOf(e);
    case 'researcher_changed':
      return require('./notices-researcher.cjs').summaryOf(e);
    case 'fix_past_default_cap':
      return `${id('task', e.task_id)} has ${e.fix_rounds_used} fix tasks, ${e.past} past belay's default of ${e.default_cap}; no cap was set for this run, so nothing was refused`;
    case 'review_verdict':
      return `${id('task', e.task_id)} verdict ${P.v(e.verdict, 20)} passed ${P.v(e.passed)} executable ${P.v(e.executable)} judged by ${P.v(e.judged_by, 60)}${e.reason ? ` reason ${P.v(e.reason, 120)}` : ''}`;
    case 'memory_wrapup':
      return `${id('key', e.key)} ${e.ok ? P.v(e.text, 600) : `failed ${P.v(e.code, 40)}`}`;
    case 'scrub_alarm':
    case 'scrub_owed':
    case 'scrub_failed':
    case 'scrub_dropped':
    case 'stage_overrun':
      return `${e.stage} ${e.code ? `failed ${P.v(e.code, 40)}: ` : ''}${P.v(e.text, 300)}${Array.isArray(e.row_ids) && e.row_ids.length ? ` (notes: ${e.row_ids.slice(0, 5).map((x) => P.v(x, 40)).join(', ')}${e.row_ids.length > 5 ? `, and ${e.row_ids.length - 5} more` : ''})` : ''}`;
    case 'notes_unembedded':
      return P.unembeddedText({ total: e.count, by_project: e.by_project });
    case 'holds_unreadable':
      return P.unreadableText(e);
    case 'notes_held':
      if (e.decided) return `${e.count > 0 ? `${summaryOf({ ...e, decided: 0 })}; ` : ''}the orchestrator decided ${e.decided} held note${e.decided === 1 ? '' : 's'}: see belay memory held`;
      return P.heldText({ total: e.count, queued: e.queued, unsupported: e.unsupported, by_project: e.by_project, oldest_age_runs: e.oldest_age_runs, by_ground: e.by_ground, awaiting_operator: e.awaiting_operator });
    case 'review_running':
      return `archive review of ${P.v(e.project, 64)} ${e.pid_alive ? 'running' : 'INTERRUPTED (its process is gone; the next review takes the claim over)'}: pid ${e.pid}, job ${P.v(e.job, 80)}`;
    case 'review_ended':
      if (e.ok && reviewOutcome(e.text)) return `archive review of ${P.v(e.project, 64)} done: ${reviewOutcome(e.text)}${e.job ? `, job ${P.v(e.job, 80)}` : ''}`;
      return `archive review of ${P.v(e.project, 64)} ${e.ok ? 'ended ok' : `FAILED ${P.v(e.code, 40)}`}${e.text ? `: ${P.v(e.text, 240)}` : ''}`;
    case 'run_disputed':
      return `${id('run', e.disputed_run)} disputed ${e.disputed} note${e.disputed === 1 ? '' : 's'}; review before trusting (project ${P.v(e.project, 64)}, over its limit of ${e.limit ?? 'n/a'}): see belay memory review`;
    case 'reports_unjudged':
      return `${e.count} report${e.count === 1 ? '' : 's'} that a note is wrong with no verdict applied (${(e.note_ids || []).slice(0, 5).map((x) => P.v(x, 40)).join(', ')}): see belay memory proposals`;
    case 'notes_stranded':
      return `${e.count} note${e.count === 1 ? '' : 's'} wait${e.count === 1 ? 's' : ''} on you (${e.open_proposals} open proposal${e.open_proposals === 1 ? '' : 's'}, ${e.pending} pending note${e.pending === 1 ? '' : 's'} of ended runs; ${(e.note_ids || []).slice(0, 5).map((x) => P.v(x, 40)).join(', ')}): see belay memory proposals; settle a pending note with belay memory resolve, or set memory.scrub_action to apply so a scrub settles a proposed pair`;
    case 'step_queued':
    case 'review_unassigned':
      return P.v(e.text, 400);
    case 'run_paused':
      return `${id('run', e.run_id)} paused by ${P.v(e.paused_by, e.embedder_failure ? 160 : 60)}${e.embedder_failure ? ` (an embedder failure, on_embedder_failure required: belay settings memory.on_embedder_failure keyword|off saves a choice for later runs, belay resume ${e.run_id} --embedder keyword|off resumes with one, or leave it paused)` : ''}`;
    default:
      return `${id('run', e.run_id)} ended, exit_reason ${P.v(e.exit_reason, 700)}`;
  }
}

function renderText(events, footer, gap = null) {
  const foot = [...(footer ? P.wrapLine('  ', footer) : []), ...(gap ? P.wrapLine('  ', P.clean(U.text(gap), 1200)) : [])];
  if (!events.length) return [gap ? '(no notices in what was read)' : '(no notices)', ...foot, ''].join('\n');
  const lines = events.flatMap((e) => P.wrapLine(`${P.iso(e.ts)}  ${e.kind.padEnd(18)}  `, `${summaryOf(e)} [${P.clean(e.source, 80)}]`));
  lines.push(...foot, '');
  return lines.join('\n');
}

// ---- command -------------------------------------------------------------------------------------

async function run(ctx) {
  const parsed = parseArgs(ctx.argv);
  if (parsed.error) return usageError(parsed.error);

  const found = C.discover(ctx.cwd);
  const dataDir = C.dataDirOf(found, ctx);

  const core = await openCore({ dataDir, caller: { role: 'operator', run_id: parsed.runId || 'cli', pid: process.pid } });
  try {
    return await core.readBatch(async () => { // one store copy for every read below
    const { chosen, source } = await P.chooseRun(core, parsed.runId);
    const notes = U.reader({ leaveOut: parsed.leaveOut }); // the memory reads may be refused where the others are not: the rest is still answered, and the gap is said
    const unembedded = await notes.read(() => core.memory.unembedded({}), null);
    const heldNotes = await notes.read(() => core.memory.held({ reports: true, reviews: true }), null, { optional: 'held notes' }); // one read: counts, unjudged reports and review claims
    const reviews = heldNotes && heldNotes.reviews ? { reviews: heldNotes.reviews } : null;
    if (!chosen) {
      if (!parsed.runId) {
        const events = ordered([...unembeddedEvents(unembedded, null), ...heldEvents(heldNotes, null), ...breakerEvents(heldNotes && heldNotes.breakers, null), ...reviewEvents(reviews, null), ...unjudgedEvents(heldNotes && heldNotes.unjudged_reports, null), ...strandedEvents(heldNotes && heldNotes.stranded, null)], parsed.since);
        const empty = { run_id: null, run_id_source: source, since: parsed.since, stall_ms: parsed.stallMs, events, count: events.length, ...notes.leftOut(), ...(notes.gap() ? { not_read: notes.gap() } : {}) };
        return { code: 0, text: renderText(events, parsed.leaveOut ? U.LEFT_OUT_TEXT : null, notes.gap()), json: empty };
      }
      const message = `no run row exists for ${parsed.runId}`;
      return { code: 1, text: `belay notices: ${P.clean(message)}\n`, json: { error: { code: 'E_NOT_FOUND', message, run_id: parsed.runId } } };
    }
    const { requests } = await core.permission.list({ run_id: chosen.id, states: ['pending'] });
    const { workers } = await core.worker.list({});
    const { tasks } = await core.task.list({});
    const { integrations } = await core.integration.list({}).catch((e) => { if (/no such table/i.test(String(e && e.message))) return { integrations: [] }; throw e; }); // a store from before the table has none; any other failure is the command's
    const { events: ledger } = await notes.read(() => core.memory.events({ run_id: chosen.id, kinds: ['wrapup', ...STAGE_KINDS, 'merge_checks', 'researcher_changed'] }), { events: [] });
    const { events: searchRows } = await notes.read(() => core.memory.events({ run_id: chosen.id, kinds: ['search'], search_failures: true }), { events: [] });
    const retro = retrievalEvents(chosen);
    // The wait rows of long queues, from the whole step log (paged: a wait keeps its first claim seq, so the oldest queue is not in the newest rows). A queue is named only while its step could still be taken.
    const queue = parsed.leaveOut ? [] : [...await queueFor(core, chosen, tasks), ...unassignedEvents(tasks, chosen.id)]; // both read the tasks' plan, which an unchecked reader is not shown
    const mcChanges = require('./notices-checks.cjs').changeEvents(ledger, chosen.id, Number(chosen.life_started_at) || 0);
    const events = ordered([
      ...permissionEvents(requests, chosen.id),
      ...workerEvents(workers.filter((w) => w.run_id === chosen.id), chosen.id, parsed.stallMs, dataDir),
      ...verdictEvents(tasks.filter((t) => t.run_id === chosen.id), chosen.id),
      ...fixCapEvents(tasks.filter((t) => t.run_id === chosen.id), chosen.id),
      ...require('./merge-attention.cjs').mark(require('./notices-merges.cjs').mergeEvents(integrations, chosen.id, { checksChanged: mcChanges.length > 0 }), integrations, tasks),
      ...mcChanges,
      ...require('./notices-instructions.cjs').instructionEvents(tasks, integrations, chosen.id),
      ...require('./notices-researcher.cjs').changeEvents(ledger, chosen.id),
      ...wrapupEvents(ledger, chosen.id),
      ...stageEvents(ledger, chosen.id),
      ...unembeddedEvents(unembedded, chosen.id),
      ...heldEvents(heldNotes, chosen.id),
      ...breakerEvents(heldNotes && heldNotes.breakers, chosen.id),
      ...reviewEvents(reviews, chosen.id),
      ...unjudgedEvents(heldNotes && heldNotes.unjudged_reports, chosen.id),
      ...strandedEvents(heldNotes && heldNotes.stranded, chosen.id),
      ...retro,
      ...searchLogEvents(searchRows, chosen.id, { heavyFallbackCodes: retro.filter((e) => e.kind === 'heavy_tier_fallback').map((e) => e.cause_code) }),
      ...queue,
      ...runEvents(chosen),
    ], parsed.since);
    const receipt = {
      run_id: chosen.id, run_id_source: source, since: parsed.since, stall_ms: parsed.stallMs,
      events, count: events.length, owner: core.ownerInfo(), search_log: searchLogState(chosen), ...notes.leftOut(), ...(notes.gap() ? { not_read: notes.gap() } : {}),
    };
    return { code: 0, text: renderText(events, parsed.leaveOut ? U.LEFT_OUT_TEXT : receipt.search_log === 'off' && searchWasInPlay(chosen) ? SEARCH_LOG_OFF_FOOTER : null, notes.gap()), json: receipt };
    });
  } catch (e) {
    return { code: 1, text: `belay notices: ${P.clean(e.message, 200)}\n`, json: { error: { code: e.code || 'E_INTERNAL', message: e.message } } };
  } finally {
    await core.close();
  }
}

module.exports = { run, unassignedEvents, fixCapEvents, retrievalEvents, heldEvents, breakerEvents, reviewEvents, unjudgedEvents, strandedEvents, stageEvents, wrapupEvents, verdictEvents, runEvents, queueEvents, queueFor, ordered, workerEvents, stallAge, renderText };
