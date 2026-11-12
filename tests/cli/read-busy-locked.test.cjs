'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// read-busy-locked.test.cjs — a CLI read command (belay tasks, a store read by copy with no owner) whose copy meets a database that another
// program holds: it answers with the coded E_BUSY message and a remedy, exit 1, no stack trace — as it does for a store that changed during the
// copy — and reads normally when the file is busy only for the first tries. The refusal comes from tests/helpers/busy-open-preload.cjs,
// loaded into the spawned CLI: deterministic, no load.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openCore } = require('../../src/core/index.cjs');

const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const PRELOAD = `${ROOT}/tests/helpers/busy-open-preload.cjs`;
let dir, data;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-read-locked-')).split('\\').join('/');
  data = `${dir}/.belay`;
  const core = await openCore({ dataDir: data, caller: { role: 'orchestrator', run_id: 'r1', pid: process.pid }, embed: false });
  await core.run.attach({ adapter_pid: process.pid });
  await core.task.create({ id: 't-one', spec: 'a task to list', acceptance: { files_within_owned: true } });
  await core.shutdownOwner(); await core.close(); // no owner is left: the read goes by copy
});
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function tasks(busy) {
  const env = { ...process.env, BELAY_TEST_MODE: '1', ...busy };
  return spawnSync(process.execPath, ['--require', PRELOAD, CLI, 'tasks', '--data', data], { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
}

test('the database busy for every try: the coded message with its remedy, exit 1, no stack trace', () => {
  const r = tasks({ BELAY_TEST_BUSY_DIR: data, BELAY_TEST_BUSY_SUFFIX: 'memory.db' });
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /^belay tasks: (E_BUSY: )?the store's database is held by another program \(EBUSY\): .*memory\.db could not be copied.*try again in a moment/m, r.stderr);
  assert.match(r.stderr.replace(/^belay tasks: (E_BUSY: )?/, '').slice(0, 100), /^the store's database is held by another program \(EBUSY\)/, 'the cause leads the message, whatever the path length');
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
  assert.doesNotMatch(r.stderr, /^belay tasks: EBUSY/m, 'not the raw fs error');
});

test('the database denied (EPERM): the permission wording, exit 1, no stack trace', () => {
  const r = tasks({ BELAY_TEST_BUSY_DIR: data, BELAY_TEST_BUSY_SUFFIX: 'memory.db', BELAY_TEST_BUSY_CODE: 'EPERM' });
  assert.strictEqual(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr.replace(/^belay tasks: (E_BUSY: )?/, '').slice(0, 100), /^the store's database cannot be opened \(EPERM\): another program may hold it/, r.stderr);
  assert.match(r.stderr, /no permission to read it/);
  assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
});

test('the database busy for the first two tries only: the command reads and lists the task', () => {
  const r = tasks({ BELAY_TEST_BUSY_DIR: data, BELAY_TEST_BUSY_SUFFIX: 'memory.db', BELAY_TEST_BUSY_N: '2' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /t-one/);
});
