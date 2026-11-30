'use strict';
// agents-footer-combined.test.cjs: the footer's combined total counts every agent, the orchestrator included. Only a worker row carries cost_combined_usd (its reported cost plus
// the estimate for messages no result line reported); the orchestrator row carries only cost_usd, and the total used to leave it out.
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`

const test = require('node:test');
const assert = require('node:assert');
const { footerOf, renderText } = require('../../src/cli/cmd-agents.cjs');

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
// A worker row as estimatedCost shapes it: combined = reported + estimate (either may be absent).
const worker = (id, usd, est = null) => ({ id, role: null, cost_usd: usd, cost_estimated: est != null, cost_estimated_usd: est, cost_combined_usd: usd == null && est == null ? null : (usd || 0) + (est || 0) });
const orchestrator = (usd) => ({ id: 'orchestrator', role: 'orchestrator', cost_usd: usd });

test('an orchestrator at 1.1315 and seven workers totalling 5.1767 with a 0.1328 estimate: the combined total is 6.441', () => {
  const workers = [worker('w1', 0.9, 0.1328), worker('w2', 1.1), worker('w3', 0.8), worker('w4', 0.7), worker('w5', 0.6), worker('w6', 0.5), worker('w7', 0.5767)];
  const reported = workers.reduce((s, w) => s + w.cost_usd, 0);
  close(reported, 5.1767);
  const f = footerOf([orchestrator(1.1315), ...workers]);
  close(f.total_cost_combined_usd, 6.441);
  close(f.total_cost_usd, 6.3082); // the reported total already counted the orchestrator
  close(f.total_cost_estimated_usd, 0.1328);
  assert.ok(f.total_cost_combined_usd >= f.total_cost_usd, 'combined is never below reported');
});

test('an orchestrator alone has a combined total; no cost anywhere has none; a worker with no cost is not counted as zero estimate', () => {
  close(footerOf([orchestrator(2.5)]).total_cost_combined_usd, 2.5);
  assert.strictEqual(footerOf([orchestrator(null), worker('w1', null)]).total_cost_combined_usd, null);
  close(footerOf([orchestrator(1), worker('w1', null, 0.5)]).total_cost_combined_usd, 1.5);
});

test('the console footer prints the combined figure with the orchestrator in it', () => {
  const agents = [{ ...orchestrator(1.1315), state: 'ended' }, { ...worker('w1', 1, 0.5), state: 'stopped' }];
  const footer = footerOf(agents);
  const text = renderText({ agents, footer, budget: null });
  assert.match(text, /combined \$2\.6315/);
});
