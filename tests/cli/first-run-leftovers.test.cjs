'use strict';
require('../helpers/tmp.cjs');
// first-run-leftovers.test.cjs — what the re-review of the first-run work left: the effective on_embedder_failure decides whether a missing
// embedding model stops a run (doctor and init), the home-directory clause, the folder given to `prompt --out`, messages for an empty or
// BOM-less UTF-16 prompt file, the usage text that lists `prompt --out` as a write, and a UTF-16 belay.config.json.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseSpec } = require('../../src/cli/run-spec.cjs');
const { markExpected } = require('../../src/cli/cmd-doctor.cjs');
const F = require('../../src/cli/init-files.cjs');
const { resolveSpec } = require('../../src/cli/run-default-spec.cjs');
const C = require('../../src/cli/config.cjs');
const { usage } = require('../../src/cli/belay.cjs');

const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const FAKE = `${ROOT}/tests/run/fakes/fake-claude.cjs`; // doctor's claude-binary check must not depend on Claude Code being installed
const fwd = (p) => String(p).split(path.sep).join('/');
const cleanup = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } };
const repo = () => { const d = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-leftovers-'))); fs.mkdirSync(`${d}/.git`); return d; };
const cli = (dir, args, env = {}) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: { ...process.env, BELAY_CLAUDE_EXE: FAKE, BELAY_MODEL_CACHE: `${dir}/.cache`, ...env }, encoding: 'utf8', windowsHide: true, timeout: 90000 }); return { status: r.status, stdout: r.stdout, stderr: r.stderr }; };

test('a missing model blocks a run only under on_embedder_failure required (doctor and init)', () => {
  const missing = [{ check: 'claude-binary', verdict: 'ok' }, { check: 'embedder', verdict: 'missing' }];
  const withMode = (m) => ({ found: true, config: m ? { memory: { on_embedder_failure: m } } : {} });
  assert.deepStrictEqual(markExpected(missing.map((c) => ({ ...c })), withMode(null), '/nowhere/.belay'), { state: 'needs_action', blocking: ['embedder'] });
  assert.deepStrictEqual(markExpected(missing.map((c) => ({ ...c })), withMode('stop'), '/nowhere/.belay'), { state: 'needs_action', blocking: ['embedder'] }, 'the old name stop is required');
  for (const m of ['keyword', 'off', 'continue']) assert.strictEqual(markExpected(missing.map((c) => ({ ...c })), withMode(m), '/nowhere/.belay').state, 'ready', m);
  const model = { present: false, bytes: 252e6 };
  assert.deepStrictEqual(F.nextSteps(model, 'required'), ['belay embedder fetch', 'belay run --interactive']);
  assert.deepStrictEqual(F.nextSteps(model, 'keyword'), ['belay run --interactive']);
  assert.deepStrictEqual(F.nextSteps(model, 'off'), ['belay run --interactive']);
  const text = F.lines({ spec: { action: 'not_asked' }, ignore: { action: 'not_git', path: 'x', line: '.belay/' }, model, mode: 'keyword' }).join('\n');
  assert.ok(!text.includes('a run does not start without it'));
  assert.match(text, /memory\.on_embedder_failure is keyword, so a run starts without it \(notes ranked by keywords only\)/);
});

test('a config with memory off does not need the model: doctor is ready and init does not claim a run needs it', () => {
  const missing = [{ check: 'claude-binary', verdict: 'ok' }, { check: 'embedder', verdict: 'missing' }];
  for (const memory of [null, { notes: false }]) {
    assert.strictEqual(markExpected(missing.map((c) => ({ ...c })), { found: true, config: { memory } }, '/nowhere/.belay').state, 'ready', JSON.stringify(memory));
  }
  assert.strictEqual(markExpected(missing.map((c) => ({ ...c })), { found: true, config: { memory: { notes: false, first_message_index: true } } }, '/nowhere/.belay').state, 'needs_action', 'the index needs vectors');
  const model = { present: false, bytes: 252e6 };
  assert.deepStrictEqual(F.nextSteps(model, 'memory_off'), ['belay run --interactive']);
  const text = F.lines({ spec: { action: 'not_asked' }, ignore: { action: 'not_git', path: 'x', line: '.belay/' }, model, mode: 'memory_off' }).join('\n');
  assert.ok(!text.includes('a run does not start without it'));
  assert.match(text, /memory is off in this configuration, so a run does not need it/);
});

test('end to end: after belay settings memory.on_embedder_failure keyword, doctor does not say not ready and init does not say a run needs the model', () => {
  const dir = repo();
  try {
    assert.strictEqual(cli(dir, ['init', '--no-fetch']).status, 0);
    assert.match(cli(dir, ['doctor']).stdout, /^not ready to run: embedder needs action/);
    assert.strictEqual(cli(dir, ['settings', 'memory.on_embedder_failure', 'keyword']).status, 0);
    const d = cli(dir, ['doctor']);
    assert.doesNotMatch(d.stdout, /^not ready to run/);
    assert.match(d.stdout, /^ready to run: /);
    assert.ok(d.stdout.includes(`belay needs Claude Code ${require('../../src/run/ready.cjs').MIN_CLAUDE_CODE_VERSION}`), 'doctor names the version the launch check holds');
    const i = cli(dir, ['init', '--no-fetch']);
    assert.doesNotMatch(i.stdout, /a run does not start without it/);
    assert.match(i.stdout, /\nnext: belay run --interactive\n/);
  } finally { cleanup(dir); }
});

test('the home-directory clause appears only when the working directory is the home directory', () => {
  const home = repo();
  const under = `${home}/sub`;
  fs.mkdirSync(under);
  const old = [process.env.USERPROFILE, process.env.HOME];
  process.env.USERPROFILE = home; process.env.HOME = home;
  try {
    const nf = (d) => C.discover(d);
    assert.match(resolveSpec([], true, home, nf(home)).error, /the home directory is never a project/);
    const u = resolveSpec([], true, under, nf(under)).error;
    assert.match(u, /needs an initialised project/);
    assert.doesNotMatch(u, /home directory/);
  } finally { [process.env.USERPROFILE, process.env.HOME] = old; cleanup(home); }
});

test('prompt --out naming a folder does not suggest --force', () => {
  const dir = repo();
  try {
    fs.mkdirSync(`${dir}/out`);
    const r = cli(dir, ['prompt', '--interactive', '--out', 'out']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /out is a folder: give a file name, for example .*\/out\/prompt\.md/);
    assert.doesNotMatch(r.stderr, /--force/);
  } finally { cleanup(dir); }
});

test('an empty prompt_file and a UTF-16 one without a byte-order mark say what is wrong with the file', () => {
  const dir = repo();
  try {
    const spec = (n) => { fs.writeFileSync(`${dir}/s.json`, JSON.stringify({ worktree: '.', prompt_file: n })); return parseSpec(`${dir}/s.json`, dir, { found: { found: false } }).error; };
    fs.writeFileSync(`${dir}/e.md`, ' \n');
    assert.match(spec('e.md'), /e\.md is empty: put belay's template in it \(belay prompt --headless --out <file> --force\), or remove "prompt_file" to use belay's own/);
    fs.writeFileSync(`${dir}/u.md`, Buffer.from('<!-- belay-mode: interactive -->\nhello', 'utf16le'));
    assert.match(spec('u.md'), /u\.md is UTF-16 text with no byte-order mark, which belay cannot read: save it as UTF-8/);
  } finally { cleanup(dir); }
});

test('usage lists prompt --out with the writing forms, and a UTF-16 belay.config.json is read', () => {
  assert.match(usage(), /doctor --fix, prompt --out and settings <key> <value> write\./);
  const dir = repo();
  try {
    fs.writeFileSync(`${dir}/belay.config.json`, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"data_dir":".belay","memory":{"on_embedder_failure":"keyword"}}', 'utf16le')]));
    const found = C.discover(dir);
    assert.strictEqual(found.parse_error, null);
    assert.strictEqual(found.config.memory.on_embedder_failure, 'keyword');
    fs.writeFileSync(`${dir}/belay.config.json`, '﻿{"data_dir":".belay"}');
    assert.strictEqual(C.discover(dir).parse_error, null);
    assert.ok(C.discover(dir).raw.startsWith('﻿'), 'a UTF-8 file is still kept exactly as on disk');
  } finally { cleanup(dir); }
});
