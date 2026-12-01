'use strict';
require('../helpers/tmp.cjs');
// waitFor's deadline says "something is wrong", never "the process did not run for a while": the time a stalled or suspended process did not run
// is not the event being late. Each case is also its opposite: an event that never comes still ends in the error.

const test = require('node:test');
const assert = require('node:assert');
const { waitFor } = require('../helpers/wait.cjs');

const stall = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('waitFor: a stall of the whole process longer than the deadline does not spend the deadline', async () => {
  let ready = false;
  // A callback blocks the process for longer than the deadline, then starts the work the wait is for, which needs running time to finish.
  setTimeout(() => { stall(2600); setTimeout(() => { ready = true; }, 400); }, 50);
  const v = await waitFor(() => ready || undefined, { deadlineMs: 1500, label: 'work that starts after a stall' });
  assert.strictEqual(v, true);
});

test('waitFor: an event that never comes still ends in the error at the deadline', async () => {
  const t0 = Date.now();
  await assert.rejects(waitFor(() => false, { deadlineMs: 300, label: 'nothing' }), /timed out after 300 ms waiting for nothing/);
  assert.ok(Date.now() - t0 < 5000, 'it ended at its deadline');
});

test('waitFor: a stall during a wait that never ends is credited once, and the error still comes', async () => {
  setTimeout(() => stall(2600), 50);
  const t0 = Date.now();
  await assert.rejects(waitFor(() => false, { deadlineMs: 600, label: 'nothing after a stall' }), /timed out after 600 ms waiting for nothing after a stall/);
  assert.ok(Date.now() - t0 < 10000, 'it ended soon after the credited stall plus its deadline');
});
