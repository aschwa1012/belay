'use strict';
require('../helpers/tmp.cjs');
// review-list-notice-real.test.cjs — what the orchestrator reads, through the real adapter, when it makes its own review of a work whose plan lists reviewers: the answer says the
// review is an additional one beside the list's and how many reviews the work now needs (review_notice, an existing field). A work under a single review plan says nothing of the kind.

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
  const dir = fs.mkdtempSync(`${os.tmpdir()}/belay-review-list-notice-`).split('\\').join('/');
  const data = `${dir}/data`;
  const core = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid });
  await core.shutdownOwner(); await core.close();
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  return a;
}
const hand = (id) => ({ id, spec: 'my review', depends_on: ['work'], acceptance: { verdict: true } });

test('a review made by hand of a work whose plan lists reviewers is answered as an additional review, with the count the work now needs', async (t) => {
  const a = await rig(t);
  const w = (await a.call('task_create', { id: 'work', spec: 'a piece', policy: { review: [{ worker: 'rv1' }, { spawn: { agent_type: 'reviewer' } }] } })).structuredContent;
  assert.strictEqual(w.agents.reviewers, 1, 'the spawning entry has no review');
  const h = (await a.call('task_create', hand('mine'))).structuredContent;
  assert.match(h.review_notice, /task work's plan lists 2 reviewers \(rv1, a spawned reviewer\): this review is an additional one, so the work needs 3 reviews to hold \(2 if you assign it to rv1, whose entry it then fills\)/);
  const again = (await a.call('task_create', hand('mine-2'))).structuredContent;
  assert.match(again.review_notice, /plan lists 2 reviewers .*so the work needs 4 reviews to hold \(3 if/, 'a second hand review: the count grows by one');
});

test('a work under a single review step says nothing of entries', async (t) => {
  const a = await rig(t);
  await a.call('task_create', { id: 'work', spec: 'a piece', policy: { review: { worker: 'rv1' } } });
  const h = (await a.call('task_create', hand('mine'))).structuredContent;
  assert.strictEqual(h.review_notice, undefined);
});

test('a MADE review, through the adapter: one naming a listed worker fills that entry (the work needs the list count), one naming an unlisted worker is an additional one', async (t) => {
  const a = await rig(t);
  await a.call('task_create', { id: 'work', spec: 'a piece', policy: { review: [{ worker: 'rv1' }, { worker: 'rv2' }] } });
  const own = (await a.call('task_create', { ...hand('own'), policy: { review: { worker: 'rv1' } } })).structuredContent;
  assert.match(own.review_notice, /plan lists 2 reviewers \(rv1, rv2\): this review fills rv1's entry, so the work needs 2 reviews to hold$/);
  const other = (await a.call('task_create', { ...hand('other'), policy: { review: { worker: 'rv3' } } })).structuredContent;
  assert.match(other.review_notice, /this review is an additional one, so the work needs 3 reviews to hold \(2 if you assign it to rv2, whose entry it then fills\)$/);
});
