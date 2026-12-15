'use strict';
// tests/helpers/locked-default.cjs - loaded by tests/helpers/tmp.cjs into every test-file process, and by the node children a test
// starts (tmp.cjs adds it to NODE_OPTIONS).
//
// belay's `worker_surface` default is `pass` (src/core/surface-default.cjs). Most of the suite was written against the fixed (`locked`)
// launch and tests what that launch does: its argv, its start check, its files. Those tests state the setting here, once, instead of in
// every fixture: this file puts `locked` in the module cache as the value of that one file, so the product's own code runs unchanged
// on a `locked` default. A setting a test gives (`worker_surface: "pass"` or `"locked"`, top level or per type) still decides, as in
// the product. A test of the real default deletes the cache entry before it requires anything of belay's (tests/run/surface-default.test.cjs).
// An adapter that a test starts itself does not load this file: that test names the setting where it builds the adapter's defaults.

const Module = require('node:module');
const path = require('node:path');

const file = path.join(__dirname, '../../src/core/surface-default.cjs');
if (!require.cache[file]) {
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m.exports = 'locked';
  m.loaded = true;
  require.cache[file] = m;
}
