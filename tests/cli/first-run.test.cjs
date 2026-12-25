'use strict';
require('../helpers/tmp.cjs');
process.env.BELAY_TEST_MODE = '1'; process.env.BELAY_TEST_SKIP_EMBEDDER_WARMUP = '1';
// first-run.test.cjs — a fresh git repository gets from `belay init` to an interactive session with one command and nothing copied:
// a spec naming no prompt uses belay's shipped template, `belay run --interactive` needs no spec, init says what to run next and what to
// commit (and appends to .gitignore only when asked), `belay prompt` prints the template, `belay --version` the version, and `belay doctor`
// says plainly that nothing is wrong before a first run. Every run is the fake Claude Code; no network.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseSpec } = require('../../src/cli/run-spec.cjs');
const { stripMarkers } = require('../../src/cli/run-levers.cjs');
const { shippedTemplate } = require('../../src/cli/run-brief.cjs');
const { VERSION } = require('../../src/cli/belay.cjs');

const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const FAKE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const fwd = (p) => String(p).split(path.sep).join('/');
const cleanup = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } };

function repo(files = {}) {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-firstrun-')));
  fs.mkdirSync(`${dir}/.git`);
  for (const [n, t] of Object.entries(files)) fs.writeFileSync(`${dir}/${n}`, t);
  return dir;
}
function cli(dir, args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: { ...process.env, BELAY_CLAUDE_EXE: FAKE, FAKE_SESSION_ID: 'fake-firstrun', BELAY_MODEL_CACHE: `${dir}/.cache`, ...env }, encoding: 'utf8', windowsHide: true, timeout: 90000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const run = (dir, args, env) => cli(dir, ['run', ...args, '--json', '--data', `${dir}/.belay`], env);
const RUN_SPEC = { run_id: 'firstrun', poll_ms: 300, startup_timeout_ms: 20000, on_embedder_failure: 'continue' };
const promptOf = (receipt) => fs.readFileSync(`${receipt.orchestrator_dir}/prompt.txt`, 'utf8');

test('a spec that names neither prompt_file nor brief_file parses and asks for belay\'s template; both stays an error', () => {
  const dir = repo({ 'p.md': 'x', 'b.md': 'y', 'e.md': ' \n' });
  try {
    const w = (o) => { fs.writeFileSync(`${dir}/spec.json`, JSON.stringify({ worktree: '.', ...o })); return parseSpec(`${dir}/spec.json`, dir, { found: { found: false } }); };
    const p = w({});
    assert.strictEqual(p.error, undefined);
    assert.strictEqual(p.shippedOnly, true);
    assert.strictEqual(p.promptText, null); assert.strictEqual(p.briefText, null);
    assert.match(w({ prompt_file: 'p.md', brief_file: 'b.md' }).error, /both/);
    assert.match(w({ brief_file: 'e.md' }).error, /is empty/);
    assert.strictEqual(w({ brief_file: 'b.md' }).shippedOnly, false);
  } finally { cleanup(dir); }
});

test('belay run --interactive with no spec file runs on the shipped interactive template with no brief appended', () => {
  const dir = repo();
  try {
    assert.strictEqual(cli(dir, ['init', '--no-fetch']).status, 0);
    const r = cli(dir, ['run', '--interactive', '--json', '--data', `${dir}/.belay`]);
    assert.strictEqual(r.status, 0, r.stderr.slice(-600));
    const rc = JSON.parse(r.stdout);
    assert.strictEqual(rc.mode, 'interactive');
    assert.strictEqual(rc.spec_path, null, 'no spec file was read, and the receipt does not name one');
    assert.match(cli(dir, ['run', '--interactive', '--data', `${dir}/.belay2`]).stderr, new RegExp(`belay: no spec: belay's defaults for ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    const prompt = promptOf(rc);
    const tpl = stripMarkers(shippedTemplate('interactive').text);
    assert.ok(prompt.startsWith(tpl.slice(0, 200)));
    assert.ok(!prompt.includes('## Your brief'), 'no brief was appended');
    assert.ok(!prompt.includes('belay-prompt') && !prompt.includes('belay-mode'));
    cleanup(rc.orchestrator_dir);
  } finally { cleanup(dir); }
});

test('belay run --interactive uses belay-spec.json in the directory when there is one, and it needs no prompt key', () => {
  const dir = repo({ 'belay.config.json': '{}', 'belay-spec.json': JSON.stringify({ worktree: '.', ...RUN_SPEC, orchestrator_dir: 'orch' }) });
  try {
    const r = run(dir, ['--interactive']);
    assert.strictEqual(r.status, 0, r.stderr.slice(-600));
    const rc = JSON.parse(r.stdout);
    assert.strictEqual(rc.spec_path, `${dir}/belay-spec.json`);
    assert.ok(fs.existsSync(`${dir}/orch/prompt.txt`));
  } finally { cleanup(dir); }
});

test('a headless spec with no brief is refused saying to add brief_file; no spec and no --interactive says what to do; nothing is created', () => {
  const dir = repo({ 'spec.json': JSON.stringify({ worktree: '.', ...RUN_SPEC }) });
  try {
    const h = run(dir, ['spec.json']);
    assert.strictEqual(h.status, 2);
    assert.ok(h.stderr.includes('add \\"brief_file\\" (the task, in a file)'), h.stderr);
    const bare = cli(dir, ['run']);
    assert.strictEqual(bare.status, 2);
    assert.ok(bare.stderr.startsWith("belay run: a spec file is needed: belay run <spec.json>. To start an interactive session in an initialised project with no spec, run: belay run --interactive (belay init --spec writes a starter spec)\n"), bare.stderr);
    assert.ok(!fs.existsSync(`${dir}/.belay`), 'a usage error created the data dir');
    // the same spec with --interactive goes through
    const i = run(dir, ['spec.json', '--interactive']);
    assert.strictEqual(i.status, 0, i.stderr.slice(-600));
  } finally { cleanup(dir); }
});

test('a spec path that does not exist says how to make a spec or to run --interactive with none', () => {
  const dir = repo();
  try {
    const r = cli(dir, ['run', 'belay-spec.json']);
    assert.strictEqual(r.status, 2);
    assert.match(r.stderr, /could not read spec file .*belay-spec\.json: ENOENT/);
    assert.match(r.stderr, /to make one run `belay init --spec`, or start an interactive session without one: `belay run --interactive`/);
  } finally { cleanup(dir); }
});

test('init prints the next command and what to commit, writes no spec and no .gitignore unless asked, and says what to add', () => {
  const dir = repo({ '.gitignore': 'node_modules/\n' });
  try {
    const r = cli(dir, ['init', '--no-fetch']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /next: belay embedder fetch {3}\(the embedding model is not downloaded yet, about \d+ MB, one time; a run does not start without it\)\nthen: belay run --interactive\n/);
    assert.match(r.stdout, /ship with belay and refresh on upgrade/);
    assert.match(r.stdout, /commit belay\.config\.json .*do not commit \.belay\//);
    assert.match(r.stdout, /\.belay\/ is already ignored by .*\.belay\/\.gitignore/);
    assert.ok(!fs.existsSync(`${dir}/belay-spec.json`));
    assert.strictEqual(fs.readFileSync(`${dir}/.gitignore`, 'utf8'), 'node_modules/\n');
    fs.unlinkSync(`${dir}/.belay/.gitignore`); // as in a folder an older belay made
    assert.match(cli(dir, ['init', '--no-fetch']).stdout, /\.belay\/ is not in .*\.gitignore: add that line, or run belay init --gitignore/);
    const j = JSON.parse(cli(dir, ['init', '--no-fetch', '--json']).stdout);
    assert.deepStrictEqual(j.next_commands, ['belay embedder fetch', 'belay run --interactive']); assert.strictEqual(j.next_command, 'belay embedder fetch');
    assert.strictEqual(j.gitignore.action, 'suggested'); assert.strictEqual(j.spec.action, 'not_asked');
  } finally { cleanup(dir); }
});

test('init --gitignore appends the line once, keeps the user\'s lines; --spec writes a starter spec and never overwrites one', () => {
  const dir = repo({ '.gitignore': 'node_modules/' });
  try {
    const r = cli(dir, ['init', '--no-fetch', '--gitignore', '--spec']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.readFileSync(`${dir}/.gitignore`, 'utf8'), 'node_modules/\n.belay/\n');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(`${dir}/belay-spec.json`, 'utf8')), { worktree: '.', mode: 'interactive' });
    assert.match(r.stdout, /added \.belay\/ to .*\.gitignore/);
    assert.match(r.stdout, /commit belay\.config\.json, \.gitignore /);
    fs.writeFileSync(`${dir}/belay-spec.json`, '{"worktree":"mine"}');
    const again = cli(dir, ['init', '--no-fetch', '--gitignore', '--spec']);
    assert.match(again.stdout, /\.belay\/ is already ignored/);
    assert.match(again.stdout, /kept .*belay-spec\.json/);
    assert.strictEqual(fs.readFileSync(`${dir}/belay-spec.json`, 'utf8'), '{"worktree":"mine"}');
    assert.strictEqual(fs.readFileSync(`${dir}/.gitignore`, 'utf8'), 'node_modules/\n.belay/\n');
  } finally { cleanup(dir); }
});

test('init outside a git repository does not touch .gitignore even with --gitignore', () => {
  const dir = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-firstrun-nogit-')));
  try {
    const r = cli(dir, ['init', '--no-fetch', '--gitignore']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /not a git repository/);
    assert.ok(!fs.existsSync(`${dir}/.gitignore`));
  } finally { cleanup(dir); }
});

test('belay prompt prints the shipped template for the mode, as a read command that writes nothing', () => {
  const dir = repo();
  try {
    const before = fs.readdirSync(dir).sort();
    const i = cli(dir, ['prompt', '--interactive']);
    assert.strictEqual(i.status, 0);
    assert.strictEqual(i.stdout, shippedTemplate('interactive').text);
    assert.match(i.stdout, /<!-- belay-mode: interactive -->/);
    assert.strictEqual(cli(dir, ['prompt', '--headless']).stdout, shippedTemplate('headless').text);
    assert.strictEqual(cli(dir, ['prompt']).stdout, shippedTemplate('headless').text);
    assert.strictEqual(cli(dir, ['prompt', '--bogus']).status, 2);
    assert.strictEqual(cli(dir, ['prompt', '--interactive', '--headless']).status, 2);
    assert.strictEqual(JSON.parse(cli(dir, ['prompt', '--interactive', '--json']).stdout).mode, 'interactive');
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), before);
  } finally { cleanup(dir); }
});

test('belay --version and belay version print the version', () => {
  const dir = repo();
  try {
    for (const a of [['--version'], ['version']]) {
      const r = cli(dir, a);
      assert.strictEqual(r.status, 0);
      assert.strictEqual(r.stdout, `belay ${VERSION}\n`);
    }
    assert.match(VERSION, /^\d+\.\d+\.\d+/);
  } finally { cleanup(dir); }
});

test('doctor: not set up here yet before init, ready after it, and an expected absence says "not yet"; the verdicts and exit code are unchanged', () => {
  const dir = repo();
  try {
    const before = cli(dir, ['doctor']);
    assert.strictEqual(before.status, 0);
    assert.match(before.stdout, /^not set up here yet: run `belay init`\n/);
    assert.match(before.stdout, /data-dir {8}.*does not exist; belay init creates it/);
    assert.match(before.stdout, /not yet config-present/);
    assert.match(before.stdout, /not yet store-db/);
    assert.doesNotMatch(before.stdout, /^ {2}missing +(config-present|config-parses|data-dir|store-db|memory-index)/m);
    assert.match(before.stdout, /^ {2}missing +embedder/m, 'a row that needs action keeps its word (the empty model cache here)');
    const jb = JSON.parse(cli(dir, ['doctor', '--json']).stdout);
    assert.strictEqual(jb.state, 'not_set_up');
    assert.strictEqual(jb.checks.find((c) => c.check === 'config-present').verdict, 'missing');
    assert.strictEqual(jb.checks.find((c) => c.check === 'config-present').expected, true);
    assert.ok(!fs.existsSync(`${dir}/.belay`), 'doctor created a file');

    cli(dir, ['init', '--no-fetch']);
    const after = cli(dir, ['doctor']);
    assert.match(after.stdout, /^not ready to run: embedder needs action \(see below\)\n/, 'the empty model cache blocks a run, so doctor does not say ready');
    assert.match(after.stdout, /not yet store-db/);
    assert.match(after.stdout, / {2}ok {6}config-present/);
    const ja = JSON.parse(cli(dir, ['doctor', '--json']).stdout);
    assert.strictEqual(ja.state, 'needs_action'); assert.deepStrictEqual(ja.blocking, ['embedder']);

    fs.writeFileSync(`${dir}/.belay/memory.db`, '');
    assert.doesNotMatch(cli(dir, ['doctor']).stdout, /^(ready|not set up)/);
    assert.strictEqual(JSON.parse(cli(dir, ['doctor', '--json']).stdout).state, 'needs_action'); // still the embedder; a store alone is not what blocks it
    fs.rmSync(`${dir}/.belay`, { recursive: true });
    assert.match(cli(dir, ['doctor']).stdout, /missing +data-dir .*belay init creates it/);
  } finally { cleanup(dir); }
});

const { markExpected } = require('../../src/cli/cmd-doctor.cjs');
test('doctor state: ready only when nothing that blocks a run needs action, and the line states only facts', () => {
  const dir = repo({ 'belay.config.json': '{}' });
  try {
    const ok = (check) => ({ check, verdict: 'ok' });
    const all = ['config-parses', 'claude-binary', 'mcp-adapter', 'embedder'].map(ok);
    const found = { found: true };
    assert.deepStrictEqual(markExpected(all.map((c) => ({ ...c })), found, `${dir}/.belay`), { state: 'ready', blocking: [] });
    assert.deepStrictEqual(markExpected([...all.slice(0, 3), { check: 'embedder', verdict: 'missing' }], found, `${dir}/.belay`), { state: 'needs_action', blocking: ['embedder'] });
    assert.deepStrictEqual(markExpected([{ check: 'claude-binary', verdict: 'missing' }, { check: 'codex-binary', verdict: 'missing' }], found, `${dir}/.belay`).blocking, ['claude-binary']);
    fs.mkdirSync(`${dir}/.belay`); fs.writeFileSync(`${dir}/.belay/memory.db`, '');
    assert.strictEqual(markExpected(all.map((c) => ({ ...c })), found, `${dir}/.belay`).state, 'in_use');
    const text = fs.readFileSync(require.resolve('../../src/cli/cmd-doctor.cjs'), 'utf8');
    assert.ok(text.includes('ready to run: there is no store here yet; the first run creates it'));
    assert.ok(!/nothing has run here/.test(text));
  } finally { cleanup(dir); }
});

test('belay run --interactive with no spec refuses the home directory and an uninitialised folder, and creates nothing', () => {
  const home = repo();
  const bare = repo();
  try {
    const env = { USERPROFILE: home, HOME: home, HOMEPATH: home };
    const r = cli(home, ['run', '--interactive'], env);
    assert.strictEqual(r.status, 2, r.stderr);
    assert.ok(r.stderr.includes('needs an initialised project') && r.stderr.includes('the home directory is never a project') && r.stderr.includes('cd into the project and run `belay init` first'), r.stderr);
    assert.deepStrictEqual(fs.readdirSync(home).sort(), ['.git']);
    const b = cli(bare, ['run', '--interactive']);
    assert.strictEqual(b.status, 2, b.stderr);
    assert.ok(b.stderr.includes('belay run: belay run --interactive needs an initialised project') && !b.stderr.includes('home directory'), b.stderr);
    assert.deepStrictEqual(fs.readdirSync(bare).sort(), ['.git']);
    // a run WITH a spec file keeps today's behaviour in a folder that was never initialised
    fs.writeFileSync(`${bare}/s.json`, JSON.stringify({ worktree: '.', ...RUN_SPEC, orchestrator_dir: 'orch' }));
    const s = run(bare, ['s.json', '--interactive']);
    assert.strictEqual(s.status, 0, s.stderr.slice(-400));
  } finally { cleanup(home); cleanup(bare); }
});

test('from a subdirectory init and run agree: the spec and the default worktree are the project root\'s', () => {
  const dir = repo();
  try {
    fs.mkdirSync(`${dir}/sub`);
    const sub = `${dir}/sub`;
    assert.strictEqual(cli(sub, ['init', '--no-fetch', '--spec']).status, 0);
    assert.ok(fs.existsSync(`${dir}/belay-spec.json`) && !fs.existsSync(`${sub}/belay-spec.json`));
    const withSpec = cli(sub, ['run', '--interactive', '--data', `${dir}/.belay`]);
    assert.match(withSpec.stderr, new RegExp(`belay: spec ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/belay-spec\\.json`));
    fs.rmSync(`${dir}/belay-spec.json`);
    const j = JSON.parse(run(sub, ['--interactive']).stdout);
    assert.strictEqual(j.spec_path, null);
    const t = cli(sub, ['run', '--interactive', '--data', `${dir}/.belay`]).stderr;
    assert.ok(t.includes(`belay: no spec: belay's defaults for ${dir}`), t);
    assert.ok(!t.includes(`${dir}/sub`) || !/defaults for .*sub/.test(t));
  } finally { cleanup(dir); }
});

test('init keeps its receipt when .gitignore or the spec cannot be written: exit 1, valid JSON, the line to add by hand', () => {
  const dir = repo();
  try {
    fs.mkdirSync(`${dir}/.gitignore`);
    const r = cli(dir, ['init', '--no-fetch', '--gitignore', '--json']);
    assert.strictEqual(r.status, 1);
    const j = JSON.parse(r.stderr);
    assert.strictEqual(j.gitignore.action, 'failed'); assert.ok(j.gitignore.error); assert.strictEqual(j.gitignore.line, '.belay/');
    assert.strictEqual(j.created, true); assert.ok(fs.existsSync(`${dir}/belay.config.json`));
    const t = cli(dir, ['init', '--no-fetch', '--gitignore']);
    assert.strictEqual(t.status, 1);
    assert.ok(/\.gitignore was not changed: .*; add this line to it by hand: \.belay\//.test(t.stderr), t.stderr);
    assert.match(t.stderr, /next: /);
  } finally { cleanup(dir); }
});

test('init appends to a CRLF .gitignore with a CRLF line, and a later "!.belay/" means it is not ignored', () => {
  const dir = repo({ '.gitignore': 'node_modules/\r\ndist/\r\n' });
  const dir2 = repo({ '.gitignore': '.belay/\n!.belay/\n' });
  try {
    cli(dir, ['init', '--no-fetch', '--gitignore']);
    assert.strictEqual(fs.readFileSync(`${dir}/.gitignore`, 'utf8'), 'node_modules/\r\ndist/\r\n.belay/\r\n');
    fs.mkdirSync(`${dir2}/.belay`); // a folder that was there: belay writes no ignore file into it
    const r = JSON.parse(cli(dir2, ['init', '--no-fetch', '--json']).stdout);
    assert.strictEqual(r.gitignore.action, 'suggested');
  } finally { cleanup(dir); cleanup(dir2); }
});

test('belay prompt --out writes UTF-8 itself, refuses to overwrite without --force, and a UTF-16 or UTF-8 BOM file is read correctly', () => {
  const dir = repo();
  try {
    const r = cli(dir, ['prompt', '--interactive', '--out', 'prompt.md']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /^wrote .*prompt\.md \(\d+ bytes, UTF-8\): belay's interactive template; name it as "prompt_file" in a spec to run on your copy\n$/);
    assert.strictEqual(fs.readFileSync(`${dir}/prompt.md`, 'utf8'), shippedTemplate('interactive').text);
    const again = cli(dir, ['prompt', '--interactive', '--out', 'prompt.md']);
    assert.strictEqual(again.status, 1);
    assert.match(again.stderr, /already exists and was not touched; choose another name, or add --force to replace it/);
    fs.writeFileSync(`${dir}/prompt.md`, 'mine');
    assert.strictEqual(cli(dir, ['prompt', '--interactive', '--out', 'prompt.md', '--force']).status, 0);
    assert.strictEqual(fs.readFileSync(`${dir}/prompt.md`, 'utf8'), shippedTemplate('interactive').text);
    assert.strictEqual(cli(dir, ['prompt', '--force']).status, 2);
    assert.strictEqual(cli(dir, ['prompt', '--out']).status, 2);
    const guard = require('../../src/cli/worker-guard.cjs').workerRefusal;
    const env = { BELAY_WORKER_ID: 'w' };
    assert.ok(guard({ name: 'prompt', mode: 'R', argv: ['--out', 'x'], env }));
    assert.strictEqual(guard({ name: 'prompt', mode: 'R', argv: ['--interactive'], env }), null);
    // a UTF-16LE file with a BOM (what PowerShell 5.1's > writes) and a UTF-8 BOM file are both read as the text they hold
    const text = shippedTemplate('interactive').text;
    for (const [name, buf] of [['u16.md', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])], ['u8.md', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')])], ['u16be.md', (() => { const b = Buffer.from(text, 'utf16le'); b.swap16(); return Buffer.concat([Buffer.from([0xfe, 0xff]), b]); })()]]) {
      fs.writeFileSync(`${dir}/${name}`, buf);
      fs.writeFileSync(`${dir}/spec-${name}.json`, JSON.stringify({ worktree: '.', prompt_file: name }));
      const p = parseSpec(`${dir}/spec-${name}.json`, dir, { found: { found: false } });
      assert.strictEqual(p.error, undefined, name);
      assert.strictEqual(p.promptText, text, name);
    }
    const bom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify({ worktree: '.' }), 'utf16le')]);
    fs.writeFileSync(`${dir}/bom.json`, bom);
    assert.strictEqual(parseSpec(`${dir}/bom.json`, dir, { found: { found: false } }).error, undefined);
  } finally { cleanup(dir); }
});

test('an empty prompt_file or brief_file key with nothing else is an error, and the old pointers into the install folder are gone', () => {
  const dir = repo();
  try {
    for (const k of ['prompt_file', 'brief_file']) {
      fs.writeFileSync(`${dir}/e.json`, JSON.stringify({ worktree: '.', [k]: '' }));
      const e = parseSpec(`${dir}/e.json`, dir, { found: { found: false } }).error;
      assert.strictEqual(e, `"${k}" is empty: give a path, or remove the key to use belay's own template`);
    }
    const RI = require('../../src/cli/run-interactive.cjs');
    const m = RI.refusal('interactive', { timeout_ms: 0, mcp_tool_timeout_ms: 1, promptText: 'no marker', promptFile: 'p.md' });
    assert.ok(m.includes('belay prompt --interactive --out prompt.md') && !m.includes('src/run/prompts'), m);
    const { checkPrompt } = require('../../src/cli/run-prompt-check.cjs');
    const w = checkPrompt({ promptText: 'old', promptFile: 'p.md', mode: 'interactive', levers: null, timeoutMs: 0 });
    assert.ok(w.length && w.every((x) => !x.message.includes('src/run/prompts') && x.message.includes('belay prompt --interactive --out')), JSON.stringify(w));
  } finally { cleanup(dir); }
});
