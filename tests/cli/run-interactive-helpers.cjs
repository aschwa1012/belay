'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// run-interactive-helpers.cjs — the scaffolding shared by run-interactive.test.cjs and
// run-interactive-lifecycle.test.cjs: a spec writer, a fake of createInteractiveGate's contract
// ({ debug, session, firstMessage, current(), stop() }), a fake argv builder, and `start`, which runs
// `belay run` in this process against tests/run/fakes/fake-claude-interactive.cjs.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const H = require('./stop-helpers.cjs');
const cmdRun = require('../../src/cli/cmd-run.cjs');

const { ROOT, sandbox, cleanup } = H;
const FAKE = `${ROOT}/tests/run/fakes/fake-claude-interactive.cjs`;
const MARKER = '<!-- belay-mode: interactive -->';

function makeSpec(dir, overrides = {}, promptText = `${MARKER}\nthe interactive prompt\n`) {
  const wt = `${dir}/wt`;
  fs.mkdirSync(wt, { recursive: true });
  const promptFile = `${dir}/prompt.md`;
  fs.writeFileSync(promptFile, promptText);
  fs.writeFileSync(`${wt}/CLAUDE.md`, 'WORKTREE-INSTRUCTIONS-SENTINEL\n');
  const runId = overrides.run_id || `run-int-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const spec = {
    worktree: wt, prompt_file: promptFile, run_id: runId, orchestrator_dir: `${dir}/orch`,
    on_embedder_failure: 'continue', mode: 'interactive', ...overrides,
  };
  const specPath = `${dir}/spec.json`;
  fs.writeFileSync(specPath, JSON.stringify(spec));
  return { specPath, wt, runId, orchestratorDir: spec.orchestrator_dir };
}

// A fake of createInteractiveGate's contract. A half whose delay is `null` never settles by itself: `stop()`
// settles it to { ok: null, facts: learned }, as the real gate does ("stop keeps the facts learned so far").
// `firstMs: null` is a first message that never comes (firstMessage resolves null at stop).
// `afterDebug` runs just after the debug half settles.
function fakeGate({
  debug = { ok: true, facts: { version: '2.1.293' } },
  session = { ok: true, facts: { permission_mode: 'auto', version: '2.1.293', effort: 'high' } },
  debugMs = 50, sessionMs = 300, firstMs, learned = {}, afterDebug = null, debugWhen = null,
} = {}) {
  const seen = [];
  const ctl = { recordFile: null };
  const make = (opts) => {
    seen.push(opts);
    const timers = [];
    const stoppers = [];
    const settleNow = [];
    const later = (v, ms, whenStopped, after) => new Promise((r) => {
      if (ms !== null && !(whenStopped && whenStopped.waitFor)) settleNow.push(() => { r(v); if (after) after(); }); // finalize: a timed half settles as it would have
      if (ms === null) stoppers.push(() => r(whenStopped));
      else if (whenStopped && whenStopped.waitFor) { // fire `ms` after the condition holds, so a slow machine's late child still exists to be judged
        const poll = setInterval(() => { if (whenStopped.waitFor()) { clearInterval(poll); timers.push(setTimeout(() => { r(v); if (after) after(); }, ms)); } }, 25);
        timers.push(poll); stoppers.push(() => { clearInterval(poll); r({ ok: null, facts: {} }); });
      } else timers.push(setTimeout(() => { r(v); if (after) after(); }, ms));
    });
    const unsettled = () => ({ ok: null, facts: { ...learned } });
    const dP = later(debug, debugMs, debugWhen ? Object.assign(unsettled(), { waitFor: debugWhen }) : unsettled(), afterDebug);
    const sP = later(session, sessionMs, unsettled());
    return {
      debug: dP,
      session: sP,
      // The real gate's finalize: claude has exited and its files are final, so a half with a delay settles now with its value
      // (the gate made after a slow attach must not read as unsettled), and a half with none settles as stop() settles it.
      finalize() { timers.forEach(clearTimeout); settleNow.splice(0).forEach((f) => f()); stoppers.splice(0).forEach((f) => f()); return Promise.all([dP, sP]).then(([d, s]) => ({ debug: d, session: s })); },
      // With no firstMs given, the first message is the fake session's first event, not a timer of this gate: once start() has told the gate
      // where the fake claude writes its record, it is seen as soon as that record exists, and a claude that exits before the timer would have
      // fired still reached it (a timer cleared by stop() made a fast exit read as "operator quit before the first message").
      firstMessage: new Promise((r) => {
        const recordNow = () => { const f = ctl.recordFile; return !!f && fs.existsSync(f); };
        if (firstMs === undefined && ctl.recordFile) {
          const poll = setInterval(() => { if (recordNow()) { clearInterval(poll); r(Date.now()); } }, 5);
          timers.push(poll); stoppers.push(() => { clearInterval(poll); r(recordNow() ? Date.now() : null); });
        } else if (firstMs === null) stoppers.push(() => r(null)); // never seen unless stopped
        else timers.push(setTimeout(() => r(Date.now()), firstMs === undefined ? 100 : firstMs));
      }),
      current: () => ({ debug: unsettled(), session: unsettled() }),
      stop() { timers.forEach(clearTimeout); stoppers.splice(0).forEach((f) => f()); },
    };
  };
  return { make, seen, ctl };
}

// What the launcher hands the argv function, turned into the flags the stub reads (and the real one emits).
function fakeArgv(captured, onCall) {
  return (o) => {
    captured.push(o);
    if (onCall) onCall(o);
    return ['--model', o.model, '--permission-mode', o.permissionMode, ...(o.effort ? ['--effort', o.effort] : []),
      '--append-system-prompt-file', o.appendSystemPromptFile, '--session-id', o.sessionId, '--debug-file', o.debugFile];
  };
}

const encodeCwd = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

// Runs `belay run` in this process. Env is set for the call and restored after, never left behind.
function start(dir, { env = {}, argv = [], gate = fakeGate(), captured = [], specOverrides = {}, prompt, deps = {}, onArgv, cwd = ROOT, ctxExtra = {} } = {}) {
  const { specPath, wt, runId, orchestratorDir } = makeSpec(dir, specOverrides, prompt);
  const cfg = `${dir}/claude-config`;
  const dataDir = `${dir}/.belay`;
  const recordFile = `${dir}/stub-record.json`;
  if (gate.ctl) gate.ctl.recordFile = recordFile; // the fake gate's first message is the fake claude's record, not a timer
  const set = {
    BELAY_CLAUDE_EXE: FAKE, CLAUDE_CONFIG_DIR: cfg, FAKE_RECORD_FILE: recordFile, FAKE_HOLD_MS: '300', ...env,
  };
  require('../helpers/no-real-session-guard.cjs').checkEnv({ ...process.env, ...set }, 'start()'); // the env the run sees: this process's, then the overrides // a named executable must be a fake of the tests
  const saved = {};
  for (const [k, v] of Object.entries(set)) { saved[k] = process.env[k]; process.env[k] = v; }
  const ctx = {
    argv: [specPath, ...argv], cwd, dataDir, json: true, ...ctxExtra,
    interactiveDeps: {
      argv: fakeArgv(captured, onArgv), createGate: gate.make,
      sessionFilePath: ({ cwd, sessionId }) => path.join(cfg, 'projects', encodeCwd(path.resolve(cwd)), `${sessionId}.jsonl`),
      ...deps,
    },
  };
  const done = cmdRun.run(ctx).finally(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const record = () => { try { const x = JSON.parse(fs.readFileSync(recordFile, 'utf8')); return x; } catch { return null; } }; // ADR 0039: creation times noted while the processes are alive
  return { done, runId, dataDir, wt, orchestratorDir, record, cfg, captured, gate };
}

const sleeper = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });

async function withRun(t, fn) {
  const dir = sandbox();
  t.after(() => cleanup(dir));
  return fn(dir);
}

// A project folder whose config sets the `locked` surface: the cwd of a run whose start check ends the session for what it loaded.
function lockedProject(dir) {
  const p = `${dir}/locked-project`;
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(`${p}/belay.config.json`, JSON.stringify({ worker_surface: 'locked' }));
  return p;
}

module.exports = { FAKE, MARKER, makeSpec, fakeGate, fakeArgv, encodeCwd, start, sleeper, withRun, lockedProject };
