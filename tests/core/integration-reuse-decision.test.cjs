'use strict';
require('../helpers/tmp.cjs');
// integration-reuse-decision.test.cjs — which earlier check results a repeat merge at the same head may reuse. A check that passed
// at exactly that head is reused; a check that did not finish (budget spent: passed null, not_finished) is owed again and is
// never reused as passed; a failed check is not reused either. The decision is read from stand-in `integration` rows, so no
// command runs and no clock is involved.

const { test } = require('node:test');
const assert = require('node:assert');
const { reuseFor } = require('../../src/core/integration-incremental.cjs');

const REPO = 'C:/repo';
const INTO = 'belay/integrate/r1';
const HEAD = 'h1';
const A = ['node', 'a'];
const B = ['node', 'b'];
const C = ['node', 'c'];
const pass = (argv) => ({ argv, cwd: REPO, timeout_ms: 1000, passed: true });
const unfinished = (argv) => ({ argv, cwd: REPO, timeout_ms: 1000, passed: null, not_finished: true });
const failed = (argv) => ({ argv, cwd: REPO, timeout_ms: 1000, passed: false, exit_code: 1 });
const row = (id, checks, over = {}) => ({ id, into_branch: INTO, repo: REPO, head_sha: HEAD, checks, ...over });
// The stand-in store answers the one query that lists the integration rows, newest first.
const storeOf = (...oldestFirst) => ({ store: { p: () => ({ all: () => [...oldestFirst].reverse() }) } });
const look = (E, argv, over = {}) => reuseFor(E, REPO, INTO, over.head || HEAD, over.clean !== false)(argv, REPO, 1000);

test('a check that passed at this head is reused, traced to the row that ran it', () => {
  assert.strictEqual(look(storeOf(row('i1', [pass(A)])), A), 'i1');
});

test('a check that did not finish at this head is not reused: it runs again', () => {
  const E = storeOf(row('i1', [pass(A), unfinished(B)]));
  assert.strictEqual(look(E, A), 'i1', 'the one that passed beside it is reused');
  assert.strictEqual(look(E, B), null);
});

test('a check that failed at this head is not reused', () => {
  assert.strictEqual(look(storeOf(row('i1', [failed(C)])), C), null);
});

test('a later row that did not finish, or failed, takes back an earlier pass at the same head', () => {
  assert.strictEqual(look(storeOf(row('i1', [pass(A)]), row('i2', [unfinished(A)])), A), null);
  assert.strictEqual(look(storeOf(row('i1', [pass(A)]), row('i2', [failed(A)])), A), null);
  assert.strictEqual(look(storeOf(row('i1', [unfinished(A)]), row('i2', [pass(A)])), A), 'i2', 'a pass after an unfinished one is reused');
});

test('nothing is reused at another head, or from a tree with edits', () => {
  const E = storeOf(row('i1', [pass(A)]));
  assert.strictEqual(look(E, A, { head: 'h2' }), null);
  assert.strictEqual(look(E, A, { clean: false }), null);
});
