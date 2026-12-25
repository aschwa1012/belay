'use strict';
// run-failed-turn.test.cjs — `belay run` whose orchestrator's turns fail: exit 1, the cause and the unfinished task on the console, and a command to
// go on with that works when it is run. The built CLI as a subprocess with the fake Claude; this process creates the task as the orchestrator.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { ROOT, CLI, sandbox, cleanup, waitForExit, makeSpec, runCli, connectOrchestratorCore, releaseCore } = require('./stop-helpers.cjs');
const { leftOf, blockOf, lineOf } = require('../../src/cli/run-continue.cjs');
const { attentionBlock, attentionLine } = require('../../src/cli/run-attention.cjs');

const FAKE_CLAUDE = `${ROOT}/tests/run/fakes/fake-claude.cjs`;

test('a run that ends on a failed turn exits 1, names the cause and the open task, and its command starts it again', { timeout: 240000 }, async () => {
  const dir = sandbox();
  const dataDir = `${dir}/.belay`, gate = `${dir}/gate`;
  let core = null, run = null;
  try {
    const { specPath, runId } = makeSpec(dir, { poll_ms: 200 });
    run = runCli(specPath, dataDir, { BELAY_CLAUDE_EXE: FAKE_CLAUDE, FAKE_ANSWER_GATE_FILE: gate, FAKE_ERROR_TURNS: '1,2,3', FAKE_ERROR_SUBTYPE: 'success', FAKE_ERROR_TEXT: 'Not logged in' });
    core = await connectOrchestratorCore(dataDir, runId, run);
    await core.task.create({ id: 'still-open', spec: 'an open task', policy: null }); // no plan: a build step due would hold each close for 30 s
    await releaseCore(core); core = null;
    fs.writeFileSync(gate, 'go');
    const exit = await waitForExit(run.proc, 90000);
    assert.strictEqual(exit && exit.code, 1, run.stderr);
    const receipt = JSON.parse(run.stderr.slice(run.stderr.indexOf('{\n')));
    const text = require('../../src/cli/run-render.cjs').renderText(receipt);
    assert.match(text, /\nended_by: the orchestrator's last turn failed: "Not logged in"/);
    assert.match(text, /\nneeds a look: the orchestrator's last turn failed \("Not logged in"\), 1 unfinished task \(still-open\)/);
    assert.match(text, /\nto continue: /);

    // The command as printed, without the folders: a temp folder's short name (~) is not safe to paste, so belay may leave it out.
    assert.ok(lineOf({ ...receipt.continue, command: null }, runId).includes(`, with --continue ${runId}`));
    const again = spawnSync(process.execPath, [CLI, 'run', specPath, '--continue', runId, '--data', dataDir, '--json'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 90000, env: { ...process.env, BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
    assert.strictEqual(again.status, 0, again.stderr);
    assert.strictEqual(JSON.parse(again.stdout).run_id, runId);
  } finally {
    try { fs.writeFileSync(gate, 'go'); } catch { /* the sandbox may be gone */ }
    await releaseCore(core);
    if (run && run.proc.exitCode === null) await waitForExit(run.proc, 30000);
    cleanup(dir);
  }
});

const task = (id, over = {}) => ({ id, run_id: 'r1', state: 'done', policy: { review: { worker: 'rv' }, integrate: 'on_hold' }, depends_on: [], review: { state: 'holds', review_id: `${id}-review` }, integration: { state: 'merged', into: 'belay/integrate/r1' }, ...over });
const left = (tasks) => leftOf({ task: { list: async () => ({ tasks }) } }, 'r1');
const args = { runId: 'r1', argv: ['my spec.json', '--effort', 'high'], positional: 'my spec.json', specPath: 'C:/p/my spec.json' };

test('with every task done the line claims no more than that and names what is not reviewed or not merged', async () => {
  const say = async (tasks) => lineOf(blockOf({ ...args, left: await left(tasks) }), 'r1');
  const research = await say([task('research', { policy: null, review: null, integration: null })]); // the failed turn may have been the one that makes the build tasks
  assert.match(research, /Every task made so far is done; belay cannot tell whether more was planned\. Look first at research \(not reviewed\)\./);
  const noPlan = await say([task('a'), task('b', { policy: null, review: null, integration: { state: 'not_merged', into: null } })]);
  assert.match(noPlan, /Look first at b \(not reviewed, not merged\)\. Merged work is on belay\/integrate\/r1\./);
  for (const line of [research, noPlan]) assert.doesNotMatch(line, /complete|closing report/);
});

test('a merge still waiting for the user\'s approval at the end is told, though every task is done and merged', async () => {
  const l = await left([task('a')]);
  const end = (expired) => attentionBlock({ wakes: [], left: l, expired });
  assert.strictEqual(end(0).left, undefined, 'nothing left: no line');
  const attention = end(1);
  assert.match(lineOf(blockOf({ ...args, left: attention.left, attention }), 'r1'), /for your approval expired.*--continue r1/);
});

test('work that is refuted or not reviewed is unfinished, and the command carries the same run on, left out when a part is not safe to paste', async () => {
  const l = await left([task('a'), task('bad', { review: { state: 'refuted', review_id: 'x' } }), task('new', { review: null, integration: { state: 'not_merged', into: null } }), task('new-review', { state: 'open', acceptance: { verdict: true }, depends_on: ['new'] })]);
  assert.deepStrictEqual(l.unfinished, [{ task: 'bad', why: 'refuted' }, { task: 'new', why: 'not reviewed' }]);
  const c = blockOf({ ...args, left: l });
  assert.strictEqual(c.command, 'belay run "C:/p/my spec.json" --effort high --continue r1');
  assert.match(lineOf(blockOf({ ...args, specPath: 'C:/p & q/my spec.json', left: l }), 'r1'), /the same belay run command as before, with --continue r1 \(/);
  assert.match(attentionLine(attentionBlock({ wakes: [], endedEarly: 'exited', left: l })), /^needs a look: the orchestrator exited on its own, 2 unfinished tasks \(bad, new\)/);
});
