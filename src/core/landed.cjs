'use strict';
// landed.cjs — did a done task's work land on a ref the user names (`landed_on`, for example "origin/main")? Work that went in by a
// squash pull request is in no branch belay merged into, so ancestry alone reads it as not merged for ever. Three offline tests,
// any one of which says landed: the head is an ancestor of the ref; merging the head into the ref would change nothing (git
// merge-tree gives the ref's own tree); the branch's combined patch equals one commit of the ref since the fork point, byte for
// byte apart from line endings. They are built to err toward "not landed". The merge test runs no merge driver the repository's config
// names (git-safe): a file with one that both sides changed reads as a conflict, so not landed. Two known exceptions are
// left, where it can read landed for a change the ref overrode: git's built-in union merge (merge=union in .gitattributes, or
// merge.default=union), which keeps a line the task deleted when the ref edited it, and a driver in the user's own config, which does
// run (one such as merge=ours).
// `git cherry` is not used: it misses every squash. belay never fetches: the user keeps the ref current.
// Reading never writes: merge-tree writes unreachable tree objects when its result is new, so it runs against a scratch object
// directory that has the repository's own as an alternate, and the directory is removed after the call (leftovers of a killed
// check older than an hour are removed at the next one).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const G = require('./git.cjs');
const S = require('./git-safe.cjs');

const MAX_COMMITS = 500; // only the newest 500 commits of the ref since the fork point are read; a matching commit older than those is missed (not landed)
const SCRATCH = 'belay-landed-';

// The ref as a commit, or { error } in one line. A ref that begins with a dash would be read as an option.
async function resolveRef(repo, ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-')) return { error: `landed_on must be a ref that does not begin with a dash, got ${JSON.stringify(ref)}` };
  const r = await G.run(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  if (!r.ok) return { error: `landed_on ${ref} does not name a commit in ${G.fwd(repo)}; belay does not fetch, so fetch it or check the name` };
  return { commit: r.stdout.trim() };
}

function removeLeftovers() {
  try {
    for (const n of fs.readdirSync(os.tmpdir())) {
      if (!n.startsWith(SCRATCH)) continue;
      const p = path.join(os.tmpdir(), n);
      if (Date.now() - fs.statSync(p).mtimeMs > 3600000) fs.rmSync(p, { recursive: true, force: true });
    }
  } catch { /* a leftover that cannot be removed is the temp dir's */ }
}

// Would merging `sha` into `target` change nothing? True when merge-tree's result is the target's own tree.
async function addsNothing(repo, target, sha) {
  const own = await G.run(repo, ['rev-parse', '--verify', '--quiet', `${target}^{tree}`]);
  const objs = await G.run(repo, ['rev-parse', '--git-path', 'objects']);
  if (!own.ok || !objs.ok) return false;
  let scratch = null;
  try {
    removeLeftovers();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), SCRATCH));
    const env = { GIT_OBJECT_DIRECTORY: G.fwd(scratch), GIT_ALTERNATE_OBJECT_DIRECTORIES: G.fwd(path.resolve(repo, objs.stdout.trim())) };
    const p = await S.prepare(repo, G.GIT_TIMEOUT_MS); // no merge driver the repository's config names runs
    const m = p.error ? null : await S.safeGit(['merge-tree', '--write-tree', target, sha], repo, G.GIT_TIMEOUT_MS, { prepared: { ...p, env: { ...p.env, ...env } } });
    return !!m && m.executable && m.exit_code === 0 && !m.timed_out && m.stdout.split('\n')[0].trim() === own.stdout.trim();
  } catch { return false; } finally {
    if (scratch) { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* swept later */ } }
  }
}

// A patch with its line numbers and index lines taken out, so the same change compares equal wherever it sits in the file. Nothing
// inside a line is changed (a space or an indent is part of the change) except a trailing carriage return (line endings). Context
// lines stay, so a change two lines away reads as another patch (not landed).
function patchKey(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('index ')) continue;
    out.push(line.startsWith('@@') ? '@@' : line.replace(/\r$/, ''));
  }
  return crypto.createHash('sha1').update(out.join('\n').trim()).digest('hex');
}

// --binary: a binary change carries its bytes, not the line "Binary files differ". --submodule=short: the same form in the diff and the log,
// whatever diff.submodule says, and no second diff inside the submodule.
const DIFF = ['--no-color', '--no-renames', '--binary', '--submodule=short'];

// Does one commit of the target since the fork point carry the branch's whole change?
async function samePatch(repo, target, sha) {
  const mb = await G.run(repo, ['merge-base', target, sha]);
  if (!mb.ok) return false;
  const fork = mb.stdout.trim();
  const all = '--ignore-submodules=none'; // a moved submodule is part of the change, also where .gitmodules or the config ignores it
  const mine = await G.run(repo, ['diff', all, ...DIFF, fork, sha]);
  if (!mine.ok || !mine.stdout.trim()) return false;
  const want = patchKey(mine.stdout);
  const log = await G.run(repo, ['log', '-p', '--no-merges', '--no-show-signature', '--no-ext-diff', '--no-textconv', all, ...DIFF, '--format=commit:%H', '-n', String(MAX_COMMITS), `${fork}..${target}`]);
  if (!log.ok) return false; // an unreadable or cut listing proves nothing
  return log.stdout.split(/^commit:[0-9a-f]{40}$/m).slice(1).some((body) => body.trim() && patchKey(body) === want);
}

// { landed: true, how } | { landed: false } | { landed: false, error } (the ref does not resolve: said, not read as a fact).
async function landed(repo, ref, sha) {
  const t = await resolveRef(repo, ref);
  if (t.error) return { landed: false, error: t.error };
  if ((await G.run(repo, ['merge-base', '--is-ancestor', sha, t.commit])).ok) return { landed: true, how: 'ancestor' };
  if (await addsNothing(repo, t.commit, sha)) return { landed: true, how: 'tree' };
  if (await samePatch(repo, t.commit, sha)) return { landed: true, how: 'patch' };
  return { landed: false };
}

module.exports = { landed, resolveRef, patchKey };
