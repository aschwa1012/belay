'use strict';
// tests/helpers/no-real-session-guard.cjs — no test starts a real Claude Code or Codex session, and a test that reaches the stub fails.
// Loaded by tests/helpers/temp-root.cjs, which tmp.cjs, git-env.cjs and tests/mcp/rpc.cjs all load first, so every test file that reaches
// any accepted first-require helper is covered, with or without `--require`, and `npm run test:budgets` too. The work on load is two
// environment assignments, one more, and an exit hook: nothing a timing phase measures.
//   1. BELAY_CLAUDE_EXE and BELAY_CODEX_EXE (the launcher's own override, src/run/exe-discovery.cjs) name tests/helpers/no-real-session.cjs
//      unless the value is a fake of the tests (isTestFake): an ABSOLUTE path whose real path is under the repository's tests/ folder or
//      under this process's own scratch root (the suite's `belay-suite-tmp-*` or the `belay-test-tmp-*` tmp.cjs made). A bare `claude`, a
//      relative path, a binary copied into the machine's temp dir, or a scratch dir of another run is replaced.
//   2. checkEnv(env) throws for an env a test is about to hand a child when BELAY_CLAUDE_EXE or BELAY_CODEX_EXE is missing or empty (the launcher would search PATH), or when it names an
//      executable (those two, or claudeExe / codexExe in BELAY_FAKE_PATHS, empty included) that is not a fake of the tests. tests/mcp/rpc.cjs and the helpers that build a child env
//      call it before they spawn. A test that spawns with an env of its own, bypassing those, is covered by 3.
//   3. BELAY_TEST_NO_SESSION_LOG names a file of this process (chosen again by settle() once tmp.cjs has settled the temp root). The stub
//      appends a line for every launch it receives; the adapter and the run manager a test starts inherit the variable. When the process
//      exits, a non-empty file is printed and the process exits 1, so `node --test` reports the test file failed. A hit that arrives after
//      the test process has exited (an adapter that outlives it) is not seen. Each process makes its own file.
//   4. BELAY_REAL=1 leaves the executables alone only in the process whose main file is the opt-in tests/run/integration.test.cjs, and
//      says so; anywhere else it is ignored and the stub stands. scripts/test.cjs refuses to start while it is set.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NAMES = ['BELAY_CLAUDE_EXE', 'BELAY_CODEX_EXE'];
const TESTS_DIR = path.resolve(__dirname, '..');
const STUB = path.join(__dirname, 'no-real-session.cjs').split(path.sep).join('/');
const SCRATCH_NAME = /^belay-(suite|test)-tmp-[^/\\]+$/;
const OPT_IN_FILE = 'tests/run/integration.test.cjs';

// The real path of the deepest part of `p` that exists, with the rest appended: a path not made yet still reads in the long form its
// existing parent has (an 8.3 short temp dir, a folder named like RUNNER~1, expands only through realpath, and only for what exists).
function norm(p) {
  let head = path.resolve(String(p));
  const rest = [];
  let r = null;
  for (;;) {
    try { r = path.join(fs.realpathSync.native(head), ...rest); break; } catch { /* not there yet: try its parent */ }
    const up = path.dirname(head);
    if (up === head) { r = path.resolve(String(p)); break; }
    rest.unshift(path.basename(head));
    head = up;
  }
  return r.split(path.sep).join('/').replace(/\/+$/, '').toLowerCase();
}

// This process's own scratch root: its temp dir, when that is a scratch dir of the suite; otherwise none.
function ownScratch() {
  const t = os.tmpdir();
  return SCRATCH_NAME.test(path.basename(t)) ? t : null;
}

// Is `value` a fake of the tests? Absolute, and its real path under tests/ or under this process's own scratch root.
function isTestFake(value, { testsDir = TESTS_DIR, scratch = ownScratch() } = {}) {
  if (!value || !path.isAbsolute(String(value))) return false;
  const v = norm(value);
  if (v.startsWith(`${norm(testsDir)}/`)) return true;
  return !!scratch && v.startsWith(`${norm(scratch)}/`);
}

// BELAY_REAL=1 counts only for the opt-in test's own process.
function realAllowed(env = process.env, main = process.argv[1]) {
  return env.BELAY_REAL === '1' && !!main && norm(main).endsWith(`/${OPT_IN_FILE}`);
}

// Throws when `env`, an environment a test is about to give a child, names an executable that is not a fake of the tests.
function checkEnv(env, label = 'the child environment') {
  if (realAllowed(process.env)) return;
  const bad = [];
  // A missing or empty variable is refused too: the launcher reads it as "search PATH" (resolveTool), which finds the real executable.
  for (const name of NAMES) if (!env[name]) bad.push(`${name} is ${env[name] === undefined ? 'missing' : 'empty'} (the launcher would search PATH)`); else if (!isTestFake(env[name])) bad.push(`${name}=${env[name]}`);
  if (env.BELAY_FAKE_PATHS) {
    let v = null;
    try { v = JSON.parse(env.BELAY_FAKE_PATHS); } catch { /* a malformed value is the adapter's own refusal, which a test may be exercising */ }
    // An empty claudeExe / codexExe falls through (manager.cjs: `paths.claudeExe || L.claudeExe()`) to the variable, then PATH, so it is refused.
    if (v && typeof v === 'object') for (const k of ['claudeExe', 'codexExe']) if (k in v && (!v[k] || !isTestFake(v[k]))) bad.push(`BELAY_FAKE_PATHS.${k}=${v[k]}`);
  }
  if (bad.length) throw new Error(`belay test guard: ${label} names an executable that is not a fake of the tests (an absolute path under tests/ or this process's scratch dir): ${bad.join(', ')}`);
}

let logPath = null;
function newLogPath() { return path.join(os.tmpdir(), `belay-nosession-${process.pid}-${Math.random().toString(36).slice(2, 8)}.log`); }

function apply(env = process.env) {
  if (realAllowed(env)) {
    if (!env.BELAY_TEST_REAL_ANNOUNCED) { env.BELAY_TEST_REAL_ANNOUNCED = '1'; process.stderr.write('belay test guard: BELAY_REAL=1, real Claude Code and Codex sessions are enabled for this process\n'); }
    return { real: true };
  }
  for (const name of NAMES) if (!isTestFake(env[name])) env[name] = STUB;
  if (env.BELAY_TEST_NO_SESSION_OWNER !== String(process.pid)) {
    logPath = newLogPath();
    env.BELAY_TEST_NO_SESSION_LOG = logPath;
    env.BELAY_TEST_NO_SESSION_OWNER = String(process.pid);
    process.on('exit', () => {
      let text = '';
      try { text = fs.readFileSync(logPath, 'utf8').trim(); } catch { return; } // never written: nothing reached the stub
      try { fs.rmSync(logPath, { force: true }); } catch { /* left in the temp dir */ }
      if (!text) return;
      process.stderr.write(`belay test guard: ${text.split('\n').length} launch(es) reached the no-real-session stub; a test must point BELAY_CLAUDE_EXE / BELAY_CODEX_EXE (or BELAY_FAKE_PATHS) at a fake:\n${text}\n`);
      process.exitCode = 1;
    });
  }
  return { real: false };
}

// Called by tmp.cjs once the temp root is settled (it may have moved TEMP): the log lives in the final temp dir. Nothing has been written
// yet when this runs; if something has, the first path is kept.
function settle(env = process.env) {
  if (!logPath || env.BELAY_TEST_NO_SESSION_OWNER !== String(process.pid)) return;
  const next = newLogPath();
  if (path.dirname(next) === path.dirname(logPath)) return;
  try { if (fs.existsSync(logPath)) return; } catch { return; }
  logPath = next;
  env.BELAY_TEST_NO_SESSION_LOG = logPath;
}

apply();
module.exports = { apply, settle, isTestFake, checkEnv, realAllowed, STUB };
