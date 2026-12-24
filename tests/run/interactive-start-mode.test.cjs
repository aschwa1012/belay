'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// The permission mode of `belay run --interactive` is the user's: manual, plan and accept-edits are recorded and end nothing.

const { test } = require('node:test');
const assert = require('node:assert');

const { checkSessionFile } = require('../../src/run/interactive-session.cjs');
const { renderText } = require('../../src/cli/run-render.cjs');

const REQ = { model: 'claude-opus-5-6', permissionMode: 'auto', effort: null, versionFloor: '2.1.280' };
const line = (o) => `${JSON.stringify({ version: '2.1.357', ...o })}\n`;
const began = (permissionMode) => line({ type: 'permission-mode', permissionMode });
const user = (content, extra) => line({ type: 'user', message: { role: 'user', content }, ...extra });
const REPLY = line({ type: 'assistant', message: { role: 'assistant', model: REQ.model, content: [{ type: 'text', text: 'ok' }] } });

test('each of the user\'s modes passes, and the one recorded is the first message\'s own, not the one the file began in', () => {
  for (const mode of ['auto', 'default', 'plan', 'acceptEdits']) {
    const r = checkSessionFile(began('default') + user('<command-name>/context</command-name>') + user('hello', { permissionMode: mode }) + REPLY, REQ);
    assert.strictEqual(r.ok, true, mode);
    assert.strictEqual(r.facts.permission_mode, mode);
  }
});

test('a first message whose rows name no mode (a command that is a prompt) waits only for the reply, and the mode is not known', () => {
  const rows = began('plan') + user('<command-message>essay</command-message>\n<command-name>/essay</command-name>') + user([{ type: 'text', text: 'Write an essay.' }], { isMeta: true });
  assert.deepStrictEqual(checkSessionFile(rows, REQ).pending, ['model']);
  const r = checkSessionFile(rows + REPLY, REQ);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.facts.permission_mode, null);
});

test('the closing text says what a mode other than auto means', () => {
  const text = (permission_mode) => renderText({ run_id: 'r1', mode: 'interactive', ended_by: 'x', orchestrator: { pid: 1, session_id: 's', exit_code: 0, interactive: { actual: { permission_mode } } } });
  assert.match(text('default'), /first message: manual .*waited for you/);
  assert.doesNotMatch(text('auto'), /permission mode/);
});
