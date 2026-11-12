'use strict';
// tests/helpers/no-real-session.cjs — the executable belay's launcher resolves for Claude Code and Codex in every test process
// (tests/helpers/no-real-session-guard.cjs sets BELAY_CLAUDE_EXE and BELAY_CODEX_EXE to this file unless a test named a fake).
// Run by node (src/run/launch.cjs runs a .cjs executable with the current Node), it starts nothing: it says what happened, notes the
// call in BELAY_TEST_NO_SESSION_LOG, and exits 1, so a launch that reaches it fails at once as a substrate that never became ready.
// The guard fails the test process at exit when that log is not empty. A test that means to launch a worker points BELAY_CLAUDE_EXE (or BELAY_FAKE_PATHS) at a fake executable.
const fs = require('node:fs');

const message = 'belay test guard: a test tried to start a real Claude Code or Codex session; point BELAY_CLAUDE_EXE / BELAY_CODEX_EXE (or BELAY_FAKE_PATHS) at a fake executable such as tests/run/fakes/fake-claude.cjs';
if (process.env.BELAY_TEST_NO_SESSION_LOG) {
  try { fs.appendFileSync(process.env.BELAY_TEST_NO_SESSION_LOG, `${JSON.stringify({ argv: process.argv.slice(2, 6), cwd: process.cwd() })}\n`); } catch { /* the message below still goes out */ }
}
process.stderr.write(`${message}\n`);
process.exit(1);
