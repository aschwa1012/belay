// notes-listing.test.cjs — ADR 0047 decisions 3 and 4: a worker adapter launched with --notes lists lease_release with
// `notes` required in its schema and memory_note_resolve, inside the worker budget; without the flag the listing is the
// one it always was. The orchestrator's listing does not change.
'use strict';
require('../helpers/tmp.cjs'); // the suite's temp isolation, first: a bare `node file` keeps its scratch out of the real temp dir and any indexed folder

const test = require('node:test');
const assert = require('node:assert');

const tools = require('../../src/mcp/tools.cjs');
const { launch, sandboxDir, runArgv, BIN } = require('./rpc.cjs');

const bytes = (list) => Buffer.byteLength(JSON.stringify(list), 'utf8');

test('without the flag the worker and orchestrator listings are what the notes contract left them', () => {
  // 4,965 and 9,829 before the paired write/search contract: its search guidance and memory_queries were added, and other descriptions trimmed to keep the notes-on worker listing 500 bytes inside its budget.
  assert.strictEqual(tools.listingBytes('worker'), 2583); // +132 bytes for the worker's short task_list, 2,451 before; 3,244 before memory_timeline, memory_list and memory_delete left it; 3,264 before the memory_store namespace words lost project_writes; 3,557 before the briefing tool left it; 4,842 before ADR 0010 amendment 14 took lease_renew, checkpoint_write and status off the worker listing and the wording audit cut the refusal clauses
  assert.strictEqual(tools.listingBytes('orchestrator'), 16423); // +93 bytes for the default of a check's timeout_ms, 16,330 before; +48 bytes: a check's argv says no shell, 16,282 before; +5 bytes for the researcher's tools, 16,277 before; +198 bytes for the task_list finished-row and stub wording, 15,948 before;-35 bytes for the worker_message description, 15,983 before; +34 bytes, 15,949 before (the plan spawn takes model and effort); 15,969 before the memory_store namespace words lost project_writes; worker_wait left the listing (retired; -952 bytes, 17,214 before); status steps_since: +116 bytes, 17,098 before; the listings are this run (task_list and status say so: +43 bytes; 17,055 before); memory_timeline, memory_list and memory_delete left the orchestrator listing (17,997 before; worker listing unchanged at 3,557); ADR 0010 amendment 27 (PROPOSED, the plan build share): 17,961 before it; (amendment 26, the plan review list): 17,889 before it; 17,272 before task_list named blocked_by and worker_last_reply named doing, 16,902 before merge_checks on task_create, 15,855 before the description covered a run with no plan, 15,790 before a plan field could be null, 15,760 before the follow_up plan field, 15,773 before the policy description named the escalation and the run plan, 15,648 before the build plan field, 15,507 before the short-check default and what only the check reports, 15,416 before worker_wait became a short check (ADR 0037 amendment 7), 15,412 before re_review joined the directive, 15,330 before the directive policy wording, 15,186 before the policy manager clause, 15,148 before the researcher clause, 14,562 before the task_create policy field, 14,376 before the user-branch merge arguments, 13,784 before the fix_notice wording, 13,803 before task_list stopped naming rev, 13,725 before the integrate-check budget wording, 13,431 before integrate checks, 13,213 before the queued-evaluation wording, 13,018 before the follow-up wording, 14,530 before the wording audit (permission tools unlisted without the run lever, refusal clauses cut), 14,236 before the task_create amend and tree_of, 14,185 before the task_create base, 13,982 before the lean replies, 13,921 before ADR 0060 judged heads, 13,827 before ADR 0060, 13,728 before the integration state, 13,360 before the compact task views, 13,321 before ADR 0059, 9,900 before ADR 0053 and ADR 0054
  assert.deepStrictEqual(tools.toolsFor('worker', { notes: false }), tools.toolsFor('worker'));
  // A notes run lists memory_store with the note's fields and not memory_verify, then memory_summaries, memory_note_refutation, memory_report and memory_held_note (summaries-listing.test.cjs).
  const ordinary = tools.toolsFor('orchestrator').filter((t) => t.name !== 'memory_verify');
  assert.deepStrictEqual(tools.toolsFor('orchestrator', { notes: true }).slice(0, -4).map((t) => t.name), ordinary.map((t) => t.name));
  assert.deepStrictEqual(tools.toolsFor('orchestrator', { notes: true }).slice(0, -4).filter((t) => t.name !== 'memory_store'), ordinary.filter((t) => t.name !== 'memory_store'));
});

test('with notes on the worker listing fits its 7,168 byte budget, every ordinary tool still listed, and carries the schema', () => {
  const list = tools.toolsFor('worker', { notes: true });
  const b = bytes(list);
  console.log(`worker listing, notes on: ${list.length} tools, ${b} bytes, budget ${tools.BUDGET.worker}, headroom ${tools.BUDGET.worker - b} (off: ${tools.listingBytes('worker')})`);
  assert.ok(b <= tools.BUDGET.worker, `${b} bytes is over the ${tools.BUDGET.worker} byte budget`);
  assert.ok(b <= 7168, `${b} bytes is over 7,168, the worker budget of ADR 0010 amendment 6`); // not the constant alone, so raising it is seen here
  // Pinned at its measured size (5,638 before the three old memory tools left it): 2,191 bytes are left, so any growth makes its author re-measure here.
  assert.strictEqual(b, 4977, `the notes-on worker listing is ${b} bytes, not the 4,977 last measured; re-measure and re-pin with the amendment that changes it`);
  const lr = list.find((t) => t.name === 'lease_release');
  assert.deepStrictEqual(lr.inputSchema.required, ['lease_id', 'notes']);
  assert.strictEqual(lr.inputSchema.properties.notes.type, 'array');
  assert.deepStrictEqual(lr.inputSchema.properties.notes.items.properties.basis.enum, ['observed', 'inferred', 'relayed']);
  assert.deepStrictEqual(lr.inputSchema.properties.notes.items.properties.kind.enum, ['lesson', 'flag', 'recurring', 'gotcha']);
  assert.deepStrictEqual(lr.inputSchema.properties.notes.items.required, ['kind', 'title', 'when', 'basis']);
  assert.ok(lr.inputSchema.properties.notes.items.properties.when, 'when is in the schema');
  assert.ok(lr.inputSchema.properties.reported_wrong, 'reported_wrong is in the schema');
  assert.deepStrictEqual(lr.inputSchema.properties.reported_wrong.items.properties.replaced_by.type, ['string', 'null'], 'replaced_by is nullable');
  assert.ok(list.find((t) => t.name === 'memory_note_resolve').inputSchema.properties.resolutions.items.properties.title, 'resolve new takes a changed title');
  assert.ok(list.some((t) => t.name === 'memory_note_resolve'));
  for (const kept of ['memory_store', 'memory_search', 'memory_retrieve', 'lease_release']) assert.ok(list.some((t) => t.name === kept), kept);
  // ADR 0010 amendment 6: no tool is unlisted in a notes run; the notes listing is the ordinary one plus memory_note_resolve and memory_summaries
  const ordinary = tools.toolsFor('worker').map((t) => t.name);
  assert.deepStrictEqual(list.map((t) => t.name), [...ordinary, 'memory_note_resolve', 'memory_summaries']);
  assert.ok(tools.listingBytes('worker', { notes: true }) > tools.listingBytes('worker'));
});

test('validateArgs: with notes on, lease_release without notes is E_ARGS naming it, [] passes; without the flag nothing changes', () => {
  assert.throws(() => tools.validateArgs('lease_release', { lease_id: 'l' }, { notes: true }), (e) => e.code === 'E_ARGS' && e.detail.missing === 'notes');
  assert.doesNotThrow(() => tools.validateArgs('lease_release', { lease_id: 'l', notes: [] }, { notes: true }));
  assert.throws(() => tools.validateArgs('lease_release', { lease_id: 'l', notes: 'x' }, { notes: true }), (e) => e.code === 'E_ARGS');
  assert.doesNotThrow(() => tools.validateArgs('lease_release', { lease_id: 'l' }));
  assert.throws(() => tools.validateArgs('memory_note_resolve', {}), (e) => e.detail.missing === 'resolutions');
  assert.strictEqual(tools.routeOf('memory_note_resolve').method, 'memory.noteResolve');
  assert.strictEqual(tools.allows('worker', 'memory_note_resolve'), true);
  assert.strictEqual(tools.allows('orchestrator', 'memory_note_resolve'), false);
});

test('over the wire: --notes lists the notes schema, no flag does not, and the orchestrator refuses the flag', async () => {
  const on = launch({ role: 'worker', workerId: 'w1', data: sandboxDir('nl-on'), extra: ['--notes'] });
  const off = launch({ role: 'worker', workerId: 'w1', data: sandboxDir('nl-off') });
  try {
    await on.initialize(); await off.initialize();
    const a = await on.list(); const b = await off.list();
    assert.deepStrictEqual(a, tools.toolsFor('worker', { notes: true }));
    assert.deepStrictEqual(b, tools.toolsFor('worker'));
    const missing = await on.call('lease_release', { lease_id: 'l' });
    assert.strictEqual(missing.structuredContent.error, 'E_ARGS');
    assert.match(missing.structuredContent.message, /needs notes/);
    const ok = await on.call('lease_release', { lease_id: 'l', notes: [] });
    assert.strictEqual(ok.isError, false, JSON.stringify(ok));
    const plain = await off.call('lease_release', { lease_id: 'l' });
    assert.strictEqual(plain.isError, false, 'no flag, no requirement');
  } finally { await on.close(); await off.close(); }
  const r = await runArgv(['--role', 'orchestrator', '--run', 'r1', '--data', sandboxDir('nl-orch'), '--notes']);
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /--notes is a worker adapter/);
  assert.ok(BIN);
});

test('the notes schema lists applies_to as an optional field (the worker\'s route to an unchanged file the note is about), and the notes-on worker listing is inside its budget', () => {
  const list = tools.toolsFor('worker', { notes: true });
  const items = list.find((t) => t.name === 'lease_release').inputSchema.properties.notes.items;
  assert.strictEqual(items.properties.applies_to.type, 'array');
  assert.ok(!items.required.includes('applies_to'));
  // The project memory_store states a note's fields (ADR 0047 amendment of 2026-10-22), so the listing is within the ADR 0010 amendment 6 budget and no longer 500 bytes inside it.
  assert.ok(bytes(list) <= tools.BUDGET.worker, `${bytes(list)} bytes`);
  assert.match(tools.toolsFor('orchestrator', { queries: true }).find((t) => t.name === 'worker_spawn').inputSchema.properties.memory_queries.description, /^Up to 4 task lines/);
});

test('over the wire: the orchestrator of a notes run lists no memory_verify and a call to it is E_ROLE naming memory_report; with notes off it is routed', async () => {
  const fs = require('node:fs');
  const FAKE = `${require('./rpc.cjs').ROOT}/tests/mcp/fake-core-knowledge.cjs`;
  const run = async (levers) => {
    const data = sandboxDir('nl-verify');
    fs.writeFileSync(`${data}/memory.db`, '');
    const a = launch({ data, env: { BELAY_FAKE_CORE: FAKE, BELAY_FAKE_LEVERS: levers } });
    try {
      await a.initialize();
      const list = await a.list();
      const res = await a.call('memory_verify', { id: 'n1', status: 'refuted', receipt: 'test:x' });
      return { names: list.map((t) => t.name), res };
    } finally { await a.close(); }
  };
  const on = await run(JSON.stringify({ project: 'acme', notes: true }));
  assert.ok(!on.names.includes('memory_verify') && on.names.includes('memory_report'));
  assert.strictEqual(on.res.isError, true);
  assert.match(JSON.stringify(on.res), /E_ROLE/);
  assert.match(JSON.stringify(on.res), /memory_report/);
  const off = await run(JSON.stringify({ project: 'acme', notes: false }));
  assert.ok(off.names.includes('memory_verify'));
  assert.doesNotMatch(JSON.stringify(off.res), /dispute a note with memory_report/);
});

test('worker_spawn says a researcher has no edit tools, and the orchestrator listing stays inside its budget', () => {
  const spawn = tools.toolsFor('orchestrator').find((t) => t.name === 'worker_spawn');
  assert.match(spawn.inputSchema.properties.agent_type.description, /a researcher has no edit tools by default/);
  assert.ok(tools.listingBytes('orchestrator') <= tools.BUDGET.orchestrator);
});
