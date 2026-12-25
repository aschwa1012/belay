'use strict';
// git.cjs — the git calls core makes for worktrees and integration (ADR 0053). Every call is a fixed argv through
// evaluate.cjs's runCommand: no shell, a bounded child the caller waits on, killed by its handle on timeout (ADR 0039).
// The environment is the owner's own with prompts and editors turned off, so no call can wait on a person.

const { err } = require('./errors.cjs');
const { safeGit, withoutInjected } = require('./git-safe.cjs');
const { runCommand, parsePorcelainZ, readOnlyGitEnv } = require('./evaluate.cjs');
const { withoutHeld } = require('./held-env.cjs');

const GIT_TIMEOUT_MS = 120000; // a checkout of a large tree (this repository: about 10,800 files) takes seconds
const LIST_TAIL = 4 * 1024 * 1024;

// GIT_OPTIONAL_LOCKS=0: a `git status` takes no index lock and writes no refreshed index (reading never writes).
// The variables that name which repository, index or object store a call acts on, or inject configuration, are dropped (git-safe's
// withoutInjected): an owner born inside a git hook inherits them. A caller that wants one (a temporary GIT_INDEX_FILE) passes it
// through `run`'s `env`. The variables whose names look like secrets are left out too: a hook these calls set off is the repository's code.
const gitEnv = () => ({ ...withoutHeld(withoutInjected(readOnlyGitEnv())), GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' });

const fwd = (p) => String(p).split('\\').join('/');

// Runs `git <args>` in `cwd`. Resolves { ok, exit_code, stdout, stderr, argv } and never throws: the caller decides
// whether a failure is a refusal (`must`) or a fact to report.
// `status` and `diff` read through git-safe (no fsmonitor program, no filter, no pager from the repository's config, ADR 0054), and a
// diff turns off an external diff and textconv: each runs a program the repository's config names.
const HARDENED = new Set(['status', 'diff']);
// `register` is the spawn-register kind of the call (null: none). Every git call the core makes runs in a worker's or an integration
// tree, whose config and hooks are a worker's code, so it is a check process.
// Each call is also listed as in flight (git-inflight.cjs) until it ends, so a run that ends on its own can wait for it.
const run = (cwd, args, opts = {}) => require('./git-inflight.cjs').track(['git', ...args], runGit(cwd, args, opts));
async function runGit(cwd, args, { timeoutMs = GIT_TIMEOUT_MS, env = null, register = 'check', onChild = null } = {}) { // env: extra variables, e.g. a temporary GIT_INDEX_FILE
  const argv = ['git', ...args];
  // Every call also runs with core.longpaths=true, per command and never written to a config: a tree whose files pass Windows' 260 characters can be made, read and removed (without it, `worktree add` fails, status calls the files modified and `worktree remove` fails).
  // Every call also runs with no fsmonitor program and no untracked cache, so a global core.fsmonitor=true starts no daemon that outlives the call (invariant 2) and no cache file is written (ADR 0065 amendment 3). `argv` in the result stays as asked.
  const safe = !env && HARDENED.has(args[0]);
  const r = safe
    ? await safeGit(args[0] === 'diff' ? ['diff', '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args, cwd, timeoutMs, { tail: LIST_TAIL, lineEndings: true, register, ...(onChild ? { onChild } : {}) })
    : await runCommand(['git', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.longpaths=true', ...args], cwd, timeoutMs, { env: { ...gitEnv(), ...(env || {}) }, tail: LIST_TAIL, register, cleanStderr: true, ...(onChild ? { onChild } : {}) });
  return {
    ok: r.executable && r.exit_code === 0 && !r.timed_out && !r.truncated, exit_code: r.exit_code, timed_out: r.timed_out,
    stdout: r.stdout, stderr: require('./failing-check.cjs').stderrFor(r.stderr || r.spawn_error || ''), stderr_tail: String(r.stderr || '').trim().slice(-800), argv, cwd: fwd(cwd),
  };
}

// The line of git's stderr that names the cause: the first `error:` or `fatal:` line, else the first line (a `worktree add` prints
// "Preparing worktree" before it fails). A path that is too long for Windows says so.
function causeLine(stderr, tail) {
  const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => /^(error|fatal):/.test(l)) || lines[0] || '';
  const cut = hit.length > 300 ? `${hit.slice(0, 300)}...` : hit;
  return /Filename too long/i.test(`${stderr || ''}${tail || ''}`) ? `${cut} (a path in the tree passes the Windows limit even with core.longpaths=true, so the location needs a shorter path)` : cut;
}

const failure = (r, what) => err('E_GIT', `${what}: git ${r.argv.slice(1).join(' ')} exited ${r.timed_out ? 'by timeout' : r.exit_code}${r.stderr ? `: ${causeLine(r.stderr, r.stderr_tail)}` : ''}`,
  { argv: r.argv, cwd: r.cwd, exit_code: r.exit_code, timed_out: !!r.timed_out, stderr: r.stderr });

async function must(cwd, args, what, opts) {
  const r = await run(cwd, args, opts);
  if (!r.ok) throw failure(r, what);
  return r.stdout;
}

// The top of the work tree that contains `dir`, forward slashes.
async function toplevel(dir) {
  return fwd((await must(dir, ['rev-parse', '--show-toplevel'], `${fwd(dir)} is not inside a git work tree`)).trim());
}

// A ref resolved to the commit it names. A ref that begins with a dash would be read as an option, so it is refused.
async function commitOf(cwd, ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw err('E_ARGS', `a base must be a ref or commit that does not begin with a dash, got ${JSON.stringify(ref)}`, { base: ref });
  return (await must(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], `the base ${ref} does not name a commit`)).trim();
}

async function validBranch(cwd, name) {
  if (typeof name !== 'string' || !name || name.startsWith('-')) throw err('E_ARGS', `a branch name may not be empty or begin with a dash, got ${JSON.stringify(name)}`, { branch: name });
  const r = await run(cwd, ['check-ref-format', '--branch', name]);
  if (!r.ok) throw err('E_ARGS', `${name} is not a valid branch name`, { branch: name, stderr: r.stderr });
  return name;
}

async function branchExists(cwd, name) {
  return (await run(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).ok;
}

// The existing branch that `name` is another spelling of, or null: refs compare equal across case on some hosts (Windows, core.ignorecase),
// and a packed ref is not found by resolving a variant, so the exact listing is read and compared folded.
async function branchVariant(cwd, name) {
  const out = await must(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads/'], 'the branches could not be listed');
  const names = out.split(/\r?\n/).map((l) => l.trim().replace(/^refs\/heads\//, '')).filter(Boolean);
  if (names.includes(name)) return null;
  return names.find((b) => b.toLowerCase() === String(name).toLowerCase()) || null;
}

// `git status --porcelain -z --untracked-files=all`: every changed or untracked path (ignored files excluded).
async function dirtyPaths(cwd) {
  const out = await must(cwd, ['status', '--porcelain', '-z', '--untracked-files=all'], `the status of ${fwd(cwd)} could not be read`);
  return parsePorcelainZ(out); // a rename or copy entry carries its original path as a second field
}

// `git worktree list --porcelain`: [{ path, head, branch }] with branch as the short name, or null when detached.
async function worktrees(cwd) {
  const out = await must(cwd, ['worktree', 'list', '--porcelain'], 'the worktree list could not be read');
  const list = [];
  let cur = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: fwd(line.slice(9).trim()), head: null, branch: null }; list.push(cur); }
    else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
    else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
  }
  return list;
}

const samePath = (a, b) => {
  const x = fwd(a).replace(/\/+$/, ''), y = fwd(b).replace(/\/+$/, '');
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

module.exports = { run, must, failure, toplevel, commitOf, validBranch, branchExists, branchVariant, dirtyPaths, worktrees, samePath, fwd, GIT_TIMEOUT_MS };
