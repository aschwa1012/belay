'use strict';
require('../helpers/git-env.cjs'); // isolated git config for every fixture
// merge-message.test.cjs — the message of a merge commit belay makes names what that merge brings in, and is bounded.

const { test } = require('node:test');
const assert = require('node:assert');
const { core, sandbox, cleanup } = require('./helpers.cjs');
const { makeRepo, git, write, commit } = require('./worktree-helpers.cjs');

const { mergeMessage, subjectsOf, SUBJECT_MAX } = core('merge-message.cjs');

test('a long title is cut, a long branch name is kept whole without one, and a long list ends in a count', () => {
  const s = mergeMessage('belay/a', ['\u{1F600}'.repeat(300)]);
  assert.strictEqual(Array.from(s).length, SUBJECT_MAX);
  assert.ok(s.isWellFormed() && s.endsWith('...'), s);
  const long = 'x'.repeat(120);
  assert.strictEqual(mergeMessage(long, ['add login']), `Merge branch '${long}'`);
  const many = mergeMessage('belay/a', Array.from({ length: 23 }, (_, i) => `c${i}`)).split('\n');
  assert.deepStrictEqual([many[0], many[2], many.at(-1)], ["Merge branch 'belay/a'", '- c0', '- and 3 more']);
});

test('a second merge of a branch names only its new commits, not the earlier ones nor a merge made inside the branch', async () => {
  const dir = sandbox();
  try {
    const repo = makeRepo(dir);
    const add = (f) => { write(repo, f, f); commit(repo, `add ${f}`); };
    git(repo, 'checkout', '-q', '-b', 'work'); add('a.txt');
    git(repo, 'checkout', '-q', 'main'); git(repo, 'merge', '-q', '--no-ff', '--no-edit', 'work'); add('other.txt');
    git(repo, 'checkout', '-q', 'work'); add('b.txt');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'take main in', 'main'); add('c.txt');
    const sha = git(repo, 'rev-parse', 'work');
    git(repo, 'checkout', '-q', 'main');
    assert.strictEqual(mergeMessage('work', await subjectsOf(repo, sha)), "Merge branch 'work'\n\n- add b.txt\n- add c.txt");
  } finally { cleanup(dir); }
});
