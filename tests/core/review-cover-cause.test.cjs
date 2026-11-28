'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// review-cover-cause.test.cjs -- the refusal for a reviewer whose hand-back was unreadable names the cause: the stash moved or could not be read, a tracked path
// flagged assume-unchanged or skip-worktree, more than 100 changed paths, the snapshot deadline ran out, a file that could not be read, an older lease with no
// content. The cause is recorded on the hand-back's tree (`unread_cause`) where classify and authorship decide, and the refusal's words come from it.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const RT = require('../../src/core/review-tree.cjs');
const { treeAuthored, treeWhy } = require('../../src/core/review-cover.cjs');

const H1 = '1'.repeat(40), M = (h) => `100644 ${h}`;
const snap = (blobs, index, extra = {}) => ({ worktree: 'w', head: 'h', hash: 'same', entries: blobs ? Object.fromEntries(Object.keys(blobs).map((k) => [k, 'M 1 1'])) : null, blobs, index, flagged: [], stash: 'absent', ...extra });
const ok = () => snap({ a: H1 }, { a: M(H1) });

// The refusal the rows give: a review hand-back (the real comparison of the two snapshots) by `rev`, and the check of a later review of the same work.
function refusal(grant, now) {
  now.left = RT.classify(grant, now);
  const tree = RT.compare(grant, now);
  const tasks = [
    { id: 'X', worktree: { repo: 'r', branch: 'b' } },
    { id: 'R', acceptance: { verdict: true }, depends_on: ['X'], handoff: { by: 'rev', lease_id: 'L', tree } },
  ];
  const hit = treeAuthored(tasks, 'rev', ['X']);
  return { tree, hit, text: hit ? treeWhy(hit, 'rev') : null };
}
const words = (text, ...needles) => { for (const n of needles) assert.ok(String(text).includes(n), `"${n}" is not in: ${text}`); };

test('the stash moved while the reviewer held the review', () => {
  const r = refusal(ok(), { ...ok(), stash: 'a'.repeat(40) });
  assert.strictEqual(r.tree.author, 'unread');
  assert.deepStrictEqual(r.tree.unread_cause, { kind: 'stash' });
  words(r.text, 'as unreadable, so a write cannot be ruled out; the cause: the stash moved');
});

test('the stash could not be read', () => {
  const r = refusal(ok(), { ...ok(), stash: null });
  words(r.text, 'the cause: the stash could not be read');
});

test('a tracked path flagged assume-unchanged or skip-worktree is named', () => {
  const r = refusal(ok(), { ...ok(), flagged: ['src/hidden.js', 'other.js'] });
  assert.deepStrictEqual(r.tree.unread_cause, { kind: 'flagged', path: 'src/hidden.js' });
  words(r.text, 'the cause: the tracked path src/hidden.js is flagged assume-unchanged or skip-worktree');
});

test('more than 100 changed paths', () => {
  const r = refusal(ok(), snap(null, null, { count: 101, entries: null }));
  assert.deepStrictEqual(r.tree.unread_cause, { kind: 'too_many' });
  words(r.text, 'the cause: more than 100 paths changed');
});

test('the snapshot deadline ran out before everything was read', () => {
  const r = refusal(ok(), snap({ a: null }, { a: M(H1) }, { deadline_hit: true }));
  assert.deepStrictEqual(r.tree.unread_cause, { kind: 'deadline' });
  words(r.text, 'the cause: the snapshot deadline ran out');
});

test('a file that could not be read is named', () => {
  const r = refusal(ok(), snap({ a: H1, 'dir/locked.bin': null }, { a: M(H1), 'dir/locked.bin': M(H1) }));
  assert.deepStrictEqual(r.tree.unread_cause, { kind: 'unreadable', path: 'dir/locked.bin' });
  words(r.text, 'the cause: the file dir/locked.bin could not be read');
});

test('an older lease with no content', () => {
  const old = snap(undefined, undefined);
  delete old.blobs; delete old.index; delete old.stash;
  const r = refusal(old, ok());
  assert.deepStrictEqual(r.tree.unread_cause, { kind: 'no_content' });
  words(r.text, 'the cause: an older lease kept no content');
});

test('a clean comparison names no cause and is no refusal', () => {
  const r = refusal(ok(), ok());
  assert.strictEqual(r.tree.author, 'none');
  assert.strictEqual(r.tree.unread_cause, undefined);
  assert.strictEqual(r.hit, null);
});

test('in real git, a deadline that runs out during the hand-back snapshot is the named cause', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-cause-')).replaceAll(path.sep, '/');
  const g = (...a) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8', windowsHide: true }); assert.strictEqual(r.status, 0, r.stderr); };
  try {
    g('init', '-q'); fs.writeFileSync(`${dir}/a.txt`, 'one\n'); g('add', '-A'); g('commit', '-q', '-m', 'base');
    fs.writeFileSync(`${dir}/a.txt`, 'leftover\n');
    const grant = await RT.snapshot(dir, { blobs: true });
    let clock = 0;
    const pending = RT.handBackSnapshot(grant, { now: () => clock }); // the deadline is set from the clock now ...
    clock = 10 * RT.SNAPSHOT_BUDGET_MS; // ... and has run out before any git call is made
    const cmp = RT.compare(grant, await pending);
    assert.strictEqual(cmp.author, 'unread');
    assert.deepStrictEqual(cmp.unread_cause, { kind: 'deadline' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
