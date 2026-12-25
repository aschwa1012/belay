'use strict';
// repo-state.cjs — what a project's git repository is, read from the files of .git and never by running git (a read command starts no
// process). belay cuts each worker's tree from a commit, so a repository whose HEAD names no commit yet fails at the first tree
// ("fatal: invalid reference: HEAD"). States: no_git (no .git above the folder: a run starts, with no worker trees), no_commit (a repository
// whose HEAD points at a branch with no commit), detached (HEAD is a commit id), branch (HEAD is a branch with a commit), unknown (a
// layout this does not read, such as reftable: never refused).

const fs = require('node:fs');
const path = require('node:path');

const FIRST_COMMIT = ['git add -A', 'git commit -m "first commit"'];
const NO_COMMIT_MESSAGE = `the repository has no commit yet: belay cuts each worker's tree from a commit. Make a first commit (${FIRST_COMMIT.map((c) => `\`${c}\``).join(', then ')}) and run again`;

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };

// { gitdir, common } of the repository holding `dir`, or null. A `.git` file (a linked worktree) names its gitdir; refs live in the common dir.
function locate(dir) {
  let d = path.resolve(dir);
  for (;;) {
    const g = path.join(d, '.git');
    let st = null;
    try { st = fs.statSync(g); } catch { st = null; }
    if (st && st.isDirectory()) return { gitdir: g, common: g };
    if (st && st.isFile()) {
      const m = /^gitdir:\s*(.+)\s*$/m.exec(readText(g) || '');
      if (!m) return { gitdir: null, common: null };
      const gitdir = path.resolve(d, m[1].trim());
      const cd = (readText(path.join(gitdir, 'commondir')) || '').trim();
      return { gitdir, common: cd ? path.resolve(gitdir, cd) : gitdir };
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

function repoState(dir) {
  const at = locate(dir);
  if (!at) return { state: 'no_git' };
  if (!at.gitdir) return { state: 'unknown' };
  if (fs.existsSync(path.join(at.common, 'reftable'))) return { state: 'unknown' };
  const head = (readText(path.join(at.gitdir, 'HEAD')) || '').trim();
  if (/^[0-9a-f]{40,64}$/.test(head)) return { state: 'detached', sha: head };
  const m = /^ref:\s*(\S+)$/.exec(head);
  if (!m) return { state: 'unknown' };
  const ref = m[1];
  if (fs.existsSync(path.join(at.common, ref)) || fs.existsSync(path.join(at.gitdir, ref))) return { state: 'branch', ref };
  const packed = readText(path.join(at.common, 'packed-refs')) || '';
  if (packed.split(/\r?\n/).some((l) => l.endsWith(` ${ref}`))) return { state: 'branch', ref };
  return { state: 'no_commit', ref };
}

module.exports = { repoState, locate, NO_COMMIT_MESSAGE, FIRST_COMMIT };
