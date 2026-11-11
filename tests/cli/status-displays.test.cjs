'use strict';
require('../helpers/tmp.cjs');
// status-displays.test.cjs — the lines `belay agents` and `belay status` print for who stopped a worker, a worker that went silent, and a paused run.

const { test } = require('node:test');
const assert = require('node:assert');
const BF = require('../../src/cli/belay-facts.cjs');

test('agents: a stopped worker names who stopped it, a silent one since when, and a paused run by whom', () => {
  const now = 1e12;
  assert.deepStrictEqual(BF.doingLines({ stopped_by: 'retire' }, now), ['  stopped by: retire']);
  const l = BF.doingLines({ silent_since: now - 310000, silent_kind: 'assistant' }, now);
  assert.match(l[0], /^  silent since 5m10s ago \(last event assistant\): a model reply is owed and no event has come$/);
  assert.match(BF.pausedLine({ paused_at_ms: Date.now() - 5000, paused_by: 'operator', ended_at_ms: null }), /^run paused \ds ago by operator$/);
  assert.strictEqual(BF.pausedLine({ paused_at_ms: null }), null);
  assert.strictEqual(BF.pausedLine({ paused_at_ms: 5, ended_at_ms: 9 }), null, 'an ended run is not paused');
});

test('status: the same facts as lines under the ladder', () => {
  const lines = BF.statusWorkerLines([{ id: 'w1', stopped_by: 'idle_stop' }, { id: 'w2', silent_since: 1e12 - 61000, silent_kind: 'user' }, { id: 'w3' }], 1e12);
  assert.deepStrictEqual(lines, ['worker w1: stopped by idle_stop', 'worker w2: silent since 1m01s ago (last event user): a model reply is owed and no event has come']);
});

test('the displays are fed by the rows: doingOf carries the silent mark only for a running worker', () => {
  const mark = BF.doingOf({ substrate: 'claude-code', state: 'running', silent_since: 5, silent_kind: 'result' }, null, 0);
  assert.deepStrictEqual([mark.silent_since, mark.silent_kind], [5, 'result']);
  assert.deepStrictEqual(BF.doingOf({ substrate: 'claude-code', state: 'stopped', silent_since: 5 }, null, 0), {});
});
