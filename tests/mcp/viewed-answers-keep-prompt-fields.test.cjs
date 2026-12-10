'use strict';
require('../helpers/tmp.cjs'); // every test process gets its own spawn register and tmp cleanup (tests/helpers/tmp.cjs), however it is run
// viewed-answers-keep-prompt-fields.test.cjs — the guard for a class of defect: the core (or the adapter) returns a fact, a view drops it, and the
// prompt keeps telling the orchestrator to read it. tests/mcp/prompt-fields-guard.cjs holds, per tool, the sentence(s) of the prompts that describe
// its answer (found by an anchor, not by a word anywhere in the prompt), the fields that sentence names, and how to find each in the viewed answer.
//   1. both directions on the prompts: a backticked field a prompt newly names in a tool's sentence that the guard does not know fails; a field the
//      guard lists that the sentence no longer names fails;
//   2. the real adapter, with its views, answers each tool call (task_create, status, task_list, fix_from_review) on a rig that has what the prompts
//      describe (a run with its default plan, a parked worker and a stream, a done receipt, a judged review and a refuted one), and every field the
//      guard lists must be in the viewed answer;
//   3. mutants prove the guard fails when it should: a new backticked field in a scratch copy of a prompt, and a field removed from a view.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch } = require('./rpc.cjs');
const { teardown } = require('./rig-teardown.cjs');
const { openCore } = require('../../src/core/index.cjs');
const { Store } = require('../../src/core/store.cjs');
const rowsApi = require('../../src/core/rows.cjs');
const { makeRepo } = require('../core/worktree-helpers.cjs');
const { callerFor } = require('../core/helpers.cjs');
const views = require('../../src/mcp/views.cjs');
const G = require('./prompt-fields-guard.cjs');

const PROMPT_FILES = ['orchestrator.md', 'orchestrator-interactive.md'];
const PROMPTS = PROMPT_FILES.map((n) => fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'run', 'prompts', n), 'utf8'));
const ACC = { files_within_owned: true };
const FAKE_CLAUDE = path.join(__dirname, '..', 'run', 'fakes', 'fake-claude.cjs').split(path.sep).join('/'); // the plan below spawns a coder: it starts this stand-in, never a real session
const PLAN = { build: { spawn: { agent_type: 'coder' } }, review: { spawn: { agent_type: 'reviewer' } }, follow_up: 'plan' };

test('both directions on the prompts: no field newly named, none no longer named, every anchor found', () => {
  PROMPTS.forEach((text, i) => {
    for (const tool of Object.keys(G.SPEC)) {
      const p = G.promptProblems(text, tool);
      assert.deepStrictEqual(p, { unknown: [], gone: [], noAnchor: [] }, `${PROMPT_FILES[i]} / ${tool}: ${JSON.stringify(p)} (add a new field to SPEC in prompt-fields-guard.cjs with its getter)`);
    }
  });
});

// A planted row: task rows as the store holds them, written before the adapter starts (the store is closed, no owner holds it).
function plant(data, runId) {
  const st = new Store(`${data}/memory.db`);
  const t = Date.now();
  const task = (id, over) => rowsApi.append(st, 'task', { id, run_id: runId, spec: id, acceptance: ACC, files_owned: [`${id}.txt`], state: 'done', depends_on: null, results: { executable: true, passed: true, trigger: 'release', checks: [] }, ...over }, 'test', t);
  const verdict = (v, findings) => ({ executable: true, passed: v === 'holds', trigger: 'release', checks: [{ kind: 'verdict', executable: true, passed: v === 'holds', ms: 1, detail: { verdict: v, summary: 's', by: 'rv', findings } }] });
  try {
    st.tx(() => {
      task('jw', { handoff: { by: 'wk-1', at: t, lease_id: 'L-jw', result: { branch: 'belay/jw', head: 'abc', summary: 'built it' } } }); // a work with a review that holds
      task('jw-review', { acceptance: { verdict: true }, depends_on: ['jw'], results: verdict('holds', []), files_owned: null });
      task('rw', {}); // a work whose review refuted it, with one fix already made: the next fix is past max_fix_rounds
      task('rw-review', { acceptance: { verdict: true }, depends_on: ['rw'], state: 'released', results: verdict('refuted', [{ severity: 'blocking', note: 'the retry has no test' }]), files_owned: null });
      task('rw-fix-1', { repairs: 'rw', depends_on: ['rw'], files_owned: ['rw-fix.txt'] });
    });
  } finally { st.close(); }
}

async function rig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-viewed-fields-')).split('\\').join('/');
  const repo = makeRepo(dir);
  const data = `${dir}/data`;
  const op = await openCore({ dataDir: data, caller: callerFor('operator', { run_id: 'live-1' }), embed: false });
  await op.run.attach({ adapter_pid: process.pid, project_dir: repo, policy_default: PLAN, max_fix_rounds: 1, fix_hard_cap: 5, fix_hard_cap_source: 'run spec' });
  await op.shutdownOwner(); await op.close();
  plant(data, 'live-1');
  const orch = await openCore({ dataDir: data, caller: callerFor('orchestrator', { run_id: 'live-1' }), embed: false });
  try {
    await orch.worker.write({ id: 'wk-1', run_id: 'live-1', substrate: 'claude-code', pid: process.pid, state: 'running', agent_type: 'coder', cost_usd: 0.25 });
    await orch.worker.write({ id: 'wk-parked', run_id: 'live-1', substrate: 'claude-code', pid: null, state: 'paused', paused_by: 'test', paused_at: Date.now(), agent_type: 'coder' });
    fs.mkdirSync(`${data}/workers/wk-1`, { recursive: true });
    fs.writeFileSync(`${data}/workers/wk-1/stream.jsonl`, JSON.stringify({ type: 'assistant', message: { id: 'm1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 5, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 1 } }, parent_tool_use_id: null }) + '\n');
    await orch.memory.recordEvent({ kind: 'run_done', key: 'k1', message: JSON.stringify({ works: 1, merged: { total: 1 }, basis: { tasks: 6, integrations: 0 }, agents: { builders: 1, reviewers: 1, spawned: 2 }, merge_checks: { changes: 1, removed: 0, note: 'changed', last: 'x' } }) });
    await orch.task.create({ id: 'pending1', spec: 'made earlier, not spawned yet', acceptance: ACC, files_owned: ['pending1.txt'] }); // the run default plan: a spawn still ahead
  } finally { await orch.shutdownOwner(); await orch.close(); }
  const a = launch({ role: 'orchestrator', run: 'live-1', data, fake: false, noEmbed: true, env: { BELAY_CLAUDE_EXE: FAKE_CLAUDE } });
  t.after(() => teardown(a, dir)); // waits for the adapter to exit, then removes the sandbox without ever failing the test on a busy directory
  await a.initialize();
  return a;
}

// Every answer the guard reads, from the real adapter.
async function answers(a) {
  const call = async (tool, args) => { const r = await a.call(tool, args); assert.strictEqual(r.isError, false, `${tool}: ${JSON.stringify(r.structuredContent)}`); return r.structuredContent; };
  const closing = await call('status', { done_full: true }); // first: the rig is as planted, so the done record is current and the report is composed
  const preview = await call('task_create', { preview: true, tasks: [
    { id: 'p1', spec: 'one', acceptance: ACC, files_owned: ['pp.txt'], worktree: true, policy: { build: { worker: 'wk-1' } } },
    { id: 'p2', spec: 'two', acceptance: ACC, files_owned: ['pp.txt'], worktree: true },
  ] });
  const refused = await call('task_create', { preview: true, id: 'jw', spec: 'already there', acceptance: ACC, files_owned: ['jw2.txt'] });
  const batch = await call('task_create', { merge_checks: [{ argv: ['node', '-e', '0'] }], tasks: [
    { id: 'b1', spec: 'one', acceptance: ACC, files_owned: ['shared.txt'], worktree: true },
    { id: 'b2', spec: 'two', acceptance: ACC, files_owned: ['shared.txt'], worktree: true },
    { id: 'b3', spec: 'after', acceptance: ACC, files_owned: ['b3.txt'], depends_on: ['b1'] },
  ] });
  const plain = await call('status', {});
  const full = await call('status', { done_full: true });
  const list = await call('task_list', {});
  const open = await call('task_list', { states: ['open'] });
  const detail = await call('task_list', { task_ids: ['jw', 'jw-review', 'rw', 'rw-review'] });
  const fix = await call('fix_from_review', { review_id: 'rw-review' });
  const review2 = await call('task_create', { id: 'jw-review-2', spec: 'review jw again', depends_on: ['jw'], acceptance: { verdict: true } }); // a further review of a work that has one: last, so the reads above see the rig as planted
  return { closing, preview, refused, batch, plain, full, list, open, detail, fix, review2 };
}

test('the real adapter answers every field the prompts name, for task_create, status, task_list and fix_from_review', async (t) => {
  const a = await rig(t);
  const got = await answers(a);
  for (const tool of Object.keys(G.SPEC)) assert.deepStrictEqual(G.answerProblems(tool, got), [], `${tool}: a field the prompt names is missing from the viewed answer (answer keys: ${JSON.stringify(Object.keys(got.batch))})`);
  // The review block the prompts describe: fix and conflict as strings, the run's limits once.
  const rv = got.list.tasks.find((x) => x.review && typeof x.review === 'object'); // a finished task's row names the review's state only
  assert.match(rv.review.fix, /^\d+\/\d+, hard cap 5 \(\d+ left under it\)$/);
  assert.match(rv.review.conflict, /^\d+\/\d+$/);
  assert.strictEqual(got.list.run_caps.fix_hard_cap, 5);
  assert.match(got.fix.fix_notice, /past max_fix_rounds 1/);
});

test('mutant: a new backticked field in a scratch copy of a prompt\'s task_create sentence fails the guard', () => {
  const text = PROMPTS[0];
  const anchor = 'and `pending_spawns` now; read them.';
  assert.ok(text.includes(anchor), 'the sentence the mutant edits is still there');
  const mutant = text.replace(anchor, 'and `pending_spawns` now, and `brand_new_field`; read them.');
  assert.notStrictEqual(mutant, text);
  assert.deepStrictEqual(G.promptProblems(mutant, 'task_create').unknown, ['brand_new_field']);
  assert.deepStrictEqual(G.promptProblems(text, 'task_create').unknown, [], 'the real prompt is clean');
  // the same name outside the tool's sentence is not that tool\'s answer: no failure
  const elsewhere = text + '\nSomething else mentions `brand_new_field` far from any answer.';
  assert.deepStrictEqual(G.promptProblems(elsewhere, 'task_create').unknown, []);
  // and a field the sentence stops naming is reported
  const dropped = text.replace('`pending_spawns` now', 'now');
  assert.deepStrictEqual(G.promptProblems(dropped, 'task_create').gone, ['pending_spawns']);
});

test('mutant: a field removed from a view fails the guard (the old batch view that rebuilt the answer from `tasks` alone)', async () => {
  const run = async () => ({ tasks: [{ id: 'x', state: 'open', start: 'now', spec: 'x' }], agents: { builders: 1, reviewers: 1, live_workers: 0, per_follow_up: { builders: 1, reviewers: 1 } }, merge_checks: [] });
  const good = await views.viewed('task_create', { tasks: [{ spec: 'x' }] }, run);
  const base = { batch: good };
  assert.deepStrictEqual(G.answerProblems('task_create', base).filter((n) => ['agents', 'per_follow_up', 'live_workers'].includes(n)), [], 'the real view keeps agents');
  const real = views.VIEWED.task_create;
  views.VIEWED.task_create = (row) => ({ tasks: row.tasks.map((r) => real(r)) }); // the defect: only `tasks` survives
  try {
    const bad = await views.viewed('task_create', { tasks: [{ spec: 'x' }] }, run);
    assert.ok(!('agents' in bad));
    assert.ok(G.answerProblems('task_create', { batch: bad }).includes('agents'), 'the guard names the dropped field');
  } finally { views.VIEWED.task_create = real; }
});

test('mutant: a preview answer that loses agents, start, side_by_side or the named workers\' state and context fails the guard', async () => {
  const task = { id: 'p1', start: 'now', side_by_side: ['p2'], plan: 'x', tree: true };
  const good = { preview: true, tasks: [task], agents: { builders: 1 }, named_workers: [{ id: 'wk-1', state: 'running', context_tokens: 505 }] };
  const refused = { preview: true, refused: { code: 'E_ARGS' } };
  assert.deepStrictEqual(G.answerProblems('task_create_preview', { preview: good, refused }), [], 'a complete preview answer is clean');
  const drop = (answer) => G.answerProblems('task_create_preview', { preview: answer, refused });
  assert.ok(drop({ ...good, agents: undefined }).includes('agents'));
  assert.ok(drop({ ...good, tasks: [{ ...task, start: undefined }] }).includes('start'));
  assert.ok(drop({ ...good, tasks: [{ ...task, side_by_side: undefined }] }).includes('side_by_side'));
  assert.ok(drop({ ...good, named_workers: [{ id: 'wk-1', context_tokens: 505 }] }).includes('state'));
  assert.ok(drop({ ...good, named_workers: [{ id: 'wk-1', state: 'running' }] }).includes('context size'));
  assert.ok(drop({ ...good, named_workers: [] }).includes('named_workers'));
});
