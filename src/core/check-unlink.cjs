'use strict';
// check-unlink.cjs — a check that reinstalls packages must not empty the user's own node_modules. A tree that could not be given its
// own copy (tree-modules.cjs), or that an older belay made, has a link to it, and `npm ci`, a yarn or pnpm install and `rm -rf node_modules/` act through a link. So before a check
// runs, its command is read, with the package.json scripts it calls, and the link is removed first when one of them does that.
// When in doubt the link stays: without it an ordinary check finds no packages. Only plain
// commands are known, and only a link belay recorded for the tree is ever removed (docs/known-limits.md says what is missed).

const fs = require('node:fs');
const path = require('node:path');

const INSTALL = {
  npm: new Set(['ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean', 'install-ci-test', 'cit', 'clean-install-test', 'sit']), // npm's own list of aliases
  yarn: new Set(['install', 'add', 'remove']), // no ci, update or dedupe: a project's script in one yarn or another
  pnpm: new Set(['install', 'i', 'ci', 'add', 'remove', 'rm', 'update', 'up', 'upgrade', 'dedupe']), // `dedupe --check` too: it empties the folder through a link
};
const NOT_HERE = /^(--dry-run(=true)?|--lockfile-only|--mode=update-lockfile|--global|--help|--version|-[ghv])$/; // leaves node_modules alone
const FOLDER = new Set(['--prefix', '-C', '--cwd', '--dir']);
const SOME = new Set(['-F', '--filter', '-w', '--workspace']), ALL = new Set(['-r', '--recursive', '-ws', '--workspaces']); // scripts of other packages, not of this package.json

const nameOf = (word) => String(word).split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd)$/, '');
const stat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
const samePlace = (a, b) => { const x = real(a), y = real(b); return !!x && !!y && require('./git.cjs').samePath(x, y); };
const scriptsOf = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts || {}; } catch { return {}; } };
const at = (dir, to) => { const p = path.resolve(dir, to); return fs.existsSync(p) ? p : null; }; // null: not known, so nothing done there counts

// The commands of a line, quotes read: [{ words, otherwise }]; `otherwise` when `||` comes before it, so it may well not run.
function commandsOf(line) {
  const out = [{ words: [] }];
  let word = null;
  const end = () => { if (word) out[out.length - 1].words.push(word); word = null; };
  for (const m of line.matchAll(/"([^"]*)"|'([^']*)'|[;&|\r\n]+|[^\S\r\n]+|[^\s"';&|]+/g)) {
    if (/^[;&|\r\n]/.test(m[0])) { end(); out.push({ words: [], otherwise: m[0] === '||' }); } else if (/^\s/.test(m[0])) end();
    else word = (word || '') + (m[1] ?? m[2] ?? m[0].replace(/[()]/g, ''));
  }
  end();
  return out;
}

// The folders whose node_modules the command reinstalls or deletes, as its text says.
function foldersOf(argv, cwd) {
  const out = new Set(), seen = new Set();

  function script(name, dir, hooks, more) { // `more`: the arguments the manager adds to the script's own line (`"y": "A=1 yarn"`, `yarn y build`)
    const scripts = scriptsOf(dir);
    for (const n of hooks ? [`pre${name}`, name, `post${name}`] : [name]) {
      if (!Object.hasOwn(scripts, n) || seen.has(`${dir}|${n}`)) continue;
      seen.add(`${dir}|${n}`);
      text([scripts[n], ...(n === name ? more.map((a) => `"${a}"`) : [])].join(' '), dir);
    }
  }

  function manager(name, args, from) {
    const words = [];
    let dir = from, others = false, i = 0;
    for (; i < args.length && args[i] !== '--'; i++) {
      const [flag, joined] = args[i].split('=');
      if (!flag.startsWith('-')) {
        words.push(flag);
        if (name !== 'npm' && !INSTALL[name].has(words[0]) && (words[0] !== 'run' || words.length > 1)) break; // what follows is the script's own
      } else if (NOT_HERE.test(args[i])) return;
      else if (FOLDER.has(flag)) dir = dir && at(dir, joined ?? args[++i] ?? '.');
      else if (ALL.has(flag) || (name === 'pnpm' && flag === '-w')) others = true;
      else if (SOME.has(flag)) { others = true; if (joined === undefined) i++; }
    }
    const [sub, next] = words, run = (n) => script(n, dir, name !== 'yarn', args.slice(i + 1)); // yarn 4 runs no pre and post scripts
    if (!dir) return;
    if (INSTALL[name].has(sub) || (name === 'yarn' && !sub)) out.add(dir);
    else if (others || !sub) return;
    else if (sub === 'run' || sub === 'run-script') { if (next) run(next); }
    else if (name !== 'npm' || ['test', 't', 'start'].includes(sub)) run(sub === 't' ? 'test' : sub);
  }

  // One command. Returns the folder the next one runs in, null when that is not known.
  function command(given, dir, otherwise) {
    const words = [...given];
    while (words.length && (/^\w+=/.test(words[0]) || ['npx', 'cross-env'].includes(nameOf(words[0])))) words.shift();
    if (!words.length) return dir;
    const name = nameOf(words[0]), args = words.slice(1);
    if (name === 'cd') {
      const to = args.filter((a) => a !== '/d');
      return to.length === 1 && (dir || path.isAbsolute(to[0])) ? at(dir || '.', to[0]) : null;
    }
    if (!dir || otherwise) return dir;
    if (['bash', 'sh', 'cmd', 'powershell', 'pwsh'].includes(name)) {
      const i = args.findIndex((a) => /^(\/c|-\w*c|-command)$/i.test(a)), rest = args.slice(i + 1);
      if (i >= 0 && rest.length === 1) text(rest[0], dir); else if (i >= 0) command(rest, dir);
    } else if (Object.hasOwn(INSTALL, name)) manager(name, args, dir);
    else if (name === 'rm' && args.some((a) => /^(-\w*r\w*|--recursive)$/i.test(a))) {
      for (const a of args) { const m = /^(.*\/)?node_modules\/*\*?$/.exec(a), p = m && at(dir, m[1] || '.'); if (p) out.add(p); }
    }
    return dir;
  }

  function text(line, start) { let dir = start; for (const c of commandsOf(line)) dir = command(c.words, dir, c.otherwise); }

  command(argv, cwd);
  return [...out];
}

// The node_modules links belay recorded for `tree`, on the task and integration rows that name it: [{ path, target }].
function linksOf(store, tree) {
  const rows = require('./rows.cjs'), { samePath } = require('./git.cjs');
  const trees = [...rows.currentAll(store, 'task').map((t) => t.worktree), ...rows.currentAll(store, 'integration').map((r) => ({ path: r.worktree, junctions: r.junctions, removed_at: r.removed_at }))];
  return trees.filter((t) => t && t.path && !t.removed_at && samePath(t.path, tree)).flatMap((t) => t.junctions || []).filter((j) => path.basename(j.path) === 'node_modules');
}

// Removes each of `links` the command would act through, never what it points to. One that now points elsewhere is not belay's.
// Throws when a link cannot be removed: the check must not run then.
function unlinkFor(argv, cwd, links) {
  const isLink = (p) => { const st = stat(p); return !!st && st.isSymbolicLink(); };
  const mine = links.filter((l) => isLink(l.path) && samePlace(l.path, l.target));
  if (!mine.length) return;
  const dirs = foldersOf(argv, path.resolve(cwd));
  for (const l of mine) if (dirs.some((d) => samePlace(d, path.dirname(l.path))) && isLink(l.path)) fs.unlinkSync(l.path); // asked again: tasks that share a tree record the same link twice
}

// For a check that failed: what to say when a recorded link is gone and no folder took its place, else ''.
const goneNote = (links) => (links.some((l) => !stat(l.path)) ? 'belay: this tree has no node_modules. belay removes its link to yours before a check that reinstalls packages.' : '');

module.exports = { linksOf, unlinkFor, goneNote };
