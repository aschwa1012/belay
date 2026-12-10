'use strict';
require('../helpers/tmp.cjs'); // keeps temp files out of the real temp dir
// A process that exits while a traced git is still running removes the trace file (it holds git's argv and paths).
// The test file is its own child: with the argument "child" it stubs the git runner, starts a traced call that never
// returns, prints the trace path and exits.

const path = require('node:path');
const fs = require('node:fs');

if (process.argv[2] === 'child') {
  const G = require('../../src/core/git.cjs');
  let file;
  G.run = (cwd, args, opts) => {
    file = opts.env.GIT_TRACE2_EVENT;
    fs.writeFileSync(file, '{"event":"version"}\n');
    return new Promise(() => {}); // git still running
  };
  require('../../src/core/git-hooks.cjs').runTraced(process.cwd(), ['status']);
  fs.writeSync(1, file + '\n');
  process.exit(0);
} else {
  const { test } = require('node:test');
  const assert = require('node:assert');
  const { spawnSync } = require('node:child_process');

  test('a process that exits mid-git leaves no trace file', () => {
    const r = spawnSync(process.execPath, [__filename, 'child'], { encoding: 'utf8', timeout: 30000 });
    assert.strictEqual(r.status, 0, r.stderr);
    const file = r.stdout.trim();
    assert.match(path.basename(file), /^belay-trace-/);
    assert.strictEqual(fs.existsSync(file), false);
  });
}
