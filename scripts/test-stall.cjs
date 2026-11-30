'use strict';
// scripts/test-stall.cjs: `npm run test:stall`. Phase 1 of the suite with random, seeded stalls injected
// (tests/helpers/stall-inject.cjs) and the child process trace on. Never a required check.
//
//   BELAY_TEST_STALL_SEED   the seed (default: a fresh one, printed on the first line)
//   BELAY_TEST_STALL_P      probability per call (default 0.01)
//   BELAY_TEST_STALL_MS     delay range, `min-max` (default 200-1500)
//   BELAY_TEST_STALL_GAP    the fewest wrapped calls between two stalls in one process (default 200; 0 for none). It spreads the
//                           stalls over the light files instead of piling them into the few that make the most calls
//   BELAY_TEST_STALL_KINDS  `spawn+fs` (default)
//   BELAY_TEST_STALL_LOG    where the stall log goes; BELAY_TEST_SPAWN_TRACE likewise for the trace. Unset, each is a
//                           folder of the OS temp dir that is removed when the run ends
//   BELAY_TEST_STALL_REPORT_ONLY=1  exit 0 when the only problem is failing tests, which are reported in the output, as
//                           a warning per file and in the job summary; a bad spec, a phase that hit its bound and a
//                           report that names no failing file still exit non-zero (the nightly workflow sets this)
//   BELAY_TEST_SHARD, BELAY_TEST_CONCURRENCY: as for `npm test`
// On a failure it prints the seed, the stalls recorded for each failing test file with the time of each, and the command that
// repeats that file. A failing file with no stall recorded is listed apart, as not a stall finding. It also prints what the run
// injected (`N processes, M calls, K stalls`) and exits non-zero, in report-only mode too, when no test process installed the
// stalls or a run with many calls (over 10/p) drew none; with p=0 that check is skipped.
// The same seed gives the same stalls again only when a test's calls come in the same order.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { parseSpec } = require('../tests/helpers/stall-inject.cjs');

const ROOT = path.join(__dirname, '..');
const HELPER = path.join(ROOT, 'tests', 'helpers', 'stall-inject.cjs').split(path.sep).join('/');

function specFromEnv(env = process.env, fresh = () => crypto.randomInt(1, 2 ** 31)) {
  const seed = env.BELAY_TEST_STALL_SEED || String(fresh());
  const parts = [`seed=${seed}`, `p=${env.BELAY_TEST_STALL_P || '0.01'}`, `ms=${env.BELAY_TEST_STALL_MS || '200-1500'}`, `kinds=${env.BELAY_TEST_STALL_KINDS || 'spawn+fs'}`, `gap=${env.BELAY_TEST_STALL_GAP || '200'}`];
  const text = parts.join(',');
  if (!parseSpec(text)) throw new Error(`the stall spec ${JSON.stringify(text)} is not usable (seed=<integer>,p=<0..1>,ms=<min>-<max>,kinds=spawn+fs,gap=<calls>)`);
  return text;
}

// The test files named under Node's "failing tests" section of a run's output.
function failingFiles(output) {
  const at = output.search(/failing tests:/i);
  if (at < 0) return [];
  return [...new Set([...output.slice(at).split('\\').join('/').matchAll(/(tests\/[A-Za-z0-9_./-]+\.test\.cjs)/g)].map((m) => m[1]))];
}

// { test file path: [stall lines] } from the folder the preload wrote.
function stallsByFile(dir) {
  const out = {};
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { return out; }
  for (const n of names) {
    for (const line of fs.readFileSync(path.join(dir, n), 'utf8').split('\n')) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o && o.ev === 'stall') (out[o.file] = out[o.file] || []).push(o);
    }
  }
  return out;
}

// What the run injected, from the summary line each test process writes at exit: { processes, calls, stalls }.
function injectionStats(dir) {
  const st = { processes: 0, calls: 0, stalls: 0 };
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { return st; }
  for (const n of names) {
    for (const line of fs.readFileSync(path.join(dir, n), 'utf8').split('\n')) {
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!o || o.ev !== 'summary') continue;
      st.processes += 1;
      st.calls += Object.values(o.calls || {}).reduce((a, b) => a + (Number(b) || 0), 0);
      st.stalls += Number(o.stalls) || 0;
    }
  }
  return st;
}

const injectionLine = (st) => `${st.processes} processes, ${st.calls} calls, ${st.stalls} stalls`;

// Why the run cannot be called a stall run, or null. A run in which no test process installed the stalls (no summary line), or
// in which many calls drew no stall at all, tested nothing and must not read as a clean night. With p=0 nothing is expected.
function injectionProblem(st, p) {
  if (st.processes === 0) return 'no test process installed the stalls (no summary in the stall log)';
  if (p > 0 && st.stalls === 0 && st.calls > 10 / p) return `${st.calls} wrapped calls at p=${p} drew no stall (the stalls are not being injected)`;
  return null;
}

// PowerShell that runs one file with what the run loaded: the same preloads in the same order, the same per-test bound, the
// trace on, and the run's empty model cache. The variables are set and restored (to what the shell had, not deleted) inside a
// script block, the stalls it recorded are printed, and its temp folder is removed, so the shell is left as it was.
// It also sets what the runner sets in the test processes' environment (BELAY_TEST_PRELOADS, BELAY_TEST_PHASES), because a test can
// read those and behave differently, and clears BELAY_TEST_STALL_ACTIVE (a shell that has it would make the repeat install nothing).
function reproduce(file, text) {
  const names = ['BELAY_TEST_STALL', 'BELAY_TEST_STALL_LOG', 'BELAY_TEST_SPAWN_TRACE', 'BELAY_MODEL_CACHE', 'BELAY_PHASE_EMPTY_CACHE', 'BELAY_TEST_PRELOADS', 'BELAY_TEST_PHASES', 'BELAY_TEST_STALL_ACTIVE'];
  return "& { $d = Join-Path $env:TEMP ('belay-stall-repeat-' + [guid]::NewGuid().ToString('N').Substring(0, 8)); New-Item -ItemType Directory -Path \"$d/models\" | Out-Null; "
    + `$names = ${names.map((n) => `'${n}'`).join(', ')}; $saved = @{}; foreach ($n in $names) { $saved[$n] = [Environment]::GetEnvironmentVariable($n) }; `
    + `try { $env:BELAY_TEST_STALL = '${text}'; $env:BELAY_TEST_STALL_LOG = "$d/log"; $env:BELAY_TEST_SPAWN_TRACE = "$d/trace"; $env:BELAY_MODEL_CACHE = "$d/models"; $env:BELAY_PHASE_EMPTY_CACHE = '1'; `
    + `$env:BELAY_TEST_PRELOADS = ($PWD.Path -replace '\\\\', '/') + '/tests/helpers/stall-inject.cjs'; $env:BELAY_TEST_PHASES = '1'; $env:BELAY_TEST_STALL_ACTIVE = $null; `
    + `node --test --test-timeout=60000 --require ./tests/helpers/tmp.cjs --require ./tests/helpers/stall-inject.cjs --require ./tests/helpers/spawn-trace.cjs ${file}; `
    + `Get-ChildItem "$d/log" -Filter *.jsonl -ErrorAction SilentlyContinue | Get-Content | Where-Object { $_ -match '"ev":"stall"' } } `
    + 'finally { foreach ($n in $names) { [Environment]::SetEnvironmentVariable($n, $saved[$n]) }; Remove-Item $d -Recurse -Force -ErrorAction SilentlyContinue } }';
}

// What the runner (scripts/test.cjs) itself printed at the end of the run, read from its own lines at the end of the output and
// never from the test text above them: the phase result, node's test count, and any temp-guard leak.
// Tests print lines of the same shape (tests/run/test-runner.test.cjs runs whole phases), so the runner's own lines are taken
// only from after node's final `ℹ duration_ms` line, which the runner prints after all node output. With no such line, or no
// runner line after it, the result is unknown (null).
function runnerFacts(output) {
  const ends = [...output.matchAll(/^ℹ duration_ms .*$/gm)];
  const cut = ends.length ? ends[ends.length - 1].index : -1;
  const head = cut < 0 ? '' : output.slice(0, cut);
  const tail = cut < 0 ? '' : output.slice(cut);
  const last = (text, re) => { const g = new RegExp(re.source, 'gm'); let m; let r = null; while ((m = g.exec(text))) r = m; return r; };
  const phase = last(tail, /^phase 1: exit (\d+)( \(stop failed\))?\r?$/);
  const tests = last(head, /^ℹ tests (\d+)\r?$/);
  const leaks = [];
  const g = /^tmp guard: (?!0 top-level entries|\d+ PowerShell probe files)(.+?)\r?$/gm;
  for (let m; (m = g.exec(tail));) leaks.push(`tmp guard: ${m[1]}`);
  return { phase1: phase ? Number(phase[1]) : null, stopFailed: !!(phase && phase[2]), tests: tests ? Number(tests[1]) : null, leaks };
}

// A stall as one report line: the call, how long it lasted and when it began (UTC), so it can be matched with a failure's time.
const stallLine = (s) => `    call ${s.n} ${s.fn} ${s.target}: ${s.ms} ms${s.t ? ` at ${s.t}` : ''}`;

// The failing files split by what the log holds: { stalled: files with at least one stall, unstalled: files with none }.
function splitFailures(files, by) {
  return { stalled: files.filter((f) => (by[f] || []).length > 0), unstalled: files.filter((f) => !(by[f] || []).length) };
}

// The text of the warning annotation for one failing file.
function annotation(file, stalls, seed) {
  return stalls.length
    ? `::warning file=${file}::failed under stall seed ${seed} with ${stalls.length} stalls recorded; the job summary has the stalls and the repeat command`
    : `::warning file=${file}::failed with no stall in this file (not a stall finding) under stall seed ${seed}; an environment difference or a plain flake`;
}

function report(output, text, logDir, write = (s) => process.stdout.write(s + '\n')) {
  const files = failingFiles(output);
  const by = stallsByFile(logDir);
  const { stalled, unstalled } = splitFailures(files, by);
  write(`stall run FAILED with ${text}`);
  if (stalled.length) write('  stall findings (the failing file had stalls):');
  for (const f of stalled) {
    const stalls = by[f];
    write(`  ${f}: ${stalls.length} stalls recorded`);
    for (const s of stalls.slice(0, 40)) write(stallLine(s));
    write(`  repeat: ${reproduce(f, text)}`);
  }
  if (unstalled.length) write('  failed with no stall in this file (not a stall finding):');
  for (const f of unstalled) {
    write(`  ${f}: 0 stalls recorded`);
    write(`  repeat: ${reproduce(f, text)}`);
  }
  if (!files.length) write('  no failing test file was named in the output (a hung or killed phase?)');
  return files;
}

// What the job summary gets: the report in a code fence.
const summaryText = (lines) => '```\n' + lines.join('\n') + '\n```\n';

// The exit code. With reportOnly, failing tests that are named in the report do not fail the job; anything else that went wrong
// still does: no test ran (or the count cannot be read), the phase hit its bound or could not be stopped (or its result line is
// missing), or a failure the report cannot name.
// `problem` (from injectionProblem) means the run injected nothing it should have: an error in every mode, since a run that
// stalled nothing says nothing about timing.
function exitFor(code, output, files, reportOnly, problem = null) {
  if (problem) return code || 1;
  if (!reportOnly) return code;
  const f = runnerFacts(output);
  if (!(f.tests > 0)) return code || 1;
  if (code === 0) return 0;
  const infrastructure = f.phase1 === null || f.phase1 === 124 || f.stopFailed || files.length === 0;
  return infrastructure ? code : 0;
}
async function main() {
  let text;
  try { text = specFromEnv(); } catch (e) { console.error(e.message); process.exit(2); }
  const seed = /seed=(-?\d+)/.exec(text)[1];
  const spec = parseSpec(text);
  const own = [];
  const folder = (named, prefix) => {
    if (named) return named.split('\\').join('/');
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)).split('\\').join('/');
    own.push(d);
    return d;
  };
  const logDir = folder(process.env.BELAY_TEST_STALL_LOG, 'belay-stall-log-');
  const traceDir = folder(process.env.BELAY_TEST_SPAWN_TRACE, 'belay-stall-trace-');
  console.log(`stall run: seed ${seed}, p ${spec.p}, ${spec.min}-${spec.max} ms, gap ${spec.gap} calls, kinds ${[...spec.kinds].filter((k) => k === 'spawn' || k === 'fs').join('+') || [...spec.kinds].join('+')}`);
  const env = { ...process.env, BELAY_TEST_STALL: text, BELAY_TEST_STALL_LOG: logDir, BELAY_TEST_SPAWN_TRACE: traceDir, BELAY_TEST_PRELOADS: HELPER, BELAY_TEST_PHASES: '1' };
  delete env.BELAY_TEST_STALL_ACTIVE; // a marker of a stalled process: never inherited into a fresh run
  const child = spawn(process.execPath, [path.join(__dirname, 'test.cjs')], { env, stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { process.stdout.write(d); output += d; if (output.length > 4e6) output = output.slice(-2e6); });
  const code = await new Promise((r) => child.once('close', (c) => r(c === null ? 1 : c)));
  const injected = injectionStats(logDir);
  const problem = injectionProblem(injected, spec.p);
  console.log(`stall run: ${injectionLine(injected)}${spec.p === 0 ? ' (p=0: the injection check is skipped)' : ''}`);
  if (problem) console.log(`stall run: ERROR ${problem}`);
  let files = [];
  if (code !== 0) {
    const lines = [`stall run: ${injectionLine(injected)}`];
    if (problem) lines.push(`ERROR ${problem}`);
    files = report(output, text, logDir, (s) => { console.log(s); lines.push(s); });
    for (const l of runnerFacts(output).leaks) { console.log(l); lines.push('runner: ' + l); }
    if (process.env.GITHUB_STEP_SUMMARY) { try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryText(lines)); } catch { /* the console has it */ } }
    if (process.env.GITHUB_ACTIONS) { const by = stallsByFile(logDir); for (const f of files) console.log(annotation(f, by[f] || [], seed)); }
  }
  if (code === 0 && !(runnerFacts(output).tests > 0)) console.log('stall run: no tests ran (or the test count is not in the output)');
  for (const d of own) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* a leftover temp folder */ } }
  const exit = exitFor(code, output, files, process.env.BELAY_TEST_STALL_REPORT_ONLY === '1', problem);
  console.log(`stall run: seed ${seed}, exit ${exit}${exit === code ? '' : exit === 0 ? ` (the phase exited ${code}; failing tests are reported, not failed)` : ` (the phase exited ${code}, but a run that tested or stalled nothing is not clean)`}`);
  process.exit(exit);
}

module.exports = { specFromEnv, failingFiles, stallsByFile, reproduce, report, runnerFacts, summaryText, exitFor, splitFailures, annotation, injectionStats, injectionLine, injectionProblem };

if (require.main === module) main();
