'use strict';
// The recorded retry of scripts/test.cjs. OFF unless BELAY_TEST_RETRY_FAILED=1 (the hosted CI test jobs set it); with it unset
// nothing here runs and `npm test` fails on the first failure, as it always did.
//
// The rule, exactly:
//   - It applies to phase 1 only, and only when phase 1 ended with failures AND ended by itself: a phase that hit its own time
//     bound (or whose tree could not be stopped) is a hang, not a flake, and is never retried. The timing budgets (phase 2) are
//     a product rule and are never retried.
//   - The failed test files come from a machine-readable report (scripts/test-failure-reporter.cjs), never from the human
//     output. A file that crashed or timed out as a whole counts as failed. If the report cannot be read, or a failure names
//     no file, nothing is retried.
//   - More than MAX_FILES failed files is not a flake: nothing is retried, the job fails as it would have.
//   - Each failed file is run again ONCE, ALONE (its own node --test process), with the same preloads and environment, inside
//     what is left of phase 1's own time bound, so retries never push a job past the limit the bound was chosen for.
//   - Every file that passed on retry is a FLAKE and is recorded, whatever the final outcome: printed as
//     `flake: <file> :: <test name> :: <first line of the failure>`, with a banner, and written to
//     BELAY_TEST_FLAKE_DIR/<name>.json when that variable is set. If every re-run passed the phase is green (exit 0); if any
//     failed again the phase stays red.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MAX_FILES = 5;
const MIN_BOUND_MS = 30000; // less than this left in phase 1's bound: no retry
const MIN_RUN_MS = 5000; // less than this left for one more file: that file is not retried
const LINE_CAP = 200;
const REPORTER = path.join(__dirname, 'test-failure-reporter.cjs');

const retryEnabled = (env = process.env) => env.BELAY_TEST_RETRY_FAILED === '1';

// Extra node arguments: the failure report beside the usual reporter. `spec` is what node picks when stdout is not a terminal,
// so naming it keeps the human output exactly as it was.
function reporterArgs(dest) {
  return ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${pathToFileURL(REPORTER).href}`, `--test-reporter-destination=${dest}`];
}

// One short line, no environment values (any value of 8 or more characters is replaced by its name), at most LINE_CAP characters.
function oneLine(text, env = process.env) {
  let s = String(text == null ? '' : text).split(/\r?\n/).map((l) => l.trim()).find((l) => l) || '';
  const vals = Object.entries(env).filter(([, v]) => typeof v === 'string' && v.length >= 8).sort((a, b) => b[1].length - a[1].length);
  for (const [k, v] of vals) s = s.split(v).join('$' + k);
  return s.length > LINE_CAP ? s.slice(0, LINE_CAP - 3) + '...' : s;
}

// A failure named after the file itself (a crash or timeout of the whole file) is not a test that can be matched by name later.
const fileLevel = (name, file) => name === file || name === path.basename(file) || path.resolve(name) === file;

// { ok, passed, passed_keys, files: [{ file, rel, duration_ms, tests: [{ name, first_line }], must_pass: [place keys] }] }.
// `files` lists only files with a failure; passed (leaf tests that passed) and passed_keys (every non-skipped pass, by place) total
// every file in the report. A test is identified by its place ("line:column:name"), never by its bare name. ok is false when the
// report is missing, unreadable, or holds a failure that names no file: the cause is then unknown and nothing is retried.
function readReport(dest, { root = process.cwd(), env = process.env } = {}) { // the globs are resolved against the working directory
  const bad = { ok: false, passed: 0, passed_keys: [], files: [] };
  let doc;
  try { doc = JSON.parse(fs.readFileSync(dest, 'utf8')); } catch { return bad; }
  if (!doc || typeof doc.files !== 'object' || doc.files === null) return bad;
  const files = [];
  let passed = 0;
  const passedKeys = [];
  for (const [file, e] of Object.entries(doc.files)) {
    passed += Number(e.passed) || 0;
    passedKeys.push(...(e.passed_keys || []));
    if (!(e.failures || []).length) continue;
    if (!file) return bad;
    const rel = path.relative(root, file).split(path.sep).join('/');
    files.push({
      file, rel: rel.startsWith('..') ? file.split(path.sep).join('/') : rel, duration_ms: Math.round(Number(e.duration_ms) || 0),
      tests: e.failures.map((f) => ({ name: oneLine(f.name, env), first_line: oneLine(f.message, env) })),
      must_pass: e.failures.filter((f) => !fileLevel(f.name, file)).map((f) => f.key),
    });
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { ok: true, passed, passed_keys: passedKeys, files };
}

// Did a re-run of `f` really pass? Exit 0 is not enough: a path node reads as a glob that matches nothing runs zero tests and exits 0.
// The re-run's own report must show at least one test that passed, and every test that failed before must have run and passed.
// Returns null for a pass, else the reason.
function retryVerdict(f, r) {
  if (r.timed_out) return 'timed out';
  if (r.status !== 0) return `exit ${r.status}`;
  if (!r.report || !r.report.ok) return 'no readable report of the re-run';
  if (r.report.passed < 1) return 'the re-run ran no passing test';
  // Each test that failed before needs its own pass at the same place (and the same occurrence, for a loop). A skipped or todo test
  // is not a pass, and a test of the same name elsewhere is another test.
  const passedKeys = new Set(r.report.passed_keys || []);
  const missing = (f.must_pass || []).find((k) => !passedKeys.has(k));
  if (missing === undefined) return null;
  const m = /^(\d+):\d+:([\s\S]*)#\d+$/.exec(missing);
  return `a test that failed before did not run and pass: ${oneLine(m ? m[2] : missing)}${m ? ` (line ${m[1]})` : ''}`;
}

// `run(file, boundMs)` runs one file alone and resolves { status, timed_out, ms, tests, report, stop_failed? } (tests: its failures, and
// report: readReport of its own run, as readReport gives them). It passes only by retryVerdict.
// Resolves { status (the phase's status after the retries), outcome, flakes, still_failing }; outcome is `none` when no retry was made.
async function retryFailed({ p1, report, run, boundMs, log = console.log, now = Date.now }) {
  const none = (why) => { log(`retry: not attempted: ${why}`); return { status: p1.status, outcome: 'none', flakes: [], still_failing: [] }; };
  if (p1.timed_out || p1.stop_failed) return none('phase 1 hit its own time bound (a hang is not a flake)');
  if (!report.ok) return none('phase 1 failed but no readable failure report names its failed files');
  const failed = report.files;
  if (!failed.length) return none('phase 1 failed but the report lists no failed test file');
  if (failed.length > MAX_FILES) return none(`${failed.length} test files failed (more than ${MAX_FILES}): that is not flake`);
  if (boundMs < MIN_BOUND_MS) return none(`${Math.max(0, Math.round(boundMs / 1000))} s are left of phase 1's time bound`);
  log(`retry: ${failed.length} test file(s) failed in phase 1; running each again once, alone: ${failed.map((f) => f.rel).join(', ')}`);
  const deadline = now() + boundMs;
  const flakes = [];
  const still = [];
  let stopFailed = false;
  for (const f of failed) {
    const left = deadline - now();
    const base = { file: f.rel, tests: f.tests, first_attempt_ms: f.duration_ms };
    if (left < MIN_RUN_MS) { still.push({ ...base, retry_ms: 0, retry: 'not run: phase 1\'s time bound was used up', retry_failures: [] }); continue; }
    const r = await run(f.file, left);
    const why = retryVerdict(f, r);
    if (why === null) flakes.push({ ...base, retry_ms: r.ms });
    else still.push({ ...base, retry_ms: r.ms, retry: why, retry_failures: r.tests || [] });
    if (r.stop_failed) { stopFailed = true; break; } // the re-run's tree could not be stopped: nothing more is started beside it
  }
  for (const f of failed.slice(flakes.length + still.length)) still.push({ file: f.rel, tests: f.tests, first_attempt_ms: f.duration_ms, retry_ms: 0, retry: 'not run: an earlier re-run could not be stopped', retry_failures: [] });
  for (const f of flakes) for (const t of (f.tests.length ? f.tests : [{ name: f.file, first_line: '' }])) log(`flake: ${f.file} :: ${t.name} :: ${t.first_line}`);
  for (const f of still) log(`failed again on retry: ${f.file} (${f.retry})`);
  if (flakes.length) {
    log('==========================================================================');
    log(still.length
      ? `FLAKE RECORDED: ${flakes.length} test file(s) failed once and passed when run again alone (listed above as "flake:"). The phase is STILL RED: ${still.length} file(s) failed again.`
      : `FLAKE RECORDED: this job passed ONLY after a retry. ${flakes.length} test file(s) failed once and passed when run again alone (listed above as "flake:").`);
    log('==========================================================================');
  }
  const status = still.length ? p1.status : 0;
  return { status, outcome: still.length ? 'failed' : 'passed_after_retry', flakes, still_failing: still, ...(stopFailed ? { stop_failed: true } : {}) };
}

// The per-job record. Written whenever a retry was made, when BELAY_TEST_FLAKE_DIR names a folder. first_attempt_ms is the sum of the
// file's top-level test durations in the phase run; retry_ms is the whole re-run process, start to exit.
function writeRecord(result, { env = process.env, shard = null, log = console.log } = {}) {
  const dir = env.BELAY_TEST_FLAKE_DIR;
  if (!dir || result.outcome === 'none') return null;
  const name = shard ? `flakes-shard-${shard.index}-of-${shard.count}.json` : 'flakes.json';
  const doc = { node: process.version, shard, outcome: result.outcome, flakes: result.flakes, still_failing: result.still_failing };
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
  log(`flake record: ${file}`);
  return file;
}

module.exports = { MAX_FILES, MIN_BOUND_MS, retryEnabled, reporterArgs, oneLine, readReport, retryVerdict, retryFailed, writeRecord };
