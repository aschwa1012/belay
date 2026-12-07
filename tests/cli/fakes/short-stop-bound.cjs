'use strict';
// Loaded with `node --require` ahead of the CLI: replaces the stop bound the CLI computes with
// the stop's own timeout plus 2000 ms, so a test of a wedged pipe waits seconds, not minutes.
// The pipe, the CLI and the bound's use are the product's own; only the number is shortened.
// The bound's arithmetic is guarded by tests/cli/adapter-pipe-bounds.test.cjs.

const pipe = require('../../../src/cli/adapter-pipe.cjs');

pipe.stopBoundMs = (timeoutMs) => timeoutMs + 2000;
