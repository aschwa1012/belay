'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// review-tree-strongest.test.cjs -- on a review over several trees the hand-back's top-level `tree.author` is the strongest value over `trees` by the order in
// review-cover.cjs (RANK), not the primary tree's own.
const { test } = require('node:test');
const assert = require('node:assert');
const RT = require('../../src/core/review-tree.cjs');
const { stateOfTree } = require('../../src/core/review-cover.cjs');

const H1 = '1'.repeat(40), H2 = '2'.repeat(40), M = (h) => `100644 ${h}`;
const snap = (wt, blobs, index, extra = {}) => ({ worktree: wt, head: 'h', hash: 'same', entries: Object.fromEntries(Object.keys(blobs).map((k) => [k, 'M 1 1'])), blobs, index, flagged: [], stash: 'absent', ...extra });
const make = (wt, a, extra) => snap(wt, { a }, { a: M(a) }, extra);
const withLeft = (g, n) => { n.left = RT.classify(g, n); return n; };

// the primary tree (w1) and a second one (w2): the grant snapshots, the hand-back snapshots, and the hand-back's tree
function review(primaryNow, secondNow) {
  const g1 = make('w1', H1), g2 = make('w2', H1);
  const n1 = withLeft(g1, primaryNow), n2 = withLeft(g2, secondNow);
  return RT.handBack(null, null, 'rev', { ...g1, task_id: 'A', others: [{ ...g2, task_id: 'B' }] }, { ...n1, others: [{ task_id: 'B', ...n2 }] }).tree;
}

test('primary none, second left: the top-level author is left', () => {
  const t = review(make('w1', H1), make('w2', H2));
  assert.strictEqual(t.trees[0].author, 'none');
  assert.strictEqual(t.trees[1].author, 'left');
  assert.strictEqual(t.author, 'left');
  assert.deepStrictEqual(t.left.map((l) => l.path), ['a']);
  assert.strictEqual(stateOfTree(t).kind, 'left');
});

test('primary none, second unread: the top-level author is unread, with the cause', () => {
  const t = review(make('w1', H1), make('w2', H1, { stash: 'b'.repeat(40) }));
  assert.strictEqual(t.trees[1].author, 'unread');
  assert.strictEqual(t.author, 'unread');
  assert.deepStrictEqual(t.unread_cause, { kind: 'stash' });
});

test('primary unread, second left: left is the stronger by RANK, and the primary cause is not carried', () => {
  const t = review(make('w1', H1, { stash: 'c'.repeat(40) }), make('w2', H2));
  assert.strictEqual(t.trees[0].author, 'unread');
  assert.strictEqual(t.author, 'left');
  assert.strictEqual(t.unread_cause, undefined);
});

test('primary head, second left: head stays', () => {
  const t = review(make('w1', H1, { head: 'h2' }), make('w2', H2));
  assert.strictEqual(t.author, 'head');
});

test('primary none, a second tree with no hand-back snapshot: the top-level author is unread, as that tree is', () => {
  const g1 = make('w1', H1), g2 = make('w2', H1);
  const n1 = withLeft(g1, make('w1', H1));
  const t = RT.handBack(null, null, 'rev', { ...g1, task_id: 'A', others: [{ ...g2, task_id: 'B' }] }, { ...n1, others: [] }).tree;
  assert.strictEqual(t.trees[0].author, 'none');
  assert.strictEqual(t.trees[1].error, 'no hand-back snapshot');
  assert.strictEqual(stateOfTree(t.trees[1]).kind, 'unread');
  assert.strictEqual(t.author, 'unread', 'the top level is the strongest over the trees, an unread one included');
});

test('every tree none: the top-level author is none', () => {
  const t = review(make('w1', H1), make('w2', H1));
  assert.strictEqual(t.author, 'none');
  assert.strictEqual(t.changed, false);
});
