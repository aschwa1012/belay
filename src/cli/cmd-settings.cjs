'use strict';
// cmd-settings.cjs — the panel's display settings (ADR 0036 amendment 1 §6), the first piece of the
// settings command planned in command table §8. The contract is in src/cli/belay.cjs:
// run(ctx) -> { code, text, json }, never printing, never calling process.exit.
//
// Beyond the panel's `mod.*` keys it lists the memory levers (`memory.<lever>`) and the per-agent-type model and effort
// defaults (`agents.<type>.model|effort`), both defined in settings-keys.cjs from the modules that own them.
//
// `settings` and `settings <key>` are mode R: discovery and one read, no file created, no process
// started. `settings <key> <value>` and `settings --set <key> <value> [--set <key> <value>]...` write the config file and nothing else — never
// the store — and return the old and new value of each key as their receipt (invariant 5). The several-key form refuses a repeated key and any
// invalid final block before it writes, and writes once. Nothing here imports src/core beyond the pure
// src/core/memory-levers.cjs (pure data; it loads no embedder), through settings-keys.cjs.

const fs = require('node:fs');
const C = require('./config.cjs');
const K = require('./settings-keys.cjs');
const MN = require('../core/memory-notice.cjs');

// Test seams: a test replaces these to make a rename fail, change the file mid-write, or make the read-back disagree.
const seams = {
  rename: (from, to) => fs.renameSync(from, to),
  beforeRename: () => {},
  discover: (cwd) => C.discover(cwd),
};

const SETTING_NAMES = K.NAMES;
const unknownKey = (key) => { // a removed key says so; any other is unknown
  const ML = require('../core/memory-levers.cjs');
  const bare = key.replace(/^memory[.]/, '');
  if (key.startsWith('memory.') && ML.REFUSED_KEYS.includes(bare)) return ML.refusedMessage(bare);
  if (key.startsWith('memory.') && ML.REFUSED_WHEN_ON_KEYS.includes(bare)) return `memory.${bare} was removed: set to ${JSON.stringify(ML.offValue(bare))} it is ignored, set to anything else a run refuses it${ML.OLD_MEMORY_KEYS.includes(bare) ? '; notes replace it' : ''}; delete the key`;
  if (key.startsWith('memory.') && ML.IGNORED_KEYS.includes(bare)) return ML.ignoredMessage(bare);
  return `unknown key ${key}; the keys are ${SETTING_NAMES.join(', ')}`;
};
const USAGE = [
  'usage: belay settings [<key> [<value>]]',
  '',
  '  settings              every setting: value, source and allowed values',
  '  settings <key>        one setting',
  '  settings <key> <value>  write it to the config file; prints the old and new value',
  '  settings --set <key> <value> [--set <key> <value>]...  write several at once: every value is validated, in order, against the file the earlier ones',
  '          would produce, and either all are written (in one rename) or none',
  '',
  `keys: ${K.MOD_NAMES.join(', ')}`,
  '      memory.<lever>   a notes lever (memory.*), the default every run inherits (the run spec overrides it key by key)',
  '      agents.<type>.model | .effort | .worker_surface | .codex_model | .codex_effort   a default for coder, tester, reviewer, researcher or orchestrator;',
  '      agents.<type>.tools   a locked worker type\'s tools, comma-separated; a spawn may narrow them, never widen them (pass mode, the default, reads agents.<type>.deny_tools instead);',
  '          null returns a key to the built-in roster default; it cannot select the substrate\'s own default',
  '      workers.exclude | agents.<type>.exclude   what a pass-mode agent leaves out, as a JSON object of the lists tools, mcp_servers, plugins, instructions;',
  '          a type\'s lists add to workers.exclude; the orchestrator\'s apply to both orchestrators in pass mode;',
  '          an mcp_servers entry is the exact server name (claude.ai Gmail) and keeps that server from connecting;',
  '          put single quotes round the JSON, and in Windows PowerShell 5.1 also a backslash before each double quote and a space after each colon',
  '      workers.connectors | agents.<type>.connectors   the claude.ai account connectors a pass-mode agent may have, comma-separated names in quotes (none by default);',
  '          a worker type\'s list replaces workers.connectors; the headless orchestrator reads only agents.orchestrator.connectors',
  '      pass_env   names of your shell\'s variables, comma-separated, that belay may pass to every agent (so to its MCP servers), check and git hook;',
  '          every agent can read them; it replaces the whole list, and takes names only, never values',
  '',
  'a run spec has keys of its own, which are not settings: a headless run merges into your branch without your approval only with "merge_into": "allowed" in belay-spec.json (INSTALL.md, step 10)',
  '',
].join('\n');

function usageError(message) {
  return { code: 2, text: `belay settings: ${message}\n\n${USAGE}`, json: { error: message, usage: USAGE.trim() } };
}

const row = (found, key) => K.effective(found, key);

function line(r, width) {
  return `  ${r.key.padEnd(width)}  ${JSON.stringify(r.value)}  (from ${r.source})  [${r.type || r.allowed.join(' | ')}]`;
}

function listResult(found, json) {
  const rows = SETTING_NAMES.map((k) => row(found, k));
  const memoryError = K.memoryBlockError(found);
  const notice = MN.noticeForConfig(found); // the panel reads this; null once a project is set
  const prices = require('./prices-config.cjs').rows(found); // the price table in force: built-in rows and the config's `prices` block
  const payload = { prices, found: found.found, path: found.path, parse_error: found.parse_error || null, ...(memoryError ? { memory_error: memoryError } : {}), memory_notice: notice, settings: rows };
  if (json) return { code: 0, text: '', json: payload };
  const width = Math.max(...SETTING_NAMES.map((k) => k.length));
  const lines = [found.found ? `config: ${found.path}` : 'config: none found (settings <key> <value> writes one)'];
  if (found.parse_error) lines.push(`warning: ${found.parse_error}`);
  if (memoryError) lines.push(`warning: the memory block would be refused by a run: ${memoryError}`);
  if (notice) lines.push(`warning: ${notice.title}. ${notice.fix}`);
  lines.push('');
  for (const r of rows) {
    lines.push(line(r, width));
    if (r.note) lines.push(`  ${''.padEnd(width)}  ${r.note}`);
    if (r.invalid) lines.push(`  ${''.padEnd(width)}  invalid in file: ${r.invalid.reason}`);
  }
  lines.push('');
  lines.push(...require('./prices-config.cjs').lines(prices), '');
  return { code: 0, text: lines.join('\n'), json: payload };
}

function oneResult(found, key, json) {
  const r = row(found, key);
  const memoryError = key.startsWith('memory.') ? K.memoryBlockError(found) : null;
  if (json) return { code: 0, text: '', json: memoryError ? { ...r, memory_error: memoryError } : r };
  const warn = (r.invalid ? `warning: ${key}: ${r.invalid.reason}\n` : '')
    + (memoryError ? `warning: the memory block would be refused by a run: ${memoryError}\n` : '');
  const note = r.note ? `  ${''.padEnd(key.length)}  ${r.note}\n` : ''; // the "effective: ... because" line the full listing prints
  return { code: 0, text: `${warn}${line(r, key.length)}\n${note}`, json: r };
}

const fail = (message, key, extra = {}) => ({
  code: 1, text: `belay settings: ${message}\n`, json: { error: message, key, written: false, ...extra },
});

// Atomic: the temp file sits in the same directory so the rename never crosses a volume. `expectRaw` is
// the text the config was parsed from (null when the file did not exist); if the file differs just
// before the rename, another writer got in between and this write would silently undo theirs. A window
// remains between that compare and the rename: Windows has no compare-and-swap rename. There is no lock
// because the other writer is the operator's editor.
function writeAtomic(file, text, expectRaw) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    seams.beforeRename(file);
    const now = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (now !== expectRaw) {
      const e = new Error(`${file} changed while it was being updated; nothing was written`);
      e.conflict = true;
      throw e;
    }
    seams.rename(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
    throw e;
  }
}

// The one writer of a setting, for the command and for any caller that sets one from elsewhere (a run-pause prompt).
// `found` is C.discover's answer, `value` the CLI's text or an already-typed value, `ctx` carries `cwd`. Validates (the whole
// memory block included), writes the config file atomically and returns { code, text, json } with the old and new value;
// a refusal writes nothing.
function writeSetting(found, key, rawValue, ctx) {
  if (!SETTING_NAMES.includes(key)) return usageError(unknownKey(key));
  const parsed = K.parseValue(key, rawValue);
  if (parsed.error) return usageError(parsed.error);
  const { value } = parsed;
  const mappedFrom = parsed.mapped_from;
  if (found.found && found.parse_error) return fail(`refusing to write: ${found.parse_error}`, key);

  const old = row(found, key);
  const created = !found.found;
  // Follow-up (pre-existing, shared with cmd-init.cjs): writeDirOf falls back to the cwd, which can be
  // the home directory or a directory outside any project; the guard below covers both here.
  const file = created ? `${C.writeDirOf(ctx.cwd)}/${C.CONFIG_NAME}` : found.path;
  const dir = file.slice(0, file.lastIndexOf('/'));
  if (!C.discover(dir).searched.includes(file)) {
    return fail(`refusing to write ${file}: discovery would never read a config file there (the home directory)`, key);
  }
  const config = created ? {} : JSON.parse(JSON.stringify(found.config));

  // The whole memory block is checked before anything is written, so a lever that needs another (or a bad value) leaves the file as it was.
  const refused = K.refusal(config, key, value);
  if (refused) return usageError(refused);
  const segs = key.split('.');
  let at = config;
  for (const seg of segs.slice(0, -1)) {
    if (at[seg] === undefined) at[seg] = {};
    if (!at[seg] || typeof at[seg] !== 'object' || Array.isArray(at[seg])) {
      return fail(`refusing to write: "${seg}" in ${file} is not an object`, key);
    }
    at = at[seg];
  }
  at[segs[segs.length - 1]] = value;
  try {
    writeAtomic(file, `${JSON.stringify(config, null, 2)}\n`, created ? null : found.raw);
  } catch (e) {
    return fail(e.conflict ? e.message : `could not write ${file}: ${e.message}`, key);
  }

  // The proof is a fresh read of the file just written, not the value we meant to write. From here the
  // file is on disk, so a failure says written: true.
  const back = K.effective(seams.discover(ctx.cwd), key);
  if (JSON.stringify(back.value) !== JSON.stringify(K.expectedValue(key, value)) || back.source !== K.expectedSource(key, value, file)) {
    return fail(`wrote ${file} but reading it back gave ${JSON.stringify(back.value)} from ${back.source}`, key, { written: true, path: file });
  }

  const receipt = {
    key,
    old: { value: old.value, source: old.source, ...(old.invalid ? { invalid: old.invalid } : {}) },
    new: { value: back.value, source: back.source },
    path: file,
    created,
    ...(mappedFrom !== undefined ? { mapped_from: mappedFrom } : {}),
  };
  const note = K.storedNote(key, rawValue, value);
  if (note) receipt.note = note;
  const text = `${key}: ${JSON.stringify(old.value)} (${old.source}) -> ${JSON.stringify(value)}\n`
    + (mappedFrom !== undefined ? `${JSON.stringify(mappedFrom)} is the 0.2.0 name of ${JSON.stringify(value)}; wrote ${JSON.stringify(value)}\n` : '')
    + (note ? `${note}\n` : '')
    + `${created ? 'created' : 'updated'} ${file}\n`;
  return { code: 0, text, json: receipt };
}

// `--set k v [--set k v]...`: validates every pair against the config the earlier pairs would produce (the whole memory block each time), then writes the
// file ONCE by the same temp file and rename. A refusal of any pair writes none. Receipt { keys, results: [{ key, old, new }], path, created }.
function writeSettings(found, pairs, ctx) {
  if (!pairs.length) return usageError('--set needs a key and a value');
  if (found.found && found.parse_error) return fail(`refusing to write: ${found.parse_error}`, pairs[0][0]);
  const created = !found.found;
  const file = created ? `${C.writeDirOf(ctx.cwd)}/${C.CONFIG_NAME}` : found.path;
  const dir = file.slice(0, file.lastIndexOf('/'));
  if (!C.discover(dir).searched.includes(file)) return fail(`refusing to write ${file}: discovery would never read a config file there (the home directory)`, pairs[0][0]);
  const config = created ? {} : JSON.parse(JSON.stringify(found.config));
  const olds = [];
  const values = [];
  const seen = new Set();
  for (const [key, raw] of pairs) {
    if (!SETTING_NAMES.includes(key)) return usageError(unknownKey(key));
    if (seen.has(key)) return usageError(`${key} is given twice; nothing was written`);
    seen.add(key);
    const parsed = K.parseValue(key, raw);
    if (parsed.error) return usageError(`${parsed.error}; nothing was written`);
    olds.push(row(found, key));
    values.push(parsed.value);
    const segs = key.split('.');
    let at = config;
    for (const seg of segs.slice(0, -1)) {
      if (at[seg] === undefined) at[seg] = {};
      if (!at[seg] || typeof at[seg] !== 'object' || Array.isArray(at[seg])) return fail(`refusing to write: "${seg}" in ${file} is not an object`, key);
      at = at[seg];
    }
    at[segs[segs.length - 1]] = parsed.value;
  }
  // The FINAL block is judged once: a prerequisite one pair needs may come from another pair, whatever their order.
  const mem = pairs.findIndex(([key]) => key.startsWith('memory.'));
  if (mem >= 0) {
    const refused = K.refusal(config, pairs[mem][0], values[mem]);
    if (refused) return usageError(refused);
  }
  try { writeAtomic(file, `${JSON.stringify(config, null, 2)}\n`, created ? null : found.raw); } catch (e) { return fail(e.conflict ? e.message : `could not write ${file}: ${e.message}`, pairs[0][0]); }
  const back = seams.discover(ctx.cwd);
  const results = [];
  for (let i = 0; i < pairs.length; i += 1) {
    const key = pairs[i][0];
    const now = K.effective(back, key);
    if (JSON.stringify(now.value) !== JSON.stringify(K.expectedValue(key, values[i])) || now.source !== K.expectedSource(key, values[i], file)) {
      return fail(`wrote ${file} but reading it back gave ${JSON.stringify(now.value)} from ${now.source} for ${key}`, key, { written: true, path: file });
    }
    const note = K.storedNote(key, pairs[i][1], values[i]);
    results.push({ key, old: { value: olds[i].value, source: olds[i].source, ...(olds[i].invalid ? { invalid: olds[i].invalid } : {}) }, new: { value: now.value, source: now.source }, ...(note ? { note } : {}) });
  }
  const text = `${results.map((r) => `${r.key}: ${JSON.stringify(r.old.value)} (${r.old.source}) -> ${JSON.stringify(r.new.value)}${r.note ? `\n${r.note}` : ''}`).join('\n')}\n${created ? 'created' : 'updated'} ${file}\n`;
  return { code: 0, text, json: { keys: results.map((r) => r.key), results, path: file, created } };
}

async function run(ctx) {
  if (ctx.argv[0] === '--set') {
    const pairs = [];
    for (let i = 0; i < ctx.argv.length; i += 3) {
      if (ctx.argv[i] !== '--set' || ctx.argv[i + 1] === undefined || ctx.argv[i + 2] === undefined) return usageError('--set takes a key and a value each time: --set <key> <value> [--set <key> <value>]...');
      pairs.push([ctx.argv[i + 1], ctx.argv[i + 2]]);
    }
    return writeSettings(C.discover(ctx.cwd), pairs, ctx);
  }
  const [key, value, extra] = ctx.argv;
  if (key !== undefined && !SETTING_NAMES.includes(key)) {
    return usageError(unknownKey(key));
  }
  if (extra !== undefined) return usageError(K.brokenJson(key, ctx.argv.slice(1)) || 'too many arguments');

  const found = C.discover(ctx.cwd);
  if (key === undefined) return listResult(found, ctx.json);
  if (value === undefined) return oneResult(found, key, ctx.json);
  return writeSetting(found, key, value, ctx);
}

module.exports = { run, writeSetting, writeSettings, USAGE, seams };
