'use strict';
require('../helpers/tmp.cjs');
// The levers line of `belay run` names only the memory levers that differ from the defaults; the full block stays in the receipt.

const { test } = require('node:test');
const assert = require('node:assert');
const { memoryText } = require('../../src/cli/run-levers.cjs');
const ML = require('../../src/run/memory-levers.cjs');

test('memory levers: the run line names only the levers that differ from the defaults, with no JSON dump', () => {
  const full = { ...ML.DEFAULTS, project: 'p', notes: true, profile: 'cpu-fast' };
  const text = memoryText({ memory_project: { name: 'p', source: 'folder name p' }, memory_levers: full });
  assert.match(text, /; project p \(derived from folder name p\); memory levers that differ from the defaults: .*notes true/);
  assert.ok(!text.includes('{'), text);
  assert.ok(!/alpha|index_bytes|bottle/.test(text), text);
  assert.ok(Object.keys(full).length > 20, 'the block itself is untouched');
});

test('memory levers: a block that differs only in its project adds nothing, and a lever with an object value is printed as JSON', () => {
  assert.strictEqual(memoryText({ memory_levers: { ...ML.DEFAULTS, project: 'p' } }), '');
  assert.match(memoryText({ memory_levers: { ...ML.DEFAULTS, routing: { a: 1 } } }), /routing \{"a":1\}/);
});
