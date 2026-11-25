'use strict';
require('../helpers/temp-root.cjs').enforceSafeTemp(process.env); // scratch never lands in an indexed folder, even for a bare `node file`
// orchestrator-sizing-close.test.cjs — both orchestrator prompts give the orchestrator what it needs to size a swarm and to close a run, as facts and
// procedure, never a fixed worker-to-task mapping: the measure (the context the work fills), the measured floor, the levers a plan carries out, the
// limits of reviews it makes by hand, the preview before a create (also in the plan-first line), status before a worker gets more work, and a closing
// message that ends with the exact command that lands the result. Key phrases and facts are pinned, not whole sentences.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const flat = (s) => s.replace(/\s+/g, ' ');
const read = (f) => flat(fs.readFileSync(path.join(ROOT, 'src/run/prompts', f), 'utf8').replace(/\{\{\/?memory_(use|outcome)\}\}/g, ''));
const BOTH = ['orchestrator.md', 'orchestrator-interactive.md'];
const has = (t, re, why) => assert.match(t, re, why);

test('both prompts size the workers by the context the work fills, with the measured floor and the reasons to share or not', () => {
  for (const f of BOTH) {
    const t = read(f);
    has(t, /Size the workers by the context the work will fill/, `${f}: the measure`);
    has(t, /measured runs[^.]*14k to 41k tokens/, `${f}: the floor, as a measured fact`);
    has(t, /hundreds of thousands of tokens justifies its own builder and its own reviewer/, `${f}: large work`);
    has(t, /a large or risky change can have more than one reviewer/, `${f}: several reviewers, as reasoning`);
    has(t, /a worker already deep in context is the wrong one to hand more/, `${f}: deep context`);
    has(t, /unrelated work gains nothing from sharing/, `${f}: unrelated work`);
  }
});

test('the plan levers are what belay carries out; reviews made by hand are the orchestrator\'s to give out, with their limits', () => {
  for (const f of BOTH) {
    const t = read(f);
    has(t, /In a plan, belay carries out the split you choose: tasks whose plans carry one review `share` label/, `${f}: the share label is a plan lever`);
    has(t, /a plan step can name an existing worker \(`build: \{ worker \}`, `review: \{ worker \}`\): the step waits while that worker is busy or paused/, `${f}: a named worker`);
    has(t, /A merging plan's step naming a builder cuts the task its own tree \(a tree-launched or Codex builder raises an exception and no tree is cut: use `tree_of`, a home-folder Claude Code worker or a spawn\); tasks naming one builder queue behind it\. Work in another task's tree \(`tree_of`\) is on that task's branch, so a merge of either takes both \(merging the first while the second is open is an exception; the second's merge carries both\) and needs every other done task on the branch held/, `${f}: the named builder's tree limit`);
    has(t, /\(every review of it holds, or it has none and its plan neither reviews nor merges it\): one that is not stops the merge, with the remedy, until its review is made and holds \(a refuted one: fixed and re-reviewed\), then integrate again, or you name it in `task_ids`, which merges it as it stands, refuted or unreviewed, on your word/, `${f}: a shared tree's held rule`);
    assert.doesNotMatch(t, /goes in one task/, `${f}: the limit is stated as a limit, not advice`);
    has(t, /A review you create yourself can judge several tasks \(a verdict for each\) or be a further review of a work that has one/, `${f}: hand-made reviews`);
    has(t, /only when every review of its current head holds; `review_notice` says how many/, `${f}: several reviews of one work`);
    has(t, /A review task you create can carry `policy: \{ review: \{ worker \} \}` or `\{ review: \{ spawn, share\? \} \}` with no other step in it, and belay then hands it out once every task it judges is done \(a spawn needs a belay tree among them\); without it belay does not assign the review or wake you when it can start, so assign it yourself \(under a plan, `task_list` shows when it waits; a covered task cancelled later leaves it waiting, with no wake\)/, `${f}: what belay does for a made review and what it does not`);
    has(t, /A plan with one review step makes no review of a work that already has one/, `${f}: a plan adds no second review`);
    has(t, /A review over tasks where one, not yet done, is built by its plan only after another's merge, or a policy amend of a covered task or of one they depend on that would make that, is refused/, `${f}: the deadlock is refused`);
    has(t, /A work's `review` can also be a list of 2 to 4 steps, each making its own review by its own reviewer \(each is another reviewer's context and turn\)/, `${f}: a review list is an option with its cost`);
    has(t, /counting only reviews its steps made or by a worker the list names\. A review you make by a listed worker stands for that worker's step; by anyone else it is an additional review that must also hold and counts for none/, `${f}: an unlisted reviewer's review`);
    assert.doesNotMatch(t, /belay carries out the split you choose: a review/, `${f}: hand-made reviews are not listed as carried out`);
    assert.doesNotMatch(t, /review: \[/, `${f}: the list is described in words, once, not as syntax`);
    assert.strictEqual(t.split('share: "<label>"').length - 1, 1, `${f}: the share syntax is given once`);
  }
});

test('neither prompt states a fixed worker-to-task mapping, and "preferred" is kept to fix rounds and re-reviews', () => {
  for (const f of BOTH) {
    const t = read(f);
    for (const m of [/One reviewer should cover/, /each task gets its own reviewer/i, /one reviewer covers the tasks/i, /spawn a reviewer yourself to reuse it/, /name a worker only when waiting is acceptable/]) assert.doesNotMatch(t, m, `${f}: ${m}`);
    has(t, /For fix rounds and re-reviews, reusing a worker is preferred/, `${f}: the operator's 2026-10-27 sentence, scoped`);
    assert.strictEqual(t.split('is preferred').length - 1, 1, `${f}: "preferred" appears once`);
  }
});

test('both prompts say to preview a batch before creating it, with what out of proportion means, and to read status before a worker gets more work', () => {
  const { PLAN_FIRST } = require(path.join(ROOT, 'src/cli/run-levers.cjs'));
  for (const f of BOTH) {
    const t = read(f);
    has(t, /- Before you create a batch, call `mcp__belay__task_create` with `preview: true` and read `agents`/, `${f}: preview first, as its own bullet`);
    has(t, /a fresh builder and reviewer for each piece of work that fills a small part of a window, the workers are out of proportion to the work: change the batch, then create it/, `${f}: out of proportion, in the sizing terms`);
    has(t, /Use `mcp__belay__status` to see what is alive[^.]*context size \(a stopped worker keeps its last figure; a dead one shows none\)\. Read it before you hand a worker another task or decide who reviews what\./, `${f}: status before more work, beside what status shows`);
  }
  // The plan-first line, read at the moment the orchestrator plans, points at that step rather than repeating it.
  assert.match(PLAN_FIRST, /^Plan the work first: preview and size the batch \(see Tasks\), then create every work task/);
  assert.doesNotMatch(PLAN_FIRST, /out of proportion/, 'the rendered prompt carries the preview text once');
});

test('both prompts close with the result in order and the exact landing command; only the interactive one offers to run it', () => {
  for (const f of BOTH) {
    const t = read(f);
    const i = t.indexOf('in this order: what merged and into which branch');
    assert.ok(i > 0, `${f}: the order starts with what merged`);
    const close = t.slice(i, i + 900);
    const at = (s) => { const k = close.indexOf(s); assert.ok(k >= 0, `${f}: the close names ${s}`); return k; };
    const seq = ['what did not merge, and why', 'should-fix findings left open', 'merge checks were changed', "workers' cost and agent count", '`git merge --ff-only belay/integrate/<run>`'].map(at);
    assert.deepStrictEqual(seq, [...seq].sort((a, b) => a - b), `${f}: in that order`);
    has(close, /only if it refuses[^)]*`git merge belay\/integrate\/<run>` makes a merge belay has not checked/, `${f}: the plain merge is the fallback, unchecked`);
    has(t, /which you merge into only as Rules of thumb allow/, `${f}: the merge rules are pointed at`);
    has(t, /Do not treat it as how a run ends: the integration branch is what you leave for the user\./, `${f}: the merge rule is kept`);
    has(t, /such a merge needs the user's approval/, `${f}: the approval gate is kept`);
  }
  has(read('orchestrator-interactive.md'), /Offer to do it once they say so: that command, or `integrate` into their branch with `approved_in_chat: true`/, 'interactive: the offer');
  has(read('orchestrator-interactive.md'), /only prepares a checked-out branch: report the `git merge --ff-only <commit>` it gives, not a merge/, 'interactive: a prepared merge is not reported as a merge');
  assert.doesNotMatch(read('orchestrator.md'), /Offer to do it/, 'headless: nobody is there to answer an offer');
});

test('the closing command names the branch belay merges into, and the prepared line is the one the core writes', () => {
  // The run's own branch is `belay/integrate/<run id>` (methods-integration.cjs), and a merge prepared for a checked-out user branch carries `git merge --ff-only <sha>`.
  assert.match(fs.readFileSync(path.join(ROOT, 'src/core/methods-integration.cjs'), 'utf8'), /`belay\/integrate\/\$\{caller\.run_id\}`/);
  assert.match(fs.readFileSync(path.join(ROOT, 'src/core/merge-user.cjs'), 'utf8'), /ff_command: `git merge --ff-only \$\{merged\}`/);
});
