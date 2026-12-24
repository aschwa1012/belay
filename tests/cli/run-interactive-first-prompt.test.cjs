'use strict';
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1';
// run-interactive-first-prompt.test.cjs — `belay run --interactive` against the fake claude: a session in which the user ran only a
// local command is not reached (a quit is exit 0), and a model the user chose with /model is recorded, not a failed launch.
// The surface window is cut to 1 s so a gate that took the session file for a first message would fail inside the test.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const H = require('./stop-helpers.cjs');
const cmdRun = require('../../src/cli/cmd-run.cjs');
const { FAKE, makeSpec, withRun } = require('./run-interactive-helpers.cjs');

const { ROOT, currentRunRow } = H;
const OTHER = 'claude-haiku-5-5';

async function realRun(dir, env, { argv = [], cwd = ROOT } = {}) {
  const { specPath, runId } = makeSpec(dir, { interactive_surface_ms: 1000 });
  const saved = { ...process.env };
  Object.assign(process.env, { BELAY_CLAUDE_EXE: FAKE, CLAUDE_CONFIG_DIR: `${dir}/claude-config`, FAKE_RECORD_FILE: `${dir}/rec.json`, FAKE_HOLD_MS: '3000', ...env });
  try { return { ...(await cmdRun.run({ argv: [specPath, ...argv], cwd, dataDir: `${dir}/.belay`, json: true })), runId, dataDir: `${dir}/.belay` }; } finally { process.env = saved; }
}

test('a session with only a local /model command, then a quit, is exit 0 "operator quit before the first message" and not reached', async (t) => withRun(t, async (dir) => {
  const res = await realRun(dir, { FAKE_LOCAL_COMMAND_FIRST: '1' });
  assert.strictEqual(res.code, 0, res.text);
  assert.strictEqual(res.json.ended_by, 'operator quit before the first message');
  const g = res.json.orchestrator.interactive.gate;
  assert.strictEqual(g.status, 'not reached');
  assert.strictEqual(g.first_message_at, null);
  assert.strictEqual(res.json.orchestrator.interactive.session_file_present, true, 'the file was there; it held no prompt');
}));

test('a /model before the first message: the launch passes, and the receipt, the run row and the launcher text name both models', async (t) => withRun(t, async (dir) => {
  const res = await realRun(dir, { FAKE_MODEL_COMMAND: '1', FAKE_ASSISTANT_MODEL: OTHER });
  assert.strictEqual(res.code, 0, res.text);
  const o = res.json.orchestrator;
  assert.strictEqual(o.interactive.gate.status, 'passed');
  assert.strictEqual(o.model, o.interactive.requested.model, 'the requested model stays as requested');
  assert.strictEqual(o.interactive.actual.model, OTHER);
  assert.strictEqual(o.interactive.actual.model_changed_by_user, true);
  assert.notStrictEqual(o.model, OTHER);
  assert.strictEqual(o.usage.orch_model, OTHER);
  assert.match(res.text, new RegExp(`orchestrator model: ${OTHER} \\(chosen by the user with /model; requested ${o.model}\\)`));
  const row = currentRunRow(res.dataDir, res.runId);
  assert.strictEqual(row.orch_model, OTHER, 'the run row carries the model it ran on');
  const fb = JSON.parse(row.orch_model_fallback);
  assert.strictEqual(fb.from, o.model);
  assert.strictEqual(fb.to, OTHER);
  assert.strictEqual(fb.trigger, 'user');
  assert.match(require('../../src/core/model-switch.cjs').line('orchestrator', fb), /model switched: .* -> haiku-5-5 \(chosen by the user with \/model\)/);
}));

test('another model with NO /model command is still a failed launch', async (t) => withRun(t, async (dir) => {
  const res = await realRun(dir, { FAKE_ASSISTANT_MODEL: OTHER });
  assert.strictEqual(res.code, 1, res.text);
  assert.match(res.json.ended_by, /^surface gate failed \(session\): model: got claude-haiku-5-5, requested /);
  assert.strictEqual(res.json.orchestrator.interactive.actual.model_changed_by_user, false);
}));

test('pass: the user\'s own CLAUDE_CODE_EFFORT_LEVEL is kept in their session, recorded beside the requested level, and fails nothing', async (t) => withRun(t, async (dir) => {
  fs.writeFileSync(`${dir}/belay.config.json`, JSON.stringify({ worker_surface: 'pass' }));
  const res = await realRun(dir, { CLAUDE_CODE_EFFORT_LEVEL: 'low' }, { argv: ['--effort', 'high'], cwd: dir });
  assert.strictEqual(res.code, 0, res.text);
  const i = res.json.orchestrator.interactive;
  assert.strictEqual(i.gate.status, 'passed');
  assert.strictEqual(i.requested.effort, 'high');
  assert.strictEqual(i.actual.effort, 'low');
  assert.match(res.text, /orchestrator effort: low \(requested high\)/);
}));

test('a conversation moved to with /resume: the run is exit 0, its surface is recorded (model, mode, id) and printed, and nothing is failed', async (t) => withRun(t, async (dir) => {
  const res = await realRun(dir, { FAKE_RESUMED: '1', FAKE_ASSISTANT_MODEL: OTHER });
  assert.strictEqual(res.code, 0, res.text);
  const i = res.json.orchestrator.interactive;
  assert.strictEqual(i.gate.status, 'resumed');
  assert.notStrictEqual(i.gate.first_message_at, null, 'the resumed conversation\'s first request starts the clock');
  assert.strictEqual(i.actual.resumed.session_id, '921b3c79-0482-432f-8d7b-67afc55e0947');
  assert.strictEqual(i.actual.resumed.found, true);
  assert.strictEqual(i.actual.resumed.model, OTHER, 'a model that differs from the launch is a recorded fact');
  assert.strictEqual(i.actual.resumed.permission_mode, 'default', 'so is a permission mode that differs');
  assert.strictEqual(i.actual.permission_mode, null, 'the launch facts are not taken from the other conversation');
  assert.strictEqual(i.actual.model, null);
  assert.match(res.text, /orchestrator conversation: resumed with \/resume \(921b3c79-/);
}));

