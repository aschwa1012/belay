'use strict';
// task-shape.cjs - the forms of a task's `acceptance.commands` and `files_owned` belay can use. task.create refuses any other, naming the right
// one: commands that are not a list of { argv: [strings] } would never run, and a pattern in files_owned matches no file. A task stored in such a
// form before the refusal still loads, and a task made from it (a fix, a follow-up, a conflict fix) may carry what it carries: `carried` returns
// the rows of the tasks the new one names, and is called only when something is wrong. The evaluation reports the commands as not run.

const FORM = 'commands: [{ argv: ["npm", "test"] }]';

// What keeps one command from running, or null.
function commandError(c) {
  if (!c || !Array.isArray(c.argv) || !c.argv.length || !c.argv[0] || c.argv.some((x) => typeof x !== 'string')) return 'argv must be a non-empty array of strings';
  return c.cwd && typeof c.cwd !== 'string' ? 'cwd must be a string' : null;
}

// The commands of an acceptance as a list: a stored value that is no list is one command that cannot run, never none.
const commandsOf = (acceptance) => {
  const v = acceptance ? acceptance.commands : null;
  return Array.isArray(v) ? v : v == null ? [] : [null];
};

function commandsError(acceptance, carried = () => []) {
  const v = acceptance ? acceptance.commands : null;
  if (v == null || (Array.isArray(v) && !v.some(commandError))) return null;
  const old = new Set(carried().map((t) => t.acceptance && t.acceptance.commands).flatMap((c) => (Array.isArray(c) ? c : [c])).map((c) => JSON.stringify(c)));
  if (!Array.isArray(v)) return old.has(JSON.stringify(v)) ? null : `task.acceptance.commands must be a list, one entry per command, each argument its own string: ${FORM}`;
  const i = v.findIndex((c) => commandError(c) && !old.has(JSON.stringify(c)));
  return i < 0 ? null : `task.acceptance.commands[${i}]: ${commandError(v[i])}, as in ${FORM}`;
}

// Only * and ? make a pattern: no Windows file name holds them, while [id], (shop) and {x} are ordinary names.
function ownedError(files, carried = () => []) {
  const bad = files.filter((p) => /[*?]/.test(p));
  if (!bad.length) return null;
  const old = new Set(carried().flatMap((t) => (Array.isArray(t.files_owned) ? t.files_owned : [])));
  const p = bad.find((x) => !old.has(x));
  return p === undefined ? null : `task.files_owned takes plain paths, not patterns: ${JSON.stringify(p)} would own nothing. Name each file, or a folder ("src") to own everything under it; "." owns the whole tree`;
}

module.exports = { FORM, commandError, commandsOf, commandsError, ownedError };
