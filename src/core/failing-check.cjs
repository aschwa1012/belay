'use strict';
// failing-check.cjs — how a failed command is named wherever a merge, an evaluation or a wake reports it: the whole command line,
// shortened in the middle, and the tail of its output (bounded, with the progress lines a terminal overwrites stripped, the END of
// stderr kept). One definition for the task listing, the E8 wake's cause and the merge's own git error, so the three cannot disagree.
// Pure: no store, no clock, no process.

const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g');
const PROGRESS = /^\s*(Updating files|Checking out files|Receiving objects|Resolving deltas|Counting objects|Compressing objects|Enumerating objects|Unpacking objects|Writing objects|remote: [A-Za-z ]+)\s*:\s+\d+%/;

// A line a terminal would have overwritten (it holds a carriage return) is its last segment only; a git progress line is no line at all.
function keepLine(raw) {
  const seg = raw.includes(CR) ? raw.slice(raw.lastIndexOf(CR) + 1) : raw;
  const l = seg.replace(ANSI, '').replace(/\s+$/, '');
  return l && !PROGRESS.test(l) ? l : null;
}

// text -> the lines worth reading, in order.
function cleanLines(text) {
  const out = [];
  for (const raw of String(text == null ? '' : text).split(LF)) { const l = keepLine(raw); if (l !== null) out.push(l); }
  return out;
}

// The tail of an output: its last `max` characters of cleaned lines (whole lines where it can), with `...` where the start was cut.
function tailOf(text, max = 400) {
  const s = cleanLines(text).join(LF);
  if (s.length <= max) return s;
  const cut = s.slice(-max);
  const nl = cut.indexOf(LF);
  return `...${nl >= 0 && nl < max / 2 ? cut.slice(nl + 1) : cut}`;
}

// A command line, whole when it fits, else its head and its end around `...`.
function commandLine(argv, max = 120) {
  const s = (Array.isArray(argv) ? argv.map(String) : [String(argv == null ? '?' : argv)]).map((a, i) => (i === 0 ? a.split(/[\\/]/).pop() : a)).join(' ');
  if (s.length <= max) return s;
  const keep = max - 5;
  return `${s.slice(0, Math.ceil(keep / 2))} ... ${s.slice(-Math.floor(keep / 2))}`;
}

// A stderr kept for a message: whole when short, else its first lines and its end, so the cause at the end survives.
function stderrFor(raw, max = 800) {
  const s = cleanLines(raw).join(LF);
  if (s.length <= max) return s;
  const head = Math.floor(max / 4);
  return `${s.slice(0, head)}${LF}[...]${LF}${s.slice(-(max - head - 7))}`;
}

// How a check that ran out of time is said, with whose limit it was: belay's default holds for a command that states no timeout_ms, and only the
// orchestrator can give it one. '' for a check that did not time out. The limit is on the check (a merge's) or its `detail` (an evaluation's).
function limitWords(c) {
  const d = { ...c, ...(c && c.detail) };
  if (d.timed_out !== true && !(c && c.timed_out === true)) return '';
  if (!(d.timeout_ms > 0) || d.budget_capped_ms != null) return 'timed out';
  const s = `${Math.round(d.timeout_ms / 100) / 10} s`;
  return d.default_timeout ? `timed out at belay's default ${s} (no timeout_ms set)` : `timed out after ${s}`;
}

// One failed check as the listing and the wake show it: { command, exit_code?, timed_out?, spawn_error?, tail }. `tail`: the end of
// stderr, then of stdout, within `max` characters in all; nothing when the check kept no output.
function describe(c, max = 400) {
  if (!c || typeof c !== 'object') return null;
  const d = c.detail && typeof c.detail === 'object' ? c.detail : {};
  const err = d.stderr_tail != null ? d.stderr_tail : c.stderr_tail;
  const out = d.stdout_tail != null ? d.stdout_tail : c.stdout_tail;
  const e = tailOf(err, Math.ceil(max * 0.6)); const o = tailOf(out, max - e.length);
  const tail = [e && `stderr: ${e}`, o && `stdout: ${o}`].filter(Boolean).join(LF);
  const timed = c.timed_out === true || d.timed_out === true;
  const spawn = c.spawn_error || d.spawn_error || null;
  const what = c.kind && c.kind !== 'command' ? c.kind : null;
  const held = d.held_back || c.held_back; // the variables belay kept from it (held-env.cjs)
  return { command: what || commandLine(c.argv), ...(held ? { held_back: held } : {}), ...(c.exit_code != null ? { exit_code: c.exit_code } : {}), ...(timed ? { timed_out: true } : {}), ...(timed && limitWords(c).length > 'timed out'.length ? { limit: limitWords(c) } : {}), ...(spawn ? { spawn_error: spawn } : {}), ...(c.not_run ? { not_run: String(c.not_run).slice(0, 160) } : {}), ...(tail ? { tail } : {}) };
}

// The checks of an integration row (or a task's results) that did not pass, each described.
const failingOf = (checks, max = 400) => (Array.isArray(checks) ? checks.filter((c) => c && c.passed === false).map((c) => describe(c, max)) : []);

// A held_back note up to its first bracket: "belay held back STRIPE_KEY from this check". Empty when there is none.
const heldShort = (c) => String((c && ((c.detail && c.detail.held_back) || c.held_back)) || '').split(' (')[0];

// One line for a wake or a text view: `npm test exit 1 (stderr: ...)`, then what belay held back, so the output's own end stays.
function oneLine(f, tailMax = 160) {
  if (!f) return '';
  const t = f.tail ? ` (${tailOf(f.tail.replace(/\s*\n\s*/g, ' | '), tailMax)})` : '';
  return `${f.command}${f.exit_code != null ? ` exit ${f.exit_code}` : ''}${f.timed_out ? ` ${f.limit || 'timed out'}` : ''}${f.spawn_error ? ` not run: ${f.spawn_error}` : ''}${t}${f.held_back ? ` [${heldShort(f)}; the user's setting pass_env passes it]` : ''}`;
}

// A stateful filter over a stream's chunks: what keepLine keeps, so a command's captured stderr holds no progress lines. `add(s)` -> the text to keep; `end()` -> the last partial line.
function progressFilter() {
  let pending = '';
  return {
    add(s) {
      const j = pending + s; const parts = j.split(LF); pending = parts.pop();
      const kept = parts.map(keepLine).filter((l) => l !== null);
      return kept.length ? kept.join(LF) + LF : '';
    },
    end() { const l = keepLine(pending); pending = ''; return l === null ? '' : l; },
  };
}

module.exports = { cleanLines, tailOf, commandLine, stderrFor, limitWords, describe, failingOf, heldShort, oneLine, progressFilter, keepLine };
