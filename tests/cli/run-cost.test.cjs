'use strict';
require('../helpers/tmp.cjs');
// The cost line at the end of `belay run`: "total" only when every part is reported, and nothing unpriced is shown as $0.

const { test } = require('node:test');
const assert = require('node:assert');

const { costBlock, costLine } = require('../../src/cli/run-cost.cjs');
const { renderText } = require('../../src/cli/run-render.cjs');

const claude = (id, usd) => ({ id, run_id: 'r', substrate: 'claude-code', state: 'stopped', cost_usd: usd });
const coreWith = (rows) => ({ worker: { list: async () => ({ workers: rows }) } });
const ORCH = { orch_cost_usd: 1, orch_turns: 3 };
const line = async (rows, o = {}) => costLine(await costBlock({ core: coreWith(rows), runId: 'r', usage: ORCH, ...o }));

test('every part reported: the line says total and the run render prints it', async () => {
  const block = await costBlock({ core: coreWith([claude('a', 0.25)]), runId: 'r', usage: ORCH });
  assert.match(costLine(block), /^cost: total \$1\.25: /);
  const base = { run_id: 'r', orchestrator: { pid: 1, session_id: 's', turns: 1, exit_code: 0 }, ended_by: 'x', receipt_path: null };
  assert.match(renderText({ ...base, cost: block }), /\ncost: total \$1\.25: /);
});

test('a Codex worker is unknown, never $0: the figure is "at least"', async () => {
  const l = await line([claude('a', 0.5), { id: 'c', run_id: 'r', substrate: 'codex', state: 'stopped', cost_usd: 0 }]);
  assert.match(l, /^cost: at least \$1\.50 /);
  assert.match(l, /1 Codex worker reports no dollars/);
  assert.doesNotMatch(l, /total/);
});

test('an interactive estimate, a cut-short orchestrator and a resumed run are "at least"; a clean worker estimate is "about"', async () => {
  const est = await line([claude('a', 0.5)], { usage: null, estimator: async () => ({ usd: 2, priced: true, partial: false }) });
  assert.match(est, /^cost: at least \$2\.50 .*launched session file only/);
  assert.match(await line([claude('a', 0.25)], { cutShort: true }), /^cost: at least \$1\.25 .*last turn may be unreported/);
  assert.match(await line([claude('a', 0.25)], { thisSessionOnly: true }), /^cost: at least \$1\.25 .*this session only/);
  const row = { ...claude('a', 0.3), cost_estimate: { messages: 2, usd: 0.1, unpriced_models: [], truncated: false } };
  assert.match(await line([row]), /^cost: about \$1\.40 /);
});

test('no cost known is "unknown", and a failed read is named', async () => {
  const c = await costBlock({ core: { worker: { list: async () => { throw new Error('boom'); } } }, runId: 'r', usage: null });
  assert.match(costLine(c), /^cost: unknown /);
  assert.match(costLine(c), /boom/);
});
