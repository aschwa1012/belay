'use strict';
require('../helpers/tmp.cjs');
// merge-checks-visible-real.test.cjs — what the orchestrator reads when it changes the run's merge checks, through the real adapter (the fake executable stands in for
// Claude Code in the run's environment; no real session starts): a removal without merge_checks_reason is refused and changes nothing; with one it is done and
// recorded, and status shows the checks, the count and the last change; a locked run refuses with the operator named; a task_create that is refused
// writes no task.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { callerFor } = require('../core/helpers.cjs');
const tools = require('../../src/mcp/tools.cjs');

const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/');
const A = { argv: ['node', '--test', 'tests/a.test.cjs'] };
const B = { argv: ['node', '--test', 'tests/b.test.cjs'] };
const label = (c) => c.argv.join(' ');

async function rig(t, attach) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-mc-visible-')).split('\\').join('/');
  const data = `${dir}/data`;
  const core = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await core.run.attach({ adapter_pid: process.pid, ...attach });
  await core.shutdownOwner(); await core.close();
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir));
  await a.initialize();
  return a;
}

test('the tool names the reason field and a locked run, and stays inside the listing budget', () => {
  const props = tools.toolsFor('orchestrator').find((x) => x.name === 'task_create').inputSchema.properties;
  assert.ok(props.merge_checks_reason, 'task_create takes merge_checks_reason');
  assert.match(props.merge_checks.description, /locked/);
  assert.ok(tools.listingBytes('orchestrator', { notes: true, knowledge: true, queries: true, permissions: true }) <= tools.BUDGET.orchestrator);
});

test('removing a spec-set check: refused without a reason (nothing changes), done with one, and status carries the checks, the count and the last reason', async (t) => {
  const a = await rig(t, { merge_checks: [A, B] });
  const no = await a.call('task_create', { merge_checks: [A] });
  assert.strictEqual(no.isError, true);
  assert.match(JSON.stringify(no.structuredContent || no.content), /merge_checks_reason/);
  const s0 = (await a.call('status', {})).structuredContent.merge_checks;
  assert.deepStrictEqual([s0.current, s0.changes], [[label(A), label(B)], 0]);
  const ok = await a.call('task_create', { merge_checks: [A], merge_checks_reason: 'b is retired' });
  assert.strictEqual(ok.isError, false, JSON.stringify(ok.structuredContent));
  assert.deepStrictEqual(ok.structuredContent.merge_checks, [A], 'the answer returns the current list');
  const s1 = (await a.call('status', {})).structuredContent.merge_checks;
  assert.deepStrictEqual([s1.current, s1.changes, s1.last_change.reason, s1.last_change.removed], [[label(A)], 1, 'b is retired', 1]);
  const add = await a.call('task_create', { merge_checks: [A, B] }); // adding needs no reason
  assert.strictEqual(add.isError, false, JSON.stringify(add.structuredContent));
  assert.strictEqual((await a.call('status', {})).structuredContent.merge_checks.changes, 2);
});

test('a refused merge_checks writes no task, whatever else the call carried', async (t) => {
  const a = await rig(t, { merge_checks: [A, B] });
  const r = await a.call('task_create', { spec: 'do it', acceptance: { files_within_owned: true }, files_owned: ['x.txt'], merge_checks: [] });
  assert.strictEqual(r.isError, true);
  const list = (await a.call('task_list', {})).structuredContent;
  assert.strictEqual((list.tasks || []).length, 0, 'no task was written: ' + JSON.stringify(list));
});

test('a locked run refuses the orchestrator\'s change, names the operator, and the checks stay', async (t) => {
  const a = await rig(t, { merge_checks: [A, B], merge_checks_locked: true });
  const r = await a.call('task_create', { merge_checks: [A], merge_checks_reason: 'why not' });
  assert.strictEqual(r.isError, true);
  assert.match(JSON.stringify(r.structuredContent || r.content), /locked[\s\S]*operator|operator[\s\S]*locked/);
  const s = (await a.call('status', {})).structuredContent.merge_checks;
  assert.deepStrictEqual([s.current, s.changes, s.locked], [[label(A), label(B)], 0, true]);
});
