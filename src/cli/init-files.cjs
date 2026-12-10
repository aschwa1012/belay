'use strict';
// init-files.cjs — what `belay init` does beyond the config file: the optional starter spec (--spec), the .gitignore line for the data
// directory (reported always, appended only with --gitignore), and the lines that say what to run next and what to commit. Pure but for
// the files it is asked to write; it never overwrites a spec and never edits a .gitignore without the flag. A write that fails is a
// result with `action: 'failed'`, never a thrown error, so the receipt of what was already written survives it.

const fs = require('node:fs');
const path = require('node:path');

const SPEC_NAME = 'belay-spec.json';
const RUN_COMMAND = 'belay run --interactive';
const FETCH_COMMAND = 'belay embedder fetch';
const STARTER_SPEC = { worktree: '.', mode: 'interactive' };

const mb = (n) => Math.max(1, Math.round(n / 1e6));

// Strips --spec and --gitignore. { rest, spec, gitignore }.
function takeFlags(argv) {
  return { rest: argv.filter((a) => a !== '--spec' && a !== '--gitignore'), spec: argv.includes('--spec'), gitignore: argv.includes('--gitignore') };
}

// Whether `dir` or a parent holds a .git entry (a folder, or the file a worktree has).
function inGitRepo(dir) {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return true;
    const up = path.dirname(d);
    if (up === d) return false;
    d = up;
  }
}

// Whether the file's lines end the folder `name` up as ignored: a line naming it (`name`, `name/`, `/name`, `/name/`, `name/*`, `name/**`),
// not undone by a later `!` line for the same names.
function ignores(text, name) {
  const forms = [name, `${name}/`, `/${name}`, `/${name}/`, `${name}/*`, `/${name}/*`, `${name}/**`, `/${name}/**`];
  const want = new Set(forms);
  const undo = new Set(forms.map((f) => `!${f}`));
  let ignored = false;
  for (const raw of String(text).replace(/^﻿/, '').split(/\r?\n/)) {
    const l = raw.trim();
    if (want.has(l)) ignored = true;
    else if (undo.has(l)) ignored = false;
  }
  return ignored;
}

// { action, path, line } for the data dir's ignore line. action: not_git | outside_project | already_ignored | added | suggested | failed.
function gitignore(writeDir, dataDir, add) {
  const rel = path.relative(writeDir, dataDir).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { action: 'outside_project', path: null, line: null };
  const line = `${rel}/`;
  const file = `${writeDir}/.gitignore`;
  if (!inGitRepo(writeDir)) return { action: 'not_git', path: file, line };
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return { action: 'failed', path: file, line, error: e.message }; }
  if (ignores(text, rel)) return { action: 'already_ignored', path: file, line };
  if (!add) return { action: 'suggested', path: file, line };
  const eol = text.includes('\r\n') ? '\r\n' : '\n'; // a CRLF file gets a CRLF line
  try { fs.appendFileSync(file, `${text && !/\n$/.test(text) ? eol : ''}${line}${eol}`); } catch (e) { return { action: 'failed', path: file, line, error: e.message }; }
  return { action: 'added', path: file, line };
}

// { action, path, bytes?, error? }: created | kept (one is there and is never touched) | not_asked | failed.
function starterSpec(writeDir, want) {
  const file = `${writeDir}/${SPEC_NAME}`;
  if (!want) return { action: 'not_asked', path: file };
  try { fs.writeFileSync(file, `${JSON.stringify(STARTER_SPEC, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' }); }
  catch (e) {
    if (e.code !== 'EEXIST') return { action: 'failed', path: file, error: e.message };
    try { return { action: 'kept', path: file, bytes: fs.statSync(file).size }; } catch (e2) { return { action: 'failed', path: file, error: e2.message }; }
  }
  return { action: 'created', path: file, bytes: fs.statSync(file).size };
}

// What to run next, in order: the model fetch first when the model is not in the cache (a run does not start without it).
function nextSteps(model, mode = 'required', repo = null) {
  const missing = model && model.present === false && mode === 'required'; // keyword and off start without the model
  const commit = repo && repo.state === 'no_commit' ? require('./repo-state.cjs').FIRST_COMMIT : []; // a worker's tree is cut from a commit
  return [...commit, ...(missing ? [FETCH_COMMAND] : []), RUN_COMMAND];
}

// The text lines for the receipt: the spec, the .gitignore, what to commit, and the next command.
function lines({ spec, ignore, dataRel, model, mode = 'required', repo = null }) {
  const out = [];
  if (spec.action === 'created') out.push(`wrote ${spec.path} (${spec.bytes} bytes): the interactive defaults, which \`${RUN_COMMAND}\` also uses when this file is absent`);
  if (spec.action === 'kept') out.push(`kept ${spec.path} (${spec.bytes} bytes); it already existed and was not touched`);
  if (spec.action === 'failed') out.push(`could not write ${spec.path}: ${spec.error}`);
  if (ignore.action === 'added') out.push(`added ${ignore.line} to ${ignore.path}`);
  if (ignore.action === 'already_ignored') out.push(`${ignore.line} is already ignored by ${ignore.path}`);
  if (ignore.action === 'suggested') out.push(`${ignore.line} is not in ${ignore.path}: add that line, or run belay init --gitignore to have it appended (belay does not edit your .gitignore otherwise)`);
  if (ignore.action === 'not_git') out.push(`this is not a git repository, so ${ignore.path} was not touched; if you make one, keep ${ignore.line} out of it`);
  if (ignore.action === 'failed') out.push(`${ignore.path} was not changed: ${ignore.error}; add this line to it by hand: ${ignore.line}`);
  const git = ignore.action !== 'not_git';
  const files = `belay.config.json${ignore.action === 'added' ? `, ${path.basename(ignore.path)}` : ''} (and ${SPEC_NAME} if you made one)`;
  out.push(`commit ${files}${git ? ' before your first run: a merge into your branch is refused while they are uncommitted' : ''}; do not commit ${dataRel ? `${dataRel}/` : 'the data directory'}, which holds the run store`);
  out.push('');
  const steps = nextSteps(model, mode, repo);
  const note = (c) => {
    if (c === FETCH_COMMAND) return `   (the embedding model is not downloaded yet${model && model.bytes ? `, about ${mb(model.bytes)} MB, one time` : ''}; a run does not start without it)`;
    if (c === steps[0] && repo && repo.state === 'no_commit') return "   (the repository has no commit yet: belay cuts each worker's tree from a commit)";
    return '';
  };
  steps.forEach((c, i) => out.push(`${i === 0 ? 'next' : 'then'}: ${c}${note(c)}`));
  if (model && model.present === false && mode === 'memory_off') out.push('  the embedding model is not downloaded; memory is off in this configuration, so a run does not need it; belay embedder fetch downloads it');
  else if (model && model.present === false && mode !== 'required') out.push(`  the embedding model is not downloaded; memory.on_embedder_failure is ${mode}, so a run starts without it (${mode === 'keyword' ? 'notes ranked by keywords only' : 'memory off'}); belay embedder fetch downloads it`);
  out.push(`  ${RUN_COMMAND} starts an interactive session here with belay's own orchestrator instructions; they ship with belay and refresh on upgrade, so nothing is copied.`);
  out.push('  to edit them: belay prompt --interactive --out prompt.md, then name it as "prompt_file" in a belay-spec.json');
  return out;
}

module.exports = { takeFlags, gitignore, starterSpec, lines, nextSteps, inGitRepo, RUN_COMMAND, SPEC_NAME };
