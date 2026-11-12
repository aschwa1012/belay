'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env);
// notices-merge-checks.test.cjs — `belay notices` lists each change to a run's merge checks (old, new, who, why), the launch's own statement is not one, and a
// run that never changed them reads exactly as before. The built CLI as a subprocess against a sandbox store planted through the core; the merge line is checked as a pure function.

const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { openCore } = require('../../src/core/index.cjs');
const NM = require('../../src/cli/notices-merges.cjs');
const { ROOT, CLI, sandbox, cleanup } = require('./stop-helpers.cjs');

const RUN = 'run-mc';
const A = { argv: ['node', '--test', 'tests/a.test.cjs'] };
const B = { argv: ['node', '--test', 'tests/b.test.cjs'] };
const notices = (dataDir) => {
  const r = spawnSync(process.execPath, [CLI, 'notices', RUN, '--data', dataDir, '--json'], { cwd: ROOT, windowsHide: true, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
async function plant(dataDir, change) {
  const op = await openCore({ dataDir, caller: { role: 'operator', run_id: RUN, pid: process.pid }, embed: false });
  const orch = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: RUN, pid: process.pid }, embed: false });
  try {
    await op.run.attach({ adapter_pid: process.pid, merge_checks: [A, B] });
    if (change) await change(orch);
  } finally { await orch.close(); await op.shutdownOwner(); await op.close(); }
}

test('notices lists each change with old, new, who and why; the launch statement is not a change', async () => {
  const dir = sandbox(), dataDir = `${dir}/.belay`;
  try {
    await plant(dataDir, async (orch) => { await orch.run.setMergeChecks({ merge_checks: [A], reason: 'b is retired' }); await orch.run.setMergeChecks({ merge_checks: [A, B] }); });
    const j = notices(dataDir);
    const ch = j.events.filter((e) => e.kind === 'merge_checks_changed');
    assert.strictEqual(ch.length, 2, JSON.stringify(j.events.map((e) => e.kind)));
    assert.deepStrictEqual([ch[0].old, ch[0].new, ch[0].removed, ch[0].reason, ch[0].role], [[A.argv.join(' '), B.argv.join(' ')], [A.argv.join(' ')], [B.argv.join(' ')], 'b is retired', 'orchestrator']);
    assert.strictEqual(ch[1].reason, null);
    assert.deepStrictEqual(ch[1].removed, []);
    const text = spawnSync(process.execPath, [CLI, 'notices', RUN, '--data', dataDir], { cwd: ROOT, windowsHide: true, encoding: 'utf8' }).stdout.replace(/\s+/g, ' '); // the renderer wraps lines
    assert.match(text, /merge checks changed by the orchestrator \(.*\): removed node --test tests\/b\.test\.cjs; now 1 \(node --test tests\/a\.test\.cjs\); reason: b is retired/);
    assert.match(text, /no reason given/);
  } finally { cleanup(dir); }
});

test('a run that never changed its merge checks lists no such notice', async () => {
  const dir = sandbox(), dataDir = `${dir}/.belay`;
  try {
    await plant(dataDir, null);
    assert.deepStrictEqual(notices(dataDir).events.filter((e) => e.kind === 'merge_checks_changed'), []);
  } finally { cleanup(dir); }
});

const row = (checks) => ({ id: 'i1', run_id: RUN, seq: 1, state: 'evaluated', into_branch: 'b', head_sha: 'abcdef123456', merged: [{ task_id: 't1', branch: 'x', sha: 'c1' }], checks, outcome_at: 5, began_seq: 1 });

test('a merge notice says no run merge checks ran, only in a run whose list was changed; with checks it names nothing new', () => {
  const none = row([{ argv: ['x'], passed: true }]);
  const ev = NM.mergeEvents([none], RUN, { checksChanged: true })[0];
  assert.strictEqual(ev.merge_checks_ran, 0);
  assert.match(NM.summaryOf(ev), /NO run merge checks ran on it/);
  const ran = NM.mergeEvents([row([{ argv: ['x'], passed: true, run_level: true }])], RUN, { checksChanged: true })[0];
  assert.strictEqual(ran.merge_checks_ran, 1);
  assert.doesNotMatch(NM.summaryOf(ran), /NO run merge checks/);
  const as = NM.mergeEvents([none], RUN)[0];
  assert.ok(!('merge_checks_ran' in as), 'a run with no change reads as it always did');
  assert.doesNotMatch(NM.summaryOf(as), /merge checks/);
});
