'use strict';
// handback-commit-helpers.cjs — helpers for handback-commit.test.cjs (not a test file; the test file loads the temp guard before this).

const fs = require('node:fs');
const path = require('node:path');
const { write, git } = require('../core/worktree-helpers.cjs');

const within = (p, ms) => { let h; return Promise.race([p, new Promise((_, rej) => { h = setTimeout(() => rej(new Error(`did not end in ${ms} ms`)), ms); })]).finally(() => clearTimeout(h)); };

// Resolves once the git call in flight is the commit itself (the calls before it can be slow on a loaded machine), and at least `afterMs` into the commit.
async function commitLive(job, afterMs) {
  let at = 0;
  for (const end = Date.now() + 20000; Date.now() < end; await new Promise((res) => setTimeout(res, 25))) {
    const live = job.child && job.child.pid && job.cancelled === null && (job.child.spawnargs || []).includes('commit');
    if (!live) { at = 0; continue; }
    at = at || Date.now();
    if (Date.now() - at >= afterMs) return;
  }
  throw new Error('the commit call was never live');
}

// A task tree with a pre-commit hook that hangs for 60 s and a change to commit, released by the Codex worker `r`.
async function hung(r) {
  const hook = git(r.tree, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
  write(r.tree, 'src/mod.txt', 'two\n');
  await r.release();
}

module.exports = { within, commitLive, hung };
