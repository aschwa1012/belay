'use strict';
require('../helpers/tmp.cjs');
// surface-record.test.cjs — a Claude Code worker's row carries `surface`: what its session had, from its own init, what belay
// passed, and the NAMES of the hook events and env keys in the user's settings file (never a value). Drives
// tests/run/fakes/fake-claude.cjs over tests/run/fake-core.cjs.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { waitFor } = require('../helpers/wait.cjs');

const fwd = (p) => String(p).split(path.sep).join('/');
const FAKE = fwd(path.join(__dirname, 'fakes', 'fake-claude.cjs'));
const FAKE_CODEX = fwd(path.join(__dirname, 'fakes', 'fake-codex.cjs'));
test('a huge init is bounded, the cut lists are named, and a missing list is null', () => {
  const SR = require('../../src/core/surface-record.cjs');
  const big = SR.build({ tools: Array.from({ length: 500 }, (_, i) => `T${i}`), memory_paths: { auto: 'x'.repeat(100000), a: 'a', b: 'b', c: 'c', d: 'd', e: 'e' }, extra: { skills: Array.from({ length: 500 }, (_, i) => `s${i}`) } }, { settingSources: [], denied: [], exclusions: [], userSettingsFile: null });
  assert.ok(JSON.stringify(big).length < 8000, `record is ${JSON.stringify(big).length} bytes`);
  assert.deepStrictEqual(big.cut.sort(), ['memory_paths', 'skills', 'tools.builtin']);
  assert.strictEqual(big.agents, null);
});

const SECRET ='sk-surface-test-secret-value';

test('the row says what the session had: init lists, launch facts, names only from the user settings, the first call when it arrives', async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-surface-'));
  fs.mkdirSync(path.join(d, 'wt'));
  const settings = fwd(path.join(d, 'user-settings.json'));
  fs.writeFileSync(settings, JSON.stringify({ enabledPlugins: {}, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: `echo ${SECRET}` }] }] }, env: { MY_TOKEN: SECRET } }));
  const vars = { BELAY_TEST_MODE: '1', FAKE_INIT_LISTS: '1' };
  Object.assign(process.env, vars);
  const core = createFakeCore();
  const m = createRunManager({ core, dataDir: fwd(d), runId: 'run-surface', paths: { claudeExe: FAKE, codexExe: FAKE_CODEX, userSettings: settings } });
  t.after(async () => { await m.shutdown().catch(() => {}); for (const k of Object.keys(vars)) delete process.env[k]; try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } });

  await m.spawn({ substrate: 'claude-code', worktree: fwd(path.join(d, 'wt')), prompt: 'hello', worker_id: 'w1' });
  await waitFor(() => { const r = core.currentWorker('w1'); return r && r.surface && r.surface.first_call_tokens != null; }, { deadlineMs: 20000, label: 'a row carrying the first call' });
  const s = core.currentWorker('w1').surface;

  assert.ok(s.tools.n > 0 && /^[0-9a-f]{12}$/.test(s.tools.hash), 'tool count and hash');
  assert.ok(s.servers.list.some((x) => x.name === 'belay' && x.status === 'connected'), 'servers with status');
  assert.deepStrictEqual([s.skills.n, s.agents.n, s.slash_commands, s.messaging_socket], [2, 1, 3, true]);
  assert.deepStrictEqual([s.setting_sources, s.denied, s.exclusions], [['default'], require('../../src/run/pass-argv.cjs').SUBAGENT_TOOLS, []]);
  assert.deepStrictEqual(s.user_settings, { hook_events: ['PreToolUse'], env_keys: ['MY_TOKEN'] });
  assert.ok(s.first_call_tokens > 0);
  assert.ok(!JSON.stringify(s).includes(SECRET), 'no value of a setting or env key is stored');
});
