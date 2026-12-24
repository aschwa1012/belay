'use strict';
// interactive-session.cjs - the session-file half of the interactive orchestrator's surface gate (interactive-surface.cjs
// re-exports it), and the small result helpers both halves use. The session file is the JSONL Claude Code writes for the
// session; its format is undocumented, so every check keys on a shape measured in the probe receipts and fails when it is
// absent. With `requested.record` (a pass launch) the instruction attachment is a fact, not a failure. Pure: text in, result out.

const { compareVersions, MIN_CLAUDE_CODE_VERSION } = require('./ready.cjs');

// A check that could not run because its line (or entry) is not there yet. `missing` lets the gate
// tell "still waiting" from "decisively wrong"; both have ok false in a debug result.
const pass = (name, detail) => ({ name, ok: true, detail });
const fail = (name, detail) => ({ name, ok: false, detail });
const absent = (name, expected) => ({ name, ok: false, missing: true, detail: `no line matching ${expected}` });

function summarise(checks, facts) {
  const failedNow = checks.find((c) => c.ok === false && !c.missing);
  const pending = checks.filter((c) => c.missing).map((c) => c.name);
  const ok = checks.every((c) => c.ok === true);
  const failed = (failedNow || checks.find((c) => c.ok === false) || {}).name;
  return { ok, checks, facts, ...(ok ? {} : { failed }), ...(pending.length ? { pending } : {}) };
}

function parseLines(text) {
  const t = String(text || '');
  const lines = t.split('\n');
  const tailOpen = !t.endsWith('\n'); // the last line may be half written; it is not a parse failure yet
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    let v;
    try { v = JSON.parse(lines[i]); } catch (e) {
      if (i === lines.length - 1 && tailOpen) continue;
      return { entries, error: `line ${i + 1} is not JSON (${e.message.slice(0, 60)})` };
    }
    // `null`, a number or an array parses but is no session entry: unrecognised, so the parse check fails.
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return { entries, error: `line ${i + 1} is not a JSON object (unrecognised entry)` };
    entries.push(v);
  }
  return { entries, error: null };
}

// What a session file row is. Claude Code writes the file for a local slash command too (`/model`, `/resume`: the real
// 2.1.321 rows are a meta `<local-command-caveat>`, a `<command-name>` row and a `<local-command-stdout>` row, or a
// `system` `local_command` row), and no request to the model is made for it. A prompt to the model is an assistant row, or a user
// row that is not meta and whose text is not one of those wrappers. A user row of a shape nobody has seen counts as a prompt
// (the checks then run: a gate never skips on what it cannot read).
const RE_WRAPPED = /^\s*<(?:command-name|command-message|command-args|local-command-|bash-input|bash-stdout|bash-stderr)/;
const RE_INTERRUPT = /^\s*\[Request interrupted/;
const RE_MODEL_CMD = /^\s*<command-name>\/?model<\/command-name>/;
const RE_MODEL_SET = /^\s*<local-command-stdout>\s*Set model to\b/; // the real stdout of a /model that changed the model: "Set model to `Opus 5.5` and saved as your default ..."
const rowText = (e) => {
  const c = e.message && e.message.content !== undefined ? e.message.content : e.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
  return '';
};
function isPromptRow(e) {
  if (e.type === 'assistant') return true;
  if (e.type !== 'user' || e.isMeta === true) return false;
  const c = e.message && e.message.content;
  if (typeof c === 'string') return c.trim() !== '' && !RE_WRAPPED.test(c);
  if (Array.isArray(c)) return c.some((b) => b && (b.type === 'image' || (b.type === 'text' && typeof b.text === 'string' && !RE_WRAPPED.test(b.text) && !RE_INTERRUPT.test(b.text))));
  return true;
}

// An interactive session is the user's own: these modes (default is manual) never end it. Outside auto the user is asked more, not less.
const USER_MODES = ['auto', 'default', 'plan', 'acceptEdits'];

function checkSessionFile(text, requested = {}) {
  const floor = requested.versionFloor || MIN_CLAUDE_CODE_VERSION;
  const { entries, error } = parseLines(text);
  const checks = [];
  // `prompted`: the session was reached, a request went to the model (or the file cannot be read, which fails closed).
  const facts = { permission_mode: null, model: null, version: null, effort: null, prompted: !!error || entries.some(isPromptRow) };
  if (error) checks.push(fail('parse', error));

  // The mode of the first message, from its own row; null when that row names none (a command that is a prompt). It decides nothing.
  // What can fail is the mode the file began in, and only one that is not the user's to pick here.
  facts.permission_mode = (entries.find(isPromptRow) || {}).permissionMode || null;
  const began = (entries.find((e) => e.type === 'permission-mode') || {}).permissionMode;
  if (began && began !== requested.permissionMode && !USER_MODES.includes(began)) {
    facts.permission_mode = began;
    checks.push(fail('permission_mode', `got ${began}, requested ${requested.permissionMode}`));
  } else checks.push(pass('permission_mode', facts.permission_mode || 'not known'));

  const att = entries.filter((e) => e.attachment).map((e) => e.attachment);
  // The model is the assistant entries' `message.model` (E1, I1: claude-sonnet-5-5). A typed-first-message
  // session carries no `model` or `environment` attachment (E1, I1, I2), so none is required.
  // A model the user chose with the local /model command before a row is that row's fact, not a failed launch: the rows
  // are read in order, and one that differs is excused only when a /model that set the model comes before it.
  // The user's own choice is a command row (`<command-name>/model`) and its stdout row (`Set model to ...`, parentUuid = the command row's
  // uuid), both starting with their tag and neither a prompt: text a user typed or pasted can carry the tags and excuses nothing. A set
  // excuses the model of the assistant rows that follow it only while they are on the model it produced (the first reply after it),
  // so a later switch the user did not make (a refusal fallback, /fast) is not reported as chosen.
  const rows = [];
  let cmdUuid = null; let setAt = null; let pendingSet = false; let userModel = null;
  for (const e of entries) {
    if (e.type === 'user' || (e.type === 'system' && e.subtype === 'local_command')) {
      if (isPromptRow(e)) continue;
      const t = rowText(e);
      if (RE_MODEL_CMD.test(t)) cmdUuid = e.uuid || null;
      else if (RE_MODEL_SET.test(t) && cmdUuid !== null && e.parentUuid === cmdUuid) {
        pendingSet = true; cmdUuid = null;
        const ts = Date.parse(e.timestamp); setAt = Number.isFinite(ts) ? ts : null;
      }
    } else if (e.type === 'assistant' && e.message && e.message.model && !e.message.model.startsWith('<')) {
      if (pendingSet) { userModel = e.message.model; pendingSet = false; }
      rows.push({ model: e.message.model, byUser: userModel !== null && e.message.model === userModel });
    }
  }
  if (!rows.length) checks.push(absent('model', '{"type":"assistant","message":{"model":...}}'));
  else {
    facts.model = rows[rows.length - 1].model; // the model it is on now
    const wrong = [...new Set(rows.filter((r) => r.model !== requested.model && !r.byUser).map((r) => r.model))];
    const chosen = [...new Set(rows.filter((r) => r.model !== requested.model && r.byUser).map((r) => r.model))];
    // Reported as a switch only when it ended on a model other than the requested one (a /model back to it is no switch).
    const switched = chosen.length > 0 && facts.model !== requested.model && rows[rows.length - 1].byUser; // a launch that ends on a model the user did not choose records no user switch
    if (switched) { facts.model_changed_by_user = true; facts.model_changed_at = setAt; }
    checks.push(wrong.length ? fail('model', `got ${wrong.join(', ')}, requested ${requested.model}`)
      : pass('model', switched ? `${facts.model}, chosen by the user with /model (requested ${requested.model})` : facts.model));
  }

  const versioned = entries.find((e) => typeof e.version === 'string');
  if (!versioned) checks.push(absent('version', '"version":"<x.y.z>" on an entry'));
  else {
    facts.version = versioned.version;
    checks.push(compareVersions(facts.version, floor) < 0
      ? fail('version', `Claude Code ${facts.version} is below the floor ${floor}; update Claude Code`)
      : pass('version', facts.version));
  }

  const efforts = [...new Set(entries.filter((e) => e.type === 'assistant' && e.effort).map((e) => e.effort))];
  if (efforts.length) facts.effort = efforts[0];
  if (!requested.effort) checks.push(pass('effort', 'none requested'));
  else if (requested.record && rows.length) checks.push(pass('effort', `recorded: ${efforts.join(', ') || 'none named'} (requested ${requested.effort})`)); // a pass launch: the user's own level (CLAUDE_CODE_EFFORT_LEVEL, /effort) is a fact, not a failure
  else if (!efforts.length) checks.push(absent('effort', '"effort":"<level>" on an assistant entry'));
  else checks.push(efforts.length === 1 && efforts[0] === requested.effort
    ? pass('effort', efforts[0])
    : fail('effort', `got ${efforts.join(', ')}, requested ${requested.effort}`));

  const allLeaks = att.filter((a) => (a.type === 'instructions' && (!a.files || a.files.length)) || /memor|claude_?md/i.test(a.type || ''));
  // A pass launch keeps Claude Code's auto memory on: MEMORY.md arrives as a file of type AutoMem inside the instructions attachment
  // (the one shape in a receipt, Claude Code 2.1.293). It is recorded as a fact, not counted as an instruction file.
  const isAuto = (f) => !!f && f.type === 'AutoMem';
  let leaks = allLeaks;
  if (requested.record) {
    const stripped = allLeaks.map((a) => (Array.isArray(a.files) ? { ...a, files: a.files.filter((f) => !isAuto(f)) } : a));
    if (stripped.some((a, i) => a !== allLeaks[i] && a.files.length < allLeaks[i].files.length)) facts.auto_memory = true;
    leaks = stripped.filter((a) => a.type !== 'instructions' || !a.files || a.files.length);
  }
  if (leaks.length && requested.record) { // a pass launch: the user's own instruction files are a fact (a count, never a path)
    facts.instruction_files = leaks.reduce((n, a) => n + (a.files ? a.files.length : 1), 0);
    checks.push(pass('no_instructions', `recorded: ${facts.instruction_files} instruction file(s)`));
  } else if (leaks.length) {
    const paths = leaks.flatMap((a) => (a.files || []).map((f) => `${f.type}:${f.path}`));
    checks.push(fail('no_instructions', `attachment ${leaks.map((a) => a.type).join(', ')}${paths.length ? ` (${paths.join(', ')})` : ''}`));
  } else checks.push(pass('no_instructions', 'no instructions or memory attachment'));

  const r = summarise(checks, facts);
  // A session file with nothing wrong yet but entries still to come is pending, not failed.
  const decisivelyBad = checks.some((c) => c.ok === false && !c.missing);
  if (decisivelyBad) return { ok: false, checks, facts, failed: r.failed };
  if (r.ok) return { ok: true, checks, facts };
  return { ok: null, pending: r.pending, checks, facts };
}

module.exports = { pass, fail, absent, summarise, parseLines, isPromptRow, checkSessionFile };
