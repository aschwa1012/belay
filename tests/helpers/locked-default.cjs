'use strict';
// tests/helpers/locked-default.cjs - required by a test file that is about the fixed (`locked`) launch, before anything of belay's.
//
// The suite runs on the product's own `worker_surface` default, `pass` (src/core/surface-default.cjs). A file that tests what the
// locked launch does (its argv, its start check, its files) and names no setting in its fixtures requires this one: it puts `locked`
// in the module cache as the value of that one file, so the product's own code runs unchanged on a `locked` default, here and in the
// node children the file starts. A setting a test gives (`worker_surface`, top level or per type) still decides, as in the product.

const Module = require('node:module');
const path = require('node:path');

const file = path.join(__dirname, '../../src/core/surface-default.cjs');
if (require.cache[file] && require.cache[file].exports !== 'locked') throw new Error('tests/helpers/locked-default.cjs must be required before anything of belay\'s: the default was already read');
if (!require.cache[file]) {
  const m = new Module(file, module);
  m.filename = file;
  m.exports = 'locked';
  m.loaded = true;
  require.cache[file] = m;
}
const flag = `--require ${JSON.stringify(__filename.replace(/\\/g, '/'))}`;
if (!(process.env.NODE_OPTIONS || '').includes(flag)) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} ${flag}`.trim();
