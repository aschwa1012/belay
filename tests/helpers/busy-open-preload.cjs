'use strict';
// busy-open-preload.cjs — loaded with `node --require` into a spawned CLI by a test: the store copy's own open of a file under BELAY_TEST_BUSY_DIR whose
// name ends BELAY_TEST_BUSY_SUFFIX is refused with BELAY_TEST_BUSY_CODE (default EBUSY), the first BELAY_TEST_BUSY_N times (default every time).
// A deterministic stand-in for another program holding the file. Test-only: nothing in src reads these variables.

const fs = require('node:fs');

const dir = String(process.env.BELAY_TEST_BUSY_DIR || '').split('\\').join('/');
const suffix = process.env.BELAY_TEST_BUSY_SUFFIX || 'memory.db';
const code = process.env.BELAY_TEST_BUSY_CODE || 'EBUSY';
const limit = process.env.BELAY_TEST_BUSY_N ? Number(process.env.BELAY_TEST_BUSY_N) : Infinity;
let count = 0;

if (dir) {
  const open = fs.openSync;
  fs.openSync = function (p, ...rest) {
    const s = String(p).split('\\').join('/');
    if (rest[0] === 'r' && s.startsWith(dir) && s.endsWith(suffix) && count < limit && new Error().stack.includes('copyShared')) {
      count += 1;
      const e = new Error(`${code}: resource busy or locked, open '${p}'`);
      e.code = code; e.path = p; // as fs errors carry it
      throw e;
    }
    return open.call(this, p, ...rest);
  };
}
