'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// The opt-in to billing on an API key: only the launching user's own flag or variable, never a file, never inherited. Fake executables and
// synthetic values only; nothing here touches a real Claude Code, a real key or an API.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const L = require('../../src/run/launch.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const AK = require('../../src/cli/run-api-key.cjs');
const { parseSpec } = require('../../src/cli/run-spec.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');
const fwd = (p) => String(p).replace(/\\/g, '/');
const sink = () => { const out = []; return { out, write: (s) => out.push(s) }; };
const KEYS = { ANTHROPIC_API_KEY: 'synthetic-key', ANTHROPIC_AUTH_TOKEN: 'synthetic-tok', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', OPENAI_API_KEY: 'synthetic-oai' };

test('the opt-in comes from the flag or the user\'s variable, says so once, and a file key is refused by name', () => {
  const none = { found: false };
  let env = { ...KEYS };
  let err = sink();
  assert.deepStrictEqual(AK.begin(AK.take(['spec.json']), none, { env, stderr: err }), { on: false });
  assert.ok(!('BELAY_API_KEY_OPT_IN' in env) && err.out.length === 0, 'neither given: nothing set, nothing said');
  const t = AK.take(['spec.json', '--allow-api-key']);
  assert.deepStrictEqual(t, { rest: ['spec.json'], flag: true });
  env = { ...KEYS, BELAY_API_KEY_OPT_IN: '1' }; err = sink();
  AK.begin({ rest: [], flag: false }, none, { env, stderr: err });
  assert.ok(!('BELAY_API_KEY_OPT_IN' in env), 'a stale internal export is deleted when the user did not ask');
  env = { ...KEYS }; err = sink();
  const r = AK.begin(t, none, { env, stderr: err });
  assert.deepStrictEqual(r, { on: true, from: 'flag', names: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] });
  assert.equal(env.BELAY_API_KEY_OPT_IN, '1');
  assert.match(err.out.join(''), /API-key billing is allowed for this run \(--allow-api-key\).*ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN/);
  env = { BELAY_ALLOW_API_KEY: '1' };
  assert.equal(AK.begin({ rest: [], flag: false }, none, { env, stderr: sink() }).from, 'environment');
  assert.ok(!('BELAY_ALLOW_API_KEY' in env), 'the user\'s variable is not handed on');
  assert.match(AK.begin(AK.take([]), { found: true, path: 'c.json', config: { allow_api_key: true } }, { env: {}, stderr: sink() }).error, /allow_api_key cannot be set in a file: start the run with --allow-api-key/);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-spec-key-'));
  try {
    fs.writeFileSync(path.join(d, 's.json'), JSON.stringify({ worktree: d, allow_api_key: true }));
    assert.match(parseSpec(path.join(d, 's.json'), d, {}).error, /allow_api_key cannot be set in a file/);
  } finally { cleanup(fwd(d)); }
});

test('a process under a worker marker, or under a run that bills a key, honours neither the flag nor the variable', () => {
  for (const marker of [{ BELAY_WORKER_ID: 'w1' }, { BELAY_API_KEY_OPT_IN: '1' }]) {
    const env = { ...KEYS, ...marker, BELAY_ALLOW_API_KEY: '1' }; const err = sink();
    const r = AK.begin({ rest: [], flag: true }, { found: false }, { env, stderr: err });
    assert.equal(r.on, false);
    assert.ok(!('BELAY_API_KEY_OPT_IN' in env) && !('BELAY_ALLOW_API_KEY' in env), 'nothing is handed on');
    assert.match(err.out.join(''), /not honoured/);
    assert.ok(!('ANTHROPIC_API_KEY' in L.buildEnv(env)), 'and a launch from it carries no key');
  }
});

test('buildEnv passes the two API credential names to a Claude Code launch only when opted in', () => {
  const base = { PATH: 'C:/bin', ...KEYS };
  assert.ok(!('ANTHROPIC_API_KEY' in L.buildEnv(base)) && !('ANTHROPIC_AUTH_TOKEN' in L.buildEnv(base)));
  const on = L.buildEnv({ ...base, BELAY_API_KEY_OPT_IN: '1' });
  assert.equal(on.ANTHROPIC_API_KEY, 'synthetic-key');
  assert.ok(!('ANTHROPIC_BASE_URL' in on) && !('OPENAI_API_KEY' in on), 'a redirect and another vendor key stay scrubbed');
  assert.ok(!('ANTHROPIC_API_KEY' in L.buildEnv({ ...base, BELAY_API_KEY_OPT_IN: '1' }, { substrate: 'codex' })), 'Codex is out of scope');
});

test('a live run records the opt-in and the orchestrator\'s source on its row, and belay status says both', async () => {
  const { spawnSync } = require('node:child_process');
  const { openCore } = require('../../src/core/index.cjs');
  const { releaseCore } = require('../cli/stop-helpers.cjs');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-billing-'));
  const data = `${fwd(d)}/.belay`;
  const core = await openCore({ dataDir: data, caller: { role: 'operator', run_id: 'run-bill', pid: process.pid } });
  try {
    await core.run.attach({ adapter_pid: process.pid });
    assert.equal((await core.run.get({})).run.api_billing, null, 'a run that never opted in carries nothing');
    await AK.record(core, { on: true, from: 'flag', names: ['ANTHROPIC_API_KEY'] }, true);
    const row = await core.run.setBilling({ orchestrator_source: 'ANTHROPIC_API_KEY' });
    assert.deepStrictEqual(row.api_billing, { allowed: true, from: 'flag', names: ['ANTHROPIC_API_KEY'], orchestrator_reported: true, orchestrator_source: 'ANTHROPIC_API_KEY' });
    await assert.rejects(core.run.setBilling({ orchestrator_source: 'x'.repeat(100) }), /label/);
    const out = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'src', 'cli', 'belay.cjs'), 'status', 'run-bill', '--data', data], { encoding: 'utf8', windowsHide: true }).stdout;
    assert.match(out, /API-key billing is allowed for this run \(--allow-api-key\).*orchestrator reported apiKeySource ANTHROPIC_API_KEY/);
  } finally { await releaseCore(core); cleanup(fwd(d)); }
});

test('spawn: opted in, an init reporting apiKeySource ANTHROPIC_API_KEY starts the worker and its row names the source', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-allow-key-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId: 'run-key', paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  process.env.FAKE_API_KEY_SOURCE = 'ANTHROPIC_API_KEY';
  process.env.BELAY_API_KEY_OPT_IN = '1';
  try {
    const row = await m.spawn({ substrate: 'claude-code', worktree: fwd(path.join(d, 'wt')), prompt: 'hi', worker_id: 'w-key' });
    assert.equal(row.state, 'running');
    assert.equal(core.rowsFor('w-key').map((r) => r.api_key_source).filter(Boolean).pop(), 'ANTHROPIC_API_KEY');
  } finally {
    delete process.env.FAKE_API_KEY_SOURCE;
    delete process.env.BELAY_API_KEY_OPT_IN;
    await m.shutdown();
    cleanup(fwd(d));
  }
});
