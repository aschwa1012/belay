'use strict';
// cmd-worktree.cjs — ADR 0053 decision 7, the operator's hand on belay's worktrees. Serves two commands, told apart by
// ctx.command as cmd-decide.cjs serves approve and deny:
//   worktree   (mode W) create|remove|merge: a store client as role operator, so a cleanup after a run has ended still works;
//              the write goes to the live owner, or elects one on demand (no daemon: it leaves when its last client does).
//   worktrees  (mode R) the tasks' recorded worktrees and the integration rows, read from the store or its copy; no git runs.
// The contract is in src/cli/belay.cjs: run(ctx) -> { code, text, json }, never printing, never calling process.exit.

const fs = require('node:fs');
const path = require('node:path');
const C = require('./config.cjs');
const { keptHint } = require('./prune-hint.cjs');

const USAGE = {
  worktree: 'usage: belay worktree create <task-id> [--base <ref>] [--branch <name>] [--repo <dir>] [--no-junction]\n'
    + '       belay worktree remove <task-id> [--force] [--delete-branch]\n'
    + '       belay worktree remove --integration <id> [--force] [--take-over]\n'
    + '       belay worktree merge <task-id>... [--into <branch>] [--base <ref>] [--no-evaluate] [--take-over]\n'
    + '         without --into: the branch of the run the tasks belong to, belay/integrate/<run id>\n'
    + '       belay worktree prune [--run <id>] [--landed-on <ref>] [--yes] [--drop-pins]\n',
  worktrees: 'usage: belay worktrees [run-id] [--all] [--data <dir>] [--json]\n',
};

const usageError = (command, message) => ({ code: 2, text: `belay ${command}: ${message}\n\n${USAGE[command]}`, json: { error: message } });

const VALUE = new Set(['--base', '--branch', '--repo', '--into', '--integration', '--run', '--landed-on']);
const FLAG = new Set(['--force', '--delete-branch', '--no-evaluate', '--no-junction', '--all', '--take-over', '--yes', '--drop-pins']);

// The options each write verb reads. The parser knows the union; a verb given an option outside its own
// set would drop it silently, so the verb refuses it instead.
const TAKES = {
  create: ['base', 'branch', 'repo', 'no-junction'],
  'remove-task': ['force', 'delete-branch'],
  'remove-integration': ['integration', 'force', 'take-over'],
  merge: ['into', 'base', 'no-evaluate', 'take-over'],
  prune: ['run', 'landed-on', 'yes', 'drop-pins'],
};

function foreignOption(sub, opts) {
  const key = sub === 'remove' ? (opts.integration ? 'remove-integration' : 'remove-task') : sub;
  const takes = TAKES[key];
  if (!takes) return null;
  const bad = Object.keys(opts).find((k) => !takes.includes(k));
  if (!bad) return null;
  const label = key === 'remove-integration' ? 'remove --integration' : key === 'remove-task' ? 'remove <task-id>' : key;
  return `--${bad} is not an option of worktree ${label}; it takes ${takes.map((t) => `--${t}`).join(', ')}`;
}

function parse(argv) {
  const opts = {}, rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (VALUE.has(a)) {
      const v = argv[i += 1];
      if (v === undefined || v.startsWith('-')) return { error: `${a} needs a value` };
      opts[a.slice(2)] = v;
    } else if (FLAG.has(a)) opts[a.slice(2)] = true;
    else if (typeof a === 'string' && a.startsWith('-')) return { error: `unknown option ${a}` };
    else rest.push(a);
  }
  return { opts, rest };
}

function failure(command, e) {
  const error = { code: e.code || 'E_INTERNAL', message: e.message, detail: e.detail };
  return { code: 1, text: `belay ${command}: ${error.code}: ${e.message}\n`, json: { error } };
}

const wtLine = (t) => {
  const w = t.worktree;
  return `task ${t.id} (${t.state}): ${w.removed_at ? 'removed' : w.path} branch ${w.branch} base ${String(w.base_sha).slice(0, 12)}`;
};

// What a hand merge accepted, as the operator sees it: the review state of each task it landed, and that the run's merge checks
// were not run (only when none of the checks it ran is a run-level one). A merge that hands back an earlier merge a run's plan made
// (`existing`) landed nothing now and ran those checks then, so it prints neither line. `who` maps a refuting review's id to the
// worker that gave the verdict.
// A prepared merge landed nothing, so its tasks are `prepared_tasks` (write, below): the user reads their review state before landing them.
function skippedLines(r, who) {
  if (r.existing) return [];
  const landed = isPrepared(r) ? r.prepared_tasks || [] : r.merged.filter((m) => m.by_this_call !== false && !m.already);
  if (!landed.length) return [];
  const word = (m) => {
    const v = m.review_at_merge;
    if (!v || !v.state) return 'not reviewed';
    if (v.unreviewed_fix) return `held, but not for fix ${v.unreviewed_fix}`; // the record says pending then: the hold does not cover the fix
    if (v.state === 'holds') return 'held';
    if (v.state === 'refuted') return `refuted by ${who.get(v.review_id) || `review ${v.review_id}`}`;
    return 'review not decided';
  };
  const forRun = !!r.checks && !!r.run_id && r.into_branch === `belay/integrate/${r.run_id}`; // made for the run: its merge checks ran with these, if it names any
  const ranRunChecks = forRun || (r.checks || []).some((c) => c.run_level);
  return [`  review at merge: ${landed.map((m) => `${m.task_id} ${word(m)}`).join('; ')}`, ...(ranRunChecks ? [] : ["  the run's merge checks were not run"])];
}

// The branch is checked out, so the merge was built and kept for the user to take; the branch itself did not move.
const isPrepared = (r) => r.applied === 'prepared' && !!r.prepared;

function mergeText(r, who = new Map()) {
  const p = isPrepared(r) ? r.prepared : null;
  const head = p ? `integration ${r.id} into ${r.into_branch}: prepared, not merged. ${r.into_branch} did not move, because it is checked out${p.checkout ? ` at ${p.checkout}` : ''}`
    : `integration ${r.id} into ${r.into_branch} at ${r.worktree}: ${r.state}`;
  const ready = p ? [`  prepared ${p.task_ids.join(', ')} in commit ${p.sha}`] : [];
  const land = p ? [`  to land it, run${p.checkout ? ` in ${p.checkout}` : ''}: ${p.ff_command}`, `  git refuses that line once ${r.into_branch} has moved (another merge, a commit of yours): then run this belay command again for a new one`] : [];
  const unmoved = !p && r.target === 'user' && r.state === 'evaluated' && r.applied === 'none' && r.error && r.error.message ? [`  ${r.error.message}`] : [];
  const treeLeft = [r.error && r.error.tree_not_removed, r.removal && r.removal.leftover_note].filter(Boolean).map((n) => `  the temporary tree: ${n}`);
  const merged = r.merged.map((m) => `  merged ${m.task_id} (${m.branch})${m.already ? ' already' : ''}`);
  const stop = r.state === 'conflict' ? [`  conflict in task ${r.conflict.task_id}: ${r.conflict.files.join(', ')}; merge aborted, tree ${r.conflict.tree_clean ? 'clean' : 'NOT clean'}`]
    : r.state === 'failed' ? [`  failed: ${r.error && r.error.message}`] : [];
  const missed = (r.not_merged || []).map((m) => `  not merged ${m.task_id} (${m.reason})`);
  // A stopped integration still checks what landed before it, so the checks print whatever the state.
  const checks = r.checks ? [...r.checks.map((c) => `  ${c.passed ? 'pass' : c.not_finished ? 'UNFINISHED' : 'FAIL'} ${c.argv.join(' ')} (${c.task_ids.join(',')})${c.timed_out && c.passed === false ? `: ${require('../core/failing-check.cjs').limitWords(c)}` : ''}`), `  passed: ${r.passed}`]
    : p ? ['  no checks ran on it'] : r.merged.length && r.state !== 'merging' ? [`  ${['merged', 'evaluated'].includes(r.state) ? 'merged, not checked' : 'merged work unchecked'}`] : [];
  const files = r.check_leftovers ? [`  ${require('./notices-merges.cjs').leftWords(r.check_leftovers)}`] : [];
  return [head, ...ready, ...merged, ...skippedLines(r, who), ...stop, ...missed, ...checks, ...files, ...unmoved, ...treeLeft, ...land, ''].join('\n');
}

// The folders of a tree that are still on disk: its own path, and the private name a removal gives it first (tree-aside.cjs).
function leftAt(treePath) {
  const { isAsideOf } = require('../core/tree-aside.cjs'), dir = path.dirname(treePath);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* no folder: nothing is left */ }
  return names.map((n) => C.fwd(path.join(dir, n))).filter((p) => p === C.fwd(treePath) || isAsideOf(p, treePath));
}

// What a removal did. Files left on disk are not a removal: the text names them and the exit is 1. belay has recorded the removal by then, so a
// repeat finds nothing to remove and the rest is the user's to delete. A link still in the folder is named first: a recursive delete can go through it.
function removedResult(what, row, tree, branch, tail) {
  const m = row.removal || {};
  if (m.already) {
    const still = tree.leftover ? leftAt(tree.path) : []; // that removal left files: said here too, while they are there
    return { code: still.length ? 1 : 0, text: `${what}: its worktree was already removed, through task ${m.removed_through}${still.length ? `, but NOT fully: files are left on disk at ${still.join(' and ')}` : ''}\n`, json: row };
  }
  const pin = m.kept_by ? `head pinned as ${m.kept_by.ref}; ` : '';
  if (m.leftover) {
    const links = (tree.junctions || []).map((j) => j.path).filter((p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } });
    const hand = `delete what is left by hand once no program uses it${links.length ? `, and first take out the link(s) ${links.join(', ')}, not what they lead to` : ''}`;
    return { code: 1, text: `${what}: NOT fully removed, files are left on disk: ${m.leftover_note}. A repeat of this command finds nothing to remove: ${hand}\n  ${pin}branch ${branch} ${tail}\n`, json: row };
  }
  const n = (m.junctions_unlinked || []).length;
  const did = m.already_gone ? `worktree ${tree.path} was already gone from the disk, now recorded as removed` : `worktree ${tree.path} removed${n ? ` (${n} junction(s) unlinked first)` : ''}`;
  return { code: 0, text: `${what}: ${did}; ${pin}branch ${branch} ${tail}\n`, json: row };
}

// What a prune did, or (without --yes) would do: one line per tree, then the kept trees with their reasons.
function pruneText(r) {
  const ids = (e) => `${e.path} (${e.task_ids ? `task ${e.task_ids.join(', ')}` : `integration ${e.id}`}, run ${e.run_id}, branch ${e.branch})`;
  const iRem = r.integration_removed || [], iWould = r.integration_would_remove || [], iKept = r.integration_kept || [];
  const lines = [];
  if (r.dry_run) {
    lines.push(`would remove ${r.would_remove.length + iWould.length} tree(s), keep ${r.kept.length + iKept.length}, fail ${r.failed.length}; nothing was removed (pass --yes to remove)`);
    for (const e of [...r.would_remove, ...iWould]) lines.push(`  would remove ${ids(e)}; its head is pinned first`);
  } else {
    lines.push(`removed ${r.removed.length + iRem.length} tree(s), kept ${r.kept.length + iKept.length}, failed ${r.failed.length}`);
    for (const e of [...r.removed, ...iRem]) lines.push(`  removed ${ids(e)}; head ${String(e.head).slice(0, 12)} pinned as ${e.kept_by ? e.kept_by.ref : 'none'}`);
  }
  for (const e of [...r.kept, ...iKept]) {
    lines.push(`  kept ${ids(e)}: ${e.reason}${e.detail ? ` (${e.detail})` : ''}${keptHint(e)}`);
  }
  for (const e of r.failed) lines.push(`  not removed ${ids(e)}: ${e.code}: ${e.error}${e.remedy ? `; ${e.remedy}` : ''}`);
  if (r.landed_note) lines.push(`  ${r.landed_note}`);
  for (const x of r.runs.filter((y) => y.reason === 'no_run_row')) lines.push(`  run ${x.run_id}: no run has that id`);
  if (!r.runs.length) lines.push('  no run records a tree that is still there');
  const few = (l) => `${l.slice(0, 3).join(', ')}${l.length > 3 ? ` and ${l.length - 3} more` : ''}`;
  const held = (p) => ((p.belay_branches || []).length ? `only belay's own branches also reach it (${few(p.belay_branches)}); it is never dropped` : 'no branch reaches it; it is the only keeper and is never dropped');
  const pinNote = (p) => `${p.ref} (${p.sha.slice(0, 12)}) ${p.droppable ? `${p.kept_by_branches.length ? `also reached by ${p.kept_by_branches.join(', ')}` : `landed on ${p.landed_on}`}; --yes --drop-pins drops it` : held(p)}`;
  if (r.pins.length) lines.push(`${r.pins.length} pin(s) in refs/belay/kept/:`, ...r.pins.map((p) => `  pin ${pinNote(p)}`));
  for (const p of r.pins_dropped) lines.push(`  dropped pin ${p}`);
  if (r.removed.length || r.would_remove.length || iRem.length || iWould.length) lines.push('A tree that a process belay does not track (an editor, a terminal) works in is kept whole (in_use); once the process is gone, belay worktree remove <task-id> finishes a task\'s tree and belay worktree remove --integration <id> finishes an integration tree.');
  return lines.join('\n') + '\n';
}

// Where a hand merge goes and which run it acts for: -> { into?, for_run? } | { error }. Without --into it is the branch of the run the tasks belong
// to. A run's own branch, named or not, is merged for that run, so its plan, its merge checks and its end count the merge as the run's.
async function mergeTarget(core, ids, into) {
  if (into) {
    const m = /^belay\/integrate\/(.+)$/.exec(into);
    return m && (await core.run.list({})).runs.some((r) => r.id === m[1]) ? { into, for_run: m[1] } : { into };
  }
  const of = new Map(); // run id -> its tasks among these
  for (const id of ids) { const run = (await core.task.get({ task_id: id })).run_id; of.set(run, [...(of.get(run) || []), id]); }
  if (of.size > 1) {
    const each = [...of].map(([run, tasks]) => `${tasks.join(', ')} of run ${run} (--into belay/integrate/${run})`);
    return { error: `these tasks belong to ${of.size} runs: ${each.join('; ')}. Merge each run's tasks in a command of their own, or name one branch for all with --into; nothing was merged` };
  }
  const [run] = of.keys();
  return { into: `belay/integrate/${run}`, for_run: run };
}

async function write(ctx, core) {
  const p = parse(ctx.argv.slice(1));
  if (p.error) return usageError('worktree', p.error);
  const { opts, rest } = p;
  const sub = ctx.argv[0];
  const foreign = foreignOption(sub, opts);
  if (foreign) return usageError('worktree', foreign);
  try {
    if (sub === 'create') {
      if (rest.length !== 1) return usageError('worktree', 'create needs exactly one task id');
      const row = await core.task.worktreeCreate({
        task_id: rest[0], repo: C.fwd(path.resolve(ctx.cwd, opts.repo || '.')),
        ...(opts.base ? { base: opts.base } : {}), ...(opts.branch ? { branch: opts.branch } : {}), ...(opts['no-junction'] ? { junction: [] } : {}),
      });
      const shared = row.worktree.junctions.find((j) => j.reason);
      return { code: 0, text: `${wtLine(row)}\n${shared ? `its node_modules is a link to yours, not a copy (${shared.reason}): run no clean install there\n` : ''}`, json: row };
    }
    if (sub === 'remove') {
      if (opts.integration) {
        if (rest.length) return usageError('worktree', 'remove --integration takes no task id');
        const row = await core.integration.remove({ id: opts.integration, ...(opts.force ? { force: true } : {}), ...(opts['take-over'] ? { take_over: true } : {}) });
        if (row.prepared_ref_deleted) return { code: 0, text: `integration ${row.id}: belay no longer keeps the merge it prepared for ${row.into_branch} (commit ${row.prepared.sha}); ${row.into_branch} was not changed\n`, json: row };
        return removedResult(`integration ${row.id}`, row, { path: row.worktree, junctions: row.junctions }, row.into_branch, 'kept');
      }
      if (rest.length !== 1) return usageError('worktree', 'remove needs exactly one task id');
      const row = await core.task.worktreeRemove({ task_id: rest[0], ...(opts.force ? { force: true } : {}), ...(opts['delete-branch'] ? { delete_branch: true } : {}) });
      const b = row.removal.branch_deleted ? 'deleted' : `kept${row.removal.branch_kept ? ` (${row.removal.branch_kept})` : ''}`;
      return removedResult(`task ${row.id}`, row, row.worktree, row.worktree.branch, b);
    }
    if (sub === 'merge') {
      if (!rest.length) return usageError('worktree', 'merge needs at least one task id');
      const target = await mergeTarget(core, rest, opts.into);
      if (target.error) return usageError('worktree', target.error);
      let row = await core.integration.merge({
        task_ids: rest, ...target, ...(opts.base ? { base: opts.base } : {}), ...(opts['no-evaluate'] ? { evaluate: false } : {}), ...(opts['take-over'] ? { take_over: true } : {}),
      });
      const prepared = isPrepared(row); // nothing landed, whatever its checks said: exit 1
      // Exit 0: the branch holds the work and nothing the user asked for failed. With --no-evaluate no check was asked for; one that ran anyway still counts.
      const unasked = !!opts['no-evaluate'] && row.passed === null && !(row.checks || []).length && row.merged.length > 0;
      const good = !prepared && (row.state === 'merged' || (row.state === 'evaluated' && (row.passed === true || unasked)));
      if (prepared) {
        const tasks = [];
        for (const id of row.prepared.task_ids) {
          try {
            const rv = (await core.task.get({ task_id: id })).review || { state: null, review_id: null };
            tasks.push({ task_id: id, review_at_merge: { state: rv.state, review_id: rv.review_id, ...(rv.unreviewed_fix ? { unreviewed_fix: rv.unreviewed_fix } : {}) } });
          } catch { /* not read: nothing is said about its review */ }
        }
        row = { ...row, prepared_tasks: tasks };
      }
      const who = new Map();
      for (const m of prepared ? row.prepared_tasks : row.merged) {
        const v = m.review_at_merge;
        if (!v || v.state !== 'refuted' || !v.review_id || who.has(v.review_id)) continue;
        try { const rv = await core.task.get({ task_id: v.review_id }); if (rv && rv.handoff && typeof rv.handoff.by === 'string') who.set(v.review_id, rv.handoff.by); } catch { /* the id names it instead */ }
      }
      return { code: good ? 0 : 1, text: mergeText(row, who), json: row };
    }
    if (sub === 'prune') {
      if (rest.length) return usageError('worktree', 'prune takes no task id; --run <id> names a run');
      const landed = require('./landed-on.cjs').resolve({ landed_on: opts['landed-on'] }, C.discover(ctx.cwd)); // the flag over run.landed_on in the config
      if (landed.error) return usageError('worktree', landed.error);
      const r = await core.task.worktreePrune({ ...(opts.run ? { run_id: opts.run } : {}), ...(landed.value ? { landed_on: landed.value } : {}), ...(opts.yes ? { yes: true } : {}), ...(opts['drop-pins'] ? { drop_pins: true } : {}) });
      return { code: r.failed.length ? 1 : 0, text: pruneText(r), json: r };
    }
    return usageError('worktree', sub === undefined ? 'needs a subcommand: create, remove, merge or prune' : `unknown subcommand ${sub}`);
  } catch (e) {
    const busy = sub === 'merge' && e.code === 'E_BUSY' && e.detail && e.detail.running_integration; // the core's words are for the orchestrator's tools
    if (busy) e.message = `another merge into that branch is running (integration ${busy}); nothing was done. Repeat this command once it has ended`;
    return failure('worktree', e);
  }
}

async function read(ctx, core) {
  const p = parse(ctx.argv);
  if (p.error) return usageError('worktrees', p.error);
  if (p.rest.length > 1) return usageError('worktrees', `takes zero or one argument, a run id; got ${p.rest.length}`);
  try {
    let runId = p.rest[0] || null;
    if (!runId && !p.opts.all) {
      const { runs } = await core.run.list({});
      runId = runs.length ? (runs.find((r) => r.alive) || runs[0]).id : null;
    }
    const keep = (r) => p.opts.all || r.run_id === runId;
    const tasks = (await core.task.list({})).tasks.filter((t) => t.worktree && keep(t));
    const integrations = (await core.integration.list({})).integrations.filter(keep);
    const lines = [...tasks.map(wtLine), ...integrations.map((r) => `integration ${r.id} into ${r.into_branch}: ${r.state}${r.passed != null ? ` passed ${r.passed}` : ''}${r.removed_at ? ' (tree removed)' : ` at ${r.worktree}`}`)];
    const json = { run_id: p.opts.all ? null : runId, worktrees: tasks.map((t) => ({ task_id: t.id, state: t.state, ...t.worktree })), integrations };
    return { code: 0, text: lines.length ? `${lines.join('\n')}\n` : '(no worktrees)\n', json };
  } catch (e) {
    return failure('worktrees', e);
  }
}

async function run(ctx) {
  const { openCore } = require('../core/index.cjs');
  const command = ctx.command === 'worktrees' ? 'worktrees' : 'worktree';
  if (command === 'worktree' && !['create', 'remove', 'merge', 'prune'].includes(ctx.argv[0])) {
    return usageError('worktree', ctx.argv[0] === undefined ? 'needs a subcommand: create, remove, merge or prune' : `unknown subcommand ${ctx.argv[0]}`);
  }
  const found = C.discover(ctx.cwd);
  const dataDir = C.dataDirOf(found, ctx);
  const passError = command === 'worktree' ? require('./pass-env.cjs').exportFrom(found) : null; // with no live owner, this process runs the hooks and the merge's checks
  if (passError) return usageError('worktree', passError);
  const core = await openCore({ dataDir, caller: { role: 'operator', run_id: 'cli', pid: process.pid } });
  try {
    return command === 'worktrees' ? await read(ctx, core) : await write(ctx, core);
  } finally {
    // A write with no live owner elected this command's own; it is let go here, so no owner outlives the command (ADR 0051).
    if (core.isOwner()) { try { await require('./release-owner.cjs').releaseOwnerOf(core); } catch { /* best effort */ } }
    await core.close();
  }
}

module.exports = { run, parse, pruneText, mergeText };
