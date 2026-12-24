'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// judged-own-endings.test.cjs — a repository's own core.autocrlf=false wins over the system's true when belay records what it judged,
// as it does for the coder's plain git commit. The system config is this test's own file: belay's hardened calls drop every GIT_*
// variable, so GIT_CONFIG_SYSTEM is put back for the one call that reads the system config, and the engine runs in this process.

const assert = require('node:assert');
const fs = require('node:fs');
const { core, sandbox, cleanup, callerFor } = require('./helpers.cjs');
const { makeRepo, write, commit, guarded } = require('./worktree-helpers.cjs');
const test = guarded(require('node:test').test);

const EV = core('evaluate.cjs');
const { Engine } = core('engine.cjs');
const { Store } = core('store.cjs');
const PASS = { commands: [{ argv: [process.execPath, '-e', 'process.exit(0)'], timeout_ms: 20000 }] };

test('a new CRLF file judged uncommitted and then committed merges, with a system autocrlf=true and the repository\'s own false', async (t) => {
  const dir = sandbox();
  const system = `${dir}/system-gitconfig`;
  fs.writeFileSync(system, '[core]\n\tautocrlf = true\n');
  const real = EV.runCommand;
  let reads = 0;
  EV.runCommand = (argv, cwd, ms, o = {}) => {
    if (!argv.includes('--show-scope')) return real(argv, cwd, ms, o);
    reads++;
    return real(argv, cwd, ms, { ...o, env: { ...o.env, GIT_CONFIG_SYSTEM: system } });
  };
  const store = new Store(`${dir}/memory.db`);
  t.after(() => { EV.runCommand = real; store.close(); cleanup(dir); });
  const repo = makeRepo(dir); // it sets core.autocrlf=false in the repository's config
  const E = new Engine({ dataDir: dir, store, getEmbedder: null, owner: null, establishedBy: 'test' });
  const call = (method, args, caller = callerFor('orchestrator')) => E.handle(method, { caller, ...args });

  await call('run.attach', { adapter_pid: process.pid, project_dir: repo }, callerFor('operator'));
  const made = await call('task.create', { spec: 'add a file', acceptance: PASS });
  const tree = (await call('task.worktreeCreate', { task_id: made.id })).worktree.path;
  write(tree, 'new.txt', 'one\r\ntwo\r\n');
  await call('worker.write', { id: 'w-1', substrate: 'claude-code', pid: process.pid, state: 'idle', session_id: 's-1', last_event_at: Date.now(), worktree: tree });
  const a = await call('task.assign', { task_id: made.id, worker_id: 'w-1' });
  await call('lease.release', { lease_id: a.new_lease.id, reason: 'done' }, callerFor('worker', { worker_id: 'w-1' }));
  const judged = await call('task.evaluate', { task_id: made.id });
  assert.deepStrictEqual([judged.state, judged.results.uncommitted], ['done', true]);
  commit(tree, 'as judged');
  const row = await call('integration.merge', { task_ids: [made.id], into: 'belay/integrate/test-run', repo });
  assert.deepStrictEqual([row.merged.map((m) => m.task_id), row.left_out], [[made.id], null]);
  assert.ok(reads > 0, 'the system config was read through this test\'s file');
});
