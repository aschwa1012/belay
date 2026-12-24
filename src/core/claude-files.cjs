'use strict';
// claude-files.cjs — the project's Claude Code files that git does not carry into a task's tree. The ones git ignores in the main
// checkout (NAMES, at the repository's top level) are copied into each new tree. Never copied: a tracked file, anything over a file
// the tree has, `.claude/worktrees`, anything through a link, a nested repository, a file whose name says it is a secret, the user's
// own Claude Code folder. A copy that git would list in the tree is taken out again.
// Files that are not ignored are never copied (the tree would be dirty); `uncommittedLine` names them once at run start.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const G = require('./git.cjs');

const NAMES = ['CLAUDE.md', 'CLAUDE.local.md', '.mcp.json', '.claude'];
// The exclusion leaves the listing's walk small; git still names a nested tree there, so copyInto drops those names itself.
const SPECS = [...NAMES.map((n) => `:(top)${n}`), ':(top,exclude,icase).claude/worktrees'];
const LIMITS = Object.freeze({ files: 2000, bytes: 20 * 1024 * 1024, ms: 10000 });
const SKIPS_KEPT = 20; // skips named in the tree's record; the rest are counted
const SECRET = /^(\.env(\..+)?|\.?credentials(\.json)?|\.netrc|\.npmrc|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|pfx|p12|ppk|kdbx))$/i;
const isSecret = (p) => SECRET.test(path.posix.basename(p));

// What matters most goes first, so a limit costs the least: the top files, the settings, the hooks they call (a missing hook file can
// block every tool call or switch a guard off), the rest, installed packages.
const ORDER = [/^[^/]+$/, /^\.claude\/settings[^/]*\.json$/i, /^\.claude\/(hooks|helpers)\/(?!(.*\/)?node_modules\/)/i, /^(?!(.*\/)?node_modules\/)/];
const rank = (p) => { const i = ORDER.findIndex((re) => re.test(p)); return i < 0 ? ORDER.length : i; };

const skip = (reason) => Object.assign(new Error(reason), { skip: reason });

// Every folder between `root` and the file must be a real one: a link would lead the copy out of the project or out of the tree.
async function realFolders(root, rel, seen, make) {
  let at = '';
  for (const part of rel.split('/').slice(0, -1)) {
    at = at ? `${at}/${part}` : part;
    if (!seen.has(at)) {
      const dir = path.join(root, at);
      if (make) await fsp.mkdir(dir).catch((e) => { if (e.code !== 'EEXIST') throw e; });
      seen.set(at, (await fsp.lstat(dir)).isDirectory()); // false for a link or a junction
    }
    if (!seen.get(at)) throw Object.assign(skip('a link, which is not followed'), { at });
  }
}

// Is `<top>/.claude` the user's own Claude Code folder (a repository at the home folder)? It holds sessions and credentials.
const isUserFolder = (top) => [process.env.CLAUDE_CONFIG_DIR, path.join(os.homedir(), '.claude')].some((d) => d && G.samePath(path.resolve(d), path.join(top, '.claude')));

// Copies the ignored files of `top` into the new tree `wtPath`. Never throws and never fails the tree: the answer, null when there
// was nothing to copy, says what happened: { copied, bytes, skipped: [{ path, reason }], skipped_more?, error? }.
async function copyInto(top, wtPath, limits = {}) {
  const max = { ...LIMITS, ...limits };
  const end = Date.now() + max.ms;
  const out = { copied: 0, bytes: 0, skipped: [] };
  const named = new Set();
  const left = (p, reason) => {
    if (named.has(p)) return;
    named.add(p);
    if (out.skipped.length < SKIPS_KEPT) out.skipped.push({ path: p, reason }); else out.skipped_more = (out.skipped_more || 0) + 1;
  };
  const made = new Map(); // path -> size
  const takeOut = async (p) => { await fsp.unlink(path.join(wtPath, p)); out.bytes -= made.get(p); made.delete(p); };
  try {
    const r = await G.run(top, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...SPECS], { timeoutMs: max.ms });
    if (!r.ok) return { ...out, error: r.timed_out ? 'listing the ignored files took too long' : `git could not list the ignored files: ${r.stderr}` };
    const own = isUserFolder(top);
    const list = r.stdout.split('\0').filter((p) => p && !/^\.claude\/worktrees\//i.test(p) && !(own && p.startsWith('.claude/'))).sort((a, b) => rank(a) - rank(b));
    if (!list.length) return null;
    const from = new Map(), to = new Map();
    for (const rel of list) {
      if (rel.endsWith('/')) { left(rel, 'a repository of its own'); continue; }
      if (isSecret(rel)) { left(rel, 'its name says it is a secret'); continue; }
      if (made.size >= max.files) { left(rel, 'over the limit on files'); continue; }
      if (Date.now() >= end) { left(rel, 'over the time limit'); continue; }
      const src = path.join(top, rel);
      try {
        await realFolders(top, rel, from, false);
        const a = await fsp.lstat(src);
        if (!a.isFile()) throw skip('not a regular file');
        if (a.size > max.bytes - out.bytes) throw skip('over the size limit');
        await realFolders(wtPath, rel, to, true);
        await fsp.copyFile(src, path.join(wtPath, rel), fs.constants.COPYFILE_EXCL); // never over a file, never through a link
        made.set(rel, a.size); out.bytes += a.size;
        const b = await fsp.lstat(src);
        if (a.size !== b.size || a.mtimeMs !== b.mtimeMs) throw skip('it changed while it was copied');
      } catch (e) {
        if (made.has(rel)) await takeOut(rel);
        left(e.at || rel, e.skip || (e.code === 'EEXIST' ? 'the tree already has it' : String(e.code || e.message)));
      }
    }
    // The tree's own ignore rules decide: its commit can have others than the main checkout has now.
    if (made.size) {
      const s = await G.run(wtPath, ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...NAMES], { timeoutMs: max.ms });
      const listed = s.ok ? new Set(s.stdout.split('\0').filter(Boolean).map((e) => e.slice(3))) : null;
      for (const p of [...made.keys()].filter((k) => !listed || listed.has(k))) { await takeOut(p); left(p, listed ? 'git does not ignore it in the tree' : 'git could not say whether the tree ignores it'); }
    }
  } catch (e) { out.error = String(e.message || e); }
  out.copied = made.size;
  return out;
}

// What the orchestrator is told of a tree's record: null when nothing was left out, else the count and the first few.
function leftOut(rec) {
  if (!rec || !(rec.error || (rec.skipped && rec.skipped.length))) return null;
  const skipped = rec.skipped || [];
  return { count: skipped.length + (rec.skipped_more || 0), first: skipped.slice(0, 3), ...(rec.error ? { error: rec.error } : {}) };
}

// One line for run start, or null: the Claude files whose edits are not committed, or that are untracked and not ignored. Never
// throws; a folder outside git, or a slow git, gives no line. An untracked secret, or the user's own folder, is not named: the line
// would advise committing it.
async function uncommittedLine(dir) {
  try {
    const own = isUserFolder(await G.toplevel(dir));
    const r = await G.run(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...SPECS, ':(top,glob)**/CLAUDE.md'], { timeoutMs: LIMITS.ms });
    if (!r.ok) return null;
    const found = [], parts = r.stdout.split('\0');
    let copyable = false; // ignoring helps only a file that is untracked and that copyInto would take
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      const state = parts[i].slice(0, 2), name = parts[i].slice(3), fresh = state === '??';
      if (/^[RC]/.test(state)) i++; // a rename's old path
      if ((own && name.startsWith('.claude/')) || (fresh && isSecret(name))) continue;
      if (fresh && (!name.includes('/') || name.startsWith('.claude/'))) copyable = true;
      found.push(`${name} (${fresh ? 'untracked' : 'uncommitted edits'})`);
    }
    if (!found.length) return null;
    const more = found.length > 5 ? ` and ${found.length - 5} more` : '';
    return `belay run: task trees do not have these changes: ${found.slice(0, 5).join(', ')}${more}. Commit them${copyable ? ', or git-ignore a private file and belay copies it' : ''}.`;
  } catch { return null; }
}

// The text each of `files` (paths from the project folder `dir`) will have in a tree cut now, as { file: text or null }: the committed one, else at the
// repository's top the ignored one copyInto takes. null when `dir` is in no repository: there are no trees, and agents work in the folder itself.
async function inNewTree(dir, files) {
  let top, here;
  try { top = await G.toplevel(dir); here = await fsp.realpath(dir); } catch { return null; } // git answers with the real, long form of the path
  const out = {};
  for (const f of files) {
    const c = await G.run(dir, ['show', `HEAD:./${f}`], { timeoutMs: LIMITS.ms });
    out[f] = c.ok ? c.stdout : null;
    if (c.ok || !G.samePath(top, here) || isUserFolder(top)) continue;
    try {
      await realFolders(dir, f, new Map(), false);
      if ((await fsp.lstat(path.join(dir, f))).isFile() && (await G.run(dir, ['check-ignore', '-q', '--', f], { timeoutMs: LIMITS.ms })).ok) out[f] = await fsp.readFile(path.join(dir, f), 'utf8');
    } catch { /* not there, or behind a link: not copied */ }
  }
  return out;
}

module.exports = { copyInto, leftOut, uncommittedLine, inNewTree, LIMITS };
