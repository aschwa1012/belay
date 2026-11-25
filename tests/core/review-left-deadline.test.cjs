'use strict';
// review-left-deadline.test.cjs -- naming the commit that took a reviewer's left path is awaited inside lease.release and task.recordCommit, so the whole pass
// has one short deadline: a stalled `git log` costs that deadline once, not 15 s per left path, and what was not decided is not named (the hand-back stays an
// author). The stall is injected through the engine's safeGit (wrapped before review-left.cjs loads) and advances a fake clock, so nothing here sleeps.
require('../helpers/git-env.cjs');
const gs = require('../../src/core/git-safe.cjs');
const real = gs.safeGit;
let calls = [];
let clock = 0;
gs.safeGit = async (args, cwd, bound, ...rest) => {
  if (args[0] === 'log') {
    calls.push(bound);
    clock += bound; // the call used up its whole bound, then timed out
    return { executable: true, exit_code: null, timed_out: true, stdout: '', stderr: '' };
  }
  return real(args, cwd, bound, ...rest);
};
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const RL = require('../../src/core/review-left.cjs');
const { WRITE_TIMEOUT_MS } = require('../../src/core/call-limits.cjs');

test('three left paths with a stalled git log cost one short deadline, and no commit is named', async () => {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/belay-settle-`).split('\\').join('/');
  try {
    const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    g('init', '-q'); g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't');
    fs.writeFileSync(`${dir}/a.txt`, 'a\n'); g('add', 'a.txt'); g('commit', '-q', '-m', 'base');
    const t = { worktree: dir, head_at_release: '1'.repeat(40), left: ['a.txt', 'b.txt', 'c.txt'].map((p) => ({ path: p, blob: '2'.repeat(40) })) };
    calls = []; clock = 0;
    const took = await RL.decide(t, { at: RL.SETTLE_BUDGET_MS, now: () => clock });
    assert.deepStrictEqual(took, [], 'nothing is named, which clears nothing');
    assert.ok(calls.length >= 1, 'the log was reached');
    assert.ok(clock <= RL.SETTLE_BUDGET_MS, `the pass took ${clock} ms of the clock, past its ${RL.SETTLE_BUDGET_MS} ms deadline (${JSON.stringify(calls)})`);
    assert.ok(RL.SETTLE_BUDGET_MS <= WRITE_TIMEOUT_MS / 3, 'far inside the client\'s wait');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
