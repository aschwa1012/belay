'use strict';
// tree-modules.test.cjs — a tree gets its own node_modules: files copied, links that lead into the repository made to lead into the
// tree, caches left out. When the copy fails, what it had made goes and the tree gets a link to the user's folder, with the reason.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup } = require('./helpers.cjs');
const { makeRepo, git, write } = require('./worktree-helpers.cjs');

const { fillTree } = core('tree-modules.cjs');
const COPY = core('tree-modules-copy.cjs');
const IN = core('git-inflight.cjs');
const linkDir = (target, at) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir'); };
const leadsTo = (p) => path.relative(fs.realpathSync.native(path.dirname(path.dirname(tree))), fs.realpathSync.native(p)).split(path.sep).join('/');

let dir, repo, nm, tree;
before(() => {
  dir = sandbox();
  repo = makeRepo(dir); nm = path.join(repo, 'node_modules');
  write(repo, 'packages/lib/index.js', '1'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'lib');
  write(nm, '.pnpm/dep@1/node_modules/dep/index.js', 'dep'); linkDir(path.join(nm, '.pnpm/dep@1/node_modules/dep'), path.join(nm, 'pdep')); // pnpm's shape
  linkDir(path.join(repo, 'packages/lib'), path.join(nm, '@ws/lib')); // a workspace package
  write(dir, 'outside/o.js', 'o'); linkDir(path.join(dir, 'outside'), path.join(nm, 'outside')); // npm link
  linkDir(repo, path.join(nm, 'self')); // link:.
  write(nm, '.cache/x', 'x');
  write(nm, '.modules.yaml', JSON.stringify({ virtualStoreDir: path.join(fs.realpathSync.native(nm), '.pnpm') }));
});
after(() => cleanup(dir));

const newTree = (name) => { tree = path.join(dir, 'trees', name); git(repo, 'worktree', 'add', '-q', '--detach', tree); return { path: tree, junctions: [], junctions_skipped: [] }; };

test('the copy is the tree\'s own: its links lead into the tree, and a change in it does not reach the user\'s folder', async () => {
  const rec = await fillTree(repo, newTree('own').path, ['node_modules'], { junctions: [] });
  const own = path.join(tree, 'node_modules');
  assert.deepStrictEqual([rec.junctions, rec.copied.length, rec.copied[0].left_out], [[], 1, ['.cache']]);
  assert.deepStrictEqual(['pdep', '@ws/lib', 'self', 'outside'].map((n) => leadsTo(path.join(own, n))), ['trees/own/node_modules/.pnpm/dep@1/node_modules/dep', 'trees/own/packages/lib', 'trees/own', 'outside']);
  assert.ok(JSON.parse(fs.readFileSync(path.join(own, '.modules.yaml'), 'utf8')).virtualStoreDir.includes(`${path.sep}own${path.sep}`));
  fs.appendFileSync(path.join(own, 'dep/index.js'), 'edited in place');
  assert.strictEqual(fs.readFileSync(path.join(nm, 'dep/index.js'), 'utf8'), 'module.exports = 1;\n');
});

test('a workspace package whose build output git ignores is named once to the orchestrator, and to a worker until it is built', async () => {
  const amendedView = require('../../src/mcp/views.cjs').VIEWED.task_create, { treeLine } = require('../../src/run/tree-line.cjs');
  const pkgs = { built: { exports: { '.': { types: './src/i.ts', default: './dist/i.js' } } }, plain: { main: './i.js' }, gone: { main: 'lost.js' } };
  for (const [n, p] of Object.entries(pkgs)) { write(repo, `packages/${n}/package.json`, JSON.stringify({ name: `@ws/${n}`, ...p })); linkDir(path.join(repo, 'packages', n), path.join(nm, '@ws', n)); }
  write(repo, 'packages/plain/i.js', '1'); write(repo, 'packages/built/.gitignore', 'dist/\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'packages');
  write(repo, 'packages/built/dist/i.js', 'the user\'s build');
  const at = newTree('ws'), { copied } = await fillTree(repo, at.path, ['node_modules'], at);
  assert.deepStrictEqual(copied[0].unbuilt, [{ name: '@ws/built', dir: 'packages/built', entry: './dist/i.js' }]);
  const row = { id: 't', state: 'open', spec: 's', worktree: at };
  const batch = amendedView({ tasks: [row, { ...row, id: 'u' }] });
  assert.match(batch.build_first, /: @ws\/built\. /);
  assert.deepStrictEqual([amendedView(row).build_first, batch.tasks.some((r) => r.build_first)], [batch.build_first, false]);
  assert.match(treeLine(row, 'codex'), /not built .*@ws\/built/);
  write(at.path, 'packages/built/dist/i.js', 'built');
  assert.strictEqual(treeLine(row, 'codex'), '');
});

test('a copy that fails half-way, or has no time, leaves a link to the user\'s folder with the reason, and the folder whole', async (t) => {
  const file = COPY.file, half = path.join(dir, 'half.cjs');
  t.after(() => { COPY.file = file; });
  // Makes a file and a link to the user's package, then fails, as a full drive would.
  fs.writeFileSync(half, `const { parentPort: p, workerData: w } = require('node:worker_threads'), fs = require('fs'), d = w.tree + '/node_modules/';
    fs.writeFileSync(d + 'a', 'a'); fs.symlinkSync(w.top + '/node_modules/dep', d + 'dep', 'junction'); p.postMessage({ error: 'the drive is full' });`);
  COPY.file = half;
  const rec = await fillTree(repo, newTree('half').path, ['node_modules'], { junctions: [] });
  assert.deepStrictEqual([rec.copied, rec.junctions.length, rec.junctions[0].reason], [undefined, 1, 'the drive is full']);
  assert.ok(fs.lstatSync(path.join(tree, 'node_modules')).isSymbolicLink() && fs.existsSync(path.join(nm, 'dep/index.js')) && !fs.existsSync(path.join(nm, 'a')));
  COPY.file = file;
  const filling = fillTree(repo, newTree('late').path, ['node_modules'], { junctions: [] }, { roomMs: 1 });
  const seen = IN.snapshot();
  assert.match(IN.nameOf(seen), /copy of node_modules/, 'a run that ends on its own waits for it');
  await IN.settled(seen);
  assert.ok(fs.lstatSync(path.join(tree, 'node_modules')).isSymbolicLink(), 'and what it waits for ends with the link made');
  assert.match((await filling).junctions[0].reason, /not done in/);
});
