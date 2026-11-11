'use strict';
require('../helpers/tmp.cjs');
// cost-display.test.cjs — the cost the operator sees: rates for the models in use, a model with no rate left out of a total instead of
// blanking it, rates a user adds in belay.config.json, a budget that says what of the orchestrator it cannot see (and counts an interactive
// orchestrator's transcript estimate, labelled), an in-flight estimate by default, and `belay agents` printing only what it knows.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const UP = require('../../src/core/usage-price.cjs');
const TU = require('../../src/cli/transcript-usage.cjs');
const AC = require('../../src/cli/agents-cost.cjs');
const RB = require('../../src/core/run-budget.cjs');
const { createBudgetGuard } = require('../../src/run/budget-guard.cjs');
const { fillFromTranscript, renderText } = require('../../src/cli/cmd-agents.cjs');

const ROOT = path.resolve(__dirname, '..', '..').split(path.sep).join('/');
const CLI = `${ROOT}/src/cli/belay.cjs`;
const fwd = (p) => String(p).split(path.sep).join('/');
const tmp = (t) => { const d = fwd(fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cost-'))); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const TOK = { input: 1000, output: 2000, cache_read: 10000, cc5m: 3000, cc1h: 5000, cache_creation: 8000 };

test('a: rates for claude-fable-5-2 and claude-mythos-5-2; the sonnet cache read rate follows the model table', () => {
  // 1000 in * 8 + 2000 out * 40 + 10000 read * 0.20 + 3000 5m * 10 + 5000 1h * 16 = 200,000 / 1e6
  near(UP.messageUsd(UP.PRICES, 'claude-fable-5-2', TOK), 0.2);
  near(UP.messageUsd(UP.PRICES, 'claude-mythos-5-2', TOK), 0.2);
  assert.strictEqual(UP.PRICES['claude-sonnet-5-5'].cache_read, 0.10);
  assert.deepStrictEqual(UP.BUILTIN['claude-fable-5-2'], { input: 8, output: 40, cache_read: 0.20, cache_write_5m: 10, cache_write_1h: 16 });
});

const asst = (model, id, u) => `${JSON.stringify({ type: 'assistant', message: { model, id, usage: { input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cache_read, cache_creation_input_tokens: u.cache_creation, cache_creation: { ephemeral_5m_input_tokens: u.cc5m, ephemeral_1h_input_tokens: u.cc1h } } } })}\n`;
function session(t, lines) {
  const d = tmp(t);
  const f = `${d}/projects/p/s.jsonl`;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.join(''));
  return { d, f, root: `${d}/projects` };
}

test('b: a model with no rate does not blank the total: what has a rate is priced, the rest is tokens by model in one wording', (t) => {
  const s = session(t, [asst('claude-opus-5-5', 'a', TOK), asst('claude-future-9', 'b', TOK), asst('claude-future-9', 'c', TOK)]);
  const u = TU.readUsage(s.f, undefined, { projectsRoot: s.root });
  near(u.cost_usd, UP.messageUsd(UP.PRICES, 'claude-opus-5-5', TOK));
  assert.strictEqual(u.cost_partial, true);
  assert.strictEqual(UP.unpricedText(u.unpriced), 'plus 22,000 tokens on claude-future-9, no rate'); // 2 messages x (1000 + 2000 + 10000 + 8000 + 5 more: input, output, read, creation)
  const row = { id: 'orchestrator', model: null, context_tokens: null, cost_usd: null };
  fs.writeFileSync(`${s.d}/run-start.json`, JSON.stringify({ run_id: 'r1', mode: 'interactive', epoch: 1, session_file: s.f }));
  fillFromTranscript(row, s.d, { id: 'r1', epoch: 1 }, { projectsRoot: s.root });
  assert.strictEqual(row.cost_partial, true);
  assert.strictEqual(row.cost_unpriced_text, 'plus 22,000 tokens on claude-future-9, no rate');
  const agent = { ...row, role: 'orchestrator', state: 'alive', display_state: 'idle', cache: null, task: null };
  const footer = { agents: 1, total_cost_usd: row.cost_usd, cost_not_recorded: 0, cost_estimated_agents: 0, as_of_ms: null, unpriced_text: row.cost_unpriced_text, total_in_flight_usd: null };
  const text = renderText({ agents: [agent], footer, budget: null });
  assert.ok(text.includes(`partial: ${row.cost_unpriced_text}`), text);
  assert.ok(text.includes(`(partial: ${row.cost_unpriced_text})`) && /run cost \$[0-9.]+ \(partial: plus 22,000 tokens on claude-future-9, no rate\)/.test(text), text);
  // nothing priced: still no dollars, and the same wording names the tokens
  const only = session(t, [asst('claude-future-9', 'b', TOK)]);
  const u2 = TU.readUsage(only.f, undefined, { projectsRoot: only.root });
  assert.strictEqual(u2.cost_usd, null); assert.strictEqual(u2.cost_partial, false);
});

test('b: the in-flight accumulator and the killed-worker estimate keep what was priced', () => {
  const IF = require('../../src/core/inflight-cost.cjs');
  const a = IF.createAccumulator();
  const line = (model, id) => JSON.stringify({ type: 'assistant', message: { id, model, usage: { input_tokens: 1000000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  a.feed(line('claude-sonnet-5-5', 'm1')); a.feed(line('claude-future-9', 'm2'));
  const s = a.snapshot();
  near(s.usd, 2); assert.deepStrictEqual(s.unpriced_models, ['claude-future-9']);
  const CE = require('../../src/core/cost-estimate.cjs');
  const e = CE.estimateLines([line('claude-sonnet-5-5', 'm1'), line('claude-future-9', 'm2')]);
  near(e.usd, 2); assert.deepStrictEqual(e.unpriced_models, ['claude-future-9']);
});

test('c: a prices block is validated, merged over the built-in table, and shown by belay settings; a bad block refuses a run', (t) => {
  assert.deepStrictEqual(UP.validatePrices({ m: { input: 1, output: 2, cache_read: 0.1 } }).prices.m, { input: 1, output: 2, cache_read: 0.1, cache_write_5m: 1.25, cache_write_1h: 2 });
  for (const [bad, re] of [[{ m: { input: 1, output: 2 } }, /prices\.m\.cache_read is required/], [{ m: { input: -1, output: 2, cache_read: 0 } }, /prices\.m\.input must be a number/], [{ m: { input: 1, output: 2, cache_read: 0, extra: 1 } }, /unknown field "extra"/], [[], /must be an object/], [{ m: 5 }, /prices\.m must be an object/]]) {
    assert.match(UP.validatePrices(bad).error, re);
  }
  try {
    UP.configure({ 'claude-fable-5-2': { input: 1, output: 1, cache_read: 1 }, 'my-model': { input: 3, output: 4, cache_read: 0.3 } });
    assert.strictEqual(UP.PRICES['claude-fable-5-2'].input, 1, 'a config row overrides a built-in one');
    near(UP.messageUsd(UP.PRICES, 'my-model', { input: 1e6, output: 0, cache_read: 0, cc5m: 0, cc1h: 0, cache_creation: 0 }), 3);
  } finally { UP.configure(undefined); }
  assert.strictEqual(UP.PRICES['claude-fable-5-2'].input, 8); assert.strictEqual(UP.PRICES['my-model'], undefined);
  const d = tmp(t);
  fs.mkdirSync(`${d}/.git`);
  fs.writeFileSync(`${d}/belay.config.json`, JSON.stringify({ prices: { 'my-model': { input: 3, output: 4, cache_read: 0.3 } } }));
  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: d, encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, BELAY_MODEL_CACHE: `${d}/.cache` } });
  const shown = run(['settings']);
  assert.match(shown.stdout, /prices \(dollars per million tokens; belay\.config\.json "prices" adds or overrides a model\):/);
  assert.match(shown.stdout, /my-model {2}in \$3 out \$4 read \$0\.3 write 5m \$3\.75 1h \$6 {2}\(config\)/);
  assert.match(shown.stdout, /claude-fable-5-2 {2}in \$8 out \$40 read \$0\.2 write 5m \$10 1h \$16 {2}\(built-in\)/);
  const js = JSON.parse(run(['settings', '--json']).stdout);
  assert.ok(js.prices.rows.some((r) => r.model === 'my-model' && r.source === 'config'));
  fs.writeFileSync(`${d}/belay.config.json`, JSON.stringify({ prices: { 'my-model': { input: 3 } } }));
  const bad = run(['run', '--interactive']);
  assert.strictEqual(bad.status, 2);
  assert.match(bad.stderr, /belay\.config\.json prices: prices\.my-model\.output is required/);
  assert.match(run(['settings']).stdout, /warning: belay\.config\.json prices: prices\.my-model\.output is required.*the built-in table is in force/);
});

const note = (o) => RB.textOf({ limit_usd: 20, spent_usd: 1, unknown_turns: 0, state: 'under', orchestrator: o, orchestrator_note: RB.blockOf({ budget_usd: 20, budget: null, ended_at: null }, { usd: 1, unknown_turns: 0 }, { orchestrator: o }).orchestrator_note, in_flight: null });

test('d: the budget line says what it cannot see of the orchestrator, in one wording', () => {
  const blk = (o) => RB.blockOf({ budget_usd: 20, budget: null, ended_at: null, paused_by: null, paused_at: null }, { usd: 1, unknown_turns: 0 }, o ? { orchestrator: o } : null);
  assert.match(blk(null).orchestrator_note, /^the orchestrator's spend is not counted \(no figure for it has been published yet\)$/);
  assert.strictEqual(blk({ counted: true, estimate: true, usd: 2, partial: false }).orchestrator_note, null);
  const partial = blk({ counted: true, estimate: true, usd: 2, partial: true, unpriced_text: 'plus 22,000 tokens on claude-future-9, no rate' });
  assert.strictEqual(partial.orchestrator_note, "the orchestrator's spend is not fully counted: plus 22,000 tokens on claude-future-9, no rate");
  near(partial.spent_usd, 3);
  assert.match(RB.textOf(partial), /\$2\.00 of it the orchestrator's \(estimate from its transcript\).*; the orchestrator's spend is not fully counted: plus 22,000 tokens on claude-future-9, no rate$/);
  assert.match(RB.textOf(blk({ counted: false, why: 'its session transcript could not be read, so its spend is not counted' })), /not counted \(its session transcript could not be read/);
});

test('d: an interactive orchestrator\'s estimate is recorded and shown, never counted, and never pauses a run', async () => {
  const written = []; const pauses = [];
  const est = { usd: 40, partial: true, priced: true, unpriced: [{ model: 'claude-future-9', messages: 1, tokens: { input: 10 } }], source: 'x' };
  const core = {
    usage: { spend: async () => ({ usd: 1, turns: 1, unknown_turns: 0, first_seq: 1, last_seq: 1, per_worker: {}, per_task: {} }) },
    task: { list: async () => ({ tasks: [] }) },
    run: { get: async () => ({ run: { paused_by: null } }), setBudget: async (a) => { if (a.budget) written.push(JSON.parse(JSON.stringify(a.budget))); return {}; } },
  };
  const g = createBudgetGuard({ core, runId: 'r1', runLimit: 10, interactive: true, orchestratorEstimate: async () => est, pauseRun: async (why) => { pauses.push(why); return { already: false }; } });
  await g.onUsage({});
  await g.settled();
  assert.deepStrictEqual(pauses, [], 'a $40 estimate against a $10 limit does not pause: only the reported $1 is compared');
  const rec = g.state().record.orchestrator;
  assert.deepStrictEqual([rec.counted, rec.estimate, rec.usd, rec.partial], [false, true, 40, true]);
  // no transcript to read: recorded as not counted, still no pause
  const none = createBudgetGuard({ core, runId: 'r1', runLimit: 0.5, interactive: true, orchestratorEstimate: async () => null, pauseRun: async (why) => { pauses.push(why); return { already: false }; } });
  await none.onUsage({}); await none.settled();
  assert.strictEqual(none.state().record.orchestrator.counted, false);
  assert.strictEqual(pauses.length, 1, 'the reported $1 over 90 percent of $0.50 pauses; the reason does not mention the orchestrator');
  assert.ok(!/orchestrator/.test(pauses[0]), pauses[0]);
});

test('d: the budget note for an estimate: "estimated $X is not counted toward the limit"; "not counted" when nothing was priced', () => {
  const blk = (o) => RB.blockOf({ budget_usd: 20, budget: null, ended_at: null, paused_by: null, paused_at: null }, { usd: 1, unknown_turns: 0 }, { orchestrator: o });
  const est = blk({ counted: false, estimate: true, usd: 3, partial: false, priced: true });
  assert.strictEqual(est.orchestrator_note, "the orchestrator's estimated $3.00 is not counted toward the limit");
  near(est.spent_usd, 1);
  assert.match(RB.textOf(est), /^\$1\.00 of \$20\.00 reported \(under\); the orchestrator's estimated \$3\.00 is not counted toward the limit$/);
  const part = blk({ counted: false, estimate: true, usd: 3, partial: true, priced: true, unpriced_text: 'plus 22,000 tokens on claude-future-9, no rate' });
  assert.strictEqual(part.orchestrator_note, "the orchestrator's estimated $3.00 is not counted toward the limit; plus 22,000 tokens on claude-future-9, no rate");
  const none = blk({ counted: false, estimate: true, usd: 0, partial: true, priced: false, unpriced_text: 'plus 22,000 tokens on claude-future-9, no rate' });
  assert.strictEqual(none.orchestrator_note, "the orchestrator's spend is not counted: plus 22,000 tokens on claude-future-9, no rate");
  near(none.spent_usd, 1);
  // S1: with a record that counted nothing, the live reading is the one shown
  const rowWithRecord = { budget_usd: 20, budget: { orchestrator: { counted: false, estimate: true, usd: 1, priced: true } }, ended_at: null, paused_by: null, paused_at: null };
  assert.match(RB.blockOf(rowWithRecord, { usd: 1, unknown_turns: 0 }, { orchestrator: { counted: false, estimate: true, usd: 3, priced: true } }).orchestrator_note, /estimated \$3\.00/);
});

test('e: a live worker\'s turn in flight is estimated from its stream by a read with nothing published, labelled', (t) => {
  const d = tmp(t);
  fs.mkdirSync(`${d}/workers/w1`, { recursive: true });
  const m = (id) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 1000000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  fs.writeFileSync(`${d}/workers/w1/stream.jsonl`, [JSON.stringify({ type: 'system', subtype: 'init' }), m('a'), JSON.stringify({ type: 'result', total_cost_usd: 2 }), JSON.stringify({ type: 'system', subtype: 'init' }), m('b')].join('\n') + '\n');
  const f = AC.localInFlight([{ id: 'w1', substrate: 'claude-code', state: 'running' }, { id: 'w2', substrate: 'claude-code', state: 'dead' }], d);
  near(f.usd, 2); assert.deepStrictEqual(Object.keys(f.by_worker), ['w1']);
  const W = require('../../src/core/inflight-cost.cjs').workerFigures(f, { id: 'w1' });
  assert.deepStrictEqual([W.cost_in_flight_usd, W.cost_in_flight_source], [2, 'in flight (estimate)']);
});

test('f: belay agents prints only what it knows: no "not recorded" role or effort, no window unknown, no "as of" without a time; a spawned worker has its type as role', () => {
  assert.deepStrictEqual(AC.roleFor({ agent_type: 'coder' }, null), { role: 'coder', role_source: 'worker row agent_type (worker_spawn)' });
  assert.strictEqual(AC.roleFor({}, null).role, null);
  assert.strictEqual(AC.roleFor({ agent_type: 'coder' }, { id: 't', acceptance: { verdict: true } }).role, 'reviewer');
  const a = { id: 'w1', role: null, model: 'claude-sonnet-5-5', effort: null, state: 'running', display_state: 'running', cache: null, task: null, context_tokens: 195038, context_window: null, cost_usd: 0, cost_source: 'worker row cost_usd', cost_in_flight_usd: 1.25, cost_in_flight_source: 'in flight (estimate)' };
  const text = renderText({ agents: [a], footer: { agents: 1, total_cost_usd: 0, cost_not_recorded: 0, cost_estimated_agents: 0, as_of_ms: null, unpriced_text: null, total_in_flight_usd: 1.25 }, budget: null });
  assert.ok(!/role not recorded|role null|effort not recorded|effort null|window unknown|as of/.test(text), text);
  assert.ok(text.includes('context 195,038 tokens ') && text.includes('+ $1.25 in flight (estimate)'), text);
  assert.match(text, /run cost \$0\.0000 \+ \$1\.25 in flight \(estimate\) over 1 agents, 0 with cost not recorded\n/);
});

const { openCore } = require('../../src/core/index.cjs');
const SH = require('./stop-helpers.cjs');

async function liveRun(t, { budget = null } = {}) {
  const dir = SH.sandbox();
  t.after(() => SH.cleanup(dir));
  const dataDir = `${dir}/.belay`;
  const core = await openCore({ dataDir, caller: { role: 'orchestrator', run_id: 'run-ifl', pid: process.pid } });
  try {
    await core.run.attach({ adapter_pid: process.pid });
    await core.worker.write({ id: 'wf', substrate: 'claude-code', pid: process.pid, state: 'running', started_at: Date.now() - 1000, cost_usd: 0, turns: 0 });
  } finally { await core.shutdownOwner(); await core.close(); }
  if (budget) {
    const op = await openCore({ dataDir, caller: { role: 'operator', run_id: 'run-ifl', pid: process.pid } });
    try { await op.run.setBudget({ budget_usd: budget }); } finally { await op.shutdownOwner(); await op.close(); }
  }
  fs.mkdirSync(`${dataDir}/workers/wf`, { recursive: true });
  const m = JSON.stringify({ type: 'assistant', message: { id: 'a', model: 'claude-sonnet-5-5', usage: { input_tokens: 1000000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  fs.writeFileSync(`${dataDir}/workers/wf/stream.jsonl`, [JSON.stringify({ type: 'system', subtype: 'init' }), m].join('\n') + '\n');
  return { dir, dataDir };
}
const belay = (dir, dataDir, args) => spawnSync(process.execPath, [CLI, ...args, '--data', dataDir, '--json'], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 60000 });

test('e: belay agents, receipts and status show a live worker\'s in-flight estimate with nothing published (an interactive run publishes none)', async (t) => {
  const { dir, dataDir } = await liveRun(t);
  const ag = JSON.parse(belay(dir, dataDir, ['agents']).stdout);
  const w = ag.agents.find((x) => x.id === 'wf');
  assert.deepStrictEqual([w.cost_in_flight_usd, w.cost_in_flight_source], [2, 'in flight (estimate)']);
  near(ag.footer.total_in_flight_usd, 2);
  const rc = JSON.parse(belay(dir, dataDir, ['receipts']).stdout);
  assert.strictEqual(rc.workers.find((x) => x.id === 'wf').cost_in_flight_usd, 2);
  const st = JSON.parse(belay(dir, dataDir, ['status']).stdout);
  assert.strictEqual(st.workers.find((x) => x.id === 'wf').cost_in_flight_usd, 2);
  assert.match(belay(dir, dataDir, ['agents']).stdout.length ? spawnSync(process.execPath, [CLI, 'agents', '--data', dataDir], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout : '', /\+ \$2\.00? in flight \(estimate\)|\+ \$2 in flight \(estimate\)/);
});

test('f: a healthy interactive orchestrator (alive, no stream) prints no display unknown', () => {
  const a = { id: 'orchestrator', role: 'orchestrator', model: 'claude-opus-5-5', effort: null, state: 'alive', display_state: 'unknown', cache: null, task: null, context_tokens: 5, context_window: null, cost_usd: null };
  const text = renderText({ agents: [a], footer: { agents: 1, total_cost_usd: null, cost_not_recorded: 1, cost_estimated_agents: 0, as_of_ms: null }, budget: null });
  assert.ok(!/display unknown|display /.test(text), text);
  const w = { ...a, id: 'w1', role: 'coder', state: 'running' };
  assert.match(renderText({ agents: [w], footer: { agents: 1, total_cost_usd: null, cost_not_recorded: 1, cost_estimated_agents: 0, as_of_ms: null }, budget: null }), /display unknown/, 'a worker keeps it: that logic is another branch\'s');
});

test('S4: doctor reports a bad prices block as the run does, and belay agents warns that it fell back to the built-in table', async (t) => {
  const { dir, dataDir } = await liveRun(t);
  fs.mkdirSync(`${dir}/.git`, { recursive: true });
  fs.writeFileSync(`${dir}/belay.config.json`, JSON.stringify({ prices: { 'claude-x': { input: '1', output: 1, cache_read: 1 } } }));
  const env = { ...process.env, BELAY_MODEL_CACHE: `${dir}/.cache` };
  const doc = JSON.parse(spawnSync(process.execPath, [CLI, 'doctor', '--json'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).stdout);
  const row = doc.checks.find((c) => c.check === 'prices');
  assert.strictEqual(row.verdict, 'error');
  assert.match(row.evidence, /prices\.claude-x\.input must be a number.*belay run refuses to start/);
  assert.ok(doc.blocking.includes('prices'), JSON.stringify(doc.blocking));
  const ag = spawnSync(process.execPath, [CLI, 'agents', '--json'], { cwd: dir, encoding: 'utf8', windowsHide: true, env });
  assert.match(JSON.parse(ag.stdout).prices_warning, /^belay\.config\.json prices: prices\.claude-x\.input must be a number.*; the built-in price table is in use$/);
  const text = spawnSync(process.execPath, [CLI, 'agents'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).stdout;
  assert.match(text, /warning: belay\.config\.json prices: /);
  fs.writeFileSync(`${dir}/belay.config.json`, JSON.stringify({ prices: { 'claude-x': { input: 1, output: 1, cache_read: 1 } } }));
  assert.strictEqual(JSON.parse(spawnSync(process.execPath, [CLI, 'doctor', '--json'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).stdout).checks.find((c) => c.check === 'prices').verdict, 'ok');
});

test('nits: a flat row for a tiered model is refused; an all-zero row is flagged; the unpriced count leaves out cache reads', () => {
  assert.match(UP.validatePrices({ 'claude-haiku-5-5': { input: 1, output: 1, cache_read: 1 } }).error, /prices\.claude-haiku-5-5 cannot be set: its built-in rate depends on the size of the prompt/);
  const PC = require('../../src/cli/prices-config.cjs');
  const view = PC.rows({ found: true, config: { prices: { free: { input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 } } } });
  try { assert.ok(PC.lines(view).some((l) => /free .*\(config\) all rates are 0: this model is priced at \$0/.test(l))); } finally { UP.configure(undefined); }
  assert.strictEqual(UP.unpricedText([{ model: 'm', tokens: { input: 100, output: 200, cache_read: 1000000, cache_creation: 300 } }]), 'plus 600 tokens on m, no rate');
});

test('B2: the in-flight read is bounded: the end of each stream, 2 MB in all, marked at least when the turn began before it', (t) => {
  const IF = require('../../src/core/inflight-cost.cjs');
  const d = tmp(t);
  const m = (id, extra = '') => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'y'.repeat(900) + extra }], usage: { input_tokens: 1000000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  const head = [JSON.stringify({ type: 'system', subtype: 'init' })];
  const rows = [];
  for (let i = 0; i < 10; i += 1) {
    fs.mkdirSync(`${d}/workers/w${i}`, { recursive: true });
    const lines = head.concat(Array.from({ length: 9000 }, (_, k) => m(`m${k}`))); // about 8 MB, one turn with no result line
    fs.writeFileSync(`${d}/workers/w${i}/stream.jsonl`, lines.join('\n') + '\n');
    rows.push({ id: `w${i}`, substrate: 'claude-code', state: 'running' });
  }
  const f = IF.tailInFlight(rows, d);
  assert.strictEqual(f.partial.length, 10, 'the turn began before the window: every figure is a lower bound');
  const kb = Math.round(IF.TAIL_TOTAL / 10 / 1024);
  assert.ok(Object.values(f.tail).every((n) => n <= IF.TAIL_TOTAL / 10));
  assert.ok(f.usd > 0 && f.usd < 9000 * 2 * 10, 'it prices the part it read');
  const W = IF.workerFigures(f, { id: 'w0' });
  assert.strictEqual(W.cost_in_flight_partial, true);
  assert.match(W.cost_in_flight_partial_why, new RegExp(`^only the last ${kb} KB of its stream was read, so the figure is at least this much$`));
  // a turn that began inside the window is complete, however long the file is before it
  const d2 = tmp(t);
  fs.mkdirSync(`${d2}/workers/a`, { recursive: true });
  const old = Array.from({ length: 3000 }, (_, k) => m(`o${k}`));
  fs.writeFileSync(`${d2}/workers/a/stream.jsonl`, old.concat([JSON.stringify({ type: 'result', total_cost_usd: 1 }), JSON.stringify({ type: 'system', subtype: 'init' }), m('n1'), m('n2')]).join('\n') + '\n');
  const g = IF.tailInFlight([{ id: 'a', substrate: 'claude-code', state: 'running' }], d2);
  near(g.by_worker.a, 4); assert.deepStrictEqual(g.partial, []);
});

test('S7: the receipt names an interactive orchestrator\'s cost as not reported, with the estimate and its time; status says as of', async (t) => {
  const { dir, dataDir } = await liveRun(t, { budget: 20 });
  const at = Date.parse('2026-11-10T12:34:56Z');
  const op = await openCore({ dataDir, caller: { role: 'operator', run_id: 'run-ifl', pid: process.pid } });
  try { await op.run.setBudget({ budget: { counts_in_flight: false, orchestrator: { counted: false, estimate: true, at, usd: 3, partial: false, priced: true } } }); } finally { await op.shutdownOwner(); await op.close(); }
  const rc = JSON.parse(belay(dir, dataDir, ['receipts']).stdout);
  assert.deepStrictEqual([rc.orchestrator.cost_estimated_usd, rc.orchestrator.cost_estimated_at_ms], [3, at]);
  const text = spawnSync(process.execPath, [CLI, 'receipts', '--data', dataDir], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout;
  assert.match(text, /cost not reported \(interactive\): estimated \$3(\.0+)? from its transcript as of 2026-11-10T12:34:56\.000Z/);
  assert.match(text, /the orchestrator's estimated \$3\.00 is not counted toward the limit/); // the receipt clips long lines at 120 columns; status carries the whole note
  const st = spawnSync(process.execPath, [CLI, 'status', '--data', dataDir], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout;
  assert.match(st, /not counted toward the limit \(as of 12:34:56Z\)/);
});

test('receipts for an interactive run with NO budget show the transcript estimate, or say none could be read and point at belay agents', async (t) => {
  const { dir, dataDir } = await liveRun(t);
  const runDir = `${os.tmpdir().split(path.sep).join('/')}/belay-run/run-ifl`;
  fs.mkdirSync(runDir, { recursive: true });
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const c = await openCore({ dataDir, caller: { role: 'operator', run_id: 'run-ifl', pid: process.pid } });
  let epoch;
  try { epoch = (await c.run.list({})).runs.find((r) => r.id === 'run-ifl').epoch; } finally { await c.shutdownOwner(); await c.close(); }
  const cfg = `${dir}/claude-config`;
  const session = `${cfg}/projects/p/s.jsonl`;
  fs.mkdirSync(path.dirname(session), { recursive: true });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: cfg };
  const run = (extra = []) => spawnSync(process.execPath, [CLI, 'receipts', 'run-ifl', '--data', dataDir, ...extra], { cwd: dir, encoding: 'utf8', windowsHide: true, env });
  // marker, no transcript yet
  fs.writeFileSync(`${runDir}/run-start.json`, JSON.stringify({ run_id: 'run-ifl', mode: 'interactive', epoch, session_file: session }));
  const none = run();
  assert.match(none.stdout, /cost not reported \(interactive\): no session transcript could be found; belay agents shows what it can read/);
  assert.match(JSON.parse(run(['--json']).stdout).orchestrator.cost_estimate_unavailable, /^no session transcript could be found; belay agents shows what it can read$/);
  // a priced transcript: 1000 in * 8 + 2000 out * 40 + read + writes = 0.2 (fable-5-2), as the agents row prices it
  fs.writeFileSync(session, asst('claude-fable-5-2', 'a', TOK));
  const text = run().stdout;
  assert.match(text, /cost not reported \(interactive\): estimated \$0\.2(0+)? from its transcript/);
  const j = JSON.parse(run(['--json']).stdout).orchestrator;
  near(j.cost_estimated_usd, 0.2);
  assert.strictEqual(j.cost_estimated_at_ms, null);
  // a run that left no marker is not an interactive run: nothing is invented
  fs.rmSync(`${runDir}/run-start.json`);
  assert.strictEqual(JSON.parse(run(['--json']).stdout).orchestrator.cost_estimated_usd, undefined);
});

test('nit: a complete turn whose start line is exactly at the window start is not marked partial', (t) => {
  const IF = require('../../src/core/inflight-cost.cjs');
  const d = tmp(t);
  fs.mkdirSync(`${d}/workers/a`, { recursive: true });
  const m = (id) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'y'.repeat(9000) }], usage: { input_tokens: 1000000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  const turn = [JSON.stringify({ type: 'system', subtype: 'init' }), m('n1'), m('n2')].join('\n') + '\n';
  const old = Array.from({ length: 120 }, (_, k) => m(`o${k}`)).concat([JSON.stringify({ type: 'result', total_cost_usd: 1 })]).join('\n') + '\n';
  fs.writeFileSync(`${d}/workers/a/stream.jsonl`, old + turn);
  const rows = [{ id: 'a', substrate: 'claude-code', state: 'running' }];
  const exact = IF.tailInFlight(rows, d, { perStream: Buffer.byteLength(turn), total: 1e9 });
  near(exact.by_worker.a, 4); assert.deepStrictEqual(exact.partial, [], 'the init line is the first line of the window: the turn is complete');
  const short = IF.tailInFlight(rows, d, { perStream: Buffer.byteLength(turn) - 5, total: 1e9 });
  assert.deepStrictEqual(short.partial, ['a'], 'a window that starts inside the init line has not seen the turn start');
});

test('orchestratorEstimate: a run-start.json in the folder proves an interactive run only when it names this run and is not from a later epoch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-est-'));
  try {
    const run = { id: 'r1', epoch: 3 };
    const put = (m) => fs.writeFileSync(path.join(dir, 'run-start.json'), JSON.stringify(m));
    assert.strictEqual(AC.orchestratorEstimate(dir, run), null, 'no marker: not an interactive run');
    put({ run_id: 'other', epoch: 3, mode: 'interactive' });
    assert.strictEqual(AC.orchestratorEstimate(dir, run), null, 'a marker for another run proves nothing');
    put({ run_id: 'r1', epoch: 4, mode: 'interactive' });
    assert.strictEqual(AC.orchestratorEstimate(dir, run), null, 'a marker from a later epoch is not this life of the run');
    put({ run_id: 'r1', epoch: 3, mode: 'headless' });
    assert.strictEqual(AC.orchestratorEstimate(dir, run), null, 'a headless marker proves nothing');
    put({ run_id: 'r1', epoch: 3, mode: 'interactive', session_id: 's' });
    const e = AC.orchestratorEstimate(dir, run);
    assert.ok(e && e.unavailable, 'this run\'s marker, with no readable transcript, says so: ' + JSON.stringify(e));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
