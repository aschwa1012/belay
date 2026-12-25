'use strict';
// first-commit.cjs — the commands that give a project its first commit, and what keeps belay's run store out of that commit. Every
// place that tells the user to run `git add -A` (init, run, doctor) takes the commands from here, so none can name them while git would
// take the store. Reads files only and never runs git; an ignore rule kept elsewhere (.git/info/exclude, a global file) is not seen, and
// then the advice asks for one more line than was needed.

const fs = require('node:fs');
const path = require('node:path');

const C = require('./config.cjs');
const { locate } = require('./repo-state.cjs');

const FIRST_COMMIT = ['git add -A', 'git commit -m "first commit"'];
const INIT_IGNORE = 'belay init --gitignore';
const OWN_IGNORE = "# belay's run store: never commit it\n/*\n"; // `/*` and not `*`: git ignores as much, and a search started below the folder still finds its files

// The lines as git reads them: only trailing spaces are dropped.
const linesOf = (file) => { try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.replace(/ +$/, '')); } catch { return []; } };

// `p` relative to `root` when it is strictly inside it (links resolved), else null.
function inside(root, p) {
  const rel = path.relative(C.realWithTail(root), C.realWithTail(p));
  return !rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel.split(path.sep).join('/');
}

// What a .gitignore's lines say of the folder `name`: true for a line naming it (`name`, `name/`, `/name`, `/name/`, `name/*`, `name/**`),
// false when a `!` line after that brings it back or might, null when no line speaks of it. A `!` line is passed over only when it is
// plain text naming something else: one with a pattern in it is not worked out here, so it counts as bringing the folder back.
function says(lines, name) {
  const base = name.split('/').pop();
  const folder = new Set([name, `${name}/`, `/${name}`, `/${name}/`, base, `${base}/`]);
  const content = new Set([`${name}/*`, `/${name}/*`, `${name}/**`, `/${name}/**`]);
  let said = null, byContent = false;
  for (const l of lines) {
    if (folder.has(l)) { said = true; byContent = false; }
    else if (content.has(l)) { byContent = said !== true || byContent; said = true; }
    else if (l.startsWith('!') && (byContent || /[*?[\\]/.test(l) || folder.has(l.slice(1)))) said = false; // git cannot bring back a file inside a folder that is ignored as a whole
  }
  return said;
}

// The .gitignore that keeps the data folder out of the repository at `root`: the folder's own, or the nearest one above that names it. Null when none does.
function ignoredBy(root, dataDir) {
  const own = linesOf(`${dataDir}/.gitignore`);
  if ((own.includes('*') || own.includes('/*')) && !own.some((l) => l.startsWith('!'))) return `${dataDir}/.gitignore`;
  const data = C.realWithTail(dataDir), top = C.realWithTail(root);
  for (let d = path.dirname(data); ; d = path.dirname(d)) {
    const file = `${C.fwd(d)}/.gitignore`;
    const said = says(linesOf(file), path.relative(d, data).split(path.sep).join('/'));
    if (said !== null) return said ? file : null;
    if (C.samePath(d, top) || path.dirname(d) === d) return null;
  }
}

// Makes the data folder; true when this call made it. The folder belay names itself gets its own ignore file, so a repository made around
// it later does not take the store. A folder the user named (--data, or a data_dir of their own) gets no file.
function makeDataDir(dataDir, found, ctx) {
  if (fs.existsSync(dataDir)) return false;
  fs.mkdirSync(dataDir, { recursive: true });
  const named = C.overrideOf(ctx) || C.effective(found, 'data_dir').value !== C.KEYS.data_dir.default;
  if (!named) { try { fs.writeFileSync(`${dataDir}/.gitignore`, OWN_IGNORE, { flag: 'wx' }); } catch { /* the advice below reads what is there */ } }
  return true;
}

// Whether `belay init --gitignore`, typed in `dir`, would name this data folder: init uses the config beside it, never a --data of another command.
function initNames(dir, cwd, dataDir) {
  try {
    const at = C.writeDirOf(cwd), found = C.discover(at);
    if (!C.samePath(C.writeDirOf(dir), at) || !found.searched.includes(`${at}/${C.CONFIG_NAME}`) || (found.found && !C.samePath(found.dir, at))) return false;
    return !!inside(at, dataDir) && C.samePath(C.dataDirOf(found, { cwd: at }), dataDir);
  } catch { return false; }
}

const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;

// Takes a folder out of git's index and leaves its files. `-f` because the store changes after it was staged; the path counts from the top of the
// repository, so the command does the same in any folder of it; a miss is an error unless belay does not know that the folder is there.
const unstage = (rel, known) => {
  const spec = `:(top,literal)${rel}`;
  return `git rm -r -f -q --cached ${known ? '' : '--ignore-unmatch '}${/[$`]/.test(spec) ? quote(spec) : `"${spec}"`}`;
};

// Whether git holds files of the data folder already: { state: 'yes' | 'no' | 'unknown', command }.
function tracked(dir, dataDir) {
  const at = locate(dir);
  const rel = at && inside(at.top, dataDir);
  if (!rel) return { state: 'no', command: null };
  const h = require('./git-index.cjs').holds(at, rel);
  return { state: h.state, command: unstage(h.as, h.state === 'yes') };
}

// How to add the line without a command of belay's. In Windows PowerShell 5.1 `>>` writes UTF-16, which git does not read; the empty first value ends a last line that has no line end.
const notText = (file) => { try { return fs.readFileSync(file).includes(0); } catch { return false; } };
function byHand(root, rel) {
  const file = `${C.fwd(root)}/.gitignore`;
  const how = notText(file) ? 'save that file as UTF-8 first: it is UTF-16 now, which git does not read' : /^[\x20-\x7e]+$/.test(rel) ? `in PowerShell: Add-Content -Encoding ascii -LiteralPath ${quote(file)} -Value '',${quote(`${rel}/`)}` : 'save the file as UTF-8';
  return `add the line ${rel}/ to ${file} (${how}), because that folder is belay's run store and must not be committed; after git add -A, check with git status that ${rel}/ is not listed`;
}

// { steps, by_hand }: the commands for a first commit in `dir`, and what the user must do first when no belay command can. `init: false`
// when `belay init --gitignore` was just tried and failed.
function firstCommit({ dir, dataDir, cwd, init = true }) {
  const at = locate(dir);
  const root = (at && at.top) || dir;
  const rel = inside(root, dataDir);
  if (!rel) return { steps: [...FIRST_COMMIT], by_hand: null };
  const t = tracked(dir, dataDir);
  const steps = [...(t.state === 'no' ? [] : [t.command]), ...FIRST_COMMIT]; // an ignore rule does not hold for a store that was staged before
  if (ignoredBy(root, dataDir)) return { steps, by_hand: null };
  const own = C.writeDirOf(cwd); // where that command writes
  if (init && initNames(dir, cwd, dataDir)) return notText(`${own}/.gitignore`) ? { steps, by_hand: byHand(own, inside(own, dataDir)) } : { steps: [INIT_IGNORE, ...steps], by_hand: null };
  return { steps, by_hand: byHand(root, rel) };
}

const listed = (steps) => steps.map((c) => `\`${c}\``).join(', then ');

// A repository with no commit: the text a run refuses with and doctor shows.
function noCommitMessage(a) {
  const why = a.steps.length > FIRST_COMMIT.length ? "; the commands before git add keep belay's run store out of it and delete nothing" : '';
  return `the repository has no commit yet: belay cuts each worker's tree from a commit. ${a.by_hand ? `First ${a.by_hand}. Then make` : 'Make'} a first commit (${listed(a.steps)}${why}) and run again`;
}

// No repository at all, for a project whose plan is on.
function noGitMessage(a, dir) {
  return `${dir} is not in a git repository: belay builds each task in its own worktree, cut from a commit. ${a.by_hand ? `First ${a.by_hand}. Then, in` : 'In'} ${dir}, run ${listed(['git init', ...a.steps])}`;
}

module.exports = { FIRST_COMMIT, INIT_IGNORE, says, linesOf, ignoredBy, makeDataDir, tracked, firstCommit, listed, noCommitMessage, noGitMessage };
