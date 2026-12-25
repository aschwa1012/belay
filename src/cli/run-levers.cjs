'use strict';
// run-levers.cjs — ADR 0031 decisions 3, 5 and 6: the two run-spec levers (`max_fix_rounds`,
// `fix_cutoff`), their substitution into the orchestrator's prompt text, and the receipt's
// `review_rounds` audit. Used only by cmd-run.cjs.

const ML = require('../run/memory-levers.cjs');
const MN = require('../core/memory-notice.cjs'); // pure; the shared wording of the no-project notice
const ML_CORE = require('../core/memory-levers.cjs'); // pure: the removed-key messages

const FIX_CUTOFFS = ['orchestrator', 'cap-only'];
const DEFAULT_MAX_FIX_ROUNDS = 2;
const CONFLICT = require('../core/conflict-fix.cjs');
const DEFAULT_MAX_FOLLOW_UPS = 1; // ADR 0064 decision 5; 0 refuses every follow-up
const { DEFAULT_FIX_HARD_CAP, DEFAULT_SOURCE: HARD_CAP_DEFAULT_SOURCE } = require('../core/hard-cap.cjs'); // the default is recorded on the run, never enforced: past it a fix is made with a notice
const DEFAULT_FIX_CUTOFF = 'orchestrator';
const EM = require('../core/embedder-mode.cjs');
const DEFAULT_ON_EMBEDDER_FAILURE = EM.DEFAULT_MODE; // ADR 0034 decision 2, amendment 1
// The one sentence that asks the orchestrator for `memory_queries` at task creation. Its only reader is the first-message index
// (memory-preface.cjs), so it is told to the orchestrator only when that lever is on; off, the placeholder is ''
// and the prompt asks for nothing the run never reads.
const MEMORY_REPORT_LINE = ' If a note is wrong, out of date or contradicted by the evaluation of a task or the code, report it with `mcp__belay__memory_report` and say why (it holds the note for the archive review); you need not wait for the user.';
// The Rules of thumb line for a run with the permission channel on (run lever permission_prompt); '' otherwise.
const PERMISSION_LINE = '- Answer permission requests (`mcp__belay__permission_list`, `mcp__belay__permission_decide`) only when the request is inside the plan.\n';
// ADR 0047 amendment (2026-10-22), decision 7: in a notes run the orchestrator's memory bullet says four things, and a run outcome is a summary. The
// template keeps the text a run without notes always had, between {{memory_use}} ... {{/memory_use}} (and {{memory_outcome}} ... {{/memory_outcome}}); a run
// with notes replaces the span, a run without drops only the markers (the base text of each span is what a run with notes off is told: search, and no store).
const MEMORY_USE_NOTES = [
  "- Use belay's notes yourself.",
  '  - Search before you plan: before you create any task, call `mcp__belay__memory_search` with a `query` on the brief\'s subject and no namespace (it searches the',
  "    project's notes) and use what it returns in your plan and prompts (empty on a first run is normal).",
  '  - Store a note only for what the code and the markdown of the project cannot tell the next run and it would trip on: `mcp__belay__memory_store` with `namespace: "project"`',
  '    and `kind`, `title`, `when`, `basis` (and `evidence` when you observed it). Nothing is the normal answer.',
  '  - Record your decisions and the outcome with `namespace: "summary"` (a `title` and `text`); they are found on demand with `mcp__belay__memory_summaries`.',
  '  - Never tell a worker to write memory with `memory_store`: what it learns that is worth keeping goes in the `notes` of its `lease_release`.',
].join('\n');
const MEMORY_OUTCOME_NOTES = 'record the outcome with `namespace: "summary"`, ';
const MEMORY_QUERIES_LINE = ' Also give `memory_queries`: 2 to 4 short search lines (each under 160 bytes) naming the commands, files, symbols or behaviours the work touches, so a worker spawned or relaunched for the task is shown the project notes that match.';

// The time-bound condition is observable only if the orchestrator is told the bound and can read elapsed time. `belay run` renders the run's
// start and deadline into it as absolute UTC times (`opts.startedAt`), so the rule carries them through a compaction and needs no call the
// model must remember; it reads the time now from a shell (`date -u`). An orchestrator that waits by the wake has no wait answer to
// read elapsed time from (ADR 0037 amendment 7). A pause stops the run's clock (ADR 0023 amendment 3), so the deadline moves later by it.
// Without a start (a prompt check, not a launch) the times are left out. Written in from timeout_ms and dropped when that is 0.
// `mode` is 'headless' (the default, byte-identical to before) or 'interactive' (ADR 0037 decision 4: the run
// does not end, so the stop is: stop, record the outcome, tell the user, then wait).
function cutoffRule(fixCutoff, timeoutMs, mode = 'headless', startedAt = null) {
  if (fixCutoff === 'cap-only') return 'Do not stop fix rounds before the fix-round limit.';
  const timeCond = timeoutMs > 0
    ? `; the run's time bound (${timeoutMs} ms from its start${Number.isFinite(startedAt) ? `, ${new Date(startedAt).toISOString()}, so ${new Date(startedAt + timeoutMs).toISOString()}, later by any time the run is paused` : ''}) is near, judged by the time now (\`date -u\` in a shell)`
    : '';
  const then = mode === 'interactive'
    ? 'Then stop, record the outcome, tell the user the open blocking findings with the condition and its evidence, and wait for them.'
    : 'Then end the run and name the open blocking findings for the user, with the condition and its evidence.';
  return 'You may stop fix rounds before the fix-round limit only when one of these holds: the same blocking finding '
    + 'survived a fix round; a fix round introduced a new regression; the fix needs files outside the task\'s '
    + `owned set${timeCond}. ${then} Never report a refuted step as passing or mark it done.`
    + (timeoutMs > 0 ? '' : ' The run has no time bound.');
}

// The memory block a run uses: the config file's `memory` block as project defaults, the run spec's own block over it
// key by key. `config` is { path, memory } or null. Returns { block, sources } or { error }; `sources` names, for every
// lever, 'default', the config path or 'spec'. The merged block is validated once, by parseMemoryBlock, in parseLevers.
//
// Two settings traps (audit L23). A spec whose `memory` is an explicit null says "no memory block": every lever at its
// default, the config's block not inherited (an absent `memory` inherits it; `{}` is an empty override and inherits too). And a spec that
// turns `notes` off drops the levers it would inherit from the config that need notes (notes_sink and
// archive_review_auto), rather than being refused for levers it never wrote; `dropped` names them. A dependent the spec itself sets is still refused.
function mergeMemory(specBlock, config) {
  if (specBlock === null) {
    const sources = {};
    for (const k of Object.keys(ML.DEFAULTS)) sources[k] = 'default';
    return { block: undefined, sources, fromConfig: false, defaultsOnly: true };
  }
  const cfg = config && config.memory !== undefined && config.memory !== null ? config.memory : null;
  if (cfg !== null && (typeof cfg !== 'object' || Array.isArray(cfg))) return { error: `${config.path}: memory must be an object` };
  const own = specBlock !== undefined && specBlock !== null && typeof specBlock === 'object' && !Array.isArray(specBlock) ? specBlock : null;
  if (own === null && specBlock !== undefined && specBlock !== null) return { block: specBlock, sources: null }; // not an object: parseMemoryBlock says so
  const block = { ...(cfg || {}), ...(own || {}) };
  const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
  const dropped = [];
  if (cfg !== null && own !== null && own.notes === false) {
    for (;;) { // one dependent at a time: parseMemoryBlock names the first lever that needs notes
      const bad = /^memory[.]([a-z_]+) needs memory[.]notes$/.exec((ML.parseMemoryBlock(block).error) || '');
      if (!bad || has(own, bad[1]) || !has(cfg, bad[1])) break;
      delete block[bad[1]]; dropped.push(bad[1]);
    }
  }
  const sources = {};
  for (const k of Object.keys(ML.DEFAULTS)) sources[k] = has(own, k) ? 'spec' : has(cfg, k) && !dropped.includes(k) ? config.path : 'default';
  return { block: cfg === null && own === null ? undefined : block, sources, fromConfig: cfg !== null && Object.keys(cfg).length > 0, ...(dropped.length ? { dropped } : {}) };
}

// Returns { max_fix_rounds, fix_cutoff, on_embedder_failure, fix_hard_cap, fix_hard_cap_source[, warnings] } or { error }.
// { name, source } when this run's project is to be derived, else null. Needs `opts.projectDir` (a prompt check or a test that gives none derives nothing).
function deriveProject(spec, merged, opts) {
  if (!opts.projectDir || !merged.sources || spec.memory === null) return null;
  if (spec.memory === undefined && opts.config && opts.config.memory === null) return null;
  const b = merged.block;
  if (b !== undefined && (typeof b !== 'object' || b === null || Array.isArray(b))) return null;
  if (b && (Object.prototype.hasOwnProperty.call(b, 'project') || b.notes === false || b.redact === false)) return null;
  return require('./default-project.cjs').derive(opts.projectDir);
}

function parseLevers(spec, opts = {}) {
  let maxFixRounds = DEFAULT_MAX_FIX_ROUNDS;
  if (spec.max_fix_rounds !== undefined) {
    const v = spec.max_fix_rounds;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
      return { error: 'max_fix_rounds must be a non-negative integer' };
    }
    maxFixRounds = v;
  }
  let maxFollowUps = DEFAULT_MAX_FOLLOW_UPS;
  if (spec.max_follow_ups !== undefined) {
    const v = spec.max_follow_ups;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return { error: 'max_follow_ups must be a non-negative integer' };
    maxFollowUps = v;
  }
  let maxConflictRounds = CONFLICT.DEFAULT_MAX_CONFLICT_ROUNDS;
  if (spec.max_conflict_rounds !== undefined) {
    const v = spec.max_conflict_rounds;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return { error: 'max_conflict_rounds must be a non-negative integer' };
    maxConflictRounds = v;
  }
  // ADR 0031 amendment 3: the user's fix_hard_cap wins (null says no cap); unset, a run with no time bound (timeout_ms 0, the default) gets
  // DEFAULT_FIX_HARD_CAP and a run with a timeout gets none. The source is recorded beside the cap.
  // The time bound is run-spec.cjs's parsed number when it is given (a numeric string counts), else the raw key, 0 when absent.
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : (spec.timeout_ms === undefined ? 0 : Number(spec.timeout_ms));
  let fixHardCap = null, fixHardCapSource = null;
  if (spec.fix_hard_cap !== undefined) {
    const v = spec.fix_hard_cap;
    if (v !== null && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)) return { error: 'fix_hard_cap must be a non-negative integer, or null for no cap' };
    fixHardCap = v; fixHardCapSource = 'run spec';
  } else if (!(timeoutMs > 0)) { fixHardCap = DEFAULT_FIX_HARD_CAP; fixHardCapSource = HARD_CAP_DEFAULT_SOURCE; }
  let fixCutoff = DEFAULT_FIX_CUTOFF;
  if (spec.fix_cutoff !== undefined) {
    if (!FIX_CUTOFFS.includes(spec.fix_cutoff)) {
      return { error: `fix_cutoff must be one of ${FIX_CUTOFFS.join(', ')}` };
    }
    fixCutoff = spec.fix_cutoff;
  }
  // ADR 0034 amendment 1: the run spec's own on_embedder_failure wins, then the memory block's, then the config file's
  // (`opts.config.memory`, discovered by the caller), then the default. The old values stop and continue are accepted as required and keyword.
  let onEmbedderFailure = DEFAULT_ON_EMBEDDER_FAILURE;
  const memGiven = spec.memory && typeof spec.memory === 'object' ? spec.memory.on_embedder_failure : undefined;
  const given = spec.on_embedder_failure !== undefined ? ['on_embedder_failure', spec.on_embedder_failure]
    : memGiven !== undefined ? ['memory.on_embedder_failure', memGiven] : null;
  if (given) {
    const m = EM.normalize(given[1]);
    if (m === null) return { error: `${given[0]} must be one of ${EM.describe()}` };
    onEmbedderFailure = m;
  } else if (spec.memory !== null && opts.config && opts.config.memory && opts.config.memory.on_embedder_failure !== undefined) { // an explicit `memory: null` inherits nothing from the config
    onEmbedderFailure = EM.normalize(opts.config.memory.on_embedder_failure) || DEFAULT_ON_EMBEDDER_FAILURE; // a bad config value is refused by parseMemoryBlock below
  }
  const out = { max_fix_rounds: maxFixRounds, max_follow_ups: maxFollowUps, max_conflict_rounds: maxConflictRounds, fix_cutoff: fixCutoff, on_embedder_failure: onEmbedderFailure };
  out.fix_hard_cap = fixHardCap; out.fix_hard_cap_source = fixHardCapSource; // null: no cap
  // A removed key (headless sessions compact natively): null is ignored with a warning that names it, anything else is refused before the run starts.
  if (spec.compact_at_tokens !== undefined) {
    if (spec.compact_at_tokens !== null) return { error: 'compact_at_tokens was removed and cannot be turned on (headless sessions compact on their own): delete the key' };
    out.warnings = ['compact_at_tokens was removed and is ignored (headless sessions compact on their own); delete the key'];
  }
  // ADR 0058 decision 8: off by default, and absent from the levers (and the receipt) unless the spec turns it on.
  if (spec.stop_idle_on_done !== undefined && typeof spec.stop_idle_on_done !== 'boolean') return { error: 'stop_idle_on_done must be true or false' };
  if (spec.stop_idle_on_done === true) out.stop_idle_on_done = true;
  // The most task evaluations (release-time, called, and integration re-runs) the store owner runs at once; absent unless set, so a run without it has the receipt it always had.
  if (spec.max_parallel_evaluations !== undefined) {
    const v = spec.max_parallel_evaluations;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) return { error: 'max_parallel_evaluations must be a positive integer' };
    out.max_parallel_evaluations = v;
  }
  // ADR 0020 decision 1 as amended: the permission tools are listed to the orchestrator, and their prompt line given, only for a run that turns the channel on.
  if (spec.permission_prompt !== undefined && typeof spec.permission_prompt !== 'boolean') return { error: 'permission_prompt must be true or false' };
  if (spec.permission_prompt === true) out.permission_prompt = true;
  // Merging into a branch the user owns: "ask" (the default; absent from the levers unless the spec says it) or "allowed". Fixed for the run.
  if (spec.merge_into !== undefined && spec.merge_into !== 'ask' && spec.merge_into !== 'allowed') return { error: 'merge_into must be "ask" or "allowed"' };
  if (spec.merge_into !== undefined) out.merge_into = spec.merge_into;
  // Merging another run's tasks, or into another run's integrate branch: off unless the spec says true. Fixed for the run.
  if (spec.cross_run_merge !== undefined && typeof spec.cross_run_merge !== 'boolean') return { error: 'cross_run_merge must be true or false' };
  if (spec.cross_run_merge === true) out.cross_run_merge = true;
  if (spec.allow_commit_attribution !== undefined && typeof spec.allow_commit_attribution !== 'boolean') return { error: 'allow_commit_attribution must be true or false' };
  if (spec.allow_commit_attribution === true) out.allow_commit_attribution = true;
  if (spec.max_parallel_builds !== undefined) { // ADR 0074 amendment 4: the cap on a plan's builds in flight; unset, the executor's default (10)
    const v = spec.max_parallel_builds;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) return { error: 'max_parallel_builds must be a positive integer' };
    out.max_parallel_builds = v;
  }
  if (spec.silent_after_ms !== undefined) { // ADR 0074 amendment 17: how long a worker's stream may be quiet, with no tool call open, before belay calls it silent; unset, 300000
    const v = spec.silent_after_ms;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 180000 || v > 3600000) return { error: 'silent_after_ms must be a whole number of milliseconds from 180000 to 3600000 (a lower value would restart a healthy worker that is writing a large file: its tool input streams no event for about 2 s per KB)' };
    out.silent_after_ms = v;
  }
  // ADR 0054 amendment 1: the run close deletes the reviewers' scratch folders; this opt-in keeps them. Absent unless on.
  if (spec.keep_review_scratch !== undefined && typeof spec.keep_review_scratch !== 'boolean') return { error: 'keep_review_scratch must be true or false' };
  if (spec.keep_review_scratch === true) out.keep_review_scratch = true;
  // ADR 0065 amendment 4: the close removes the finished task and integration trees; this opt-in keeps them all. Absent unless on.
  if (spec.keep_task_worktrees !== undefined && typeof spec.keep_task_worktrees !== 'boolean') return { error: 'keep_task_worktrees must be true or false' };
  if (spec.keep_task_worktrees === true) out.keep_task_worktrees = true;
  // ADR 0041 decision 1: the memory block. Present on the result only when it differs from the defaults, so a
  // run without it has the levers, the receipt and the run row it always had.
  // The config's `memory` block is the project default under the spec's own (opts.config = { path, memory }).
  const merged = mergeMemory(spec.memory, spec.memory === null ? null : opts.config); // `memory: null` inherits no config
  if (merged.error) return { error: merged.error };
  // ADR 0041 amendment (ADR 0088): a run that names no project and has not turned notes off takes one from the project folder (the git remote, else
  // the folder name). An explicit setting always wins: a project, `notes: false`, `redact: false`, `memory: null`, or a config whose memory is null.
  const derived = deriveProject(spec, merged, opts);
  if (derived) {
    merged.block = { ...(merged.block || {}), project: derived.name };
    merged.sources.project = `derived: ${derived.source}`;
  }
  const mem = ML.parseMemoryBlock(merged.block);
  if (mem.error) return { error: merged.fromConfig ? `${mem.error} (memory defaults come from ${opts.config.path}, the spec's own memory block over them)` : mem.error };
  // on_embedder_failure is resolved above (spec top level, spec memory block, config, default) and recorded on its own: the
  // run's memory_levers never carries it, so the row cannot contradict the receipt, a config that sets only this lever does not
  // make every run row carry memory_levers, and an older core (which refuses the unknown key) still reads the block.
  const recorded = { ...mem.value }; delete recorded.on_embedder_failure;
  if (merged.sources) merged.sources.on_embedder_failure = given ? 'spec' : (spec.memory !== null && opts.config && opts.config.memory && opts.config.memory.on_embedder_failure !== undefined ? opts.config.path : 'default');
  if (!ML.isDefault({ ...ML.DEFAULTS, ...recorded })) {
    out.memory_levers = recorded;
    if (merged.sources) out.memory_sources = merged.sources; // each lever's origin; absent for a default block, like memory_levers
  }
  // A removed key the spec or the config still sets is ignored; `belay run` prints each one, naming the key and where it was set. Absent when there is none, so the receipt of an ordinary run is unchanged.
  if (mem.ignored) {
    const own = spec.memory && typeof spec.memory === 'object' ? spec.memory : {};
    const placeOf = (k) => (Object.prototype.hasOwnProperty.call(own, k) ? 'the spec' : opts.config.path);
    out.memory_warnings = [...new Set(mem.ignored.map(placeOf))].flatMap((p) => ML_CORE.ignoredMessages(mem.ignored.filter((k) => placeOf(k) === p)).map((m) => `${m} (set in ${p})`));
  }
  if (derived) out.memory_project = { name: derived.name, source: derived.source, derived: true }; // the receipt names the project and where it came from
  // Notes default on but need a project: say so when there is none. Not enumerable, so the receipt is unchanged; `belay run` prints it.
  // An explicit `memory: null` is silent, whether the spec says it or the config file does (an inherited one, unless the spec's own block overrides it).
  const off = spec.memory === null || (spec.memory === undefined && !!opts.config && opts.config.memory === null);
  Object.defineProperty(out, 'memory_notice', { value: MN.noticeFor(off ? null : merged.block), enumerable: false });
  if (merged.dropped) out.memory_dropped = merged.dropped; // config levers a spec's `notes: false` left out, so the receipt says what did not apply
  const bud = require('./run-budget-levers.cjs').applyBudget(out, spec, opts); // the run's dollar budget; turns the usage ledger on
  if (bud.error) return bud;
  const pol = require('./run-policy-levers.cjs').applyPolicy(out, spec, opts); // the user's default task plan (ADR 0071)
  if (pol.error) return pol;
  const mc = require('./run-merge-checks-levers.cjs').applyMergeChecks(out, spec, opts); // the commands every integration of the run must pass
  if (mc.error) return mc;
  return out;
}

// The columns run.attach records for the memory levers. A default block records explicit nulls, never nothing: run.attach carries
// an absent field forward from an unended epoch (a rule meant for the orchestrator's own adapter), so a re-run over a run that
// never ended would otherwise inherit the previous run's levers and project (audit D55).
function attachMemory(levers) {
  const m = levers && levers.memory_levers;
  const memory_notice = levers && levers.memory_notice ? levers.memory_notice.code : null; // the run records its own notice (status and the panel read it)
  return m ? { memory_levers: JSON.stringify(m), project: m.project === undefined ? null : m.project, memory_notice } : { memory_levers: null, project: null, memory_notice };
}

// The memory levers that differ from the defaults a run really gets, as `name value` pairs (the project is named on its own); the full block is
// the receipt's `levers.memory_levers`, so nothing printed here is lost to --json. The defaults are the core's own resolution for a block that
// holds only this block's project (notes and the first-message index follow it), so the line cannot drift from the core.
function memoryChanged(block) {
  const out = [];
  const given = block && block.project != null && block.redact !== false ? { project: block.project } : {};
  const base = ML.parseMemoryBlock(given).value;
  for (const [k, v] of Object.entries(block || {})) {
    if (k === 'project') continue;
    if (v !== base[k]) out.push(`${k} ${v}`);
  }
  return out;
}

// The receipt line's suffix, empty for a default block.
function memoryText(levers) {
  const changed = levers && levers.memory_levers ? memoryChanged(levers.memory_levers) : [];
  return (levers && levers.memory_project ? `; project ${levers.memory_project.name} (derived from ${levers.memory_project.source})` : '') + (changed.length ? `; memory levers that differ from the defaults: ${changed.join(', ')}` : '') + (levers && levers.memory_dropped ? `; config levers dropped by notes false: ${levers.memory_dropped.join(', ')}` : '');
}

// A prompt without a placeholder passes through unchanged.
// Returns { text, substituted: { max_fix_rounds, fix_cutoff_rule } }, the replacement counts.
// `opts.mode` is 'headless' (default) or 'interactive'; it selects the wording of the cutoff rule only.
// The template's header markers are for belay, not the model: `<!-- belay-prompt X.Y.Z -->` (run-prompt-check.cjs) and `<!-- belay-mode: ... -->`
// (run-interactive.cjs) are read from the template or the operator's copy before this runs. The shipped title line that carries the first
// is dropped whole; a copy's own title keeps its words and loses only the comment. Applied to the rendered prompt, never to the file.
function stripMarkers(text) {
  return String(text)
    .replace(/^# Orchestrator prompt template[ \t]*<!--\s*belay-prompt\s+[\d.]+\s*-->[ \t]*\r?\n(\r?\n)?/, '')
    .replace(/[ \t]*<!--\s*belay-prompt\s+[\d.]+\s*-->/, '')
    .replace(/^[ \t]*<!--\s*belay-mode:[^>]*-->[ \t]*\r?\n(\r?\n)?/m, '');
}

// ADR 0037 amendment 8: the orchestrator is told the run's plan, the one every work task takes at create unless it states its own (run-policy-levers.cjs).
// With a plan it carries the plan-first directive (plan the work, then go hands off); without one, the flow where the orchestrator takes each step.
const PLAN_FIRST = 'Plan the work first: preview and size the batch (see Tasks), then create every work task with `task_create`, an independent one with `worktree: true`, and a dependent one with its `depends_on` and no tree (belay cuts its tree from `belay/integrate/<run>` once its dependencies are merged, so they are in it). Then end your turn and rely on the wakes: act on an exception, and on the done wake decide whether you are done. Do not spawn or assign a task whose plan builds it; handle a step yourself only when you have a specific reason, and say why in your reply to the user. If a worker the plan gave a task dies, belay restarts it once; you are woken only if that did not work, and then restart it or assign the task yourself.';
const NO_PLAN = 'This run has no run plan: a task has a plan only if you give it a `policy`; otherwise you assign, review, fix and merge it yourself.';
function runPlanLine(levers) {
  const p = levers && levers.policy_default;
  if (!p || typeof p !== 'object' || !Object.keys(p).length) return NO_PLAN;
  return `This run's plan, which every work task you create takes unless you give it a \`policy\` of its own (a field you leave out takes this plan; a field set to null keeps that step yours) or \`policy: null\`, is \`${JSON.stringify(p)}\`. ${PLAN_FIRST}`;
}

// The bullet after the memory bullet of "Your role", from two facts: the orchestrator's worker surface (`pass` or `locked`, from
// pass-orchestrator.cjs modeFor over the run's agent defaults) and whether the run has notes. Locked says nothing, and the
// template renders as if the placeholder were not there. Each text starts with a newline so it is a bullet of its own. belay does not read
// the user's own Claude Code settings: a user who switched auto memory off there is told "unless", not a falsehood.
const AUTO_MEMORY_NOTES = "\n- You also have Claude Code's own memory (auto memory), unless the user has switched it off in Claude Code; workers do not. Keep there the big ideas the development should remember for later: its direction and the decisions behind it. Put a gotcha or a niche fact that a later worker may need for its own task in a belay note, where workers find it. belay does not see, review or remove what you write in your own memory.";
const AUTO_MEMORY_PLAIN = "\n- Claude Code's own memory (auto memory) is on for you unless the user has switched it off in Claude Code.";
function autoMemoryLine(surface, notesOn) {
  if (surface !== 'pass') return '';
  return notesOn ? AUTO_MEMORY_NOTES : AUTO_MEMORY_PLAIN;
}

// `opts.orchestratorSurface` is 'pass' or 'locked' (absent: locked), for {{auto_memory_line}}.
function substituteLevers(text, levers, timeoutMs = 0, opts = {}) {
  const rule = cutoffRule(levers.fix_cutoff, timeoutMs, (opts && opts.mode) || 'headless', opts && Number.isFinite(opts.startedAt) ? opts.startedAt : null);
  const a = String(text).split('{{run_plan}}').join(runPlanLine(levers) + require('./run-merge-checks-levers.cjs').mergeChecksLine(levers)).split('{{max_fix_rounds}}');
  const b = a.join(String(levers.max_fix_rounds)).split('{{fix_cutoff_rule}}');
  const withRule = b.join(rule).split('{{max_conflict_rounds}}').join(String(levers.max_conflict_rounds != null ? levers.max_conflict_rounds : CONFLICT.DEFAULT_MAX_CONFLICT_ROUNDS));
  const notesOn = !!(levers.memory_levers && levers.memory_levers.notes);
  const spans = { memory_use: 0, memory_outcome: 0 };
  const span = (t, name, replacement) => {
    const open = `{{${name}}}`, close = `{{/${name}}}`;
    const parts = t.split(open);
    let out = parts[0];
    for (const rest of parts.slice(1)) {
      const at = rest.indexOf(close);
      if (at < 0) { out += rest; continue; } // an unclosed marker is left as written
      spans[name] += 1;
      out += (notesOn ? replacement : rest.slice(0, at)) + rest.slice(at + close.length);
    }
    return out;
  };
  const spanned = span(span(withRule, 'memory_use', MEMORY_USE_NOTES), 'memory_outcome', MEMORY_OUTCOME_NOTES);
  const autoText = autoMemoryLine(opts && opts.orchestratorSurface, notesOn); // set by the launch from the orchestrator's setting, never by a session
  const am = spanned.split('{{auto_memory_line}}');
  const dd = am.join(autoText).split('{{docs_dir}}');
  const r = (dd.length > 1 ? dd.join(require('./run-brief.cjs').docsDir()) : dd[0]).split('{{memory_report_line}}'); // the folder is looked up only when the template has the placeholder
  const q = r.join(notesOn ? MEMORY_REPORT_LINE : '').split('{{memory_queries_line}}');
  const queriesOn = !!(levers.memory_levers && levers.memory_levers.first_message_index);
  const permOn = levers.permission_prompt === true;
  const pl = q.join(queriesOn ? MEMORY_QUERIES_LINE : '').split('{{permission_line}}');
  const rendered = pl.join(permOn ? PERMISSION_LINE : '');
  const substituted = { max_fix_rounds: a.length - 1, fix_cutoff_rule: b.length - 1 };
  if (queriesOn) substituted.memory_queries_line = q.length - 1;
  if (permOn) substituted.permission_line = pl.length - 1;
  if (dd.length > 1) substituted.docs_dir = dd.length - 1;
  if (autoText && am.length > 1) substituted.auto_memory_line = am.length - 1;
  if (notesOn) {
    substituted.memory_report_line = r.length - 1;
    if (spans.memory_use) substituted.memory_use = spans.memory_use;
    if (spans.memory_outcome) substituted.memory_outcome = spans.memory_outcome;
  }
  return { text: rendered, substituted };
}

// The number of this run's tasks whose acceptance.verdict is true, read from the store, or
// { value: null, reason } when the read fails.
async function countReviewRounds(core, runId) {
  try {
    const out = await core.task.list({});
    let n = 0;
    for (const t of out.tasks || []) {
      if (t.run_id !== runId) continue;
      let acc = t.acceptance;
      if (typeof acc === 'string') { try { acc = JSON.parse(acc); } catch { acc = null; } }
      if (acc && acc.verdict === true) n += 1;
    }
    return { value: n, reason: null };
  } catch (e) {
    return { value: null, reason: `task.list failed: ${(e && e.message) || String(e)}` };
  }
}

module.exports = { runPlanLine, PLAN_FIRST, NO_PLAN, stripMarkers, MEMORY_REPORT_LINE, MEMORY_QUERIES_LINE, MEMORY_USE_NOTES, MEMORY_OUTCOME_NOTES, mergeMemory, parseLevers, attachMemory, memoryText, substituteLevers, countReviewRounds, cutoffRule, FIX_CUTOFFS };
