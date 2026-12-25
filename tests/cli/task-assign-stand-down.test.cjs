'use strict';
require('../helpers/tmp.cjs');
// task-assign-stand-down.test.cjs — `belay task assign` of a held task to another worker: the old holder is interrupted and told over the adapter's
// pipe (the pattern of tests/cli/pause.test.cjs: this process is the owner and the adapter, the CLI is a spawned process).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const { sandbox, cleanup } = require('./stop-helpers.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { createRunManager, createWorkerControl } = require('../../src/run/index.cjs');

const ROOT = require('node:path').resolve(__dirname, '..', '..').split(require('node:path').sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;
const FAKE_CODEX = `${ROOT}/tests/run/fakes/fake-codex.cjs`;
const USER_SETTINGS = `${ROOT}/tests/run/fixtures/user-settings.json`;

function cliAsync(args, dataDir) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [CLI, ...args, '--data', dataDir, '--json'], { cwd: ROOT, windowsHide: true });
    let stdout = ''; proc.stdout.on('data', (d) => { stdout += d; });
    let stderr = ''; proc.stderr.on('data', (d) => { stderr += d; });
    proc.once('exit', (status) => {
      let receipt = null;
      try { receipt = JSON.parse(status === 0 ? stdout : (stdout || stderr)); } catch { /* left null */ }
      resolve({ status, stdout, stderr, receipt });
    });
  });
}
const wtOf = (dir, id) => { const wt = `${dir}/${id}-wt`; fs.mkdirSync(wt, { recursive: true }); return wt; };

async function rig(dir, runId) {
  const dataDir = `${dir}/.belay`;
  const core = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: runId, pid: process.pid } });
  await core.run.attach({ adapter_pid: process.pid });
  const m = createRunManager({ core, dataDir, runId, paths: { claudeExe: FAKE_CLAUDE, codexExe: FAKE_CODEX, userSettings: USER_SETTINGS } });
  const callCore = (dotted, a) => { const [group, name] = dotted.split('.'); return core[group][name](a); };
  const compose = require('../../src/mcp/compose.cjs').createCompose({ callCore, manager: () => m, dataDir, runId }); // as the adapter wires it (belay-mcp.cjs)
  const control = createWorkerControl({ redeem: null, dataDir, manager: m, deliver: compose.deliverAssigned });
  await control.listen();
  return { dataDir, core, m, control };
}
async function teardown({ core, m, control }, dir) {
  try { await control.close(); } catch { /* best effort */ }
  try { await m.shutdown(); } catch { /* best effort */ }
  cleanup(dir);
}

// `taken`: the operator had taken the task in between and w1 was not paused (a pause that failed), so the lease that is replaced is the operator's.
for (const taken of [false, true]) test(`belay task assign: the holder of a task assigned to another worker${taken ? ', taken by the operator in between without a pause,' : ''} is interrupted mid-turn and told over the adapter pipe, and the new holder is then sent the task`, async () => {
  const dir = sandbox();
  process.env.FAKE_ANSWER_GATE_FILE = `${dir}/gate`; // holds every answer: the notice turn answers once the test opens it
  process.env.FAKE_RECV_FILE = `${dir}/recv.jsonl`;
  let r0 = null;
  try {
    r0 = await rig(dir, 'run-sd-cli');
    const { core, m, dataDir } = r0;
    await m.spawn({ substrate: 'claude-code', worktree: wtOf(dir, 'w1'), prompt: 'hello', worker_id: 'w1' });
    await m.spawn({ substrate: 'claude-code', worktree: wtOf(dir, 'w2'), prompt: 'hello', worker_id: 'w2' });
    const t = await core.task.create({ spec: 'held by w1, then given to w2' });
    await core.task.assign({ task_id: t.id, worker_id: 'w1' });
    assert.strictEqual(m._worker('w1').turnEnded, false, 'w1 is mid-turn');
    if (taken) {
      const op = await openCore({ dataDir, caller: { role: 'operator', run_id: 'cli', pid: process.pid } });
      try { await op.lease.takeControl({ task_id: t.id }); } finally { await op.close(); }
    }

    const pending = cliAsync(['task', 'assign', t.id, 'w2'], dataDir);
    for (let i = 0; i < 1000 && !(fs.existsSync(`${dir}/recv.jsonl`) && /no longer yours/.test(fs.readFileSync(`${dir}/recv.jsonl`, 'utf8'))); i += 1) await new Promise((res) => setTimeout(res, 20));
    fs.writeFileSync(`${dir}/gate`, 'go');
    const r = await pending;
    assert.strictEqual(r.status, 0, `${r.stdout} / ${r.stderr}`);
    assert.strictEqual(r.receipt.assigned, true);
    assert.strictEqual(r.receipt.new_lease.holder, 'w2');
    assert.strictEqual(r.receipt.previous_holder.worker_id, 'w1');
    assert.strictEqual(r.receipt.previous_holder.how, 'interrupted');
    assert.strictEqual(r.receipt.stood_down, undefined);
    for (let i = 0; i < 1000 && !/Task: held by w1/.test(fs.readFileSync(`${dir}/recv.jsonl`, 'utf8')); i += 1) await new Promise((res) => setTimeout(res, 20)); // w2 reads its stdin after the answer
    const all = fs.readFileSync(`${dir}/recv.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const recv = all.find((x) => /no longer yours/.test(x.text || ''));
    assert.ok(recv, 'w1 read the notice');
    assert.strictEqual(r.receipt.delivered.sent, true, JSON.stringify(r.receipt.delivered));
    const task = all.findIndex((x) => /Task: held by w1, then given to w2/.test(x.text || ''));
    assert.ok(task > all.indexOf(recv) && all[task].text.includes(r.receipt.new_lease.id), 'w2 was sent the task with its lease, after w1 was told');
    assert.strictEqual(m._worker('w2').taskId, t.id, 'the adapter knows what w2 works on');
    assert.strictEqual(recv.in_turn, false, 'the turn was cut before it');
  } finally { delete process.env.FAKE_ANSWER_GATE_FILE; delete process.env.FAKE_RECV_FILE; if (r0) await teardown(r0, dir); else cleanup(dir); }
});

test('belay task assign: an old holder that cannot be reached is a warning and exit 1, the lease having moved', async () => {
  const dir = sandbox();
  let r0 = null;
  try {
    r0 = await rig(dir, 'run-sd-cli-fail');
    const { core, m, dataDir, control } = r0;
    await m.spawn({ substrate: 'claude-code', worktree: wtOf(dir, 'w1'), prompt: 'hello', worker_id: 'w1' });
    await m.spawn({ substrate: 'claude-code', worktree: wtOf(dir, 'w2'), prompt: 'hello', worker_id: 'w2' });
    await m._waitTurn('w1', 8000);
    const t = await core.task.create({ spec: 'held by w1, then given to w2' });
    await core.task.assign({ task_id: t.id, worker_id: 'w1' });
    await control.close(); // the adapter's pipe no longer answers
    const r = await cliAsync(['task', 'assign', t.id, 'w2'], dataDir);
    assert.strictEqual(r.status, 1, `${r.stdout} / ${r.stderr}`);
    assert.strictEqual(r.receipt.assigned, true, 'the lease moved');
    assert.strictEqual(r.receipt.previous_holder.how, 'failed');
    assert.strictEqual(r.receipt.delivered, undefined, 'the new holder is sent nothing while the old one may still be writing');
    assert.match(r.receipt.previous_holder.remedy, /belay worker kill w1/);
    assert.doesNotMatch(JSON.stringify(r.receipt), /belay stop w1/);
  } finally { if (r0) await teardown(r0, dir); else cleanup(dir); }
});

test('belay task assign: the warning for an old holder that could not be stood down names the call that sends the task, never worker_message', () => {
  const { renderText } = require('../../src/cli/cmd-task.cjs');
  const receipt = { assigned: true, task: { id: 't1', state: 'assigned' }, new_lease: { id: 'L2', holder: 'w2', expires_at: 'x' }, previous_holder: { worker_id: 'w1', how: 'failed', because: 'the stop did not stop it' } };
  const text = renderText(receipt);
  assert.match(text, /WARNING: previous holder w1 could not be stood down/);
  assert.match(text, /belay worker kill w1 \(by exact pid\)/);
  assert.match(text, /task_assign of t1 to w2 sends it the task/);
  assert.doesNotMatch(text, /worker_message/, 'worker_message neither sends the hand-back rule nor moves the record');
  assert.match(renderText({ ...receipt, previous_holder: null, delivered: { sent: false, reason: 'the pipe did not answer' } }), /w2 was NOT told of the task: the pipe did not answer\..*run this command again/);
  assert.match(renderText({ ...receipt, previous_holder: null, delivered: { sent: null, reason: 'no answer' } }), /w2 may not have been told/);
  const shared = renderText({ ...receipt, previous_holder: { worker_id: 'w1', how: 'told', still_holds: ['t2'], shares_tree: { path: 'C:/wt', still_holds: ['t2'] } } });
  assert.match(shared, /it goes on with t2 in C:\/wt, the directory w2 works in/);
});
