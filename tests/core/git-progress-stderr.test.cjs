'use strict';
require('../helpers/tmp.cjs');
// git-progress-stderr.test.cjs — a git call that prints thousands of "Updating files: NN%" progress lines before it fails must still report why it
// failed: the progress lines are not kept and the end of stderr is (src/core/failing-check.cjs, evaluate.cjs runCommand cleanStderr). Before, the
// first 2,000 characters of stderr were all progress and the real error was lost (an `integrate` answer that held only git's progress lines).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCommand } = require('../../src/core/evaluate.cjs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-progress-'));
const script = path.join(dir, 'noisy.cjs');
fs.writeFileSync(script, [
  'for (let i = 0; i < 3000; i += 1) process.stderr.write(`Updating files: ${String(i % 100).padStart(3)}% (${i}/3000)\\r`);',
  "process.stderr.write('Updating files: 100% (3000/3000), done.\\n');",
  "process.stderr.write('error: unable to create file deep/path: Filename too long\\nfatal: could not check out the tree\\n');",
  'process.exit(128);',
].join('\n'));

test('the end of a failing git-like command\'s stderr survives its progress lines', async () => {
  const kept = await runCommand([process.execPath, script], dir, 20000, { cleanStderr: true });
  assert.strictEqual(kept.exit_code, 128);
  assert.match(kept.stderr, /Filename too long/);
  assert.match(kept.stderr, /fatal: could not check out the tree/);
  assert.ok(!/Updating files/.test(kept.stderr), `progress lines are not output: ${kept.stderr.slice(0, 200)}`);
  const plain = await runCommand([process.execPath, script], dir, 20000, {});
  assert.ok(!/fatal: could not check out the tree/.test(plain.stderr), 'without the filter the head of stderr is all progress (the defect)');
});

test('the git helper reports the cause, not the progress', async () => {
  const G = require('../../src/core/git.cjs');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const r = await G.run(repo, ['rev-parse', '--verify', 'no-such-ref']);
  assert.strictEqual(r.ok, false);
  assert.match(r.stderr, /fatal|unknown revision|Needed a single revision|not a git repository/i);
  fs.rmSync(dir, { recursive: true, force: true });
});
