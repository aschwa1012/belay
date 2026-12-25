'use strict';
// git-inflight.cjs - every git call this process has started through git.cjs `run()` and not yet seen finish: the merges (also through
// git-hooks.cjs runTraced), worktree adds and removes, branch deletes, update-ref, and the reads made through run(), and the copy of node_modules into a new tree (tree-modules.cjs, bounded by its own limit). Git that belay runs
// directly through its command runner (evaluation and review reads, the merge-tree check inside a merge, note and commit-message reads) is not listed. A run that ends
// on its own (orchestrator-git-wait.cjs) takes `snapshot()` and waits on `settled(snapshot)`: each call is already bounded by the timeout
// it was started with (runCommand stops that exact pid), so the wait needs no timeout of its own. A call that starts after the snapshot
// is not waited for.

const live = new Set(); // { argv, done }

// Registers `promise` (the call) as in flight until it settles. -> `promise` itself.
function track(argv, promise) {
  const entry = { argv, done: null };
  entry.done = promise.then(() => {}, () => {}).then(() => { live.delete(entry); });
  live.add(entry);
  return promise;
}

const snapshot = () => [...live];

// Resolves once every call of `entries` has finished (or timed out and been stopped).
const settled = (entries) => Promise.all(entries.map((e) => e.done)).then(() => {});

// A short name for a call: `git merge`.
function nameOf(entries) {
  const sub = (argv) => { for (let i = 1; i < argv.length; i++) { if (argv[i] === '-c' || argv[i] === '-C') i++; else if (!String(argv[i]).startsWith('-')) return argv[i]; } return ''; };
  return [...new Set(entries.map((e) => (e.argv[0] === 'git' ? `git ${sub(e.argv)}`.trim() : e.argv.join(' '))))].join(', ');
}

module.exports = { track, snapshot, settled, nameOf };
