'use strict';
// review-tree-pin.test.cjs -- pins the accepted rule: a builder's leftover that is proven back to the committed state does not make the reviewer an author, so the hand-back reads `none` and the reviewer may
// re-review. Three ways a reviewer could carry its text out of the tree and bring it back through the builder start with exactly this step (rename to an ignored
// name, a side branch, a stash under the grant's entry); they are the accepted cost of that rule. If this test has to change, the rule has changed: record the new rule first.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./review-scene.cjs');

const F = fixture();
const { git, put, verdictOf } = F;
before(() => F.setup());
after(() => F.teardown());
const takeFix = (wt) => { put(wt, 'b.txt', 'fix\n'); git(wt, 'add', 'b.txt'); git(wt, 'commit', '-q', '-m', 'fix'); };

const CARRIERS = [
  ['an ignored name (renamed away, to be renamed back)', (wt) => { put(wt, 'u.txt', 'builder leftover\n'); fs.appendFileSync(path.join(wt, '.git', 'info', 'exclude'), '\n*.bak\n'); }, (wt) => fs.unlinkSync(path.join(wt, 'u.txt'))],
  ['a side branch (committed there, to be merged)', (wt) => put(wt, 'a.txt', 'builder leftover\n'), (wt) => git(wt, 'checkout', 'HEAD', '--', 'a.txt')],
  ['a stash below the top (to be popped)', (wt) => put(wt, 'a.txt', 'builder leftover\n'), (wt) => git(wt, 'checkout', 'HEAD', '--', 'a.txt')],
];
for (const [name, leftover, step] of CARRIERS) {
  test(`pinned decision: a builder leftover removed or restored to HEAD is not authorship, the first step of ${name}`, async () => {
    const tag = `pin-${name.split(' ')[1]}`;
    const s = await F.scene(tag, { leftover, act: step });
    const t = verdictOf(s.first).detail.tree;
    assert.strictEqual(t.author, 'none');
    assert.strictEqual(t.restored_count, 1, 'the path is proven back to HEAD, not just absent from status');
    assert.strictEqual(await F.mayReview(s, await F.fixBy(s, tag, takeFix)), null, 're-review is allowed');
  });
}
