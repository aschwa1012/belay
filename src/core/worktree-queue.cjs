'use strict';
// worktree-queue.cjs — one `git worktree add` at a time per repository, inside this process. git writes a new tree's admin
// directory (.git/worktrees/<name>/commondir and its siblings) a file at a time, and a second add that lists the worktrees in
// the same repository while one is half written dies "failed to read .git/worktrees/<name>/commondir". Two task creations with
// trees, or a creation beside a build step, an integration tree or a merge's temporary tree, are such a pair.
//
// The queue is keyed by the repository's common git directory, so two paths to one repository (its main tree and a linked
// tree) share one line and two repositories never wait for each other. It holds only the function it is given (the git call
// and its own undo): a caller that waits between attempts leaves the line and joins it again. Nothing nests: the function must
// not call `serialized` for the same repository, because it would wait for itself.

const path = require('node:path');
const G = require('./git.cjs');

const tails = new Map(); // key -> the promise the next caller waits on
const keys = new Map();  // cwd -> key, so a path asks git once

const MAX_KEYS = 256;

// The repository's common git directory, lower-cased with forward slashes. When git cannot say, the path itself.
async function keyOf(cwd) {
  const hit = keys.get(cwd);
  if (hit) return hit;
  const r = await G.run(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const dir = r.ok && r.stdout.trim() ? r.stdout.trim() : path.resolve(cwd);
  const key = G.fwd(dir).replace(/\/+$/, '').toLowerCase();
  if (r.ok) {
    if (keys.size >= MAX_KEYS) keys.clear();
    keys.set(cwd, key);
  }
  return key;
}

// Runs `fn` when every earlier call for the same repository has finished; a rejection of `fn` releases the line like a result.
async function serialized(cwd, fn) {
  const key = await keyOf(cwd);
  const before = tails.get(key) || null;
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const tail = before ? before.then(() => mine) : mine;
  tails.set(key, tail);
  try {
    if (before) await before;
    return await fn();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

module.exports = { serialized, keyOf };
