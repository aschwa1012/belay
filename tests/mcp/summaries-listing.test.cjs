// Not a legacy test: it tests the notes summaries listing; the legacy levers are set only to build a run row.
// summaries-listing.test.cjs — ADR 0047 decision 1 and ADR 0010 amendment 6: memory_summaries is listed for the orchestrator and
// the workers of a notes run, inside the 20,480 and 7,168 byte budgets; with the lever off the
// listings are those of a run without notes (4,815 and 9,870, the latter counting worker_spawn's agent_type). Every combination is measured on the module and on the wire.
'use strict';
require('../helpers/tmp.cjs'); // the suite's temp isolation, first: a bare `node file` keeps its scratch out of the real temp dir and any indexed folder

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const tools = require('../../src/mcp/tools.cjs');
const { launch, sandboxDir, ROOT } = require('./rpc.cjs');

const FAKE = `${ROOT}/tests/mcp/fake-core-knowledge.cjs`;
const bytes = (list) => Buffer.byteLength(JSON.stringify(list), 'utf8');

async function listing(levers, role = 'orchestrator') {
  const data = sandboxDir('sl');
  fs.writeFileSync(`${data}/memory.db`, '');
  const a = launch({ role, workerId: role === 'worker' ? 'w1' : undefined, data, env: { BELAY_FAKE_CORE: FAKE, ...(levers ? { BELAY_FAKE_LEVERS: levers } : {}) } });
  try { await a.initialize(); return await a.list(); } finally { await a.close(); }
}

test('notes on: the orchestrator lists memory_summaries inside the budget; off, the listing is unchanged', () => {
  const off = tools.toolsFor('orchestrator');
  const on = tools.toolsFor('orchestrator', { notes: true });
  console.log(`orchestrator listing: off ${bytes(off)}, notes on ${bytes(on)}, budget ${tools.BUDGET.orchestrator}`);
  assert.strictEqual(bytes(off), 16423); // +93 bytes for the default of a check's timeout_ms, 16,330 before; +48 bytes: a check's argv says no shell, 16,282 before; +5 bytes for the researcher's tools, 16,277 before; +198 bytes for the task_list finished-row and stub wording, 15,948 before;-35 bytes for the worker_message description, 15,983 before; +34 bytes, 15,949 before (the plan spawn takes model and effort); 15,969 before the memory_store namespace words lost project_writes; worker_wait left the listing (retired; -952 bytes, 17,214 before); status steps_since: +116 bytes, 17,098 before; the listings are this run (task_list and status say so: +43 bytes; 17,055 before); memory_timeline, memory_list and memory_delete left the orchestrator listing (17,997 before; worker listing unchanged at 3,557); ADR 0010 amendment 27 (PROPOSED, the plan build share): 17,961 before it; (amendment 26, the plan review list): 17,889 before it; 17,272 before task_list named blocked_by and worker_last_reply named doing, 16,902 before merge_checks on task_create, 15,855 before the description covered a run with no plan, 15,790 before a plan field could be null, 15,760 before the follow_up plan field, 15,773 before the policy description named the escalation and the run plan, 15,648 before the build plan field, 15,507 before the short-check default and what only the check reports, 15,416 before worker_wait became a short check (ADR 0037 amendment 7), 15,412 before re_review joined the directive, 15,330 before the directive policy wording, 15,186 before the policy manager clause, 15,148 before the researcher clause, 14,562 before the task_create policy field, 14,376 before the user-branch merge arguments, 13,784 before the fix_notice wording, 13,803 before task_list stopped naming rev, 13,725 before the integrate-check budget wording, 13,431 before integrate checks, 13,213 before the queued-evaluation wording, 13,018 before the follow-up wording, 14,530 before the wording audit, 14,236 before the task_create amend and tree_of, 14,185 before the task_create base, 13,982 before the lean replies, 13,921 before ADR 0060 judged heads, 13,827 before ADR 0060, 13,728 before the integration state, 13,360 before the compact task views, 13,321 before ADR 0059, 9,900 before ADR 0053 and ADR 0054, 9,829 before the paired write/search contract
  assert.deepStrictEqual(on.map((t) => t.name).slice(-4), ['memory_summaries', 'memory_note_refutation', 'memory_report', 'memory_held_note']);
  assert.ok(bytes(on) <= tools.BUDGET.orchestrator);
  // memory_verify is unlisted and memory_store states a note (notes-listing.test.cjs)
  assert.deepStrictEqual(on.slice(0, -4).map((t) => t.name), off.filter((t) => t.name !== 'memory_verify').map((t) => t.name));
  assert.deepStrictEqual(on.slice(0, -4).filter((t) => t.name !== 'memory_store'), off.filter((t) => t.name !== 'memory_verify' && t.name !== 'memory_store'));
});

test('a worker lists memory_summaries in a notes run only, and the route and the role allow the call', () => {
  assert.ok(!tools.toolsFor('worker').some((t) => t.name === 'memory_summaries'));
  assert.ok(tools.toolsFor('worker', { notes: true }).some((t) => t.name === 'memory_summaries'));
  assert.strictEqual(tools.routeOf('memory_summaries').method, 'memory.summaries');
  assert.strictEqual(tools.allows('worker', 'memory_summaries'), true);
  assert.strictEqual(tools.allows('orchestrator', 'memory_summaries'), true);
  assert.ok(tools.listingBytes('worker', { notes: true }) <= tools.BUDGET.worker);
});

test('over the wire: the notes lever in the run row lists the tool, once, and no lever does not', async () => {
  const on = await listing(JSON.stringify({ notes: true, project: 'p' }));
  assert.deepStrictEqual(on, tools.toolsFor('orchestrator', { notes: true, queries: true }), 'the index follows notes, so worker_spawn lists memory_queries too');
  const off = await listing(JSON.stringify({ alpha: 0.7 }));
  assert.deepStrictEqual(off, tools.toolsFor('orchestrator'));
  const none = await listing(undefined);
  assert.deepStrictEqual(none, tools.toolsFor('orchestrator'));
  const w = await listing(JSON.stringify({ notes: true, project: 'p' }), 'worker');
  assert.deepStrictEqual(w, tools.toolsFor('worker'), 'a worker adapter without --notes lists the ordinary tools');
});

test('every combination, measured on the module and on the wire, is inside its budget; notes off is byte-identical to before', async () => {
  const run = async (levers, role = 'orchestrator', extra = []) => {
    const data = sandboxDir('sl2');
    fs.writeFileSync(`${data}/memory.db`, '');
    const a = launch({ role, workerId: role === 'worker' ? 'w1' : undefined, data, extra, env: { BELAY_FAKE_CORE: FAKE, ...(levers ? { BELAY_FAKE_LEVERS: levers } : {}) } });
    try { await a.initialize(); return await a.list(); } finally { await a.close(); }
  };
  const N = JSON.stringify({ notes: true, project: 'p' });
  const rows = [
    ['worker, notes off', tools.toolsFor('worker'), await run(undefined, 'worker'), 'worker'],
    ['worker, notes on', tools.toolsFor('worker', { notes: true }), await run(N, 'worker', ['--notes']), 'worker'],
    ['orchestrator, notes off', tools.toolsFor('orchestrator'), await run(undefined), 'orchestrator'],
    ['orchestrator, notes on (the index follows notes: memory_queries listed)', tools.toolsFor('orchestrator', { notes: true, queries: true }), await run(N), 'orchestrator'],
    ['orchestrator, permission channel on (--permission-prompt)', tools.toolsFor('orchestrator', { permissions: true }), await run(undefined, 'orchestrator', ['--permission-prompt']), 'orchestrator'],
  ];
  for (const [name, mod, wire, role] of rows) {
    console.log(`${name}: module ${bytes(mod)} bytes, wire ${bytes(wire)} bytes, budget ${tools.BUDGET[role]}`);
    assert.deepStrictEqual(wire, mod, name);
    assert.ok(bytes(wire) <= tools.BUDGET[role], name);
  }
  assert.strictEqual(bytes(rows[0][2]), 2583); // +132 bytes for the worker's short task_list, 2,451 before; 3,244 before the three old memory tools left it; 3,264 before the memory_store namespace words lost project_writes; 4,842 before ADR 0010 amendment 14; 4,965 before the paired write/search contract
  assert.strictEqual(bytes(rows[2][2]), 16423); // +93 bytes for the default of a check's timeout_ms, 16,330 before; +48 bytes: a check's argv says no shell, 16,282 before; +5 bytes for the researcher's tools, 16,277 before; +198 bytes for the task_list finished-row and stub wording, 15,948 before;-35 bytes for the worker_message description, 15,983 before; +34 bytes, 15,949 before (the plan spawn takes model and effort); 15,969 before the memory_store namespace words lost project_writes; -952 for the retired worker_wait; 17,214 before; +116 for status steps_since; 17,098 before; +43 for the run-scope wording in task_list and status; 17,055 before; 17,997 before the four memory tools left the orchestrator listing
  assert.ok(!rows[2][2].some((t) => t.name === 'permission_list' || t.name === 'permission_decide'), 'the permission tools are unlisted without the run lever');
  assert.deepStrictEqual(rows[4][2].map((t) => t.name).filter((n) => n.startsWith('permission_')), ['permission_list', 'permission_decide'], 'and listed with it');
});
