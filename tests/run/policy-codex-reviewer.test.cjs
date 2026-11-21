'use strict';
require('../helpers/tmp.cjs');
// policy-codex-reviewer.test.cjs — a plan's review spawn may name the Codex substrate. The reviewer is spawned in the reviewed work's tree like any plan
// reviewer, handed the review task, its verdict evaluated, and a refuted work's fix is re-reviewed by the same Codex reviewer (idle between turns, resumed
// by a message). Belay commits nothing in a reviewer's tree. Real core, real run manager over the fake Codex executable, real git, the plan's own executor.

const { test: nodeTest } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { guarded, write, commit } = require('../core/worktree-helpers.cjs');
const { callerFor } = require('../core/helpers.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const STEPS = require('../../src/run/policy-steps-run.cjs');
const { env, workDone, tasksNow, stepRows, RUN, REST, FAKE } = require('./policy-review-env.cjs');

const test = guarded(nodeTest);
const CODEX = path.join(__dirname, 'fakes', 'fake-codex.cjs').split('\\').join('/');
const USER_SETTINGS = path.join(__dirname, 'fixtures', 'user-settings.json').split('\\').join('/');
const PLAN = { review: { spawn: { agent_type: 'reviewer', worker_id: 'cxrev', substrate: 'codex' } }, ...REST };
const HOLDS = { verdict: 'holds', summary: 'ok', findings: [] };
const REFUTED = { verdict: 'refuted', summary: 'no', findings: [{ severity: 'blocking', clause: 'a', note: 'a finding' }] };
const norm = (p) => String(p).split('\\').join('/').replace(/\/+$/, '').toLowerCase();
const until = async (fn, ms = 40000) => { for (const end = Date.now() + ms; ;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); } };
const names = (out) => out.steps.map((s) => `${s.step}:${s.outcome}`);
const headOf = (tree) => execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const why = (e) => JSON.stringify(stepRows(e).map((s) => [s.step, s.outcome, s.error]));

// The executor over a real manager: a spawn is the manager's; an assignment to a worker the manager holds is followed by the message that starts its turn.
async function setup(label) {
  const e = await env(label);
  const gate = `${e.dir}/gate`;
  process.env.FAKE_CODEX_GATE_FILE = gate;
  const m = createRunManager({ core: e.orch, dataDir: `${e.dir}/data`, runId: RUN, paths: { claudeExe: FAKE, codexExe: CODEX, userSettings: USER_SETTINGS } });
  e.mgrs.push(m);
  const assignFor = (stepCore) => async (a) => {
    const { prompt, ...rest } = a;
    const r = await stepCore.task.assign(rest);
    if (m._worker(a.worker_id)) await m.message({ worker_id: a.worker_id, text: prompt || 'go' });
    return { ...r, delivered: { sent: true } };
  };
  const x = e.exec({ spawnFor: STEPS.spawnFor(m), assignFor });
  return { e, m, x, gate };
}
// The Codex reviewer hands back `result` while its turn is held open; the manager evaluates it.
async function judge(e, m, gate, review, result) {
  const w = m._worker('cxrev');
  const lease = e.raw('SELECT id, holder FROM lease WHERE task_id = ? ORDER BY seq DESC', review)[0];
  assert.strictEqual(lease.holder, 'cxrev');
  if (!e.workers.has('cxrev')) e.workers.set('cxrev', await openCore({ dataDir: `${e.dir}/data`, caller: callerFor('worker', { worker_id: 'cxrev', run_id: RUN }), embed: false }));
  await e.workers.get('cxrev').lease.release({ lease_id: lease.id, reason: 'done', result });
  fs.writeFileSync(gate, 'go');
  await until(() => w.lastEvaluation);
  await w.lastEvaluation.promise;
  await until(async () => ((await e.orch.worker.get({ worker_id: 'cxrev' })) || {}).state === 'idle');
  fs.rmSync(gate, { force: true }); // the next turn is held open again
}
const clean = (e) => { delete process.env.FAKE_CODEX_GATE_FILE; return e.close(); };

test('a plan reviewer spawned on codex works in the reviewed work\'s tree; a holds verdict is evaluated and the work merges', async () => {
  const { e, m, x, gate } = await setup('cxrev-holds');
  try {
    const { work, tree } = await workDone(e, PLAN);
    const out = await x.tick();
    assert.deepStrictEqual(names(out), ['review:done']);
    const made = out.steps[0].row_ref.replace('task:', '');
    const row = await e.orch.worker.get({ worker_id: 'cxrev' });
    assert.deepStrictEqual([row.substrate, row.agent_type, norm(row.worktree)], ['codex', 'reviewer', norm(tree)], 'a Codex reviewer in the work\'s own tree');
    assert.strictEqual((await e.orch.task.get({ task_id: made })).lease.holder, 'cxrev');
    const headBefore = headOf(tree);
    await judge(e, m, gate, made, HOLDS);
    const review = await e.orch.task.get({ task_id: made });
    assert.strictEqual(review.state, 'done', 'the verdict was evaluated');
    assert.ok(!review.commit || review.commit.made !== true, 'belay committed nothing for the reviewer');
    assert.strictEqual(headOf(tree), headBefore, 'the work\'s branch did not move');
    assert.strictEqual(((await tasksNow(e)).find((t) => t.id === work.id).review || {}).state, 'holds');
    assert.ok(names(await x.tick()).includes('integrate:done'), 'the held work is merged');
    assert.ok(stepRows(e).every((s) => s.outcome !== 'exception'), why(e));
  } finally { await clean(e); }
});

test('a refuted work is fixed and re-reviewed by the same codex reviewer, which then holds it', async () => {
  const { e, m, x, gate } = await setup('cxrev-refuted');
  try {
    const { work } = await workDone(e, PLAN);
    const R1 = (await x.tick()).steps.find((s) => s.step === 'review').row_ref.replace('task:', '');
    await judge(e, m, gate, R1, REFUTED);
    assert.ok(names(await x.tick()).includes('fix:done'), `the plan makes the fix: ${why(e)}`);
    const F = (await tasksNow(e)).find((t) => t.repairs === work.id);
    assert.ok(F && F.lease, 'the fix is leased to the builder');
    write(F.worktree.path, 'fix.txt', 'f\n'); commit(F.worktree.path, 'fix');
    await (await e.worker(F.lease.holder)).lease.release({ lease_id: F.lease.id, reason: 'done', result: { branch: 'b', head: 'h' } });
    assert.strictEqual((await e.h.task.evaluate({ task_id: F.id, trigger: 'release' })).state, 'done');
    assert.ok(names(await x.tick()).includes('re_review:done'), why(e) + JSON.stringify((await e.orch.worker.get({ worker_id: 'cxrev' })), ['state', 'pid_alive', 'stopped_by', 'exited_at']));
    const R2 = (await tasksNow(e)).find((t) => t.acceptance && t.acceptance.verdict === true && (t.depends_on || []).includes(F.id));
    assert.ok(R2 && R2.lease, 're-review is leased');
    assert.strictEqual(R2.lease.holder, 'cxrev', 'the refuter is the same Codex reviewer');
    await judge(e, m, gate, R2.id, HOLDS);
    assert.strictEqual(((await tasksNow(e)).find((t) => t.id === work.id).review || {}).state, 'holds');
    assert.ok(names(await x.tick()).includes('integrate:done'), why(e));
  } finally { await clean(e); }
});

test('a codex reviewer with a share label is refused when the plan is written, so no review step ever meets one', async () => {
  const e = await env('cxrev-share');
  try {
    await assert.rejects(() => e.orch.task.create({ spec: 's', acceptance: { commands: [] }, policy: { review: { spawn: { agent_type: 'reviewer', substrate: 'codex' }, share: 'l' } } }), (err) => err.code === 'E_ARGS' && /share needs a Claude Code reviewer/.test(err.message));
  } finally { await e.close(); }
});
