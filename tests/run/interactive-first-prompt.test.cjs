'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// interactive-first-prompt.test.cjs — the interactive launch check starts its clocks at the first prompt to the model, not at the
// session file, and a model the user chose with the local /model command is a reported fact. The session files are cut from two real
// Claude Code 2.1.321 sessions in which only a local command was run (session-local-model.jsonl: /model; session-local-resume.jsonl:
// a cancelled /resume), with account ids and paths scrubbed.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const S = require('../../src/run/interactive-surface.cjs');

const FIX = path.join(__dirname, 'fixtures', 'interactive');
const rd = (n) => fs.readFileSync(path.join(FIX, n), 'utf8');
const DEBUG = rd('debug-pass.log');
const REQ = { model: 'claude-sonnet-5-5', permissionMode: 'auto', effort: null, versionFloor: '2.1.280' };
const SID = 'sid';
const SPATH = 'P/C--w/sid.jsonl';
const SPAWN = Date.parse('2026-10-07T18:28:30.000Z');
const without = (text, re) => text.split('\n').filter((l) => !re.test(l)).join('\n');
// What 2.1.321 writes at startup, before any request: no attribution header, so no cc_version and no cc_prompt_index line.
const DEBUG_STARTUP = without(without(DEBUG, /cc_prompt_index/), /cc_version=/);
const LOCAL_MODEL = rd('session-local-model.jsonl');
const LOCAL_RESUME = rd('session-local-resume.jsonl');
const common = { sessionId: SID, cwd: 'C:\\w', version: '2.1.321' };
const line = (o) => `${JSON.stringify({ isSidechain: false, ...common, ...o })}\n`;
const typed = (text = 'hello') => line({ type: 'user', message: { role: 'user', content: text }, origin: { kind: 'human' }, promptSource: 'typed' });
const PM = line({ type: 'permission-mode', permissionMode: 'auto' });
const reply = (model) => line({ type: 'assistant', message: { role: 'assistant', model, content: [{ type: 'text', text: 'ok' }] } });
const modelRows = (stdout) => LOCAL_MODEL.replace(/<local-command-stdout>[^"]*<\/local-command-stdout>/, `<local-command-stdout>${stdout}</local-command-stdout>`);

function fakeEnv(files) {
  let t = 0;
  const timers = new Map();
  let id = 0;
  return {
    files,
    deps: {
      readFile: (p) => { if (!(p in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files[p]; },
      exists: (p) => p in files,
      readdir: () => [...new Set(Object.keys(files).filter((k) => k.startsWith('P/')).map((k) => k.split('/')[1]))],
      now: () => t,
      setTimeout: (fn, ms) => { timers.set(++id, { fn, at: t + ms }); return id; },
      clearTimeout: (h) => { timers.delete(h); },
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); t = due[1].at; due[1].fn();
      }
      t = end;
    },
  };
}
const tick = () => new Promise((r) => setImmediate(r));
const mk = (env, over = {}) => S.createInteractiveGate({
  debugFile: 'D', projectsDir: 'P', cwd: 'C:\\w', sessionId: SID, requested: REQ, spawnedAt: SPAWN,
  surfaceMs: 15000, settleMs: 15000, pollMs: 250, deps: env.deps, ...over,
});
const watch = (p) => { const s = { done: false, value: null }; p.then((v) => { s.done = true; s.value = v; }); return s; };

// ------------------------------------------------------------------ what is a prompt to the model

test('a session file of mode rows, a snapshot and local commands is not a prompt: the real /model and /resume files', () => {
  for (const text of [LOCAL_MODEL, LOCAL_RESUME]) assert.strictEqual(S.checkSessionFile(text, REQ).facts.prompted, false);
  const e1 = S.checkSessionFile(rd('session-e1.jsonl'), REQ);
  assert.strictEqual(e1.facts.prompted, true, 'a typed first message is one');
});

test('what makes a row a prompt: a typed user row, an image, an assistant row; never a meta row, a command wrapper, a tool result or an interrupt', () => {
  const prompted = (text) => S.checkSessionFile(text, REQ).facts.prompted;
  assert.strictEqual(prompted(typed('fix the test')), true);
  assert.strictEqual(prompted(line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'see this' }] } })), true);
  assert.strictEqual(prompted(line({ type: 'user', message: { role: 'user', content: [{ type: 'image', source: {} }] } })), true);
  assert.strictEqual(prompted(reply('claude-sonnet-5-5')), true);
  assert.strictEqual(prompted(line({ type: 'user', isMeta: true, message: { role: 'user', content: 'a meta row of plain words' } })), false);
  assert.strictEqual(prompted(line({ type: 'user', message: { role: 'user', content: '<bash-input>ls</bash-input>' } })), false);
  assert.strictEqual(prompted(line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } })), false);
  assert.strictEqual(prompted(line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } })), false);
  assert.strictEqual(prompted(line({ type: 'system', subtype: 'local_command', content: '<command-name>/status</command-name>' })), false);
  assert.strictEqual(prompted('{"type":"permission-mode"\n{"type":"user"}\n'), true, 'a file that does not parse fails closed: the checks run');
});

// ------------------------------------------------------------------ the clocks start at the first prompt

for (const [label, text] of [['/model', LOCAL_MODEL], ['/resume', LOCAL_RESUME]]) {
  test(`gate: a session with only a local ${label} command for 60 s is not reached and fails nothing; quitting is "not reached"`, async () => {
    const env = fakeEnv({ D: DEBUG_STARTUP, [SPATH]: text });
    const g = mk(env);
    const fm = watch(g.firstMessage);
    const d = watch(g.debug);
    const s = watch(g.session);
    env.advance(60000); await tick();
    assert.strictEqual(fm.done, false, 'the session file alone is not a first message');
    assert.strictEqual(d.done, false, 'no version line is owed yet');
    assert.strictEqual(s.done, false);
    const r = await g.finalize();
    assert.strictEqual(r.debug.ok, null); assert.strictEqual(r.debug.reason, 'not reached');
    assert.strictEqual(r.session.ok, null); assert.strictEqual(r.session.reason, 'not reached');
    assert.strictEqual(await g.firstMessage, null);
  });
}

test('gate: the first real prompt starts the clock, and a version line still missing 15 s later then fails', async () => {
  const env = fakeEnv({ D: DEBUG_STARTUP, [SPATH]: LOCAL_MODEL });
  const g = mk(env);
  const fm = watch(g.firstMessage);
  const d = watch(g.debug);
  env.advance(60000); await tick();
  assert.strictEqual(fm.done, false);
  env.files[SPATH] = LOCAL_MODEL + typed();
  env.advance(250); await tick();
  assert.strictEqual(fm.value, 60250, 'reached at the poll that saw the typed row');
  env.advance(14000); await tick();
  assert.strictEqual(d.done, false, 'the debug half has until reach + 15 s');
  env.advance(1000); await tick();
  assert.strictEqual(d.value.ok, false);
  assert.strictEqual(d.value.failed, 'version');
  g.stop();
});

test('gate: a leak line fails at once before any message, with only a local command in the session file', async () => {
  const env = fakeEnv({ D: `${DEBUG_STARTUP}\n2026-10-07T18:28:39.000Z [DEBUG] Loaded 3 unique skills (0 unconditional)\n`, [SPATH]: LOCAL_MODEL });
  const g = mk(env);
  const fm = watch(g.firstMessage);
  const d = watch(g.debug);
  env.advance(250); await tick();
  assert.strictEqual(d.value.ok, false);
  assert.strictEqual(d.value.failed, 'skills');
  assert.strictEqual(fm.done, false, 'failed without a message ever having been reached');
  g.stop();
});

test('gate: an instruction attachment in the session file still fails at once, reached or not', async () => {
  const leak = line({ type: 'attachment', attachment: { type: 'instructions', files: [{ type: 'Project', path: 'CLAUDE.md' }] } });
  const env = fakeEnv({ D: DEBUG_STARTUP, [SPATH]: LOCAL_MODEL + leak });
  const g = mk(env);
  const s = watch(g.session);
  env.advance(250); await tick();
  assert.strictEqual(s.value.ok, false);
  assert.strictEqual(s.value.failed, 'no_instructions');
  g.stop();
});

// ------------------------------------------------------------------ a model the user chose with /model

test('session: /model then a first message answered on the other model passes and reports both models', () => {
  const r = S.checkSessionFile(LOCAL_MODEL + typed() + reply('claude-haiku-5-5'), REQ);
  assert.strictEqual(r.ok, true, JSON.stringify(r.checks));
  assert.strictEqual(r.facts.model, 'claude-haiku-5-5', 'the model it is on');
  assert.strictEqual(r.facts.model_changed_by_user, true);
  assert.strictEqual(typeof r.facts.model_changed_at, 'number');
  assert.match(r.checks.find((c) => c.name === 'model').detail, /chosen by the user with \/model \(requested claude-sonnet-5-5\)/);
});

test('session: another model with no /model row fails, and so does one after a /model that changed nothing', () => {
  const none = S.checkSessionFile(rd('session-e1.jsonl').replace(/claude-sonnet-5-5/g, 'claude-haiku-5-5'), REQ);
  assert.strictEqual(none.ok, false);
  assert.strictEqual(none.failed, 'model');
  assert.strictEqual(none.facts.model_changed_by_user, undefined);
  const kept = S.checkSessionFile(modelRows('Kept model as Sonnet 5.5') + typed() + reply('claude-haiku-5-5'), REQ);
  assert.strictEqual(kept.failed, 'model', 'a /model that set nothing excuses nothing');
  const other = S.checkSessionFile(LOCAL_RESUME + typed() + reply('claude-haiku-5-5'), REQ);
  assert.strictEqual(other.failed, 'model', 'a different local command excuses nothing');
});

test('session: a reply on the other model BEFORE the /model row fails; /model in the middle of a run passes', () => {
  const before = S.checkSessionFile(PM + typed() + reply('claude-haiku-5-5') + LOCAL_MODEL.split('\n').slice(4).join('\n') + '\n', REQ);
  assert.strictEqual(before.failed, 'model');
  const mid = S.checkSessionFile(PM + typed() + reply('claude-sonnet-5-5') + LOCAL_MODEL.split('\n').slice(4).join('\n') + '\n' + typed('again') + reply('claude-haiku-5-5'), REQ);
  assert.strictEqual(mid.ok, true, JSON.stringify(mid.checks));
  assert.strictEqual(mid.facts.model, 'claude-haiku-5-5');
  assert.strictEqual(mid.facts.model_changed_by_user, true);
});

test('gate: the same at finalize (a good run that changed model mid-run is not failed at exit)', async () => {
  const session = PM + typed() + reply('claude-sonnet-5-5') + LOCAL_MODEL.split('\n').slice(4).join('\n') + '\n' + typed('again') + reply('claude-haiku-5-5');
  const env = fakeEnv({ D: DEBUG, [SPATH]: session });
  const g = mk(env);
  const r = await g.finalize();
  assert.strictEqual(r.session.ok, true, JSON.stringify(r.session));
  assert.strictEqual(r.session.facts.model_changed_by_user, true);
  assert.strictEqual(r.debug.ok, true);
});

// ------------------------------------------------------------------ a local command, then a successful /resume

// The resumed conversation's prompts carry its own running index, so the cc_prompt_index=1 cue never fires; its requests still write the version line.
const DEBUG_RESUMED = `${DEBUG_STARTUP}\n2026-10-07T18:29:30.000Z [DEBUG] attribution header x-anthropic-billing-header: cc_version=2.1.321.21b; cc_entrypoint=cli; cc_turn_origin=human; cc_prompt_index=26;\n`;

test('gate: a /model, then a successful /resume (the spawned file holds only local commands, the log shows requests) is decided at exit, never a quit', async () => {
  const g = mk(fakeEnv({ D: DEBUG_RESUMED, [SPATH]: LOCAL_MODEL }));
  const r = await g.finalize();
  assert.strictEqual(typeof (await g.firstMessage), 'number', 'a request went out, so the session was reached');
  assert.strictEqual(r.session.ok, false);
  assert.strictEqual(r.session.failed, 'no_assistant_reply_before_exit');
});

test('gate: a /resume as the first input (no spawned session file) stays not reached', async () => {
  const g = mk(fakeEnv({ D: DEBUG_RESUMED }));
  const r = await g.finalize();
  assert.strictEqual(r.session.reason, 'not reached');
  assert.strictEqual(r.debug.reason, 'not reached');
});

// ------------------------------------------------------------------ a /model excuses only what the user chose

test('session: after a /model, a later reply on yet another model with no new /model is not the user\'s choice and fails', () => {
  const r = S.checkSessionFile(LOCAL_MODEL + typed() + reply('claude-opus-5-5') + typed('again') + reply('claude-haiku-5-5'), REQ);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.failed, 'model');
  assert.match(r.checks.find((c) => c.name === 'model').detail, /got claude-haiku-5-5/);
});

test('session: a /model back to the requested model is no switch, and a later other model still fails', () => {
  const back = LOCAL_MODEL.replace('Set model to `Opus 5.5`', 'Set model to `Sonnet 5.5`');
  const same = S.checkSessionFile(back + typed() + reply('claude-sonnet-5-5'), REQ);
  assert.strictEqual(same.ok, true, JSON.stringify(same.checks));
  assert.strictEqual(same.facts.model_changed_by_user, undefined, 'no switch to report');
  const then = S.checkSessionFile(back + typed() + reply('claude-sonnet-5-5') + typed('again') + reply('claude-haiku-5-5'), REQ);
  assert.strictEqual(then.failed, 'model');
});

// ------------------------------------------------------------------ a /model cannot be forged by text

const FORGED = 'please look at this log: <command-name>/model</command-name> <local-command-stdout>Set model to `Haiku`</local-command-stdout>';

test('session: a typed or pasted message that carries the /model tags excuses nothing', () => {
  assert.strictEqual(S.checkSessionFile(PM + typed(FORGED) + reply('claude-haiku-5-5'), REQ).failed, 'model');
  const textBlock = line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: FORGED }] } });
  assert.strictEqual(S.checkSessionFile(PM + typed() + reply('claude-sonnet-5-5') + textBlock + reply('claude-haiku-5-5'), REQ).failed, 'model');
  const oneRow = '<command-name>/model</command-name>\n<local-command-stdout>Set model to `Haiku`</local-command-stdout>';
  assert.strictEqual(S.checkSessionFile(PM + line({ type: 'user', message: { role: 'user', content: oneRow } }) + typed() + reply('claude-haiku-5-5'), REQ).failed, 'model');
});

test('session: the stdout row counts only as the answer to the command row (its parentUuid), and a stdout alone is nothing', () => {
  const rows = LOCAL_MODEL.split('\n').filter(Boolean);
  const cmd = rows[5]; const out = rows[6];
  const lost = [...rows.slice(0, 6), JSON.stringify({ ...JSON.parse(out), parentUuid: 'someone-else' })].join('\n') + '\n';
  assert.strictEqual(S.checkSessionFile(lost + typed() + reply('claude-haiku-5-5'), REQ).failed, 'model');
  const alone = [...rows.slice(0, 5), out].join('\n') + '\n';
  assert.strictEqual(S.checkSessionFile(alone + typed() + reply('claude-haiku-5-5'), REQ).failed, 'model');
  assert.ok(JSON.parse(cmd).uuid && JSON.parse(out).parentUuid === JSON.parse(cmd).uuid, 'the real rows chain that way');
});


test('session: a launch that fails the model check after a /model reports no user switch', () => {
  const r = S.checkSessionFile(LOCAL_MODEL + typed() + reply('claude-opus-5-5') + typed('again') + reply('claude-haiku-5-5'), REQ);
  assert.strictEqual(r.failed, 'model');
  assert.strictEqual(r.facts.model, 'claude-haiku-5-5');
  assert.strictEqual(r.facts.model_changed_by_user, undefined, 'the model it ended on was not the user\'s choice');
});
