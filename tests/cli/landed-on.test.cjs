'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// landed-on.test.cjs — the landed_on setting: the spec's key over run.landed_on in the config over nothing; a bad ref is refused.

const test = require('node:test');
const assert = require('node:assert');
const { resolve } = require('../../src/cli/landed-on.cjs');

test('landed_on: the spec over the config over nothing; an empty or dash-led ref is refused', () => {
  const found = { found: true, path: 'belay.config.json', config: { run: { landed_on: 'origin/main' } } };
  assert.deepStrictEqual(resolve({}, { found: false, config: {} }), { value: null });
  assert.deepStrictEqual(resolve({}, { found: true, path: 'x', config: {} }), { value: null }, 'a config with no run block');
  assert.deepStrictEqual(resolve({}, found), { value: 'origin/main' });
  assert.deepStrictEqual(resolve({ landed_on: 'upstream/trunk' }, found), { value: 'upstream/trunk' });
  for (const bad of ['', '  ', '-x', 7]) assert.match(resolve({ landed_on: bad }, found).error, /landed_on must be a ref/);
  assert.match(resolve({}, { ...found, config: { run: { landed_on: '-x' } } }).error, /run\.landed_on in belay\.config\.json/);
});
