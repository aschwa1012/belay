'use strict';
// check-unlink.test.cjs — a check that does a clean install, a yarn or pnpm install or a delete of node_modules loses the tree's link
// first, and what the link points to keeps its files. No package manager runs: a copy of node named npm stands in for one.

const { before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, linkModules, write, commit, guarded } = require('./worktree-helpers.cjs');
linkModules();
const test = guarded(require('node:test').test);

const { unlinkFor } = core('check-unlink.cjs');
const { openCore } = core('index.cjs');
const isLink = (p) => { const st = fs.lstatSync(p, { throwIfNoEntry: false }); return !!st && st.isSymbolicLink(); };

let dir;
before(() => { dir = sandbox(); });
after(() => cleanup(dir));

test('the recorded link goes for a plain reinstall or delete, by itself or through npm scripts, and stays for anything else', () => {
  const tree = path.join(dir, 'tree'), main = path.join(dir, 'main/node_modules'), link = path.join(tree, 'node_modules');
  write(main, 'dep/index.js', '1');
  write(tree, 'package.json', JSON.stringify({ workspaces: ['packages/*'], scripts: { setup: 'npm run deps', deps: 'npm ci', pretest: 'npm run setup', test: 'node t.js', ci: 'yarn lint', y: 'A=1 yarn', start: 'pnpm install', lint: 'eslint . && rm -rf node_modules/.cache', site: 'cd site && npm ci', loop: 'npm run loop' } }));
  write(tree, 'site/package.json', '{}');
  const goes = ['npm ci', 'npm clean-install', 'npm ic', 'npm install-clean', 'npm isntall-clean', 'npm install-ci-test', 'npm cit', 'npm clean-install-test', 'npm sit', 'npm run setup', 'npm test', 'npm ci && node t.js', 'rm -rf "node_modules"/', 'yarn', 'yarn add x', 'npx pnpm install', 'pnpm setup', 'pnpm dedupe --check', 'cmd /c "npm ci"'];
  const stays = ['npm install', 'npm run lint', 'npm run site', 'npm --prefix site ci', 'npm run loop', 'npm ci --dry-run', 'yarn ci', 'yarn dedupe --check', 'yarn --version', 'yarn y build', 'pnpm -F e2e start', 'pnpm install --lockfile-only',
    'cd dist && npm ci', 'cd $(mktemp -d) && npm ci', 'echo "run; npm ci"', 'test -d node_modules || npm ci', 'rimraf dist node_modules'];
  const links = [{ path: link, target: main }, { path: link, target: main }]; // twice, as two tasks that share a tree record it
  for (const [list, want] of [[goes, false], [stays, true]]) {
    for (const line of list) {
      if (!isLink(link)) fs.symlinkSync(main, link, 'junction');
      unlinkFor(['bash', '-c', line], tree, links);
      assert.strictEqual(isLink(link), want, line);
    }
  }
  unlinkFor(['npm', 'ci'], tree, []);
  unlinkFor(['npm', 'ci'], tree, [{ path: link, target: tree }]);
  assert.ok(isLink(link), 'a link belay did not record, or one that points elsewhere now, stays');
  assert.ok(fs.existsSync(path.join(main, 'dep/index.js')), 'the folder behind the link is whole');
});

test('task checks and merge checks remove the link first, and a later check without packages says why', async () => {
  const npm = path.join(dir, process.platform === 'win32' ? 'npm.exe' : 'npm');
  fs.copyFileSync(process.execPath, npm); fs.chmodSync(npm, 0o755);
  const orch = await openCore({ dataDir: `${dir}/data`, caller: callerFor('orchestrator'), embed: false });
  const op = await openCore({ dataDir: `${dir}/data`, caller: { role: 'operator', run_id: 'cli', pid: process.pid }, embed: false });
  try {
    await orch.run.attach({ adapter_pid: process.pid });
    const repo = makeRepo(dir), dep = path.join(repo, 'node_modules/dep/index.js');
    // `npm ci` here: empties node_modules, through a link if there is one, and installs nothing.
    write(repo, 'ci', "const f = require('fs'); if (f.existsSync('node_modules')) for (const n of f.readdirSync('node_modules')) f.rmSync('node_modules/' + n, { recursive: true });");
    commit(repo, 'ci');
    const evaluated = async (name, commands) => {
      const t = await orch.task.create({ spec: name, acceptance: { commands } }), w = (await op.task.worktreeCreate({ task_id: t.id, repo })).worktree;
      assert.ok(isLink(`${w.path}/node_modules`));
      write(w.path, name, name); commit(w.path, name);
      const row = await orch.task.evaluate({ task_id: t.id });
      assert.deepStrictEqual([isLink(`${w.path}/node_modules`), fs.existsSync(dep)], [false, true], JSON.stringify(row.results));
      return row;
    };
    const ci = { argv: [npm, 'ci'] };
    const [a, b] = [await evaluated('a.txt', [ci]), await evaluated('b.txt', [ci])];
    const bad = await evaluated('c.txt', [ci, { argv: [process.execPath, '-e', "require('fs').statSync('node_modules/dep')"] }]);
    assert.match(bad.results.checks[1].detail.stderr_tail, /no node_modules/);

    const first = await orch.integration.merge({ task_ids: [a.id] }), link = path.join(first.worktree, 'node_modules');
    assert.deepStrictEqual([first.passed, isLink(link), fs.existsSync(dep)], [true, false, true], JSON.stringify(first));
    fs.symlinkSync(path.join(repo, 'node_modules'), link, 'junction'); // the second merge finds the tree the first one made
    const second = await orch.integration.merge({ task_ids: [b.id] });
    assert.deepStrictEqual([second.passed, isLink(link), fs.existsSync(dep)], [true, false, true], JSON.stringify(second));
  } finally { await op.close(); await orch.shutdownOwner(); await orch.close(); }
});
