'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// memory-preface-embed.test.cjs — the first-message index uses vector search. When a worker is spawned or relaunched the run
// manager has the store owner embed the task's own text (memory.embedQuery, with the worker id), passes the vectors to
// memory.index, and records one JSON receipt on index_injected: { hybrid, queries: [{ label, ms, ok }], failure? }. A failure
// follows ADR 0034: under `stop` the spawn is refused (the `starting` row written dead, nothing assigned or sent); under
// `continue`, past the spawn's own bound, or when the mode is unknown, the index is keyword-only and the receipt names the
// failure. The embedding time is not the worker's readiness time. The core is a double; the real hybrid ranking is tested in
// tests/core/memory-embed-query.test.cjs.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MP = require('../../src/run/memory-preface.cjs');
const { createRunManager } = require('../../src/run/index.cjs');
const { createFakeCore } = require('./fake-core.cjs');
const { cleanup } = require('../core/helpers.cjs');

const PROMPT = 'implement the thing';
const FAKE = path.join(__dirname, 'fakes', 'fake-claude.cjs').replace(/\\/g, '/');

const okQuery = (label = 'task', ms = 37) => ({ label, ok: true, ms, query_embedding: [0, 1, 0], embedding_model: 'stub', dim: 3 });
const okEmbed = async () => ({ queries: [okQuery()], on_embedder_failure: 'required', embed_ms: 37 });
const failEmbed = (mode, over = {}) => async () => ({ queries: [{ label: 'task', ok: false, ms: 12, code: 'E_MODEL_ABSENT', message: 'the model is gone', cause: 'dead', embedder: true, ...over }], on_embedder_failure: mode, embed_ms: 12 });

function makeCore({ embed, index } = {}) {
  const calls = [];
  const events = [];
  const core = {
    memory: {
      events: async () => ({ events: [] }),
      recordEvent: async (a) => { calls.push({ method: 'recordEvent', args: a }); events.push(a); return a; },
      index: index || (async (a) => {
        calls.push({ method: 'index', args: a });
        const vec = (a.query_embeddings || []).length > 0;
        return { text: 'INDEX a b', bytes: 9, row_ids: ['a', 'b'], dropped: 0, over_budget: false, sha256: 'f'.repeat(64), relevance: { semantic: vec ? 'ran' : 'not_requested', keyword: 'ran', semantic_contributed: vec } };
      }),
    },
  };
  if (embed) core.memory.embedQuery = async (a) => { calls.push({ method: 'embedQuery', args: a }); return embed(a); };
  return { core, calls, events };
}
const ctxOf = (core, levers) => ({ core, runId: 'run-x', memoryLevers: { first_message_index: true, index_bytes: 900, project: 'proj', ...levers } });
const W = () => ({ id: 'w1', taskId: 't1' });
const names = (calls) => calls.map((c) => c.method);
const detail = (ev) => JSON.parse(ev.message);

test('the index passes the task text\'s vector with its label and model; the receipt says hybrid with each query\'s time', async () => {
  const { core, calls, events } = makeCore({ embed: okEmbed });
  const text = await MP.memoryPreface(W(), ctxOf(core), PROMPT);
  assert.strictEqual(text, 'INDEX a b\n\n');
  const emb = calls.find((c) => c.method === 'embedQuery').args;
  assert.deepStrictEqual(emb, { task_id: 't1', worker_id: 'w1', timeout_ms: MP.SPAWN_EMBED_MS }, 'the task is named, never its text: the core reads it');
  const idx = calls.find((c) => c.method === 'index').args;
  assert.deepStrictEqual(idx.query_embeddings, [{ vector: [0, 1, 0], model: 'stub', label: 'task' }]);
  assert.strictEqual(idx.query, PROMPT, 'the keyword side keeps the prompt');
  assert.deepStrictEqual(names(calls), ['embedQuery', 'index', 'recordEvent'], 'the embedding is made before the index is asked');
  assert.strictEqual(events[0].kind, 'index_injected');
  assert.strictEqual(events[0].ok, 1);
  assert.deepStrictEqual(detail(events[0]), { hybrid: true, queries: [{ label: 'task', ms: 37, ok: true }] });
});

test('a relaunch (no prompt) embeds the same task text, so a resumed worker gets a hybrid index', async () => {
  const { core, calls, events } = makeCore({ embed: okEmbed });
  const out = await MP.relaunch(W(), ctxOf(core), 'resume line');
  assert.match(out, /INDEX a b/);
  assert.deepStrictEqual(calls.find((c) => c.method === 'embedQuery').args.task_id, 't1');
  assert.strictEqual(calls.find((c) => c.method === 'index').args.query, undefined);
  assert.strictEqual(detail(events[0]).hybrid, true);
});

test('the worker\'s own extra queries are sent along when it has them, and are none today', async () => {
  const w = { ...W(), indexQueries: ['release checklist', { label: 'dates', text: 'calendar bug' }] };
  const { core, calls } = makeCore({ embed: async () => ({ queries: [okQuery(), okQuery('extra:1', 5), okQuery('dates', 6)], on_embedder_failure: 'required', embed_ms: 48 }) });
  await MP.memoryPreface(w, ctxOf(core), PROMPT);
  assert.deepStrictEqual(calls.find((c) => c.method === 'embedQuery').args.extra_texts, ['release checklist', { label: 'dates', text: 'calendar bug' }], 'each sent as the plain line, with no Task: prefix');
  assert.strictEqual(calls.find((c) => c.method === 'index').args.query_embeddings.length, 3);
  assert.strictEqual(calls.find((c) => c.method === 'recordEvent').args.message.includes('"extra:1"'), true);
  const none = makeCore({ embed: okEmbed });
  await MP.memoryPreface(W(), ctxOf(none.core), PROMPT);
  assert.strictEqual('extra_texts' in none.calls.find((c) => c.method === 'embedQuery').args, false);
});

test('the notes index is embedded the same way: the lever changes which index the core builds, not the call', async () => {
  const { core, calls, events } = makeCore({ embed: okEmbed });
  await MP.memoryPreface(W(), ctxOf(core, { notes: true }), PROMPT);
  assert.strictEqual(calls.find((c) => c.method === 'index').args.query_embeddings.length, 1);
  assert.strictEqual(detail(events[0]).hybrid, true);
});

test('required: preface refuses the spawn with E_PAUSED, assigns nothing, records ok 0 with the code, and builds no keyword index', async () => {
  const { core, calls, events } = makeCore({ embed: failEmbed('required') });
  core.task = { assign: async () => { calls.push({ method: 'task.assign' }); } };
  const w = W();
  await assert.rejects(MP.preface(w, ctxOf(core), PROMPT), (e) => e.code === 'E_PAUSED' && e.detail.code === 'E_MODEL_ABSENT' && /spawn the task again with a NEW worker id/.test(e.message));
  assert.deepStrictEqual(names(calls), ['embedQuery', 'recordEvent'], 'no assignment, no index');
  assert.strictEqual(events[0].ok, 0);
  assert.strictEqual(events[0].code, 'E_MODEL_ABSENT');
  assert.deepStrictEqual(detail(events[0]), { hybrid: false, queries: [{ label: 'task', ms: 12, ok: false }], failure: { code: 'E_MODEL_ABSENT', message: 'the model is gone' } });
  assert.strictEqual(w.lastError.where, 'memory.embedQuery');
});

test('required at a relaunch injects nothing and records ok 0 (the run is pausing; the resume relaunches)', async () => {
  const { core, calls, events } = makeCore({ embed: failEmbed('required') });
  const out = await MP.relaunch(W(), ctxOf(core), 'resume line');
  assert.strictEqual(out, 'resume line');
  assert.ok(!names(calls).includes('index'));
  assert.strictEqual(events[0].ok, 0);
});

test('keyword: the index is keyword-only and the receipt names the failure by code', async () => {
  const { core, calls, events } = makeCore({ embed: failEmbed('keyword') });
  const text = await MP.memoryPreface(W(), ctxOf(core), PROMPT);
  assert.strictEqual(text, 'INDEX a b\n\n', 'the run goes on with a keyword index');
  assert.strictEqual('query_embeddings' in calls.find((c) => c.method === 'index').args, false);
  assert.strictEqual(events[0].ok, 1);
  assert.deepStrictEqual(detail(events[0]), { hybrid: false, queries: [{ label: 'task', ms: 12, ok: false }], failure: { code: 'E_MODEL_ABSENT', message: 'the model is gone' } });
});

test('the spawn\'s own bound is an embedder failure: required refuses the spawn, keyword goes keyword-only, off turns memory off', async () => {
  const bound = (mode) => failEmbed(mode, { code: 'E_EMBED_BOUND', message: 'the 12000 ms bound passed', cause: 'timeout', embedder: true, timed_out: true });
  // required: the owner's hook paused the run, so the spawn is refused with the bound named
  const req = makeCore({ embed: bound('required') });
  await assert.rejects(MP.preface(W(), ctxOf(req.core), PROMPT), (e) => e.code === 'E_PAUSED' && e.detail.code === 'E_EMBED_BOUND');
  assert.strictEqual(req.events[0].ok, 0);
  assert.strictEqual(req.events[0].code, 'E_EMBED_BOUND');
  // keyword: the index is keyword-only and the receipt names the bound
  const kw = makeCore({ embed: bound('keyword') });
  assert.strictEqual(await MP.memoryPreface(W(), ctxOf(kw.core), PROMPT), 'INDEX a b\n\n');
  assert.strictEqual(kw.events[0].ok, 1);
  assert.strictEqual(detail(kw.events[0]).failure.code, 'E_EMBED_BOUND');
  assert.strictEqual(detail(kw.events[0]).hybrid, false);
});

test('off: after an embedder failure the run\'s memory is off, so no index is built, and it is recorded', async () => {
  for (const r of [failEmbed('off'), async () => ({ queries: [], on_embedder_failure: 'off', memory_off: true, embed_ms: 0 })]) {
    const { core, calls, events } = makeCore({ embed: r });
    const w = { id: 'w1', taskId: 't1' };
    const out = await MP.preface(w, { ...ctxOf(core), core: { ...core, task: { assign: async () => {} }, continuity: { resumeLine: async () => ({ text: '' }) } } }, PROMPT);
    require('../../src/run/spawn-move.cjs').release(w); // the manager gives the task's place in the lease-move queue back when the start ends; a caller of preface alone does
    assert.strictEqual(out, '', 'no index text');
    assert.ok(!names(calls).includes('index'), 'memory.index is not asked');
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].ok, 1);
    assert.strictEqual(events[0].bytes, 0);
    assert.strictEqual(detail(events[0]).memory, 'off');
  }
});

test('a call that failed outright is recorded and keyword-only; E_ROLE says the run manager has no harness view', async () => {
  const lost = makeCore({ embed: async () => { const e = new Error('owner lost'); e.code = 'E_OWNER_LOST'; throw e; } });
  assert.strictEqual(await MP.memoryPreface(W(), ctxOf(lost.core), PROMPT), 'INDEX a b\n\n');
  assert.strictEqual(detail(lost.events[0]).failure.code, 'E_OWNER_LOST');
  const role = makeCore({ embed: async () => { const e = new Error('belongs to the harness channel'); e.code = 'E_ROLE'; throw e; } });
  assert.strictEqual(await MP.memoryPreface(W(), ctxOf(role.core), PROMPT), 'INDEX a b\n\n', 'a wiring fault never stops the run');
  const f = detail(role.events[0]).failure;
  assert.strictEqual(f.code, 'E_ROLE');
  assert.match(f.message, /no harness view.*not an embedder failure/);
});

test('hybrid is true only when a semantic list contributed: a vector the core could not use, or no embedded rows, is keyword-only', async () => {
  const unusable = makeCore({
    embed: okEmbed,
    index: async () => ({ text: 'INDEX a', bytes: 7, row_ids: ['a'], dropped: 0, over_budget: false, sha256: 'f'.repeat(64), relevance: { semantic: { code: 'E_MODEL', message: 'bound to another model' }, keyword: 'ran', semantic_contributed: false } }),
  });
  await MP.memoryPreface(W(), ctxOf(unusable.core), PROMPT);
  assert.deepStrictEqual(detail(unusable.events[0]), { hybrid: false, queries: [{ label: 'task', ms: 37, ok: true }], failure: { code: 'E_MODEL', message: 'bound to another model' } });
  const empty = makeCore({
    embed: okEmbed,
    index: async () => ({ text: 'INDEX a', bytes: 7, row_ids: ['a'], dropped: 0, over_budget: false, sha256: 'f'.repeat(64), relevance: { semantic: 'ran', keyword: 'ran', semantic_contributed: false, semantic_lists: [{ label: 'task', matched: 0 }] } }),
  });
  await MP.memoryPreface(W(), ctxOf(empty.core), PROMPT);
  assert.strictEqual(detail(empty.events[0]).hybrid, false, 'a new project with no embedded rows is keyword-only');
  assert.strictEqual(detail(empty.events[0]).failure, undefined);
});

test('memory off, no project, or no task and no extra query: nothing is embedded', async () => {
  for (const [levers, w] of [
    [{ first_message_index: false }, W()],   // the lever is off: no memory call at all
    [{ project: null }, W()],                // no project
    [{}, { id: 'w2' }],                      // no task, no extra query
  ]) {
    const { core, calls } = makeCore({ embed: okEmbed });
    await MP.memoryPreface(w, ctxOf(core, levers), PROMPT);
    assert.ok(!names(calls).includes('embedQuery'), JSON.stringify(levers));
  }
  const off = makeCore({ embed: okEmbed });
  await MP.memoryPreface(W(), ctxOf(off.core, { first_message_index: false }), PROMPT);
  assert.deepStrictEqual(off.calls, [], 'with the index off no memory call is made');
});

test('a core without memory.embedQuery (a test double) builds the same keyword index it always did', async () => {
  const { core, calls, events } = makeCore();
  const text = await MP.memoryPreface(W(), ctxOf(core), PROMPT);
  assert.strictEqual(text, 'INDEX a b\n\n');
  assert.deepStrictEqual(names(calls), ['index', 'recordEvent']);
  assert.deepStrictEqual(detail(events[0]), { hybrid: false, queries: [] });
});

// ---- through the run manager --------------------------------------------------------------------------------------
function sandbox() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-preface-embed-'));
  fs.mkdirSync(path.join(d, 'wt'), { recursive: true });
  return { data: d.replace(/\\/g, '/'), worktree: path.join(d, 'wt').replace(/\\/g, '/') };
}
function managed(embed) {
  const core = createFakeCore({ runId: 'run-fake', resumeLineText: 'resume' });
  const events = [];
  core.run = { get: async () => ({ run: { memory_levers: JSON.stringify({ first_message_index: true, project: 'proj' }) } }) };
  core.memory.index = async () => ({ text: 'INDEX a', bytes: 7, row_ids: ['a'], dropped: 0, over_budget: false, sha256: 'f'.repeat(64), relevance: { semantic: 'ran', keyword: 'ran', semantic_contributed: true } });
  core.memory.events = async () => ({ events: [] });
  core.memory.recordEvent = async (a) => { events.push(a); return a; };
  core.memory.embedQuery = embed;
  return { core, events };
}
async function withManager(embed, fn) {
  const sb = sandbox();
  const { core, events } = managed(embed);
  const m = createRunManager({ core, dataDir: sb.data, runId: 'run-fake', paths: { claudeExe: FAKE, codexExe: FAKE, userSettings: path.join(__dirname, 'fixtures', 'user-settings.json') } });
  try { return await fn(m, sb, core, events); } finally { try { await m.shutdown(); } catch { /* best effort */ } cleanup(sb.data); }
}

test('through the manager under required: the spawn is refused, the starting row is written dead, and no worker process is launched', async () => {
  await withManager(failEmbed('required'), async (m, sb, core, events) => {
    await assert.rejects(m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: 'w1', task_id: 't1' }), (e) => e.code === 'E_PAUSED');
    const states = core.calls.filter((c) => c.method === 'worker.write').map((c) => c.args.state);
    assert.deepStrictEqual(states, ['starting', 'dead']);
    assert.ok(!core.calls.some((c) => c.method === 'task.assign' && !c.args.check_only), 'the task was not assigned (only the spawn own check_only reservation was made)');
    assert.strictEqual(events[0].ok, 0);
    assert.strictEqual(m._worker('w1').launchFailed, true);
    assert.ok(!m._worker('w1').pid, 'nothing was launched');
  });
});

test('through the manager, a fatal embedder failure keeps its own message: no second "spawn again" instruction is appended and the record stays', async () => {
  await withManager(failEmbed('required', { code: 'E_MODEL_CHANGED', cause: 'canary' }), async (m, sb) => {
    await assert.rejects(m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: 'w1', task_id: 't1' }), (e) => {
      assert.strictEqual(e.code, 'E_PAUSED');
      assert.strictEqual(e.detail.cause, 'embedder_failure');
      assert.match(e.message, /Do not spawn again/);
      assert.doesNotMatch(e.message, /NEW worker id/);
      assert.doesNotMatch(e.message, /its starting row was written dead/);
      return true;
    });
    assert.strictEqual(m._worker('w1').launchFailed, true, 'the embedder path keeps the worker record, as before');
  });
});

test('through the manager: the embedding time is the harness wait, not part of ready_ms', async () => {
  // The stub takes real time and records it itself. total = the whole spawn; ready_ms starts after the embed, so what is left of
  // the total once ready_ms is taken off is at least the embed's own time. Were the embed counted in ready_ms, that remainder would be
  // only the little work before the embed. No absolute bound is asserted.
  let embedStart = 0, embedEnd = 0;
  const slow = async () => {
    embedStart = Date.now();
    await new Promise((r) => setTimeout(r, 400));
    embedEnd = Date.now();
    return { queries: [okQuery()], on_embedder_failure: 'required', embed_ms: embedEnd - embedStart };
  };
  await withManager(slow, async (m, sb, core, events) => {
    const t0 = Date.now();
    const row = await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: 'w1', task_id: 't1' });
    const total = Date.now() - t0;
    assert.ok(embedEnd > 0, 'the spawn waited for the embedding');
    assert.ok(total - row.ready_ms >= embedEnd - embedStart, `total ${total} - ready_ms ${row.ready_ms} must hold the ${embedEnd - embedStart} ms embed`);
    assert.strictEqual(detail(events[0]).queries[0].ok, true);
  });
});

test('the message of a refused spawn names the cause plainly and says to spawn again with a NEW worker id after the resume', async () => {
  const { core } = makeCore({ embed: failEmbed('required') });
  const w = W();
  await assert.rejects(MP.preface(w, ctxOf(core), PROMPT), (e) => {
    assert.strictEqual(e.code, 'E_PAUSED');
    assert.match(e.message, /worker w1 was not launched/);
    assert.match(e.message, /E_MODEL_ABSENT: the model is gone/);
    assert.match(e.message, /the run is pausing/);
    assert.match(e.message, /After the resume, spawn the task again with a NEW worker id/);
    assert.strictEqual(e.detail.run_ending, false);
    return true;
  });
});

test('when the guard ENDS the run (a canary or E_MODEL_CHANGED), the refused spawn says so and not "pausing"', async () => {
  for (const over of [{ code: 'E_MODEL_CHANGED', cause: 'canary' }, { code: 'E_TIMEOUT', cause: 'canary' }]) {
    const { core } = makeCore({ embed: failEmbed('required', over) });
    await assert.rejects(MP.preface(W(), ctxOf(core), PROMPT), (e) => {
      assert.strictEqual(e.code, 'E_PAUSED');
      assert.match(e.message, /ENDING the run, not pausing it/);
      assert.match(e.message, /Do not spawn again/);
      assert.doesNotMatch(e.message, /the run is pausing|NEW worker id/);
      assert.strictEqual(e.detail.run_ending, true);
      return true;
    });
  }
});


// ---- the orchestrator's situation lines: worker_spawn memory_queries ---------------------------------------------------

test('through the manager: memory_queries reach memory.embedQuery as extra_texts, beside the task', async () => {
  const seen = [];
  const embed = async (a) => { seen.push(a); return { queries: [okQuery(), okQuery('extra:1', 5), okQuery('extra:2', 5)], on_embedder_failure: 'required', embed_ms: 20 }; };
  await withManager(embed, async (m, sb, core) => {
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: 'w1', task_id: 't1', memory_queries: ['add or number a migration', '  dedupe   email addresses '] });
    assert.deepStrictEqual(seen[0].extra_texts, ['add or number a migration', 'dedupe email addresses'], 'trimmed task lines, in order, plain');
    assert.strictEqual(seen[0].task_id, 't1');
    assert.deepStrictEqual(m._worker('w1').indexQueries, ['add or number a migration', 'dedupe email addresses'], 'kept as written');
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: 'w2', task_id: 't1' });
    assert.ok(!('extra_texts' in seen[1]), 'none given, none sent');
  });
});

test('memory_queries are refused before anything is written: more than 4, a blank line, a line over 160 bytes', async () => {
  await withManager(okEmbed, async (m, sb, core) => {
    const spawn = (memory_queries, id) => m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: id, task_id: 't1', memory_queries });
    await assert.rejects(spawn(['a', 'b', 'c', 'd', 'e'], 'q1'), (e) => e.code === 'E_ARGS' && /at most 4/.test(e.message));
    await assert.rejects(spawn(['ok', '   '], 'q2'), (e) => e.code === 'E_ARGS' && /memory_queries\[1\]/.test(e.message));
    await assert.rejects(spawn(['x'.repeat(161)], 'q3'), (e) => e.code === 'E_ARGS' && /161 bytes/.test(e.message));
    await assert.rejects(spawn('not a list', 'q4'), (e) => e.code === 'E_ARGS');
    assert.ok(!core.calls.some((c) => c.method === 'worker.write'), 'no row was written for a refused spawn');
    const T = require('../../src/mcp/tools.cjs');
    assert.doesNotThrow(() => T.validateArgs('worker_spawn', { substrate: 'claude-code', worktree: '/w', prompt: 'p', memory_queries: ['a'] }));
  });
});

test('an index that dropped its vector lists, or was refused for its work, writes an index_bound event that status counts', async () => {
  const dropped = makeCore({ embed: okEmbed, index: async () => ({ text: 'INDEX a', bytes: 7, row_ids: ['a'], dropped: 0, over_budget: false, sha256: 'f'.repeat(64), candidates: { degraded: { dropped: ['vector lists'], reason: 'the index passed its time bound during the vector sweep of project/p', bound_ms: 1500, elapsed_ms: 1600 } }, relevance: { semantic_contributed: false } }) });
  await MP.memoryPreface(W(), ctxOf(dropped.core), PROMPT);
  const ev = dropped.events.find((e) => e.kind === 'index_bound');
  assert.ok(ev, 'recorded');
  assert.deepStrictEqual([ev.ok, ev.code], [0, 'E_INDEX_BOUND']);
  assert.strictEqual(detail(ev).refused, false);
  assert.deepStrictEqual(detail(ev).dropped, ['vector lists']);
  const refused = makeCore({ embed: okEmbed, index: async () => { const e = new Error('over the fixed work cap'); e.code = 'E_INDEX_BOUND'; throw e; } });
  const notice = await MP.memoryPreface(W(), ctxOf(refused.core), PROMPT);
  assert.match(notice, /^NO NOTE INDEX WAS INJECTED/, 'the first message says so plainly');
  assert.match(notice, /E_INDEX_BOUND: over the fixed work cap/, 'and why');
  assert.match(notice, /memory_search/, 'and what to do');
  assert.match(notice, /not a pause/);
  const semantic = makeCore({ embed: okEmbed, index: async () => { const e = new Error('a query vector could not be compared (E_MODEL: x)'); e.code = 'E_SEMANTIC_REQUIRED'; throw e; } });
  assert.match(await MP.memoryPreface(W(), ctxOf(semantic.core), PROMPT), /^NO NOTE INDEX WAS INJECTED.*E_SEMANTIC_REQUIRED/);
  const sev = semantic.events.find((e) => e.kind === 'index_bound');
  assert.ok(sev && sev.code === 'E_SEMANTIC_REQUIRED' && detail(sev).refused === true, 'counted by status as well');
  const other = makeCore({ embed: okEmbed, index: async () => { throw new Error('boom'); } });
  assert.strictEqual(await MP.memoryPreface(W(), ctxOf(other.core), PROMPT), '', 'any other failure keeps the empty index');
  const rev = refused.events.find((e) => e.kind === 'index_bound');
  assert.ok(rev && detail(rev).refused === true, 'a refusal is recorded as such');
  assert.ok(refused.events.some((e) => e.kind === 'index_injected' && e.ok === 0), 'and the usual failed receipt stands');
});

test('a plan-spawned worker: the orchestrator never calls worker_spawn with memory_queries, the task carries the lines, and the first message holds the index built from them', async () => {
  const TASK_LINES = ['stop --at just after midnight', 'lib/timer.js start and stop'];
  const seenEmbed = [], seenIndex = [];
  // The double does what the core does: with no extra_texts it embeds the task's own lines, labelled q:N, beside the spec.
  const embed = async (a) => {
    seenEmbed.push(a);
    const lines = a.extra_texts ? [] : TASK_LINES;
    return { queries: [okQuery(), ...lines.map((_, i) => okQuery(`q:${i + 1}`, 5))], on_embedder_failure: 'required', embed_ms: 20 };
  };
  await withManager(embed, async (m, sb, core) => {
    core.memory.index = async (a) => {
      seenIndex.push(a);
      const labels = (a.query_embeddings || []).map((q) => q.label);
      return { text: `INDEX from ${labels.join(',')}`, bytes: 9, row_ids: ['a'], dropped: 0, over_budget: false, sha256: 'f'.repeat(64), relevance: { semantic_contributed: true } };
    };
    // what the plan executor's spawn passes: no memory_queries
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, task_id: 't1', agent_type: 'coder', worker_id: 'bld-1' });
    assert.ok(!('extra_texts' in seenEmbed[0]), 'no extra texts were sent');
    assert.deepStrictEqual(seenIndex[0].query_embeddings.map((q) => q.label), ['task', 'q:1', 'q:2']);
    assert.match(m._worker('bld-1').firstMessage, /INDEX from task,q:1,q:2/);
  });
});

test('an index embed that timed out never refuses the spawn, even under required: the worker starts, and the receipt names the time-out', async () => {
  const timedOut = async () => ({ queries: [{ label: 'task', ok: false, ms: 6003, code: 'E_EMBED_BOUND', message: 'the share passed', timed_out: true, embedder: false }, okQuery('q:1', 40)], on_embedder_failure: 'required', embed_ms: 6043 });
  await withManager(timedOut, async (m, sb, core, events) => {
    await m.spawn({ substrate: 'claude-code', worktree: sb.worktree, prompt: PROMPT, worker_id: 'w1', task_id: 't1' });
    assert.ok(!m._worker('w1').launchFailed);
    assert.ok(m._worker('w1').pid, 'the worker was launched');
    assert.match(m._worker('w1').firstMessage, /INDEX a/);
    const d = JSON.parse(events[0].message);
    assert.deepStrictEqual(d.queries, [{ label: 'task', ms: 6003, ok: false, timed_out: true, code: 'E_EMBED_BOUND' }, { label: 'q:1', ms: 40, ok: true }]);
    assert.strictEqual(events[0].ok, 1);
  });
});
