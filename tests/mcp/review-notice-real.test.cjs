'use strict';
require('../helpers/tmp.cjs');
// review-notice-real.test.cjs — the answer the orchestrator receives from task_create, through the real adapter, when it makes a second review of a task
// that already has one: the answer says the task now needs both to hold (review_notice), and a first review says nothing.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/'); // the adapter below never starts a real session: if it launched anything, it would be this stand-in

async function rig(t) {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/belay-review-notice-`).split('\\').join('/');
  const data = `${dir}/data`;
  const core = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid });
  await core.shutdownOwner(); await core.close();
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  return a;
}

test('a second review of a task is answered with the number of reviews that must hold; the first is not', async (t) => {
  const a = await rig(t);
  const w = (await a.call('task_create', { id: 'work', spec: 'a piece' })).structuredContent;
  assert.strictEqual(w.id, 'work');
  const first = (await a.call('task_create', { id: 'rev-a', spec: 'review work', depends_on: ['work'], acceptance: { verdict: true } })).structuredContent;
  assert.strictEqual(first.review_notice, undefined);
  const second = (await a.call('task_create', { id: 'rev-b', spec: 'review work again', depends_on: ['work'], acceptance: { verdict: true } })).structuredContent;
  assert.notStrictEqual(second.existing, true, 'a second review, not the first one again');
  assert.match(second.review_notice, /task work now has 2 reviews that must all hold before it is held or merged \(rev-a and this one\)/);
});
