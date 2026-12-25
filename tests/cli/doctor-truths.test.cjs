'use strict';
require('../helpers/tmp.cjs');
// doctor-truths.test.cjs - `belay doctor` does not say "ready to run" for a folder with no git, for a config a run refuses, or without a
// word when git has no name and email; and it does not call a setup broken that works.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'src', 'cli', 'belay.cjs');
const FAKE = path.join(ROOT, 'tests', 'run', 'fakes', 'fake-claude.cjs');
const KEYWORD = { memory: { on_embedder_failure: 'keyword' } }; // no model is needed, so nothing else keeps the project from "ready"

// A project folder and an empty home. The repository is planted as files (HEAD on a branch with a commit): doctor reads only those.
function project(t, { config = KEYWORD, spec = null, git = true } = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-doctor-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const [dir, home] = ['project', 'home'].map((n) => { const d = path.join(top, n); fs.mkdirSync(d); return d; });
  fs.mkdirSync(path.join(dir, '.belay'));
  fs.writeFileSync(path.join(dir, 'belay.config.json'), JSON.stringify(config));
  if (spec) fs.writeFileSync(path.join(dir, 'belay-spec.json'), JSON.stringify(spec));
  if (git) {
    fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(dir, '.git', 'refs', 'heads', 'main'), `${'a'.repeat(40)}\n`);
  }
  return { dir, home };
}

function doctor({ dir, home }, args = []) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|HOME)/i.test(k)));
  const r = spawnSync(process.execPath, [CLI, 'doctor', ...args], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 60000,
    env: { ...base, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1', BELAY_CLAUDE_EXE: FAKE, BELAY_MODEL_CACHE: path.join(home, 'cache') } });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}
const rowOf = (p, check) => JSON.parse(doctor(p, ['--json'])).checks.find((c) => c.check === check);

test('a folder with no git is not ready to run, unless the project turned the plan off', (t) => {
  const none = project(t, { git: false });
  assert.match(doctor(none), /^not ready to run: repository needs action/);
  assert.match(rowOf(none, 'repository').evidence, /git init/);
  assert.match(doctor(project(t, { git: false, spec: { worktree: '.', policy: null } })), /^ready to run/);
});

test('a config that a run refuses is not ready to run, and doctor gives the reason the run gives', (t) => {
  const bad = project(t, { config: { ...KEYWORD, agents: { coder: { effort: 'huge' } } } });
  assert.match(doctor(bad), /^not ready to run: run-config needs action/);
  assert.match(rowOf(bad, 'run-config').evidence, /agents\.coder\.effort must be one of/);
  assert.match(rowOf(project(t, { spec: { worktree: '.', mode: 'interactive', timeout_ms: 60000 } }), 'run-config').evidence, /takes no timeout_ms/);
  assert.match(doctor(project(t)), /^ready to run/);
});

test('a Node.js older than package.json asks for is an error row and said at the top; it does not make the project "not ready"', (t) => {
  const { nodeCheck, topLines } = require('../../src/cli/cmd-doctor.cjs');
  const floor = require('../../package.json').engines.node.replace(/^>=/, '');
  assert.deepStrictEqual([nodeCheck('22.12.0').verdict, nodeCheck(floor).verdict, nodeCheck('99.0.0').verdict], ['error', 'ok', 'ok']);
  assert.ok(nodeCheck('22.12.0').evidence.includes(`needs ${floor} or later`));
  assert.deepStrictEqual(topLines([nodeCheck('22.12.0')], 'in_use', []), ['check first: node-version (see below)']);
  assert.strictEqual(rowOf(project(t), 'node-version').version, process.versions.node);
});

test('no git name and email is said at the top; one set anywhere git reads, or behind an include, is not', (t) => {
  const p = project(t);
  const out = doctor(p);
  assert.match(out, /^ready to run.*\ncheck first: git-identity/);
  assert.match(out, /git config --global user\.email/);
  fs.writeFileSync(path.join(p.home, '.gitconfig'), '[includeIf "gitdir:C:/work/"]\n\tpath = work.inc\n');
  assert.deepStrictEqual([rowOf(p, 'git-identity').verdict, rowOf(p, 'git-identity').state], ['ok', 'unknown']);
  fs.writeFileSync(path.join(p.home, '.gitconfig'), '[user]\n\tname = "A B" ; me\n');
  assert.strictEqual(rowOf(p, 'git-identity').verdict, 'missing', 'a name with no email is not enough');
  fs.writeFileSync(path.join(p.dir, '.git', 'config'), '[core]\n\tbare = false\n[User] email = a@example.com\n');
  assert.strictEqual(rowOf(p, 'git-identity').verdict, 'ok');
});
