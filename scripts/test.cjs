'use strict';
// scripts/test.cjs — build step 6h, design item 1; bounded in
// build step H1.
// `npm test` runs this file. It spawns phase 1 (the four globs package.json listed before 6h,
// unchanged) and, only once phase 1 has exited, phase 2 (the budgets glob) — never beside it, so a
// budget gate's floor and command samples always share a load window with nothing else of belay's
// running. Both phases inherit stdio, so their own summaries print exactly as they did when `npm test`
// was one `node --test` chain; this script adds only the two phase lines after both have run.
// H1: each phase has a wall-clock bound (`--test-timeout` is per test and never fires for a hung
// setup). On expiry the phase's child, held by a live handle, is stopped by exact pid with its tree.
// BELAY_TEST_CONCURRENCY=N (a positive integer) is passed to phase 1 as `--test-concurrency=N`, capping how many test
// files run at once; absent or invalid, no flag is passed (an invalid value is logged as ignored).
// Phase 2 always runs its files one at a time (`--test-concurrency=1`, whatever the environment says): a budget gate is measured in a
// phase that runs nothing else (invariant 9), and `node --test` would otherwise run the budget files beside each other.
// `npm run test:budgets` runs the budgets glob alone, one file at a time too.
// BELAY_TEST_RETRY_FAILED=1 re-runs each failed phase-1 file once, alone, and records it as a flake (scripts/test-retry.cjs); unset, nothing changes.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { killTree } = require('../src/core/process.cjs');
const { pathToFileURL } = require('node:url');
const retryLib = require('./test-retry.cjs');
const { dealFiles } = require('./test-deal.cjs');

// tests/acceptance/*.selftest.cjs are the acceptance rows' pure self-tests; the rows themselves run by npm run test:acceptance.
const PHASE1_GLOBS = [
  'tests/core/**/*.test.cjs', 'tests/run/**/*.test.cjs', 'tests/mcp/**/*.test.cjs', 'tests/cli/**/*.test.cjs', 'tests/mod/**/*.test.cjs', 'tests/acceptance/*.selftest.cjs',
];
const PHASE2_GLOB = 'tests/budgets/**/*.test.cjs';
if (process.env.BELAY_REAL) { process.stderr.write('npm test refuses to run with BELAY_REAL set: it would let tests start real Claude Code sessions; unset it (the opt-in test is run on its own: BELAY_REAL=1 node --test tests/run/integration.test.cjs)\n'); process.exit(2); }
const PHASE1_TIMEOUT_MS = 1200000;
// A runner bound, not a product budget: it only stops a hung phase. Phase 2 runs its 21 budget tests one at a time (invariant 9), which took
// 515 s on a loaded host, so 300 s would kill a healthy phase. The lead records the quiet-host serial time from the next full suite.
const PHASE2_TIMEOUT_MS = 900000;
const BUDGET_CONCURRENCY = 1; // phase 2 ignores BELAY_TEST_CONCURRENCY: budget files never run beside each other

function bound(envName, dflt) {
  const n = Number(process.env[envName]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

// A positive integer from the environment, or null. A set but invalid value is logged and ignored.
function concurrencyFromEnv(env = process.env, log = console.log) {
  const raw = env.BELAY_TEST_CONCURRENCY;
  if (raw === undefined || raw === '') return null;
  if (/^[1-9][0-9]*$/.test(String(raw).trim())) return Number(String(raw).trim());
  log(`BELAY_TEST_CONCURRENCY=${JSON.stringify(raw)} ignored: not a positive integer`);
  return null;
}

// BELAY_TEST_SHARD=i/N (1 <= i <= N) runs only the i-th of N slices of phase 1's files; absent, phase 1 runs every file in one process.
// The slice is decided here, not by node, so one function (`shardFiles`) is both what CI runs and what the coverage test proves:
// the files are dealt by measured time (scripts/test-deal.cjs, which also says how to refresh the times). A malformed value refuses to start
// (a silently ignored value would run every file in every shard, or none).
function parseShard(raw) {
  const m = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(String(raw).trim());
  if (!m || Number(m[1]) > Number(m[2])) throw new Error(`BELAY_TEST_SHARD=${JSON.stringify(raw)} is not i/N with 1 <= i <= N (for example 2/4)`);
  return { index: Number(m[1]), count: Number(m[2]) };
}
function shardFromEnv(env = process.env) {
  const raw = env.BELAY_TEST_SHARD;
  return raw === undefined || raw === '' ? null : parseShard(raw);
}
// BELAY_TEST_PHASES: `1` (the shardable files only), `2` (the budgets alone) or `both` (the default).
function phasesFromEnv(env = process.env) {
  const raw = env.BELAY_TEST_PHASES;
  if (raw === undefined || raw === '' || raw === 'both') return 'both';
  if (raw === '1' || raw === '2') return raw;
  throw new Error(`BELAY_TEST_PHASES=${JSON.stringify(raw)} is not 1, 2 or both`);
}
// Every file the globs name, forward slashes, sorted, each once.
function listFiles(globs, cwd = path.join(__dirname, '..')) {
  const all = new Set();
  for (const g of globs) for (const f of fs.globSync(g, { cwd })) all.add(f.split(path.sep).join('/'));
  return [...all].sort();
}
function shardFiles(files, { index, count }, timings) {
  return dealFiles(files, count, timings)[index - 1];
}
// BELAY_TEST_TIMINGS_OUT=<file> also writes the files' measured times there (scripts/test-timings-reporter.cjs); the human output stays on stdout.
function timingsArgs(env = process.env, haveSpec = false) {
  if (!env.BELAY_TEST_TIMINGS_OUT) return [];
  const spec = haveSpec ? [] : ['--test-reporter=spec', '--test-reporter-destination=stdout'];
  return [...spec, `--test-reporter=${pathToFileURL(path.join(__dirname, 'test-timings-reporter.cjs')).href}`, `--test-reporter-destination=${env.BELAY_TEST_TIMINGS_OUT}`];
}

const CLOSE_WAIT_MS = 15000;
// Loaded into every test-file process: removes the directories its test made with mkdtemp on exit.
const TMP_HELPER = path.join(__dirname, '..', 'tests', 'helpers', 'tmp.cjs').split(path.sep).join('/');
// Loaded after it, only when BELAY_TEST_SPAWN_TRACE names a directory: records every child process's start and end there.
const TRACE_HELPER = path.join(__dirname, '..', 'tests', 'helpers', 'spawn-trace.cjs').split(path.sep).join('/');
function traceRequire(env = process.env) {
  // BELAY_TEST_PRELOADS (comma-separated paths) are loaded before the trace, so the trace sees the delays they add.
  const extra = String(env.BELAY_TEST_PRELOADS || '').split(',').filter(Boolean).flatMap((p) => ['--require', p]);
  return [...extra, ...(env.BELAY_TEST_SPAWN_TRACE ? ['--require', TRACE_HELPER] : [])];
}
// Top-level entries a run leaves on purpose: a run's receipt dir parent, and the read-copy parent (which
// must be empty of copies), and `claude`, the real Claude Code binary's own scratch dir, which the one real-worker
// test (tests/run/integration.test.cjs) makes it write and which is not belay's. `belay-snapshot` is the process
// snapshot's own TEMP (src/core/proc-identity.cjs): only PowerShell probe files belong in it, and the next snapshot
// sweeps those once stale, so they are counted on their own line; anything else in it is a leak.
const KEPT = new Set(['belay-run', 'belay-ro', 'claude', 'belay-snapshot', 'belay-spawned']); // belay-spawned: the spawn register's DEFAULT directory (src/core/spawn-register.cjs); no test may write to it (tests/helpers/tmp.cjs gives every test process its own), so anything in it is a leak, reported below
const PROBE_FILE = /^__PSScriptPolicyTest_/;
const snapshotResidue = (scratch) => { try { return fs.readdirSync(path.join(scratch, 'belay-snapshot')).filter((c) => PROBE_FILE.test(c)).length; } catch { return 0; } };

// Every file in the default spawn register's directory (and its exited/ tombstones), as relative names. A test that reaches the
// machine-wide register shows up here: the register is the one place where one test's processes can be taken for another's.
function registerEntries(dir) {
  const out = [];
  const walk = (d, prefix) => {
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) { if (e.isDirectory()) walk(path.join(d, e.name), prefix + e.name + '/'); else out.push(prefix + e.name); }
  };
  walk(dir, '');
  return out;
}

// The tmp guard. The suite runs with TEMP/TMP/TMPDIR pointed at a scratch directory of its own, so every
// entry found in it afterwards was left by this suite and nothing else (a snapshot diff of the shared temp
// dir would blame, or miss, other processes running beside it). Returns the leaked names.
function leaked(scratch) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(scratch); } catch { return out; }
  for (const n of names) {
    if (!KEPT.has(n)) {
      let kids = [];
      try { kids = fs.readdirSync(path.join(scratch, n)).slice(0, 3); } catch { /* a file */ }
      out.push(kids.length ? n + '/{' + kids.join(',') + '}' : n);
      continue;
    }
    if (n === 'belay-ro') { try { for (const c of fs.readdirSync(path.join(scratch, n))) out.push(n + '/' + c); } catch { /* gone */ } }
    if (n === 'belay-spawned') { for (const c of registerEntries(path.join(scratch, n))) out.push(n + '/' + c); }
    if (n === 'belay-snapshot') { try { for (const c of fs.readdirSync(path.join(scratch, n))) if (!PROBE_FILE.test(c)) out.push(n + '/' + c); } catch { /* gone */ } }
  }
  return out;
}

// Facts about each leftover entry, one line per entry, for the lines printed under the guard's first line. `leaks` is what `leaked`
// returned. For each: creation time, modification time and age in seconds now; for a `<pid>-...` name, the pid, whether a process with that pid is
// alive now and, when it is, its image and creation time from ONE process snapshot (read once, and only when some entry is alive);
// and the file names with sizes (at most 20, then a count). Never throws: a failed stat is printed as such.
// `now`, `alive` and `snapshot` are test seams.
const FACT_NAMES = 20;
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } };
function leakFacts(scratch, leaks, { now = Date.now(), alive = pidAlive, snapshot = null } = {}) {
  const rows = [];
  let snap; // read at most once
  const snapOf = () => {
    if (snap === undefined) {
      try { snap = (snapshot || require('../src/core/proc-identity.cjs').processSnapshotSync)() || null; } catch { snap = null; }
    }
    return snap;
  };
  for (const leak of leaks) {
    let line = `tmp guard:   ${leak}:`;
    try {
      const rel = String(leak).replace(/\/\{.*\}$/, '');
      const full = path.join(scratch, rel);
      const st = fs.statSync(full);
      // The creation time is what matches a pid to one process life (pids are reused fast); a partial delete changes the modification time.
      const born = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 ? new Date(st.birthtimeMs).toISOString() : 'unknown';
      line += ` created ${born}, modified ${st.mtime.toISOString()} (age ${Math.round((now - st.mtimeMs) / 1000)} s)`;
      const m = /^(\d+)-/.exec(path.basename(rel));
      if (m) {
        const pid = Number(m[1]);
        const up = alive(pid);
        line += `; pid ${pid} alive ${up}`;
        if (up) {
          const e = snapOf() && snapOf().get(pid);
          line += e ? ` (image ${e.image}, created ${e.created == null ? 'unknown' : new Date(e.created).toISOString()})` : ' (image and creation time not read)';
        }
      }
      if (st.isDirectory()) {
        const names = fs.readdirSync(full);
        const shown = names.slice(0, FACT_NAMES).map((n) => { try { const s = fs.statSync(path.join(full, n)); return s.isDirectory() ? n + '/' : `${n} (${s.size} bytes)`; } catch (e) { return `${n} (stat failed: ${e && e.code})`; } });
        line += `; files: ${shown.length ? shown.join(', ') : 'none'}${names.length > FACT_NAMES ? `, and ${names.length - FACT_NAMES} more` : ''}`;
      } else line += `; a file of ${st.size} bytes`;
    } catch (e) { line += ` could not be read (${e && e.code ? e.code : String(e && e.message).split('\n')[0]})`; }
    rows.push(line);
  }
  return rows;
}

// Resolves { status, timed_out, ms, killed[, stop_failed] }. Never rejects. `killTreeImpl` is a test seam.
function runPhase(globs, { timeoutMs, label = 'phase', killTreeImpl = killTree, env, concurrency = null, spawnImpl = spawn, extraArgs = [] } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let settled = false;
    let timer = null;
    let timedOut = false;
    const child = spawnImpl(process.execPath, ['--test', '--test-timeout=60000', ...(concurrency ? [`--test-concurrency=${concurrency}`] : []), '--require', TMP_HELPER, ...traceRequire(), ...extraArgs, ...globs], { stdio: 'inherit', windowsHide: true, ...(env ? { env } : {}) });
    const closed = new Promise((r) => child.once('close', () => r(true)));
    const finish = (r) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); resolve(r); };
    child.once('error', () => finish({ status: 1, timed_out: false, ms: Date.now() - t0, killed: null }));
    child.once('exit', (code, signal) => {
      if (timedOut) return; // the timer path reports this exit
      finish({ status: code === null ? (signal ? 1 : 0) : code, timed_out: false, ms: Date.now() - t0, killed: null });
    });
    if (timeoutMs) {
      timer = setTimeout(async () => {
        // Act only while this script's own handle is live: the pid cannot have been reused, and if the
        // dispatcher already exited nothing is killed (orphans are not guessed at).
        if (settled || child.exitCode !== null || child.signalCode !== null) return;
        timedOut = true;
        let killed;
        // ADR 0039: the live handle (checked just above) is the identity, never its bare pid.
        try { killed = await killTreeImpl(child); } catch (e) { killed = { ok: false, error: String(e && e.message) }; }
        let waitTimer = null;
        const didClose = await Promise.race([closed, new Promise((r) => { waitTimer = setTimeout(() => r(false), CLOSE_WAIT_MS); })]);
        clearTimeout(waitTimer);
        const stopFailed = !killed || killed.ok === false || !!killed.error || !didClose;
        const ms = Date.now() - t0;
        if (stopFailed) console.log(`${label}: TIMEOUT after ${ms} ms, tree of pid ${child.pid} NOT confirmed stopped (killTree ${JSON.stringify(killed)}, closed ${didClose})`);
        else console.log(`${label}: TIMEOUT after ${ms} ms, tree of pid ${child.pid} stopped`);
        finish({ status: 124, timed_out: true, ms, killed, ...(stopFailed ? { stop_failed: true } : {}) });
      }, timeoutMs);
    }
  });
}

// BELAY_TEST_RETRY_FAILED=1 (see scripts/test-retry.cjs): after a phase 1 that failed by itself, run each failed file once more, alone,
// in what is left of phase 1's own bound. Returns phase 1's result, its status 0 when every re-run passed; `retry` names what happened.
async function retryFailedFiles(p1, { reportFile, reportDir, env1, timeout1, killTreeImpl, spawnImpl, shard }) {
  const report = retryLib.readReport(reportFile);
  let n = 0;
  const run = async (file, bound) => {
    const dest = path.join(reportDir, `retry-${++n}.json`);
    const r = await runPhase([file], { timeoutMs: bound, label: 'retry', killTreeImpl, env: env1, spawnImpl, extraArgs: retryLib.reporterArgs(dest) });
    const rep = retryLib.readReport(dest);
    return { ...r, tests: rep.files.flatMap((f) => f.tests), report: rep };
  };
  const res = await retryLib.retryFailed({ p1, report, run, boundMs: timeout1 - p1.ms });
  const stop = res.stop_failed ? { stop_failed: true } : {}; // a re-run's tree that could not be stopped keeps phase 2 from starting, as in phase 1
  try { retryLib.writeRecord(res, { shard }); } catch (e) { // a result that cannot be recorded is never green; the caller still removes its scratch
    console.log(`flake record NOT written (${String(e && e.message).split('\n')[0]}): phase 1 stays red`);
    return { ...p1, status: p1.status || 1, retry: 'record_failed', ...stop };
  }
  return res.outcome === 'none' ? p1 : { ...p1, status: res.status, retry: res.outcome, ...stop };
}

// Both phases in order. Phase 2 starts only after phase 1 has exited, and never when phase 1's tree could
// not be stopped. Returns { p1, p2 (null when skipped), code }.
async function runPhases({ globs1 = PHASE1_GLOBS, glob2 = PHASE2_GLOB, timeout1 = bound('BELAY_TEST_PHASE1_TIMEOUT_MS', PHASE1_TIMEOUT_MS), timeout2 = bound('BELAY_TEST_PHASE2_TIMEOUT_MS', PHASE2_TIMEOUT_MS), killTreeImpl, guard = true, concurrency = concurrencyFromEnv(), spawnImpl, shard = shardFromEnv(), phases = phasesFromEnv(), retry = retryLib.retryEnabled() } = {}) {
  // Review 3, finding F: phase 1 runs with an EMPTY model cache unless the caller has named one, because
  // the run path stores every turn's text and would otherwise load the 243 MB model in every owner. The
  // files that need the model opt back in (tests/core/helpers.cjs optInModel) by seeing the marker.
  if (process.env.BELAY_TEST_SPAWN_TRACE) console.log(`spawn trace: on, one file per test process in ${process.env.BELAY_TEST_SPAWN_TRACE}`);
  if (guard) require('../tests/helpers/temp-root.cjs').enforceSafeTemp(process.env); // never put the suite's scratch in an indexed folder
  const scratch = guard ? fs.mkdtempSync(path.join(os.tmpdir(), 'belay-suite-tmp-')) : null;
  const tmpEnv = scratch ? { TEMP: scratch, TMP: scratch, TMPDIR: scratch } : {};
  const named = !!process.env.BELAY_MODEL_CACHE;
  const emptyCache = named ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'belay-phase1-no-models-')).split('\\').join('/');
  const env1 = named ? (scratch ? { ...process.env, ...tmpEnv } : undefined) : { ...process.env, ...tmpEnv, BELAY_MODEL_CACHE: emptyCache, BELAY_PHASE_EMPTY_CACHE: '1' };
  let p1 = null;
  let leak1 = [];
  const files1 = shard ? shardFiles(listFiles(globs1), shard) : null;
  if (files1) console.log(`shard ${shard.index}/${shard.count}: ${files1.length} test files`);
  if (phases !== '2' && files1 && files1.length === 0) { // more shards than files: node given no files would discover every one
    p1 = { status: 0, timed_out: false, ms: 0, killed: null };
    if (emptyCache) { try { fs.rmSync(emptyCache, { recursive: true, force: true }); } catch { /* best effort */ } }
  } else if (phases !== '2') {
    const reportDir = retry ? fs.mkdtempSync(path.join(os.tmpdir(), 'belay-test-report-')) : null; // the failure report, and each retry's
    try {
      const reportFile = reportDir && path.join(reportDir, 'phase1.json');
      p1 = await runPhase(files1 || globs1, { timeoutMs: timeout1, label: 'phase 1', killTreeImpl, env: env1, concurrency, spawnImpl, extraArgs: [...(reportDir ? retryLib.reporterArgs(reportFile) : []), ...timingsArgs(process.env, !!reportDir)] });
      if (reportDir && p1.status !== 0) p1 = await retryFailedFiles(p1, { reportFile, reportDir, env1, timeout1, killTreeImpl, spawnImpl, shard });
    } finally {
      if (emptyCache) { try { fs.rmSync(emptyCache, { recursive: true, force: true }); } catch { /* best effort */ } }
      if (reportDir) { try { fs.rmSync(reportDir, { recursive: true, force: true }); } catch { /* best effort */ } }
    }
    leak1 = scratch ? leaked(scratch) : [];
  } else if (emptyCache) { try { fs.rmSync(emptyCache, { recursive: true, force: true }); } catch { /* best effort */ } }
  let p2 = null;
  const wantP2 = phases !== '1';
  if (p1 && p1.stop_failed) {
    console.log(`phase 1: exit ${p1.status} (stop failed)`);
    console.log('phase 2: not started (phase 1 could not be stopped)');
  } else {
    if (wantP2) p2 = await runPhase([glob2], { timeoutMs: timeout2, label: 'phase 2', killTreeImpl, concurrency: BUDGET_CONCURRENCY, spawnImpl, env: scratch ? { ...process.env, ...tmpEnv } : undefined });
    console.log(p1 ? `phase 1: exit ${p1.status}${p1.retry === 'passed_after_retry' ? ' (passed ONLY after a retry of the files listed as "flake:" above)' : ''}` : 'phase 1: not run (BELAY_TEST_PHASES=2)');
    console.log(p2 ? `phase 2: exit ${p2.status}` : 'phase 2: not run (BELAY_TEST_PHASES=1)');
  }
  // The guard and the scratch removal run on every path, the stop-failed one included.
  let leaks = [];
  let scratchLeft = false;
  if (scratch) {
    leaks = [...new Set([...leak1, ...leaked(scratch)])];
    console.log(`tmp guard: ${leaks.length} top-level entries left in the suite's temp dir${leaks.length ? ' (possibly held by a surviving child): ' + leaks.slice(0, 20).join(', ') + (leaks.length > 20 ? ', ...' : '') : ''}`);
    try { for (const l of leakFacts(scratch, leaks.slice(0, 20))) console.log(l); } catch { /* facts are extra: never fail the report */ }
    console.log(`tmp guard: ${snapshotResidue(scratch)} PowerShell probe files in belay-snapshot (swept by a later snapshot)`);
    try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* checked below */ }
    scratchLeft = fs.existsSync(scratch);
    if (scratchLeft) console.log(`tmp guard: could not remove the suite's temp dir ${scratch}`);
  }
  // A phase that was asked for must have run and passed; one that was not asked for is not a failure.
  const bad = (phases !== '2' && (!p1 || p1.status !== 0)) || (wantP2 && (!p2 || p2.status !== 0)) || leaks.length > 0 || scratchLeft;
  return { p1, p2, leaks, scratchLeft, code: bad ? 1 : 0 };
}

async function main() {
  try { shardFromEnv(); phasesFromEnv(); } catch (e) { console.error(e.message); process.exit(2); }
  process.exit((await runPhases()).code);
}

module.exports = { traceRequire, concurrencyFromEnv, parseShard, shardFromEnv, phasesFromEnv, listFiles, shardFiles, runPhase, runPhases, leaked, leakFacts, snapshotResidue, PHASE1_GLOBS, PHASE2_GLOB };

if (require.main === module) main();
