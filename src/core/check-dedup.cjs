'use strict';
// check-dedup.cjs — which commands of one integration are the same check, and what to call each one.
//
// An integration runs the call's `checks`, the run's merge checks and every merged task's acceptance commands on the merged head. A command
// that appears more than once is run once. Two rules say "the same":
//   1. Exact: the same argv after whitespace normalisation, in the same directory. Normalising trims every argument, and collapses runs of
//      whitespace inside the command string of a shell wrapper (`cmd /c`, `sh -c`, `powershell -Command`) when that string holds no quote.
//   2. `node --test` files: two commands with the same node options and directory, where every test file of one is named by the other, are
//      one check run once, for the larger. It is run with the larger file list, so the smaller command's task is judged by that run.
//      A rule that CANNOT see: a glob or a directory (`tests/`, `tests/**`) is an opaque string and covers nothing; a command with any
//      option other than --test, --require/-r and --import (a name pattern, a reporter, --test-only) is never merged; two commands that
//      each name files the other lacks stay two runs; paths that differ only in letter case or in `..` segments are two files.
// The merge is conservative: when the covering command fails, the covered one reads as failed too, even if its own files would have passed.

const SHELLS = new Set(['cmd', 'cmd.exe', 'sh', 'bash', 'zsh', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);
const base = (p) => String(p).split(/[\\/]/).pop();
const lower = (p) => base(p).toLowerCase();
const fwd = (p) => String(p).trim().split('\\').join('/').replace(/^(\.\/)+/, '');

function normArgv(argv) {
  const a = argv.map((x) => String(x).trim());
  if (a.length >= 3 && SHELLS.has(lower(a[0]))) {
    const i = a.findIndex((x, j) => j > 0 && /^(-c|\/c|\/k|-command)$/i.test(x));
    if (i > 0) for (let j = i + 1; j < a.length; j++) if (!/['"]/.test(a[j])) a[j] = a[j].replace(/\s+/g, ' ');
  }
  return a;
}

// The identity of a command in one directory.
const keyOf = (argv, cwd) => JSON.stringify([normArgv(argv), cwd]);

// -> { context, files: Set } for `node --test <files>` with only neutral options, else null.
function nodeTest(argv) {
  if (lower(argv[0]).replace(/\.exe$/, '') !== 'node') return null;
  const opts = [], files = [];
  let test = false;
  for (let i = 1; i < argv.length; i++) {
    const a = String(argv[i]).trim();
    if (a === '--test') { test = true; continue; }
    const eq = /^--(require|import)=(.*)$/.exec(a);
    if (eq) { opts.push(`--${eq[1]} ${fwd(eq[2])}`); continue; }
    if (a === '--require' || a === '-r' || a === '--import') {
      if (i + 1 >= argv.length) return null;
      opts.push(`${a === '-r' ? '--require' : a} ${fwd(argv[++i])}`);
      continue;
    }
    if (a.startsWith('-')) return null;
    files.push(fwd(a));
  }
  return test && files.length ? { context: JSON.stringify(opts.sort()), files: new Set(files) } : null;
}

const covers = (big, small) => { for (const f of small.files) if (!big.files.has(f)) return false; return true; };

// `entries`: [{ argv, cwd, timeout_ms, task_ids, source?, ... }], already one per exact command. -> the entries to run, in order; an entry
// another covers is folded into it: its task ids join the cover's, a `source` of 'integrate' or a `run_level` mark carries over, its timeout is
// the larger, and the cover lists it under `covered: [{ argv, task_ids }]`.
function collapse(entries) {
  const info = entries.map((e) => { const n = nodeTest(e.argv); return n ? { ...n, cwd: e.cwd } : null; });
  const coveredBy = entries.map((_, i) => {
    const me = info[i];
    if (!me) return -1;
    let best = -1;
    entries.forEach((_o, j) => {
      const o = info[j];
      if (j === i || !o || o.context !== me.context || o.cwd !== me.cwd || !covers(o, me)) return;
      const strict = o.files.size > me.files.size;
      if (!(strict || (o.files.size === me.files.size && j < i))) return;
      if (best === -1 || info[best].files.size < o.files.size) best = j;
    });
    return best;
  });
  const top = (i) => { let k = i; while (coveredBy[k] !== -1) k = coveredBy[k]; return k; };
  const out = entries.map((e) => ({ ...e, task_ids: [...e.task_ids] }));
  entries.forEach((e, i) => {
    if (coveredBy[i] === -1) return;
    const t = out[top(i)];
    for (const id of e.task_ids) if (!t.task_ids.includes(id)) t.task_ids.push(id);
    if (e.source === 'integrate') t.source = 'integrate';
    if (e.run_level) t.run_level = true;
    if (e.stated !== undefined && (e.timeout_ms > t.timeout_ms || (e.timeout_ms === t.timeout_ms && e.stated))) t.stated = e.stated; // whether the larger limit is one somebody set
    t.timeout_ms = Math.max(t.timeout_ms, e.timeout_ms);
    t.covered = [...(t.covered || []), { argv: e.argv, task_ids: e.task_ids }];
  });
  return out.filter((_e, i) => coveredBy[i] === -1);
}

// Whether command `small` is the same check as `big`, or a node --test run whose files `big` names, in the same directory (a cwd is compared as written, '.' and an
// omitted one alike). The pair rule of collapse, for commands that are not run together (a task's commands against the run's merge checks).
const cwdOf = (c) => fwd(c.cwd || '.');
function coveredBy(small, big) {
  if (cwdOf(small) !== cwdOf(big)) return false;
  if (keyOf(small.argv, '') === keyOf(big.argv, '')) return true;
  const a = nodeTest(small.argv), b = nodeTest(big.argv);
  return !!(a && b && a.context === b.context && covers(b, a));
}
// How specific a command is: the number of test files of a node --test command (fewer is narrower), else a large number.
const breadth = (c) => { const n = nodeTest(c.argv); return n ? n.files.size : 1e6; };

const q = (a) => (/\s/.test(a) || a === '' ? JSON.stringify(a) : a);
// A check's name: the whole command line (its program by base name), cut in the middle when long so two commands that differ at the end
// still read differently. Never empty for a command.
function label(argv, max = 100) {
  if (!Array.isArray(argv) || !argv.length) return '';
  const a = normArgv(argv);
  let s = [base(a[0]), ...a.slice(1).map(q)].join(' ');
  if (s.length > max) { const tail = Math.min(36, Math.floor(max / 3)); s = `${s.slice(0, max - tail - 1)}…${s.slice(-tail)}`; }
  return s;
}
// Labels for a list of checks (each with `argv`), made unique: a repeated label gets ` #n`.
function labels(list, max = 100) {
  const l = list.map((c) => label(c && c.argv, max)), n = new Map();
  for (const s of l) n.set(s, (n.get(s) || 0) + 1);
  const at = new Map();
  return l.map((s) => { if (n.get(s) < 2) return s; const k = (at.get(s) || 0) + 1; at.set(s, k); return `${s} #${k}`; });
}

module.exports = { keyOf, normArgv, nodeTest, collapse, label, labels, coveredBy, breadth };
