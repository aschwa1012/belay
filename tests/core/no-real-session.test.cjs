'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// tests/helpers/no-real-session-guard.cjs (loaded by temp-root.cjs) and tests/helpers/no-real-session.cjs: no test starts a real Claude
// Code or Codex session, and a test that reaches the stub fails.
//   1. runtime: a process that loads any accepted first-require helper resolves both executables to the stub, whatever the environment
//      named (nothing, the real binary, a copy of it in the machine's temp dir), and keeps a fake inside tests/ or a scratch dir of the suite;
//   2. the stub starts nothing: it exits 1 with a message and notes the call;
//   3. a process that reaches the stub exits 1 at exit with the stub's lines (so `node --test` reports the file failed);
//   4. BELAY_REAL=1 leaves the executables alone and says so;
//   5. static: a test file that starts an adapter on a real core names the fake it uses in that launch's own code (a comment does not count)
//      or is listed below as reviewed, with the reason no worker can be spawned from it.
// What the static check cannot catch: a launch built in a helper module, a run manager started without the words `fake: false`, and a
// launch whose environment is built elsewhere and merely spread in (judged by the file). The stub and its failing exit in (1) to (3) run in
// every test process and cover those. A stub hit that arrives after the test process has exited (an adapter that outlives it) is not seen.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const HELPERS = path.join(ROOT, 'tests', 'helpers');
const STUB = path.join(HELPERS, 'no-real-session.cjs').split(path.sep).join('/');
const FAKE = path.join(ROOT, 'tests', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');

// Files that start an adapter on a real core and name no fake. Each reaches no worker spawn that completes (checked by running it with a
// failing stub): it plants rows and calls reads, refusals or a task_create with no build step ahead.
const REVIEWED = {
  'tests/mcp/bind-adapter.test.cjs': 'task_create under a bind; no plan, no spawn tool',
  'tests/mcp/lease-keepalive-real.test.cjs': 'plants a worker row for this process; the keepalive loop launches nothing',
  'tests/mcp/permit.test.cjs': 'permit rows; no worker is spawned',
  'tests/mcp/policy-tools.test.cjs': 'plan validation and a plan with no build step on a run with no project',
  'tests/mcp/protocol.test.cjs': 'its one real-core launch asks memory_stats; the file\'s other launches name a fake or a malformed BELAY_FAKE_PATHS',
  'tests/mcp/real-core.test.cjs': 'tasks and rows; no plan, no spawn tool',
  'tests/mcp/run-wait-confirm.test.cjs': 'a fix step answered by an idle worker row of this process; no spawn',
  'tests/mcp/task-evaluate.test.cjs': 'evaluation of tasks; no spawn',
  'tests/mcp/worktree-tools.test.cjs': 'worker_spawn is refused or stops at an open dependency before anything launches',
};

const NAMES_A_FAKE = /BELAY_CLAUDE_EXE|BELAY_FAKE_PATHS|claudeExe/;

// The code of a file without its comments. Strings are scanned as strings, so a `//` inside one is not a comment. (A regex literal that holds
// a quote can confuse it; none of the files judged does, and the scan's own file is skipped.)
function code(text) {
  let out = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    const n = text[i + 1];
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { const j = text.indexOf('*/', i + 2); i = j < 0 ? text.length : j + 2; continue; }
    if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) { if (text[j] === '\\') j++; j++; }
      out += text.slice(i, j + 1); i = j + 1; continue;
    }
    out += c; i++;
  }
  return out;
}

// The arguments of every call `name(...)` in `src` (not its declaration).
function callArgs(src, name) {
  const out = [];
  const re = new RegExp(`(?<![\\w.])${name}\\(`, 'g');
  let m;
  while ((m = re.exec(src))) {
    if (/function\s+$/.test(src.slice(0, m.index))) continue;
    let depth = 1; let i = m.index + m[0].length;
    for (; i < src.length && depth; i++) { if (src[i] === '(') depth++; else if (src[i] === ')') depth--; }
    out.push(src.slice(m.index + m[0].length, i));
  }
  return out;
}

// The function a launch site sits in, when that is a named arrow or function (`const real = (o) => launch({...o, fake: false})`).
function wrapperName(src, site) {
  const before = src.slice(0, src.indexOf(site));
  const found = [...before.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>|function\s+(\w+)\s*\(/g)].pop();
  return found ? (found[1] || found[2]) : null;
}

// The `{ ... }` object literal around each `fake: false`: where a real core's adapter is launched.
function sites(src) {
  const out = [];
  const re = /fake:\s*false/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 0; let start = -1;
    for (let i = m.index; i >= 0; i--) {
      if (src[i] === '}') depth++;
      else if (src[i] === '{') { if (depth === 0) { start = i; break; } depth--; }
    }
    let end = src.length; depth = 0;
    for (let i = start < 0 ? m.index : start; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    out.push(src.slice(Math.max(start, 0), end));
  }
  return out;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'acceptance') continue; // the acceptance rows are paid on purpose and never run by the suite
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.cjs$/.test(e.name)) out.push(p);
  }
  return out;
}

// Files with a real-core launch that no fake covers and that are not reviewed. A launch site that names a fake in its own code is covered;
// a site that only spreads its caller's options (`...o`) is covered when every call of its wrapper in the same file names one; any other site
// (including a spread site whose callers are elsewhere) must be in REVIEWED.
function unguarded(files, read = (f) => fs.readFileSync(f, 'utf8')) {
  const rels = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f).split(path.sep).join('/');
    if (rel === 'tests/core/no-real-session.test.cjs' || REVIEWED[rel]) continue;
    const src = code(read(f));
    const bad = sites(src).filter((site) => {
      if (NAMES_A_FAKE.test(site)) return false;
      if (!/\.\.\.\w/.test(site)) return true;
      const name = wrapperName(src, site); // a spread site takes its options from its callers: every caller in this file must name a fake
      const calls = name ? callArgs(src, name) : [];
      return !(calls.length && calls.every((a) => NAMES_A_FAKE.test(a)));
    });
    if (bad.length) rels.push(rel);
  }
  return rels;
}

// Runs a script in a child that loads `first` (an accepted first-require helper) and prints the executables the launcher resolves.
function resolved(first, env, extra = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-nosession-'));
  const script = path.join(dir, 'print.cjs');
  fs.writeFileSync(script, `require(${JSON.stringify(path.join(HELPERS, first))});\nconst ED = require(${JSON.stringify(path.join(ROOT, 'src', 'run', 'exe-discovery.cjs'))});\n${extra}process.stdout.write(JSON.stringify({ claude: ED.exeFor('claude'), codex: ED.exeFor('codex') }));\n`);
  const base = { ...process.env, BELAY_CLAUDE_EXE: '', BELAY_CODEX_EXE: '' };
  delete base.BELAY_REAL;
  const r = spawnSync(process.execPath, [script], { env: { ...base, ...env }, encoding: 'utf8', windowsHide: true });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, value: r.status === 0 ? JSON.parse(r.stdout) : null };
}

test('every accepted first-require helper installs the guard: the stub unless a fake of the tests is named', () => {
  for (const first of ['tmp.cjs', 'git-env.cjs', 'temp-root.cjs']) {
    assert.deepStrictEqual(resolved(first, {}).value, { claude: STUB, codex: STUB }, `${first}: nothing named`);
    assert.deepStrictEqual(resolved(first, { BELAY_CLAUDE_EXE: 'C:/Program Files/Claude/claude.exe', BELAY_CODEX_EXE: 'C:/tools/codex.exe' }).value, { claude: STUB, codex: STUB }, `${first}: a real binary named`);
    assert.deepStrictEqual(resolved(first, { BELAY_CLAUDE_EXE: FAKE }).value, { claude: FAKE, codex: STUB }, `${first}: a fake of the tests is kept`);
  }
});

test('a binary under the machine\'s temp dir is replaced; one inside a scratch dir of the suite is kept', () => {
  const realTemp = path.join(process.env.LOCALAPPDATA || '/var/tmp', 'Temp', 'pinned', 'claude.exe'); // outside any scratch dir
  assert.deepStrictEqual(resolved('tmp.cjs', { BELAY_CLAUDE_EXE: realTemp }).value.claude, STUB);
  const G = require('../helpers/no-real-session-guard.cjs');
  assert.strictEqual(G.isTestFake(realTemp), false);
  assert.strictEqual(G.isTestFake(FAKE), true);
  assert.strictEqual(G.isTestFake(path.join(os.tmpdir(), 'x', 'fake.cjs')), true, 'this process\'s own scratch dir');
  assert.strictEqual(G.isTestFake(path.join(os.tmpdir(), '..', 'claude.exe')), false, '.. out of the scratch dir');
  assert.strictEqual(G.isTestFake(''), false);
});

test('a path in its 8.3 short form counts as the same path as its long form, inside or outside the scratch dir', (t) => {
  if (process.platform !== 'win32') { t.skip('8.3 short names exist only on Windows'); return; }
  const G = require('../helpers/no-real-session-guard.cjs');
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-nosession-short-')));
  try {
    const shortOf = (p) => {
      const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${p}") do @echo %~sI"`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
      return String(r.stdout || '').trim();
    };
    const inside = path.join(base, 'a-scratch-directory-with-a-long-name');
    const outside = path.join(base, 'another-directory-with-a-long-name');
    fs.mkdirSync(inside); fs.mkdirSync(outside);
    const insideShort = shortOf(inside);
    const outsideShort = shortOf(outside);
    if (!insideShort || insideShort.toLowerCase() === inside.toLowerCase() || !outsideShort || outsideShort.toLowerCase() === outside.toLowerCase()) {
      t.skip('this volume has 8.3 short names disabled: the short and long forms are the same text');
      return;
    }
    // a fake not made yet, named in short form under a scratch root named in long form, and the other way round
    assert.strictEqual(G.isTestFake(path.join(insideShort, 'not-made-yet', 'fake.cjs'), { scratch: inside }), true, 'short fake, long scratch root');
    assert.strictEqual(G.isTestFake(path.join(inside, 'not-made-yet', 'fake.cjs'), { scratch: insideShort }), true, 'long fake, short scratch root');
    assert.strictEqual(G.isTestFake(path.join(insideShort, 'fake.cjs'), { scratch: insideShort }), true, 'both short');
    // a path outside the scratch dir stays refused in either form, and so does one that climbs out of it
    assert.strictEqual(G.isTestFake(path.join(outsideShort, 'claude.exe'), { scratch: inside }), false, 'short path outside the scratch dir');
    assert.strictEqual(G.isTestFake(path.join(outsideShort, 'not-made-yet', 'claude.exe'), { scratch: insideShort }), false, 'short path outside, not made yet');
    assert.strictEqual(G.isTestFake(path.join(insideShort, '..', path.basename(outside), 'claude.exe'), { scratch: inside }), false, '.. out of the scratch dir');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('BELAY_REAL=1 unguards only the opt-in test\'s own process; anywhere else it is ignored; npm test refuses to start with it set', () => {
  const G = require('../helpers/no-real-session-guard.cjs');
  assert.strictEqual(G.realAllowed({ BELAY_REAL: '1' }, path.join(ROOT, 'tests', 'run', 'integration.test.cjs')), true);
  assert.strictEqual(G.realAllowed({ BELAY_REAL: '1' }, path.join(ROOT, 'tests', 'run', 'other.test.cjs')), false, 'another main file');
  assert.strictEqual(G.realAllowed({ BELAY_REAL: '1' }, undefined), false);
  assert.strictEqual(G.realAllowed({}, path.join(ROOT, 'tests', 'run', 'integration.test.cjs')), false, 'without the switch');
  const real = { BELAY_REAL: '1', BELAY_CLAUDE_EXE: 'C:/real/claude.exe', BELAY_CODEX_EXE: 'C:/real/codex.exe' };
  const other = resolved('tmp.cjs', real);
  assert.deepStrictEqual(other.value, { claude: STUB, codex: STUB }, 'a process that is not the opt-in test keeps the stub');
  assert.doesNotMatch(other.stderr, /sessions are enabled/);
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'test.cjs')], { env: { ...process.env, BELAY_REAL: '1' }, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /refuses to run with BELAY_REAL set/);
});

test('only absolute values are kept: a bare name, a relative path, another run\'s scratch dir and a path out of ours are not', () => {
  const G = require('../helpers/no-real-session-guard.cjs');
  assert.strictEqual(G.isTestFake('claude'), false);
  assert.strictEqual(G.isTestFake('claude.exe'), false);
  assert.strictEqual(G.isTestFake('./tests/run/fakes/fake-claude.cjs'), false, 'relative, whatever the cwd');
  assert.strictEqual(G.isTestFake(path.join(path.dirname(os.tmpdir()), 'belay-test-tmp-someoneelse', 'claude.exe')), false, 'a scratch-looking dir that is not this process\'s own');
  assert.strictEqual(G.isTestFake(path.join(os.tmpdir(), 'ok', 'fake.cjs')), true);
  assert.strictEqual(G.isTestFake(path.join(os.tmpdir(), 'ok', 'fake.cjs'), { scratch: null }), false, 'no scratch root: only tests/ counts');
});

test('mutant: a launch whose env names a script outside the tests throws before it spawns anything', async () => {
  const { launch, runArgv } = require('../mcp/rpc.cjs');
  const outside = path.join(path.dirname(os.tmpdir()), 'pinned', 'claude.exe'); // outside this process's scratch root
  assert.throws(() => launch({ env: { BELAY_CLAUDE_EXE: outside } }), /not a fake of the tests/);
  assert.throws(() => launch({ env: { BELAY_CODEX_EXE: 'codex' } }), /not a fake of the tests/);
  assert.throws(() => launch({ env: { BELAY_FAKE_PATHS: JSON.stringify({ claudeExe: outside }) } }), /BELAY_FAKE_PATHS\.claudeExe/);
  await assert.rejects(async () => runArgv(['--role', 'orchestrator'], { BELAY_CLAUDE_EXE: outside }), /not a fake of the tests/);
  const G = require('../helpers/no-real-session-guard.cjs');
  assert.doesNotThrow(() => G.checkEnv({ BELAY_CLAUDE_EXE: FAKE, BELAY_CODEX_EXE: FAKE, BELAY_FAKE_PATHS: JSON.stringify({ claudeExe: FAKE, codexExe: FAKE }) }));
  assert.doesNotThrow(() => G.checkEnv({ BELAY_CLAUDE_EXE: FAKE, BELAY_CODEX_EXE: FAKE, BELAY_FAKE_PATHS: '{not json' }), 'a malformed value is the adapter\'s own refusal');
});

test('the stub starts nothing: it exits 1 with a message and notes the call', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-nosession-'));
  const log = path.join(dir, 'calls.jsonl');
  const { resolveExe } = require('../../src/run/launch.cjs');
  const { command, prefixArgs } = resolveExe(STUB); // how the launcher would run it
  const r = spawnSync(command, [...prefixArgs, '-p', 'hello'], { env: { ...process.env, BELAY_TEST_NO_SESSION_LOG: log }, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /a test tried to start a real Claude Code or Codex session/);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].argv, ['-p', 'hello']);
});

test('mutant: a process whose child reaches the stub exits 1 and prints the stub\'s lines; one that does not exits 0', () => {
  const hit = "require('node:child_process').spawnSync(process.execPath, [process.env.BELAY_CLAUDE_EXE, '-p', 'x'], { stdio: 'ignore' });\n"; // what a launcher does with the resolved executable
  for (const first of ['tmp.cjs', 'git-env.cjs', 'temp-root.cjs']) {
    const r = resolved(first, {}, hit);
    assert.strictEqual(r.status, 1, `${first}: ${r.stderr}`);
    assert.match(r.stderr, /1 launch\(es\) reached the no-real-session stub/);
    assert.match(r.stderr, /"argv":\["-p","x"\]/);
  }
  const clean = resolved('tmp.cjs', {});
  assert.strictEqual(clean.status, 0, clean.stderr);
  assert.doesNotMatch(clean.stderr, /reached the no-real-session stub/);
});

test('temp-root.cjs loads the guard, and tmp.cjs, git-env.cjs and rpc.cjs load temp-root.cjs first', () => {
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  assert.match(read('tests/helpers/temp-root.cjs'), /require\('\.\/no-real-session-guard\.cjs'\)/);
  for (const p of ['tests/helpers/tmp.cjs', 'tests/helpers/git-env.cjs']) assert.match(read(p), /require\('(\.\.\/helpers\/|\.\/)temp-root\.cjs'\)/, p);
  assert.match(read('tests/mcp/rpc.cjs'), /require\('\.\.\/helpers\/tmp\.cjs'\)/, 'rpc.cjs loads tmp.cjs, which loads temp-root.cjs first');
});

test('every test file that starts an adapter on a real core names its fake in that launch or is reviewed', () => {
  const files = walk(path.join(ROOT, 'tests'));
  assert.deepStrictEqual(unguarded(files), [], 'point the launch at a fake (BELAY_CLAUDE_EXE or BELAY_FAKE_PATHS, tests/run/fakes) or add the file to REVIEWED with its reason');
  for (const rel of Object.keys(REVIEWED)) assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} is listed as reviewed and no longer exists`);
});

test('mutants of the static scan: a missing fake, a fake named only in a comment, and a second launch without one', () => {
  const rel = 'tests/mcp/batch-answer-real.test.cjs';
  const file = path.join(ROOT, rel);
  const real = fs.readFileSync(file, 'utf8');
  assert.deepStrictEqual(unguarded([file]), [], 'the real file names its fake');
  const bare = real.replace(/, env: \{ BELAY_CLAUDE_EXE: FAKE_CLAUDE \}/, '');
  assert.notStrictEqual(bare, real);
  assert.deepStrictEqual(unguarded([file], () => bare.replace(/BELAY_CLAUDE_EXE/g, 'X')), [rel], 'no fake anywhere');
  assert.deepStrictEqual(unguarded([file], () => `${bare}\n// BELAY_FAKE_PATHS is set elsewhere\n/* claudeExe */\n`), [rel], 'a comment is not a fake');
  const two = `${real}\nconst b = launch({ role: 'orchestrator', data, fake: false, noEmbed: true });\n`;
  assert.deepStrictEqual(unguarded([file], () => two), [rel], 'a second launch with no fake of its own');
  const hidden = `${bare}\nconst s = 'a//b'; const x = launch({ role: 'orchestrator', fake: false });\n`;
  assert.deepStrictEqual(unguarded([file], () => hidden), [rel], 'a // inside a string does not hide the launch after it');
  const wrap = (callers) => `const real = (o) => launch({ ...o, fake: false, noEmbed: true });\n${callers}\n`;
  const FILE = path.join(ROOT, 'tests', 'mcp', 'zz-synthetic.test.cjs'); // judged from text only; the file need not exist
  assert.deepStrictEqual(unguarded([FILE], () => wrap("real({ env: { BELAY_CLAUDE_EXE: FAKE } }); real({ env: { BELAY_FAKE_PATHS: p } });")), [], 'every caller names a fake');
  assert.deepStrictEqual(unguarded([FILE], () => wrap("real({ env: { BELAY_CLAUDE_EXE: FAKE } }); real({ role: 'x' });")), ['tests/mcp/zz-synthetic.test.cjs'], 'one caller does not');
  assert.deepStrictEqual(unguarded([FILE], () => wrap('')), ['tests/mcp/zz-synthetic.test.cjs'], 'no caller in the file');
});
