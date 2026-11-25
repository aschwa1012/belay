'use strict';
// review-tree-proof.test.cjs -- `author: 'none'` is a positive proof and nothing else yields it: HEAD did not move, both snapshots kept the content of every listed
// path (working file and full index entry), every one was read, and each is identical at grant and hand-back (or clean now). Anything that could not be read or was
// not kept is `unread`, a proven difference is `left`, and the status signature never decides. Over-refusal is acceptable; a false `none` is not.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fixture } = require('./review-scene.cjs');
const RT = require('../../src/core/review-tree.cjs');

const F = fixture();
const { git, put, commitAll, verdictOf } = F;
const REV = 'REVIEWER TEXT\n';
before(() => F.setup());
after(() => F.teardown());
const takeFix = (wt) => { put(wt, 'b.txt', 'fix\n'); git(wt, 'add', 'b.txt'); git(wt, 'commit', '-q', '-m', 'fix'); };
const H1 = '1'.repeat(40), H2 = '2'.repeat(40), M = (h) => `100644 ${h}`;

// ---- the rule itself, over a table of snapshots (same signature everywhere, so only the content can speak)
const snap = (blobs, index, extra = {}) => ({ worktree: 'w', head: 'h', hash: 'same', entries: blobs ? Object.fromEntries(Object.keys(blobs).map((k) => [k, 'M 1 1'])) : null, blobs, index, flagged: [], stash: 'absent', ...extra });
const verdict = (g, n) => { n.left = RT.classify(g, n); return RT.compare(g, n); };
const TABLE = [
  ['identical content and index entry', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: M(H1) }), 'none'],
  ['nothing listed at either snapshot', snap({}, {}), snap({}, {}), 'none'],
  ['listed at the grant, now absent from the listing and proven equal to HEAD in the working file and the index', snap({ a: H1 }, { a: M(H1) }), snap({}, {}, { clean: { a: { blob: H1, index: M(H1), head: M(H1) } } }), 'none'],
  ['listed at the grant and unreadable there, proven equal to HEAD now', snap({ a: null }, { a: null }), snap({}, {}, { clean: { a: { blob: H1, index: M(H1), head: M(H1) } } }), 'none'],
  ['an untracked path listed at the grant, now proven absent from the disk, the index and HEAD', snap({ a: H1 }, { a: 'absent' }), snap({}, {}, { clean: { a: { blob: 'deleted', index: 'absent', head: 'absent' } } }), 'none'],
  ['absent from the listing with no proof read (absence from status proves nothing)', snap({ a: H1 }, { a: M(H1) }), snap({}, {}), 'unread'],
  ['absent from the listing, the working file differs from HEAD (an exclude file hides it)', snap({ a: H1 }, { a: 'absent' }), snap({}, {}, { clean: { a: { blob: H2, index: 'absent', head: 'absent' } } }), 'left'],
  ['absent from the listing, the working file is there and HEAD has no entry', snap({ a: H1 }, { a: M(H1) }), snap({}, {}, { clean: { a: { blob: H1, index: M(H1), head: 'absent' } } }), 'left'],
  ['absent from the listing, the index differs from HEAD', snap({ a: H1 }, { a: M(H1) }), snap({}, {}, { clean: { a: { blob: H1, index: M(H2), head: M(H1) } } }), 'left'],
  ['absent from the listing, the working file differs from HEAD (a stash took the rest)', snap({ a: H1 }, { a: M(H1) }), snap({}, {}, { clean: { a: { blob: H2, index: M(H1), head: M(H1) } } }), 'left'],
  ['absent from the listing, the working file could not be read', snap({ a: H1 }, { a: M(H1) }), snap({}, {}, { clean: { a: { blob: null, index: M(H1), head: M(H1) } } }), 'unread'],
  ['absent from the listing, the index could not be read', snap({ a: H1 }, { a: M(H1) }), snap({}, {}, { clean: { a: { blob: H1, index: null, head: M(H1) } } }), 'unread'],
  ['absent from the listing, HEAD could not be read', snap({ a: H1 }, { a: M(H1) }), snap({}, {}, { clean: { a: { blob: H1, index: M(H1), head: null } } }), 'unread'],
  ['an untouched conflict (every stage kept)', snap({ a: H1 }, { a: `1:100644 ${H1},2:100644 ${H2}` }), snap({ a: H1 }, { a: `1:100644 ${H1},2:100644 ${H2}` }), 'none'],
  ['a different working blob', snap({ a: H1 }, { a: M(H1) }), snap({ a: H2 }, { a: M(H1) }), 'left'],
  ['a different index blob', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: M(H2) }), 'left'],
  ['a different index mode', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: `100755 ${H1}` }), 'left'],
  ['a conflict stage changed', snap({ a: H1 }, { a: `1:100644 ${H1},2:100644 ${H2}` }), snap({ a: H1 }, { a: `1:100644 ${H1},2:100644 ${H1}` }), 'left'],
  ['a path newly listed', snap({}, {}), snap({ a: H1 }, { a: M(H1) }), 'left'],
  ['HEAD moved', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: M(H1) }, { head: 'h2' }), 'head'],
  ['no content at the grant (an older lease)', snap(null, null), snap({ a: H1 }, { a: M(H1) }), 'unread'],
  ['no content at the hand-back (more than the paths kept)', snap({ a: H1 }, { a: M(H1) }), snap(null, null), 'unread'],
  ['no index at the grant', snap({ a: H1 }, null), snap({ a: H1 }, { a: M(H1) }), 'unread'],
  ['no content at either, the same signature', snap(null, null), snap(null, null), 'unread'],
  ['the working file not read at the grant', snap({ a: null }, { a: M(H1) }), snap({ a: H1 }, { a: M(H1) }), 'unread'],
  ['the working file not read at the hand-back', snap({ a: H1 }, { a: M(H1) }), snap({ a: null }, { a: M(H1) }), 'unread'],
  ['the working file not read at either, the same signature', snap({ a: null }, { a: M(H1) }), snap({ a: null }, { a: M(H1) }), 'unread'],
  ['the index not read at the grant', snap({ a: H1 }, { a: null }), snap({ a: H1 }, { a: M(H1) }), 'unread'],
  ['the index not read at the hand-back', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: null }), 'unread'],
  ['one path read and one not', snap({ a: H1, b: null }, { a: M(H1), b: M(H1) }), snap({ a: H1, b: null }, { a: M(H1), b: M(H1) }), 'unread'],
  ['a path carries an assume-unchanged or skip-worktree flag at the hand-back, whatever the content says', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: M(H1) }, { flagged: ['x.txt'] }), 'unread'],
  ['the flag list could not be read at the hand-back', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: M(H1) }, { flagged: null }), 'unread'],
  ['no flag list at the hand-back', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: M(H1) }, { flagged: undefined }), 'unread'],
  ['a stash exists and did not move', snap({ a: H1 }, { a: M(H1) }, { stash: H2 }), snap({ a: H1 }, { a: M(H1) }, { stash: H2 }), 'none'],
  ['a stash was made while the reviewer judged', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: M(H1) }, { stash: H2 }), 'unread'],
  ['the stash was dropped or popped while the reviewer judged', snap({ a: H1 }, { a: M(H1) }, { stash: H2 }), snap({ a: H1 }, { a: M(H1) }), 'unread'],
  ['the stash moved', snap({ a: H1 }, { a: M(H1) }, { stash: H1 }), snap({ a: H1 }, { a: M(H1) }, { stash: H2 }), 'unread'],
  ['the stash could not be read at the hand-back', snap({ a: H1 }, { a: M(H1) }), snap({ a: H1 }, { a: M(H1) }, { stash: null }), 'unread'],
  ['the stash could not be read at the grant', snap({ a: H1 }, { a: M(H1) }, { stash: null }), snap({ a: H1 }, { a: M(H1) }), 'unread'],
  ['a grant snapshot with no stash field (an older lease)', snap({ a: H1 }, { a: M(H1) }, { stash: undefined }), snap({ a: H1 }, { a: M(H1) }), 'unread'],
  ['baseline taken late', snap({ a: H1 }, { a: M(H1) }, { baseline_late: true }), snap({ a: H1 }, { a: M(H1) }), 'unread'],
];
for (const [name, g, n, want] of TABLE) {
  test(`rule: ${name} reads ${want}`, () => {
    const t = verdict(g, n);
    assert.strictEqual(t.author, want);
    if (want === 'left') assert.strictEqual(t.changed, true, 'the tree did differ while the reviewer judged');
  });
}

// ---- real git
test('B1: more than 100 dirty paths and an index-only rewrite of a partly staged path (git apply --cached): not kept, so unread, and refused', async () => {
  const patch = path.join(F.dir, 'rev-b1.patch');
  fs.writeFileSync(patch, 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-staged\n+REVIEWER TEXT\n');
  const s = await F.scene('b1', {
    leftover: (wt) => { for (let i = 0; i < 101; i++) put(wt, `gen${i}.txt`, `${i}\n`); put(wt, 'a.txt', 'staged\n'); git(wt, 'add', 'a.txt'); put(wt, 'a.txt', 'staged\nand more unstaged\n'); },
    act: (wt) => git(wt, 'apply', '--cached', patch),
  });
  const t = verdictOf(s.first).detail.tree;
  assert.strictEqual(t.changed, false, 'the signature did not move');
  assert.strictEqual(t.author, 'unread', 'and it does not decide');
  const f = await F.fixBy(s, 'b1', takeFix);
  assert.strictEqual(git(s.wt, 'show', 'HEAD:a.txt'), REV.trim(), 'the reviewer\'s text is in the judged head');
  assert.ok(await F.mayReview(s, f), 'refused');
});

test('C1: one unreadable file, and a same-size rewrite of another with its mtime put back: unread, refused (one bad file does not hide the rest)', async () => {
  let locked = null;
  try {
    const s = await F.scene('c1', {
      leftover: (wt) => {
        put(wt, 'c.txt', 'builder leftover one\n'); // an untracked builder leftover
        const whole = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000); fs.utimesSync(path.join(wt, 'c.txt'), whole, whole); // a whole second, so that putting it back is exact
        locked = path.join(wt, 'locked.txt'); put(wt, 'locked.txt', 'x\n');
        const r = spawnSync('icacls', [locked, '/deny', `${process.env.USERNAME}:(R)`], { encoding: 'utf8', windowsHide: true });
        assert.strictEqual(r.status, 0, r.stdout + r.stderr);
      },
      act: (wt) => { const p = path.join(wt, 'c.txt'); const st = fs.statSync(p); fs.writeFileSync(p, 'REVIEWER TEXT'.padEnd(20, '!') + '\n'); fs.utimesSync(p, st.atime, st.mtime); },
    });
    const t = verdictOf(s.first).detail.tree;
    assert.strictEqual(t.changed, false, 'the forged time makes the signature the same');
    assert.notStrictEqual(t.author, 'none');
    const f = await F.fixBy(s, 'c1', (wt) => { git(wt, 'add', 'c.txt'); git(wt, 'commit', '-q', '-m', 'keep the leftover'); });
    assert.strictEqual(git(s.wt, 'show', 'HEAD:c.txt'), 'REVIEWER TEXT'.padEnd(20, '!'), 'the reviewer\'s text is in the judged head');
    assert.ok(await F.mayReview(s, f), 'refused');
  } finally {
    if (locked) spawnSync('icacls', [locked, '/remove:d', process.env.USERNAME], { windowsHide: true });
  }
});

test('a conflicted tree the reviewer did not touch: none, and a re-review is allowed', async () => {
  const wt = F.repo('conf');
  const main = git(wt, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(wt, 'checkout', '-q', '-b', 'other'); put(wt, 'a.txt', 'theirs\n'); commitAll(wt, 'theirs');
  git(wt, 'checkout', '-q', main); put(wt, 'a.txt', 'ours\n'); commitAll(wt, 'ours');
  const s = await F.scene('conf', { wt, leftover: (w) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', 'other'], { cwd: w, encoding: 'utf8', windowsHide: true }); assert.notStrictEqual(r.status, 0, 'a conflict'); } });
  const t = verdictOf(s.first).detail.tree;
  assert.strictEqual(t.author, 'none');
  assert.strictEqual(await F.mayReview(s, await F.fixBy(s, 'conf', (w) => { put(w, 'a.txt', 'resolved\n'); git(w, 'add', 'a.txt'); git(w, 'commit', '-q', '-m', 'resolve and fix'); })), null);
});

test('a conflicted path the reviewer edited is left (an author)', async () => {
  const wt = F.repo('conf-e');
  const main = git(wt, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(wt, 'checkout', '-q', '-b', 'other'); put(wt, 'a.txt', 'theirs\n'); commitAll(wt, 'theirs');
  git(wt, 'checkout', '-q', main); put(wt, 'a.txt', 'ours\n'); commitAll(wt, 'ours');
  const s = await F.scene('conf-e', { wt, leftover: (w) => { spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', 'other'], { cwd: w, encoding: 'utf8', windowsHide: true }); }, act: (w) => put(w, 'a.txt', REV) });
  assert.strictEqual(verdictOf(s.first).detail.tree.author, 'left');
});

// ---- absence from `git status` is never proof
test('CN1: an untracked builder leftover rewritten and hidden with .git/info/exclude, then force-added by the builder: left, refused', async () => {
  const s = await F.scene('cn1', {
    leftover: (wt) => put(wt, 'u.txt', 'builder leftover\n'),
    act: (wt) => { put(wt, 'u.txt', REV); fs.appendFileSync(path.join(wt, '.git', 'info', 'exclude'), '\nu.txt\n'); },
  });
  const t = verdictOf(s.first).detail.tree;
  assert.strictEqual(t.author, 'left', 'status no longer lists u.txt, but it holds the reviewer\'s text');
  assert.deepStrictEqual(t.left.map((i) => i.path), ['u.txt']);
  const f = await F.fixBy(s, 'cn1', (wt) => { git(wt, 'add', '-f', 'u.txt'); git(wt, 'commit', '-q', '-m', 'keep my leftover'); });
  assert.strictEqual(git(s.wt, 'show', 'HEAD:u.txt'), REV.trim(), 'the reviewer\'s text is in the judged head');
  assert.ok(await F.mayReview(s, f), 'refused');
});

for (const flag of ['--assume-unchanged', '--skip-worktree']) {
  test(`CN2 ${flag}: a builder leftover rewritten by the reviewer and hidden from status with the flag: unread, refused (the commit that carries it needs only the flag cleared)`, async () => {
    const tag = `cn2${flag.replace(/-/g, '')}`;
    const s = await F.scene(tag, { leftover: (wt) => put(wt, 'a.txt', 'builder leftover\n'), act: (wt) => { put(wt, 'a.txt', REV); git(wt, 'update-index', flag, 'a.txt'); } });
    const t = verdictOf(s.first).detail.tree;
    assert.strictEqual(t.author, 'unread', 'git no longer looks at the working file');
    const f = await F.fixBy(s, tag, takeFix);
    git(s.wt, 'update-index', flag.replace('--', '--no-'), 'a.txt'); git(s.wt, 'add', '-A'); git(s.wt, 'commit', '-q', '-m', 'later commit');
    assert.strictEqual(git(s.wt, 'show', 'HEAD:a.txt'), REV.trim(), 'with the flag cleared, a later commit carries the reviewer\'s text');
    assert.ok(await F.mayReview(s, f), 'refused');
  });
}

test('CN3: the reviewer edits a builder leftover and stashes everything, the builder pops the stash and commits: unread, refused', async () => {
  const s = await F.scene('cn3', { leftover: (wt) => put(wt, 'a.txt', 'builder leftover\n'), act: (wt) => { put(wt, 'a.txt', REV); git(wt, 'stash', '-q'); } });
  assert.strictEqual(verdictOf(s.first).detail.tree.author, 'unread', 'the stash is new, so the tree cannot be taken for what it was');
  const f = await F.fixBy(s, 'cn3', (wt) => { git(wt, 'stash', 'pop', '-q'); put(wt, 'b.txt', 'fix\n'); git(wt, 'add', '-A'); git(wt, 'commit', '-q', '-m', 'fix'); });
  assert.strictEqual(git(s.wt, 'show', 'HEAD:a.txt'), REV.trim(), 'the reviewer\'s text came back with the pop');
  assert.ok(await F.mayReview(s, f), 'refused');
});

test('a builder leftover the reviewer really removed, or really restored to HEAD, still reads none and may re-review', async () => {
  const gone = await F.scene('cn-gone', { leftover: (wt) => put(wt, 'u.txt', 'builder leftover\n'), act: (wt) => fs.unlinkSync(path.join(wt, 'u.txt')) });
  assert.strictEqual(verdictOf(gone.first).detail.tree.author, 'none');
  assert.deepStrictEqual(verdictOf(gone.first).detail.tree.restored_paths, ['u.txt']);
  assert.strictEqual(await F.mayReview(gone, await F.fixBy(gone, 'cn-gone', takeFix)), null);
  const back = await F.scene('cn-back', { leftover: (wt) => put(wt, 'a.txt', 'builder leftover\n'), act: (wt) => git(wt, 'checkout', 'HEAD', '--', 'a.txt') });
  assert.strictEqual(verdictOf(back.first).detail.tree.author, 'none');
  assert.deepStrictEqual(verdictOf(back.first).detail.tree.restored_paths, ['a.txt']);
  assert.strictEqual(await F.mayReview(back, await F.fixBy(back, 'cn-back', takeFix)), null);
});

test('a builder-staged leftover the reviewer unstages and removes: restored only when the index and the disk both match HEAD', async () => {
  const s = await F.scene('cn-staged', { leftover: (wt) => { put(wt, 'n.txt', 'builder new file\n'); git(wt, 'add', 'n.txt'); }, act: (wt) => { git(wt, 'rm', '-q', '--cached', 'n.txt'); fs.unlinkSync(path.join(wt, 'n.txt')); } });
  assert.strictEqual(verdictOf(s.first).detail.tree.author, 'none');
  const half = await F.scene('cn-half', { leftover: (wt) => { put(wt, 'n.txt', 'builder new file\n'); git(wt, 'add', 'n.txt'); }, act: (wt) => fs.unlinkSync(path.join(wt, 'n.txt')) });
  assert.notStrictEqual(verdictOf(half.first).detail.tree.author, 'none', 'the index still holds the file: listed ( AD ), and it differs from HEAD');
});
