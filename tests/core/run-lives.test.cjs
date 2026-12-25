'use strict';
require('../helpers/tmp.cjs');
// What the orchestrators of a carried-on run's earlier lives cost, from its run rows: one source for each life, never two, and never $0 for one not known.

const { test } = require('node:test');
const assert = require('node:assert');
const { earlierFrom } = require('../../src/core/run-lives.cjs');

const CLEAN = 'orchestrator ended a turn with no worker mid-turn; stdin closed';
const live = (over = {}) => ({ ended_at: null, revived_epoch: null, orch_cost_usd: null, budget: null, ...over });
const ended = (over = {}) => live({ ended_at: 1, exit_reason: CLEAN, ...over });
const reported = (usd, over = {}) => ended({ orch_cost_usd: usd, orch_turns: 2, ...over });
const counted = (base, last) => JSON.stringify({ orchestrator: { counted: true, usd: base + last, base, last } });
const estimate = (usd, at) => JSON.stringify({ orchestrator: { counted: false, estimate: true, usd, at } });
const figures = (e) => e && [e.sessions, e.usd, e.estimated_usd, e.unknown, e.at_least];

test('each earlier life is counted once: the row its end wrote, else the cumulative budget record, never both', () => {
  assert.strictEqual(earlierFrom([live(), reported(3), reported(3)]), null, 'one life: its two ended rows are one close');
  assert.deepStrictEqual(figures(earlierFrom([live(), reported(3), live(), reported(2), live()])), [2, 5, null, 0, false]);
  assert.deepStrictEqual(figures(earlierFrom([reported(3, { budget: counted(0, 3) }), live({ budget: counted(3, 0) })])), [1, 3, null, 0, false], 'the record holds the same $3');
  // The second life died: its last record holds the first one's $3 and its own $1.
  assert.deepStrictEqual(figures(earlierFrom([reported(3), live({ budget: counted(3, 1) }), live({ revived_epoch: 5, budget: counted(3, 1) })])), [2, 4, null, 0, true]);
});

test('another start of the run is another life even when the pid of the one that died still answers; the orchestrator\'s own attach is not', () => {
  const at = (epoch, written_by, orchestrator_pid, over = {}) => live({ epoch, written_by, orchestrator_pid, ...over });
  const one = [at(1, 'operator', 10), at(2, 'orchestrator', 10), at(2, 'operator', 10)];
  assert.strictEqual(earlierFrom(one), null);
  assert.strictEqual(earlierFrom([at(1, 'orchestrator', 10), at(2, 'operator', 10)]), null, 'its adapter attached first');
  assert.deepStrictEqual(figures(earlierFrom([...one, at(3, 'operator', 20), at(4, 'orchestrator', 20)])), [1, 0, null, 1, true]);
});

test('a life with no figure is not known, a stopped one is a lower bound, and an estimate is kept apart and counted once', () => {
  assert.deepStrictEqual(figures(earlierFrom([live(), live({ revived_epoch: 3 })])), [1, 0, null, 1, true], 'it died and kept no record');
  assert.deepStrictEqual(figures(earlierFrom([reported(0, { orch_turns: 0 }), live()])), [1, 0, null, 1, true], 'no turn finished');
  assert.deepStrictEqual(figures(earlierFrom([reported(3, { exit_reason: 'stopped by belay stop' }), live()])), [1, 3, null, 0, true]);
  // An interactive life ($2 estimated), a headless one ($1 reported) and one with no figure, which both carried the record along: the estimate is counted once.
  assert.deepStrictEqual(figures(earlierFrom([ended({ budget: estimate(2, 77) }), live(), reported(1, { budget: estimate(2, 77) }), live(), ended({ budget: estimate(2, 77) }), live()])), [3, 1, 2, 1, true]);
});
