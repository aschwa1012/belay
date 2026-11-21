'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// The three paths past the real-session guard, closed: an env that leaves an executable variable missing or empty (the launcher searches
// PATH for it), runCli's env, and the tests/mcp files that loaded rpc.cjs without the suite's temp isolation.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const G = require('../helpers/no-real-session-guard.cjs');
const TESTS = path.join(__dirname, '..');
const FAKE = path.join(TESTS, 'mcp', 'fake-claude.cjs'); // only its path matters: an absolute path under tests/

test('checkEnv refuses a missing or empty BELAY_CLAUDE_EXE / BELAY_CODEX_EXE: the launcher would search PATH', () => {
  assert.doesNotThrow(() => G.checkEnv({ BELAY_CLAUDE_EXE: FAKE, BELAY_CODEX_EXE: FAKE }));
  assert.throws(() => G.checkEnv({}), /BELAY_CLAUDE_EXE is missing/);
  assert.throws(() => G.checkEnv({ BELAY_CLAUDE_EXE: FAKE }), /BELAY_CODEX_EXE is missing/);
  assert.throws(() => G.checkEnv({ BELAY_CODEX_EXE: FAKE }), /BELAY_CLAUDE_EXE is missing/);
  assert.throws(() => G.checkEnv({ BELAY_CLAUDE_EXE: '', BELAY_CODEX_EXE: FAKE }), /BELAY_CLAUDE_EXE is empty/);
  assert.throws(() => G.checkEnv({ BELAY_CLAUDE_EXE: FAKE, BELAY_CODEX_EXE: '' }), /BELAY_CODEX_EXE is empty/);
});

test('checkEnv refuses an empty claudeExe / codexExe in BELAY_FAKE_PATHS (the manager falls back to the launcher for it)', () => {
  const base = { BELAY_CLAUDE_EXE: FAKE, BELAY_CODEX_EXE: FAKE };
  assert.throws(() => G.checkEnv({ ...base, BELAY_FAKE_PATHS: JSON.stringify({ claudeExe: '' }) }), /BELAY_FAKE_PATHS\.claudeExe/);
  assert.throws(() => G.checkEnv({ ...base, BELAY_FAKE_PATHS: JSON.stringify({ codexExe: null }) }), /BELAY_FAKE_PATHS\.codexExe/);
  assert.doesNotThrow(() => G.checkEnv({ ...base, BELAY_FAKE_PATHS: JSON.stringify({ mcpBinary: 'x' }) }), 'an absent key is not an empty one');
  assert.doesNotThrow(() => G.checkEnv({ ...base, BELAY_FAKE_PATHS: JSON.stringify({ claudeExe: FAKE }) }));
});

test('rpc.cjs launch and runArgv refuse an env that blanks an executable variable', async () => {
  const { launch, runArgv } = require('../mcp/rpc.cjs');
  assert.throws(() => launch({ env: { BELAY_CLAUDE_EXE: '' } }), /BELAY_CLAUDE_EXE is empty/);
  await assert.rejects(async () => runArgv(['--role', 'orchestrator'], { BELAY_CODEX_EXE: '' }), /BELAY_CODEX_EXE is empty/);
});

test('runCli (tests/cli/stop-helpers.cjs) refuses a non-fake or blank executable before it spawns', () => {
  const { runCli } = require('../cli/stop-helpers.cjs');
  const outside = path.join(path.dirname(os.tmpdir()), 'pinned', 'claude.exe'); // outside this process's scratch root
  assert.throws(() => runCli('spec.json', 'data', { BELAY_CLAUDE_EXE: outside }), /not a fake of the tests/);
  assert.throws(() => runCli('spec.json', 'data', { BELAY_CODEX_EXE: 'codex' }), /not a fake of the tests/);
  assert.throws(() => runCli('spec.json', 'data', { BELAY_CLAUDE_EXE: '' }), /BELAY_CLAUDE_EXE is empty/);
  assert.throws(() => runCli('spec.json', 'data', { BELAY_FAKE_PATHS: JSON.stringify({ codexExe: outside }) }), /BELAY_FAKE_PATHS\.codexExe/);
});

test('every helper that spawns the CLI or an adapter with an env of its own calls checkEnv', () => {
  for (const rel of ['cli/stop-helpers.cjs', 'cli/run-interactive-helpers.cjs', 'mcp/rpc.cjs', 'run/sd-rig.cjs', 'helpers/forge-from-worker.cjs']) {
    assert.match(fs.readFileSync(path.join(TESTS, rel), 'utf8'), /checkEnv\(/, `${rel} must call checkEnv`);
  }
});

// ---- tests/mcp files that load rpc.cjs get the suite's temp isolation ----------------------------------------------------------------

const resolveRel = (file, rel) => {
  let t = path.resolve(path.dirname(file), rel);
  if (!fs.existsSync(t) || fs.statSync(t).isDirectory()) t = fs.existsSync(`${t}.cjs`) ? `${t}.cjs` : path.join(t, 'index.cjs');
  return t;
};
const firstTopLevelRequire = (file) => {
  let src = '';
  try { src = fs.readFileSync(file, 'utf8'); } catch { return null; }
  for (const line of src.split(/\r?\n/)) {
    if (!/^\S/.test(line) || line.startsWith('//')) continue;
    const m = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/.exec(line);
    if (m) return resolveRel(file, m[1]);
  }
  return null;
};
const TMP = path.join(TESTS, 'helpers', 'tmp.cjs');
const reachesTmp = (file, seen = new Set()) => {
  if (file === TMP) return true;
  if (!file || seen.has(file)) return false;
  seen.add(file);
  return reachesTmp(firstTopLevelRequire(file), seen);
};

test('rpc.cjs loads tmp.cjs (not only temp-root.cjs) before anything that computes a temp path', () => {
  assert.strictEqual(firstTopLevelRequire(path.join(TESTS, 'mcp', 'rpc.cjs')), TMP);
});

test('every tests/mcp test file that loads rpc.cjs reaches tmp.cjs through its first top-level require, so a bare run is isolated', () => {
  const dir = path.join(TESTS, 'mcp');
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.test.cjs')).map((n) => path.join(dir, n));
  const users = files.filter((f) => /require\(\s*['"]\.\/rpc(\.cjs)?['"]\s*\)/.test(fs.readFileSync(f, 'utf8')));
  assert.ok(users.length >= 18, `found ${users.length} test files that load rpc.cjs`);
  const bad = users.filter((f) => !reachesTmp(f)).map((f) => path.basename(f));
  assert.deepStrictEqual(bad, [], 'these load rpc.cjs without tmp.cjs first');
});

test('a bare process that loads rpc.cjs first uses a scratch temp dir of its own and removes it at exit', () => {
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-paths-'));
  try {
    const rpc = JSON.stringify(path.join(TESTS, 'mcp', 'rpc.cjs'));
    const script = path.join(holder, 'probe.cjs');
    fs.writeFileSync(script, `const R = require(${rpc});\nconst d = R.sandboxDir('paths');\nprocess.stdout.write(JSON.stringify({ tmp: require('node:os').tmpdir(), d }));\n`);
    const env = { ...process.env }; // a bare run: no suite scratch dir, so rpc.cjs must make one
    env.TEMP = env.TMP = env.TMPDIR = holder;
    const r = spawnSync(process.execPath, [script], { env, encoding: 'utf8', windowsHide: true });
    assert.strictEqual(r.status, 0, r.stderr);
    const v = JSON.parse(r.stdout);
    assert.match(path.basename(v.tmp), /^belay-test-tmp-/, 'the child redirected its temp dir');
    assert.strictEqual(fs.existsSync(v.tmp), false, 'and removed it when it exited');
    assert.strictEqual(fs.existsSync(v.d), false, 'with the sandbox inside it');
  } finally { fs.rmSync(holder, { recursive: true, force: true }); }
});
