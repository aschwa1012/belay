'use strict';
// git-hooks.cjs — what a repository's git hooks did to a call belay makes with hooks on (the operator keeps them on; the
// read-only path in git-safe.cjs turns them off). A hook that rejects a call is named from git's own trace2 events (a child
// started with class "hook" that exited non-zero), never from the wording of its output. When no trace is readable the answer
// says only that a hook may have rejected the call, and names the hooks that exist. A hook that changed the merged files is a
// tree comparison (ADR 0053 decision 5), reported and never reverted.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { err } = require('./errors.cjs');
const G = require('./git.cjs');
const { safeGit } = require('./git-safe.cjs');
const Q = require('./worktree-queue.cjs');
const rows = require('./rows.cjs');
const T = require('./trace-sweep.cjs');

const HOOK_NAMES = ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', 'post-checkout', 'pre-commit', 'reference-transaction'];

// The hooks that exist as files in the repository's hooks directory (core.hooksPath honoured), sample files excluded.
async function present(cwd) {
  const r = await G.run(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  if (!r.ok) return [];
  const dir = r.stdout.trim();
  const out = [];
  for (const n of HOOK_NAMES) {
    try {
      const st = fs.statSync(path.join(dir, n));
      if (st.isFile()) out.push(n);
    } catch { /* absent */ }
  }
  return out;
}

// The hooks that ran in a trace2 event file, in order: [{ name, exit_code }].
function hooksIn(text) {
  const started = new Map(); // keyed by session and child id: child ids repeat across sessions
  const ran = [];
  for (const line of String(text).split('\n')) {
    if (!line.includes('"child_')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.event === 'child_start' && e.child_class === 'hook') started.set(`${e.sid}:${e.child_id}`, e.hook_name);
    else if (e.event === 'child_exit' && started.has(`${e.sid}:${e.child_id}`)) ran.push({ name: started.get(`${e.sid}:${e.child_id}`), exit_code: e.code });
  }
  return ran;
}

// Trace files of git calls still running. The trace holds git's argv and paths, so a process that exits mid-call (the plan
// executor gives up on a step after 2 s and the adapter then exits) removes them in an exit handler, registered on first use.
// Known limit: a git that starts after the exit (from a hook, say) can write the file again; the sweep removes it later.
const live = new Set();
let exitHandler = false;
function removeLive() {
  for (const f of live) { try { fs.unlinkSync(f); } catch { /* gone, or not ours to remove */ } }
}

// Runs git with trace2 events written to a temporary file. -> the run result plus `hooks`: the hooks that ran with their exit
// codes (null when the trace could not be read).
async function runTraced(cwd, args, opts = {}) {
  const file = path.join(os.tmpdir(), T.traceFileName(process.pid, rows.newId()));
  if (!exitHandler) { exitHandler = true; process.on('exit', removeLive); }
  live.add(file);
  try {
    const r = await G.run(cwd, args, { ...opts, register: 'check', env: { ...(opts.env || {}), GIT_TRACE2_EVENT: file } }); // hooks are the repository's code: a process they start is not the operator
    let hooks = null;
    try { hooks = hooksIn(fs.readFileSync(file, 'utf8')); } catch { /* no trace written */ }
    const H = require('./held-env.cjs'), held = !r.ok && hooks && hooks.some((h) => h.exit_code !== 0) ? H.namedIn(`${r.stdout}\n${r.stderr_tail}`, H.heldNames()) : [];
    return { ...r, ...(held.length ? { stderr_tail: `${r.stderr_tail}\n${H.note(held, 'git hook')}` } : {}), hooks }; // a hook that failed naming a variable belay held back
  } finally {
    live.delete(file);
    fs.rmSync(file, { force: true });
    try { T.sweepOnce(); } catch { /* never fails the git call */ } // after the git run, not awaited: sweeps the temp folder of traces whose writer died
  }
}

// Says what a failed traced run owes to hooks: { hook, exit_code, may_be } with `hook` the one that exited non-zero, or
// `may_be` (the hooks that exist) when the trace could not say. Null when no hook is involved.
async function rejection(cwd, r) {
  if (r.hooks) {
    const bad = r.hooks.filter((h) => h.exit_code !== 0);
    return bad.length ? { hook: bad[0].name, exit_code: bad[0].exit_code } : null;
  }
  const have = await present(cwd);
  return have.length ? { may_be: have } : null;
}

const phrase = (rej, what) => (rej.hook
  ? `your ${rej.hook} hook rejected ${what} (exit ${rej.exit_code})`
  : `a hook may have rejected ${what}; hooks present: ${rej.may_be.join(', ')}`);

// `git worktree add` with hooks on. A failure a hook caused is E_GIT naming the hook and its output tail; any other failure is
// the plain E_GIT. A hook that fails after the tree was made leaves the tree behind, so `undo` (optional) removes it.
//
// Adds in one repository run one at a time (worktree-queue.cjs): a failed add's `undo` runs inside its turn. Another process
// can still add at the same moment, and git then fails reading the half-written admin directory of the other's tree. That one
// failure, and no other, is tried again: the branch this attempt made is deleted (when it still points at the commit the add started from), the call waits (outside the queue) and adds
// again, three attempts in all.
const ADD_ATTEMPTS = 3;
const ADD_WAITS_MS = [50, 150]; // before the second and the third attempt
const HALF_WRITTEN = /failed to read [^\r\n]*worktrees[\\/][^\\/\r\n]+[\\/](?:commondir|gitdir)\b/;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The branch a `worktree add -b <name>` makes, or null.
function newBranchOf(args) {
  const i = args.indexOf('-b');
  return i >= 0 && typeof args[i + 1] === 'string' ? args[i + 1] : null;
}

async function mustAdd(cwd, args, what, undo) {
  const branch = newBranchOf(args);
  let ours = !branch; // whether a failed attempt left a branch this call made: with no `-b` there is none, and a branch that existed before is never ours
  const tried = [];
  for (let attempt = 1; ; attempt++) {
    const out = await Q.serialized(cwd, async () => {
      if (attempt === 1 && branch) ours = !(await G.branchExists(cwd, branch));
      const r = await runTraced(cwd, args);
      if (r.ok) return { r };
      const hookFailed = !!(r.hooks && r.hooks.some((h) => h.exit_code !== 0)); // a hook that rejected the add is never taken for a collision
      if (HALF_WRITTEN.test(r.stderr_tail) && ours && !hookFailed) {
        // The failed attempt's own branch, deleted inside the turn. update-ref, not `branch -D`: that lists the worktrees and dies on the
        // same half-written file. It deletes only a branch still at the commit the add started from (the last argument).
        const gone = branch ? (await G.run(cwd, ['update-ref', '-d', `refs/heads/${branch}`, args[args.length - 1]])).ok : true;
        tried.push({ attempt, exit_code: r.exit_code, stderr: r.stderr_tail, ...(branch ? { branch, branch_deleted: gone } : {}) });
        return attempt < ADD_ATTEMPTS && gone ? { again: true } : { r, stuck: !gone };
      }
      const rej = await rejection(cwd, r);
      if (!rej) return { r };
      const detail = { argv: r.argv, cwd: r.cwd, exit_code: r.exit_code, hook: rej.hook || null, hooks_present: rej.may_be || null, stderr: r.stderr_tail };
      if (undo) detail.rollback = await undo();
      return { r, rej, detail };
    });
    if (out.again) { await pause(ADD_WAITS_MS[attempt - 1]); continue; }
    if (out.r.ok) return out.r.stdout;
    if (out.rej) throw err('E_GIT', `${phrase(out.rej, what)}${out.r.stderr_tail ? `: ${out.r.stderr_tail}` : ''}`, out.detail);
    const e = G.failure(out.r, what);
    if (tried.length) {
      e.message += `; tried ${tried.length} time${tried.length === 1 ? '' : 's'} and git read another worktree's half-written files each time${out.stuck ? ', and the branch it made could not be deleted' : ''}`;
      e.detail = { ...(e.detail || {}), attempts: tried };
    }
    throw e;
  }
}

// The tree a merge of `sha` into HEAD would write with no hook, or null when git cannot say (an old git, a conflict).
async function expectedTree(tree, sha) {
  // Through git-safe: a merge driver or filter the repository's own config names must not run for a forecast of the merge.
  const r = await safeGit(['merge-tree', '--write-tree', '--no-messages', 'HEAD', sha], tree, G.GIT_TIMEOUT_MS);
  const first = r.executable && r.exit_code === 0 ? String(r.stdout).trim().split('\n')[0] : '';
  return /^[0-9a-f]{40,64}$/.test(first) ? first : null;
}

// What a hook did to a merge that went through: `{ task_id, judged_tree, merged_tree, files, uncommitted_files? }`, or null when
// the commit at HEAD holds exactly `judged` and no tracked file differs from it. `files` are the paths whose content differs
// between the two trees (a hook that amended the merge commit); `uncommitted_files` are tracked files a hook edited in the work
// tree without the commit taking them (a pre-merge-commit hook's edit lands there, since the tree is written before it runs).
// `ran` is the hooks that ran in the merge: an uncommitted edit is a hook's only when one ran (the tree was clean before the merge, so
// the edit is this task's). It names them as `hooks`.
async function changedTree(tree, taskId, judged, ran = []) {
  if (!judged) return null;
  const t = await G.run(tree, ['rev-parse', '--verify', 'HEAD^{tree}']);
  if (!t.ok) return null;
  const merged = t.stdout.trim();
  const names = async (args) => { const d = await G.run(tree, args); return d.ok ? d.stdout.split('\0').filter(Boolean) : []; };
  const files = merged === judged ? [] : await names(['diff-tree', '-r', '--name-only', '-z', '--no-renames', judged, merged]);
  const uncommitted = ran.length ? await names(['diff', '--name-only', '-z', 'HEAD', '--']) : [];
  if (merged === judged && !uncommitted.length) return null;
  return { task_id: taskId, judged_tree: judged, merged_tree: merged, files, hooks: [...new Set(ran.map((h) => h.name))], ...(uncommitted.length ? { uncommitted_files: uncommitted } : {}) };
}

module.exports = { present, runTraced, rejection, phrase, mustAdd, expectedTree, changedTree, hooksIn };
