'use strict';
require('../helpers/tmp.cjs');
// The levers line of `belay run` names only the memory levers that differ from the defaults a run really gets; the full block stays in the receipt.

const { test } = require('node:test');
const assert = require('node:assert');
const { memoryText, parseLevers } = require('../../src/cli/run-levers.cjs');
const ML = require('../../src/run/memory-levers.cjs');

const line = (memory) => memoryText(parseLevers({ memory: { project: 'p', ...memory } }, {}));

test('memory levers: a default run with a project names nothing, though notes and the index resolve on', () => {
  const levers = parseLevers({ memory: { project: 'p' } }, {});
  assert.strictEqual(levers.memory_levers.notes, true);
  assert.strictEqual(levers.memory_levers.first_message_index, true);
  assert.strictEqual(memoryText(levers), '');
});

test('memory levers: turning notes off is named, and so is a config-style lever, with no JSON dump', () => {
  assert.match(line({ notes: false }), /; memory levers that differ from the defaults: .*notes false/);
  const text = line({ alpha: 0.7, profile: 'cpu-fast' });
  assert.match(text, /alpha 0\.7/);
  assert.ok(!text.includes('{'), text);
  assert.ok(!/notes|index_bytes|bottle/.test(text), text);
});

test('memory levers: the project is named on its own, and the block itself keeps every lever', () => {
  const levers = parseLevers({ memory: { project: 'p', alpha: 0.7 } }, {});
  assert.ok(Object.keys(levers.memory_levers).length > 20, 'the block itself is untouched');
  assert.ok(!/ project /.test(memoryText({ ...levers, memory_project: undefined })));
});

test('memory levers: a block with no project is judged against the unresolved defaults, and an object lever prints as JSON', () => {
  assert.strictEqual(memoryText({ memory_levers: { ...ML.DEFAULTS } }), '');
  assert.match(memoryText({ memory_levers: { ...ML.DEFAULTS, routing: { a: 1 } } }), /routing \{"a":1\}/);
});
