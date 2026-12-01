'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// no-blocking-wait.test.cjs — ADR 0037 amendment 7: the orchestrator waits by the wake in both modes. Both prompts steer it to end its
// turn and name `status` and `task_list` as the check; neither names a wait tool, and the retired tool leaves no wiring in the adapter.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const flat = (s) => s.replace(/\s+/g, ' ');
const read = (f) => flat(fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8'));

test('the headless prompt waits by the wake: no blocking wait, at most a short check', () => {
  const h = read('orchestrator.md');
  assert.ok(h.includes('To wait for a worker that is working, end your turn: belay wakes you'));
  assert.ok(h.includes('Every result, exception, death and digest you act on reaches you by a wake.'));
  assert.ok(h.includes('only while some worker is mid-turn or, under a plan, belay holds the run for a step'));
  assert.ok(h.includes('check with `mcp__belay__status` and `mcp__belay__task_list`; `status` also shows a worker that is idle without a task and queued messages that were dropped. If the worker is still working, end your turn; do not poll in a loop.'));
  assert.ok(!h.includes('already: true'), 'the prompt does not carry the wait tool\'s answer field');
  assert.ok(!h.includes('worker_wait'),'the prompt does not name the wait tool');
  // A delivered wake is claimed: the prompt does not offer a second source of exceptions or digests.
  assert.ok(!h.includes('returns the same exceptions'), 'no claim that a wait returns what a wake delivered');
  assert.ok(!h.includes('wait on its id'), 'every "wait on its id" is now "end your turn until its wake"');
  assert.ok(!h.includes('wait for the run instead of ending your turn'), 'no advice to hold the run open by waiting');
});

test('the interactive prompt reads the steps no wake showed with status steps_since', () => {
  const t = read('orchestrator-interactive.md');
  assert.ok(t.includes('`mcp__belay__status` with `steps_since` (the last #seq you saw, or 0 for the whole log; while the answer\'s `not_shown` is above 0, call again with its `last_seq`) lists the steps no wake showed or counted.'), 'a check for steps a wake had no room for, not a way to wait');
  assert.ok(!t.includes('worker_wait'), 'the prompt does not name the wait tool');
  assert.ok(t.includes('check with `mcp__belay__status`: it shows a worker that is idle without a task and queued messages that were dropped.'));
  assert.ok(!t.includes('returns the same exceptions'), 'no claim that a wait returns what a wake delivered');
  assert.ok(t.includes('Never call `mcp__belay__status` in a loop.'));
});

test('the retired wait tool leaves nothing behind in the listing or the adapter', () => {
  const tools = require(path.join(ROOT, 'src/mcp/tools.cjs'));
  assert.ok(!tools.toolsFor('orchestrator').some((x) => x.name === 'worker_wait'), 'it is not listed');
  assert.deepStrictEqual(Object.keys(require(path.join(ROOT, 'src/mcp/tools-orchestrator.cjs'))), ['ORCHESTRATOR'], 'no short-check default and no argument helper');
  const src = fs.readFileSync(path.join(ROOT, 'src/mcp/belay-mcp.cjs'), 'utf8');
  assert.ok(!/waitArgs|call-signal|tracked\.confirm/.test(src), 'the adapter has no wait wiring: no argument default, no cancel tracking, no claim to confirm');
  assert.ok(!fs.existsSync(path.join(ROOT, 'src/run/run-wait.cjs')) && !fs.existsSync(path.join(ROOT, 'src/run/call-signal.cjs')), 'the run wait and the call tracker are gone');
});
