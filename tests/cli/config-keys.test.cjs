'use strict';
require('../helpers/tmp.cjs');
// config-keys.test.cjs - a limit in belay.config.json that no run would read is refused with the place it belongs; any other name that is not
// read there gets one line and the run starts.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSpec } = require('../../src/cli/run-spec.cjs');

// What `belay run` makes of this config, with a spec that adds `spec` to the interactive defaults.
function parse(t, config, spec = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-keys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'belay.config.json'), JSON.stringify(config));
  return parseSpec(null, dir, { defaultSpec: { worktree: dir, mode: 'interactive', ...spec } });
}

test('a limit where belay would ignore it is refused, and the message says where it belongs', (t) => {
  assert.match(parse(t, { budget_usd: 5 }).error, /"budget_usd" there .* under "run"/);
  assert.match(parse(t, { run: { budget: 5 } }).error, /"run\.budget" there .* under "run"/);
  assert.match(parse(t, { run: { max_parallel_builds: 2 } }).error, /"run\.max_parallel_builds" there .* in the run spec/);
  assert.match(parse(t, { merge_checks: [{ argv: ['npm', 'test'] }] }).error, /"merge_checks" there .* under "run"/);
  assert.match(parse(t, { run: { timeout_ms: 60000 } }).error, /interactive run has no time limit/);
});

test('any other name that is not read there is one warning, and the run starts', (t) => {
  const { error, levers } = parse(t, { $schema: 'x', colour: 'red', policy: null, notes: true, run: { model: 'm', budget_usd: 5 } });
  assert.strictEqual(error, undefined);
  assert.strictEqual(levers.warnings.length, 1);
  for (const said of [/"colour" \(an unknown name\)/, /"policy" \(it belongs under "run"\)/, /"notes" \(it belongs under "memory"\)/, /"run\.model" \(it belongs in the run spec/]) assert.match(levers.warnings[0], said);
  assert.doesNotMatch(levers.warnings[0], /schema|budget_usd/);
});

test('a limit the run has anyway, or that sets none, does not stop it', (t) => {
  assert.strictEqual(parse(t, { budget_usd: 5 }, { budget_usd: 3 }).levers.budget_usd, 3);
  assert.strictEqual(parse(t, { timeout_ms: 0, run: { fix_hard_cap: null } }).error, undefined);
});

test('a config with only names belay reads gets no warning', (t) => {
  const config = { data_dir: '.belay', claude_exe: null, codex_exe: null, worker_surface: 'locked', mod: { pane: 'docked' }, memory: {}, agents: {}, workers: {}, prices: {}, pass_env: ['STRIPE_TEST_KEY'], run: { budget_usd: 5, policy: {}, merge_checks: [], landed_on: 'origin/main' } };
  const got = parse(t, config);
  assert.deepStrictEqual([got.error, got.levers.warnings], [undefined, undefined]);
});
