'use strict';
require('../helpers/tmp.cjs');
// hooks-off.test.cjs — the line that says belay's guards are off because a settings file switches all hooks off: when it is said, of whom, and when nothing is.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo, commit } = require('../core/worktree-helpers.cjs');
const { find, startLine, promptSection } = require('../../src/run/hooks-off.cjs');
const { statusWorkerLines } = require('../../src/cli/belay-facts.cjs');

const PASS = { types: {}, path: null, surface: 'pass' };
function sandbox({ repo = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'belay-hooks-off-')).replace(/\\/g, '/');
  const at = { dir: repo ? makeRepo(root) : `${root}/proj`, userFile: `${root}/user.json`, managedDir: `${root}/managed` };
  const put = (file, v) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof v === 'string' ? v : JSON.stringify(v)); };
  return { at, project: (v) => put(`${at.dir}/.claude/settings.json`, v), local: (v) => put(`${at.dir}/.claude/settings.local.json`, v), user: (v) => put(at.userFile, v), managed: (f, v) => put(`${at.managedDir}/${f}`, v),
    line: (defaults = PASS, interactive = false) => startLine({ defaults, interactive, ...at }), end: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a file that switches all hooks off is named at the start of the run, with whose guards are off', async () => {
  const s = sandbox();
  try {
    s.project({ disableAllHooks: true });
    assert.match(await s.line(), /^belay run: \.claude\/settings\.json switches .*guards are off too for pass-mode workers \(not the reviewers\) and the orchestrator: .*killing processes by name/);
    assert.match(await s.line(PASS, true), /no belay panel/, 'an interactive orchestrator loses belay\'s mod with the hooks');
    assert.doesNotMatch(await s.line({ types: { orchestrator: { worker_surface: 'locked' } }, surface: null }, true), /orchestrator|panel/, 'a locked orchestrator is not reached');
    s.project({}); s.user({ disableAllHooks: true });
    const line = await s.line();
    assert.ok(line.includes(s.at.userFile) && !line.includes('not the reviewers'), line);
    assert.deepStrictEqual(find({ ...s.at, userOnly: true }).source, 'user settings');
    assert.match(statusWorkerLines([{ id: 'w1', hooks_off: 'user settings' }])[0], /guards are off/);
  } finally { s.end(); }
});

test('only an orchestrator that no wake can reach is told so in its prompt', () => {
  const s = sandbox();
  const section = (defaults, interactive) => promptSection({ defaults, interactive, ...s.at });
  try {
    assert.strictEqual(section(PASS, true), '', 'hooks run');
    s.project({ disableAllHooks: true });
    assert.match(section(PASS, true), /no wake will come[^]*mcp__belay__status/);
    assert.strictEqual(section(PASS, false), '', 'a headless one is woken on its stdin');
    assert.match(section({ types: {}, surface: null }, true), /no wake will come/, 'the default is the user\'s own setup');
    assert.strictEqual(section({ types: { orchestrator: { worker_surface: 'locked' } }, surface: null }, true), '', 'a locked one reads no such file');
  } finally { s.end(); }
});

test('workers are judged by the committed settings, the orchestrator by the folder on disk', async () => {
  const s = sandbox({ repo: true });
  try {
    s.project({ disableAllHooks: true }); // not committed: no tree has it
    const line = await s.line();
    assert.ok(line.includes('the orchestrator') && !line.includes('workers'), line);
    commit(s.at.dir, 'hooks off');
    s.project({}); // the removal is not committed
    assert.match(await s.line(), /as committed.* for pass-mode workers \(not the reviewers\):/);
  } finally { s.end(); }
});

test('nothing is said when hooks run, when a higher file keeps them on, when no pass-mode agent loads the file, or when a file cannot be read', async () => {
  const s = sandbox();
  try {
    assert.strictEqual(await s.line(), null, 'no settings at all');
    s.user({ disableAllHooks: true });
    assert.strictEqual(await s.line({ types: {}, surface: 'locked' }), null, 'a locked run');
    s.project({ disableAllHooks: false });
    assert.match(await s.line(), /for pass-mode reviewers:/, 'a reviewer reads the user\'s file only');
    s.user('{ not json');
    assert.strictEqual(await s.line(), null);
    s.project({ disableAllHooks: true }); s.local({ disableAllHooks: false });
    assert.strictEqual(await s.line(), null, 'the project\'s local file wins');
    s.managed('managed-settings.json', { disableAllHooks: true }); s.managed('managed-settings.d/10-a.json', { disableAllHooks: false });
    assert.strictEqual(await s.line(), null, 'a later managed part wins');
  } finally { s.end(); }
});
