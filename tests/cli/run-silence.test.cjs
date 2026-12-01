'use strict';
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1';
require('../helpers/tmp.cjs');
// run-silence.test.cjs — `belay run` hands the headless orchestrator loop the run's `silent_after_ms` lever (unset: five minutes), and the receipt says which
// bound the run had. An interactive run has no such stream and no such bound. The silence rule itself is tested in tests/run/orchestrator-silence.test.cjs
// and tests/run/orchestrator-silent-turn.test.cjs; the CLI refuses a lever under three minutes, so what a spec's number does to the loop is shown there.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { withRun, start, fakeGate } = require('./run-interactive-helpers.cjs');

const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const fwd = (p) => String(p).split(path.sep).join('/');

function runHeadless(overrides) {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-run-silence-')));
  try {
    const wt = `${dir}/wt`;
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(`${dir}/prompt.txt`, 'line one of the prompt\n');
    const spec = { worktree: wt, prompt_file: `${dir}/prompt.txt`, run_id: `run-silence-${process.pid}-${Date.now()}`, orchestrator_dir: `${dir}/orch`, poll_ms: 200, startup_timeout_ms: 20000, on_embedder_failure: 'continue', ...overrides };
    fs.writeFileSync(`${dir}/spec.json`, JSON.stringify(spec));
    const r = spawnSync(process.execPath, [CLI, 'run', `${dir}/spec.json`, '--data', `${dir}/.belay`, '--json'], {
      cwd: ROOT, env: { ...process.env, BELAY_CLAUDE_EXE: FAKE_CLAUDE }, encoding: 'utf8', windowsHide: true, timeout: 90000,
    });
    return { status: r.status, receipt: JSON.parse(r.status === 0 ? r.stdout : r.stderr), stderr: r.stderr };
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the suite's temp guard removes what is left */ } }
}

test('a headless run with no silent_after_ms has the five-minute bound, and says so in its receipt', () => {
  const r = runHeadless({});
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(r.receipt.orchestrator_silence, { threshold_ms: 300000, last_silent: null });
  assert.match(r.receipt.ended_by, /stdin closed$/, 'an orchestrator that ended its turns is ended by the idle rule, as before');
});

test('a headless run takes the bound from the spec\'s silent_after_ms', () => {
  const r = runHeadless({ silent_after_ms: 180000 });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(r.receipt.orchestrator_silence, { threshold_ms: 180000, last_silent: null });
  assert.strictEqual(r.receipt.levers.silent_after_ms, 180000);
});

test('an interactive run is unaffected: no silence in its receipt, the same clean end, and the interactive loop never loads the rule', async (t) => withRun(t, async (dir) => {
  const r = start(dir, { gate: fakeGate(), specOverrides: { silent_after_ms: 180000 } });
  const res = await r.done;
  assert.strictEqual(res.code, 0, res.text);
  assert.strictEqual(res.json.mode, 'interactive');
  assert.strictEqual(res.json.ended_by, 'claude exited (code 0)');
  assert.ok(!('orchestrator_silence' in res.json), JSON.stringify(Object.keys(res.json)));
  for (const f of ['orchestrator-interactive.cjs', 'run-interactive.cjs']) {
    const src = fs.readFileSync(`${ROOT}/src/${f.startsWith('run-') ? 'cli' : 'run'}/${f}`, 'utf8');
    assert.ok(!/orchestrator-silence/.test(src), `${f} does not use the silence rule`);
  }
}));
