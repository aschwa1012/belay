'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// The review standard tells a reviewer to attack the work, and the rule for a blocking finding is unchanged.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const STANDARD = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'run', 'prompts', 'review-standard.md'), 'utf8').replace(/\r\n/g, '\n');

const BLOCKING_RULE = `A review is \`refuted\` only if it has at least one blocking finding. Every blocking finding names its clause; everything else is \`should-fix\` or \`note\`. A finding is \`blocking\` only if it:
- (a) breaks one of the brief's stated acceptance criteria: an ordering or input the brief admits makes a
  stated assertion fail. Forcing a reachable ordering is evidence; passing when run does not clear it;
- (b) breaks an invariant in the repository's \`CLAUDE.md\`;
- (c) is a regression: behaviour that worked at the base no longer works;
- (d) causes a hang, data loss, an orphaned process or a security hole.`;

test('the standard tells the reviewer to find reasons the work does not hold', () => {
  assert.match(STANDARD, /find reasons the work does not hold/);
  assert.match(STANDARD, /inputs, orderings and states that make it fail/);
  assert.match(STANDARD, /each new test would fail without the change it claims to prove/);
  assert.match(STANDARD, /would fail without the change it claims to prove, by reading, or on a copy in your scratch folder\./);
  assert.match(STANDARD, /what you tried and what you could not check/);
});

test('the blocking rule is byte for byte unchanged, and the attack text comes before it', () => {
  assert.ok(STANDARD.includes(BLOCKING_RULE));
  assert.ok(STANDARD.indexOf('find reasons') < STANDARD.indexOf(BLOCKING_RULE));
});
