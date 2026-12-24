'use strict';
// The interactive orchestrator's surface gate (ADR 0037 decision 5). Without `-p` there is no
// `system/init`, so the gate reads two files Claude Code writes: its debug log (--debug-file) and the
// session file (~/.claude/projects/<encoded cwd>/<session-id>.jsonl). Both formats are undocumented.
// Every check therefore keys on an exact string measured in the probe receipts
// and FAILS when its line is
// absent or its format is not recognised: it never passes by default. Reading only, no writes
// (invariant 6). The pure checks take text; createInteractiveGate does the polling.

const RR = require('./resume-record.cjs');
const { BUILTIN_PLUGINS_OFF } = require('./surface.cjs');
const { encodeCwd, sessionFilePath, findSessionFile } = require('./session-path.cjs'); // where Claude Code keeps a session's file
const { compareVersions, MIN_CLAUDE_CODE_VERSION } = require('./ready.cjs');

const { pass, fail, absent, summarise, checkSessionFile } = require('./interactive-session.cjs'); // the session-file half and the result helpers

// ------------------------------------------------------------------ debug log

const RE_VERSION = /cc_version=(\d+\.\d+\.\d+)/; // C1 line 120: `attribution header ... cc_version=2.1.293.d9e;`
const RE_NO_INSTR = /No CLAUDE\.md\/rules files found/; // C1 line 95
const RE_LOADED_INSTR = /Loaded (\d+) CLAUDE\.md\/rules files/; // C0 line 160 (the leak)
const RE_SKILLS = /Loaded (\d+) unique skills/g; // C1 line 8: `Loaded 0 unique skills (...)`; C0: 17
const RE_PLUGINS = /Loaded plugins - Enabled: (\d+), Disabled: (\d+), Commands: (\d+), Agents: (\d+)/g; // C1 line 138
const RE_FOUND_PLUGINS = /Found (\d+) plugins \((\d+) enabled, (\d+) disabled\)/; // C1 line 11
const RE_HOOKS_ENABLED = /Read hooks\.json for plugin (\S+) \(enabled=true\)(?:: ([^\r\n]+))?/g; // C0 lines 11-12 (the leak); the path after the colon is wake2 receipts/M debug-excerpt.log line 10
// ADR 0037 amendment 5: belay's own mod is the one admitted plugin. wake2 receipts/M debug-excerpt.log lines 7 and 12:
// `--plugin-dir <dir> is one plugin: ...` and `Loaded 1 directory-loaded plugins`.
const RE_PLUGIN_DIR = /\[DEBUG\] --plugin-dir ([^\r\n]+)/g; // D6: only the load line `[DEBUG] --plugin-dir <dir> is one plugin: ...` (W1/H5 debug logs line 29/37); never the free text of `clearPluginCache: ... (preAction: --plugin-dir inline plugins)`, written at every start
const RE_DIR_LOADED = /Loaded (\d+) directory-loaded plugins/g;
const normPath = (p) => String(p).split('\\').join('/').replace(/\/+$/, '').toLowerCase();
const RE_CHECKING_PLUGIN = /Checking plugin ([^\s:]+):/g; // C0 lines 15-24 list every enabled plugin; C1 lists only cc-plugin-*
const RE_MCP_OK = /MCP server "([^"]+)": Successfully connected/g; // C1 line 140
// The failure line is NOT in any receipt (no configured server failed in the probes). Claude Code's
// wording for it is matched loosely, and a pass still requires belay's own "Successfully connected".
const RE_MCP_FAILED = /MCP server "([^"]+)":? (?:Connection failed|Failed to connect|Connection error|Connection timed out|Connection timeout)/gi;
// The first submitted message: C1 line 127, `attribution header ... cc_turn_origin=human; cc_prompt_index=1;`,
// the header of the first request that carries the prompt. The E1/I1/I2 debug logs were not kept, so the
// session file's first typed user entry (firstUserEntry, keyed on E1/I1/I2) is the second source.
const RE_FIRST_PROMPT = /cc_prompt_index=1\b/;
const RE_TS = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)/;

function checkDebugLog(text, requested = {}) {
  const t = String(text || '');
  const floor = requested.versionFloor || MIN_CLAUDE_CODE_VERSION;
  const checks = [];
  const facts = {};

  const v = t.match(RE_VERSION);
  if (!v) checks.push(absent('version', 'cc_version=<x.y.z>'));
  else {
    facts.version = v[1];
    checks.push(compareVersions(v[1], floor) < 0
      ? fail('version', `Claude Code ${v[1]} is below the floor ${floor}; update Claude Code`)
      : pass('version', v[1]));
  }

  const rec = !!requested.record; // a pass launch: what the user's setup loaded is a fact, not a leak
  const loaded = t.match(RE_LOADED_INSTR);
  if (loaded) {
    const auto = rec ? (t.match(/\[AutoMem\]/g) || []).length : 0; // a pass launch keeps auto memory on: MEMORY.md is listed beside the instruction files but is not one
    facts.instruction_files = Math.max(0, Number(loaded[1]) - auto);
    if (auto) facts.auto_memory = true;
    checks.push(rec ? pass('instructions', `recorded: ${loaded[0]}`) : fail('instructions', `${loaded[0]}`));
  } else if (RE_NO_INSTR.test(t)) checks.push(pass('instructions', 'No CLAUDE.md/rules files found'));
  else checks.push(absent('instructions', '"No CLAUDE.md/rules files found"'));

  const skills = [...t.matchAll(RE_SKILLS)].map((m) => Number(m[1]));
  if (!skills.length) checks.push(absent('skills', '"Loaded <n> unique skills"'));
  else {
    facts.skills = Math.max(...skills);
    checks.push(facts.skills === 0 || rec ? pass('skills', `Loaded ${facts.skills} unique skills`) : fail('skills', `Loaded ${facts.skills} unique skills`));
  }

  // The whole text is read: a later line (a second plugins summary, a second server) counts too.
  const pls = [...t.matchAll(RE_PLUGINS)];
  if (!pls.length) checks.push(absent('plugin_agents', '"Loaded plugins - Enabled: n, Disabled: n, Commands: n, Agents: n"'));
  else {
    facts.plugin_agents = Math.max(...pls.map((m) => Number(m[4])));
    facts.plugin_commands = Math.max(...pls.map((m) => Number(m[3])));
    checks.push(facts.plugin_agents === 0 || rec ? pass('plugin_agents', `Agents: ${facts.plugin_agents}`) : fail('plugin_agents', `Agents: ${facts.plugin_agents}`));
  }

  // user_plugins_disabled: no user plugin enabled (a name not cc-plugin-*, the builtin ones C1 shows
  // enabled), no hooks.json read as enabled=true, and Commands: 0.
  const found = t.match(RE_FOUND_PLUGINS);
  // The admitted plugin (requested.plugin = { name, dir }): admitted by name AND path. A hooks.json read for that
  // name from anywhere but under its directory, or any --plugin-dir other than its directory, is not admitted.
  const want = requested.plugin && requested.plugin.name && requested.plugin.dir ? { name: requested.plugin.name, dir: normPath(requested.plugin.dir) } : null;
  // A line naming the known directory is anchored on it (so a path containing " is " parses); any other is cut at its first " is ".
  const dirLines = [...t.matchAll(RE_PLUGIN_DIR)].map((m) => {
    const rest = normPath(m[1]);
    if (want && rest.startsWith(`${want.dir} is `)) return want.dir;
    const cut = rest.indexOf(' is ');
    return cut >= 0 ? rest.slice(0, cut) : rest;
  });
  const hooksRead = [...t.matchAll(RE_HOOKS_ENABLED)].map((m) => ({ name: m[1], path: m[2] ? normPath(m[2]) : null }));
  const hookAdmitted = (h) => !!want && h.name === want.name && h.path !== null && h.path.startsWith(`${want.dir}/`);
  const dirsOk = !!want && dirLines.length > 0 && dirLines.every((d) => d === want.dir);
  const otherDirs = [...new Set(dirLines.filter((d) => !want || d !== want.dir))];
  const unadmittedHooks = hooksRead.filter((h) => !hookAdmitted(h)).map((h) => h.name);
  const admitted = dirsOk && hooksRead.some(hookAdmitted) && !unadmittedHooks.includes(want.name);
  const userEnabled = [...t.matchAll(RE_CHECKING_PLUGIN)].map((m) => m[1]).filter((n) => !n.startsWith('cc-plugin-') && !(admitted && n === want.name));
  const enabledHooks = unadmittedHooks;
  const badPlugins = [...new Set([...userEnabled, ...enabledHooks, ...otherDirs.map((d) => `--plugin-dir ${d}`)])];
  if (want) {
    facts.plugin = { name: want.name, dir: requested.plugin.dir };
    const loaded = [...t.matchAll(RE_DIR_LOADED)].map((m) => Number(m[1]));
    // A pass launch: the user's own directory-loaded plugins load beside belay's (the log's count then includes them), so the count is a fact.
    // What proves belay's plugin is the --plugin-dir line for its own directory alone and the hooks.json read from under it (checked below).
    if (rec) facts.other_directory_plugins = Math.max(0, Math.max(0, ...loaded) - 1);
    if (otherDirs.length) checks.push(fail('belay_plugin', `--plugin-dir other than belay's: ${otherDirs.join(', ')}`));
    else if (Math.max(0, ...loaded) > 1 && !rec) checks.push(fail('belay_plugin', `Loaded ${Math.max(...loaded)} directory-loaded plugins; expected 1`));
    else if (admitted) checks.push(pass('belay_plugin', `${want.name} at ${requested.plugin.dir}`));
    else if (unadmittedHooks.includes(want.name)) checks.push(fail('belay_plugin', `hooks.json read for ${want.name} from outside ${requested.plugin.dir}`));
    else checks.push(absent('belay_plugin', `--plugin-dir ${requested.plugin.dir} and hooks.json read for plugin ${want.name} (enabled=true)`));
  }
  if (badPlugins.length) facts.enabled_plugins = badPlugins;
  if (badPlugins.length && !rec) {
    // A name belay knows Claude Code ships built in is not a user plugin: say so, and the way out.
    const builtin = badPlugins.filter((n) => BUILTIN_PLUGINS_OFF.includes(`${n}@builtin`));
    const hint = builtin.length ? ` (${builtin.join(', ')} is a plugin Claude Code ships built in; belay switched it off and this Claude Code loaded it anyway: update belay)` : '';
    checks.push(fail('user_plugins_disabled', `enabled user plugins: ${badPlugins.join(', ')}${hint}`));
  } else if (facts.plugin_commands > 0 && !rec) {
    checks.push(fail('user_plugins_disabled', `plugin Commands: ${facts.plugin_commands}`));
  } else if (!found || facts.plugin_commands === undefined) {
    checks.push(absent('user_plugins_disabled', '"Found <n> plugins (<e> enabled, <d> disabled)" and "Commands: 0"'));
  } else checks.push(pass('user_plugins_disabled', rec ? `recorded: ${badPlugins.length} user plugin(s), Commands: ${facts.plugin_commands}` : '0 enabled user plugins, Commands: 0'));

  const servers = [...new Set([...t.matchAll(RE_MCP_OK)].map((m) => m[1]))];
  const failedServers = [...new Set([...t.matchAll(RE_MCP_FAILED)].map((m) => m[1]))];
  facts.mcp_servers = servers;
  if (rec) { // a pass launch: every server but belay is a fact; belay must be connected
    if (failedServers.length) facts.mcp_failed = failedServers;
    if (failedServers.includes('belay')) checks.push(fail('mcp_servers', 'belay failed to connect'));
    else checks.push(servers.includes('belay') ? pass('mcp_servers', `belay connected; ${servers.length} connected in all`) : absent('mcp_servers', 'MCP server "belay": Successfully connected'));
  } else if (failedServers.length) {
    facts.mcp_failed = failedServers;
    checks.push(fail('mcp_servers', `failed to connect: ${failedServers.join(', ')} (pattern unverified)`));
  } else if (servers.some((s) => s !== 'belay')) checks.push(fail('mcp_servers', `connected: ${servers.join(', ')}; expected exactly belay`));
  else if (!servers.length) checks.push(absent('mcp_servers', 'MCP server "belay": Successfully connected'));
  else checks.push(pass('mcp_servers', 'belay'));

  return summarise(checks, facts);
}

// The debug log's first timestamp in ms, or null.
function firstTimestamp(text) {
  const m = String(text || '').match(RE_TS);
  return m ? Date.parse(m[1]) : null;
}

// ------------------------------------------------------------------ session file

// ------------------------------------------------------------------ the gate

// Two halves and one fact: whether the session was REACHED (ADR 0037 amendment 4).
//  - reached: the session file for the session id holds a prompt to the model (an assistant row, or a user row
//    that is not a local command; a file of mode rows, snapshots and local commands is not reached), or the
//    debug log shows cc_prompt_index=1. The file is looked for on its own 2 s throttle from the spawn, the
//    direct path on every poll, so no cue is needed to find it.
//  - before it is reached only a decisive leak line, or a stale debug log (first timestamp before
//    spawnedAt), fails, and at once. Nothing else can: not a missing version line, not a missing file.
//  - once reached, the debug half is decided over the WHOLE file at reach + surfaceMs, and the session
//    file's metadata (permission mode, version, file found) at reach + settleMs; a missing one fails.
//  - the model and effort checks never kill a live session: they are decided at finalize only. A model the user chose
//    with /model is a fact (facts.model_changed_by_user), not a failure.
// Reads only (invariant 6). stop() resolves what is pending with { ok: null, reason: 'stopped', ...known }.
// finalize() is for a claude that has exited: not reached, both halves are { ok: null, reason: 'not reached' }
// (only a leak or a stale log can still fail them); reached, every check is decided over the final files
// (an absent line fails; an absent assistant entry fails 'no_assistant_reply_before_exit').
// It returns { debug, session }.
const ASSISTANT_CHECKS = ['model', 'effort'];
const SEARCH_EVERY_MS = 2000;

function createInteractiveGate({
  debugFile, projectsDir, cwd, sessionId, requested, spawnedAt,
  surfaceMs = 15000, settleMs = 15000, pollMs = 250, deps = {},
}) {
  const readFile = deps.readFile || ((p) => require('node:fs').readFileSync(p, 'utf8'));
  const now = deps.now || Date.now;
  const setT = deps.setTimeout || setTimeout;
  const clearT = deps.clearTimeout || clearTimeout;
  const read = (p) => { try { return readFile(p); } catch (e) { return null; } };

  let stopped = false;
  let timer = null;
  let firstAt = null; // when the session was reached
  let resolveFirst;
  const firstMessage = new Promise((r) => { resolveFirst = r; });
  const half = () => {
    const h = { done: false, last: { ok: null, checks: [], facts: {} } };
    h.promise = new Promise((r) => { h.resolve = r; });
    return h;
  };
  const dbg = half();
  const ses = half();
  let sessionPath = null;
  const noteReached = () => { if (firstAt === null) { firstAt = now(); resolveFirst(firstAt); } };
  let finalizing = false; // set by finalize(): every result it decides is marked 'finalized'
  let final = false; // reached, and the files are final: every deadline counts as passed
  let finalP = null;
  // A half that was not decided (not reached, stopped) did not fail a check: drop `failed` and `detail`, keep `pending` and `reason`.
  const undecided = (h, reason) => { const { failed, detail, ...rest } = h.last; return { ...rest, ok: null, reason }; };
  const finish = (h, result) => { if (!h.done) { h.done = true; h.last = result; h.resolve(finalizing ? { ...result, finalized: true } : result); } };
  const pendingResult = (r) => ({ ...r, ok: null });
  const pastDeadline = (ms) => firstAt !== null && (final || now() >= firstAt + ms);
  // A pass launch records what the session had (interactive-record.cjs): once when the debug half settles, again from the final
  // files by surfaceRecord() (that one wins). `requested.recordLaunch` is what belay passed; a record that cannot be made is null.
  let lastRecord = null;
  const recordNow = (dtext, stext) => {
    if (!requested.record || !requested.recordLaunch) return null;
    try { return require('./interactive-record.cjs').build({ debugText: dtext, sessionText: stext, launch: requested.recordLaunch }); } catch { return null; }
  };
  const saveRecord = (dtext) => { lastRecord = recordNow(dtext, sessionPath ? read(sessionPath) : null) || lastRecord; };
  let searchedAt = null; // the last directory search for the session file
  // A /resume before the first prompt (resume-record.cjs): the id the debug log says it moved to, whether the gate switched to it
  // (only while the spawned file holds no prompt), a spawned file with a prompt that ruled a switch out, and the resumed
  // conversation's record at close (recorded, never checked). A /resume after the first prompt is not looked for.
  let movedId = null; let switched = false; let blocked = false; let resumedFact = null;

  function tickDebug() {
    const text = read(debugFile);
    if (text === null || !text.trim()) { // a missing and an empty log are the same: nothing was written
      if (pastDeadline(surfaceMs)) finish(dbg, { ok: false, failed: 'debug_file_missing', detail: `no debug file at ${debugFile}`, checks: [], facts: dbg.last.facts });
      return;
    }
    const r = checkDebugLog(text, requested);
    const ts = firstTimestamp(text);
    if (typeof spawnedAt === 'number' && ts !== null && ts < spawnedAt) {
      finish(dbg, { ok: false, failed: 'stale_debug_log', detail: `first timestamp ${new Date(ts).toISOString()} is before the spawn at ${new Date(spawnedAt).toISOString()}`, checks: r.checks, facts: r.facts });
      return;
    }
    if (!blocked) movedId = RR.movedTo(text, sessionId) || movedId;
    // A resumed conversation's prompts carry its own running index, so a request header (cc_version) once the gate has switched is
    // the first prompt (any earlier request would have written a prompt to the spawned file, which rules the switch out).
    if (RE_FIRST_PROMPT.test(text) || (switched && RE_VERSION.test(text))) noteReached();
    dbg.last = pendingResult(r);
    // Decisive leak lines fail at any time. A version below the floor is decided once reached.
    // A recording gate (a pass launch) settles nothing early: belay's own server may connect after the first prompt, so the half waits for reach + surfaceMs.
    const leak = requested.record ? null : r.checks.find((c) => c.ok === false && !c.missing && c.name !== 'version');
    if (leak) { finish(dbg, { ...r, ok: false, failed: leak.name, detail: leak.detail }); return; }
    if (pastDeadline(surfaceMs)) {
      const bad = r.checks.find((c) => c.ok === false && !c.missing) || r.checks.find((c) => c.ok === false);
      finish(dbg, r.ok ? r : { ...r, ok: false, failed: (bad || {}).name, detail: (bad || {}).detail });
      saveRecord(text);
    }
  }

  function tickSession() {
    // After a switch the spawned file is only watched for a prompt that would rule the switch out: a slow poll, no directory search.
    if (switched && !finalizing) { if (searchedAt !== null && now() < searchedAt + SEARCH_EVERY_MS) return; searchedAt = now(); }
    if (!sessionPath) {
      // The direct path costs one stat and is tried on every poll. The directory search reads every project
      // directory (about 45 ms on a real home) and runs on its own throttle from the spawn, with or without a cue.
      const search = finalizing || (!switched && (searchedAt === null || now() >= searchedAt + SEARCH_EVERY_MS));
      if (search) searchedAt = now();
      sessionPath = findSessionFile({ projectsDir, cwd, sessionId, exists: deps.exists, readdir: deps.readdir, search });
    }
    const text = sessionPath ? read(sessionPath) : null;
    if (text === null) {
      sessionPath = null;
      if (movedId && !blocked) { switched = true; return; } // the spawned id has no file and the log says the conversation moved: nothing here can fail; finalize reads and records the other one
      if (pastDeadline(settleMs)) finish(ses, { ok: false, failed: 'session_file_missing', detail: `no session file for ${sessionId}`, checks: [], facts: ses.last.facts });
      return;
    }
    const r = checkSessionFile(text, requested);
    // A spawned file that holds a prompt is never switched away from, however the log reads, and stays so even if the file later
    // vanishes: a prompt is the first moment a model can act, so a switch can only exist before it.
    if (r.facts.prompted) { blocked = true; switched = false; } else if (movedId && !blocked) { switched = true; return; }
    if (r.facts.prompted) noteReached(); // a prompt to the model, not just a file: a local command (/model, /resume) writes the file and makes no request
    r.facts = { ...r.facts, session_file: sessionPath };
    ses.last = pendingResult(r);
    const hard = r.checks.filter((c) => !ASSISTANT_CHECKS.includes(c.name));
    const hardBad = hard.find((c) => c.ok === false && !c.missing);
    if (hardBad) { finish(ses, { ...r, ok: false, failed: hardBad.name, detail: hardBad.detail }); return; }
    const hardMissing = hard.find((c) => c.missing);
    if (hardMissing) {
      if (pastDeadline(settleMs)) {
        finish(ses, { ...r, ok: false, failed: hardMissing.name, detail: final ? `required entry ${hardMissing.name} absent when claude exited` : `required entry ${hardMissing.name} absent ${settleMs} ms after the session was reached` });
      }
      return;
    }
    if (r.ok === true) { finish(ses, r); return; }
    if (!final) return; // model and effort never kill a live session
    const bad = r.checks.find((c) => c.ok === false && !c.missing);
    if (bad) { finish(ses, { ...r, ok: false, failed: bad.name, detail: bad.detail }); return; }
    const miss = r.checks.find((c) => c.missing);
    finish(ses, { ...r, ok: false, failed: 'no_assistant_reply_before_exit', detail: `required entry ${miss.name} absent: claude exited before an assistant reply` });
  }

  // A throw inside a half (an entry of a shape nobody has seen) must not escape into the timer: it settles
  // that half as failed 'gate_error' with the message.
  const guarded = (h, fn) => {
    try { fn(); } catch (e) {
      finish(h, { ok: false, failed: 'gate_error', detail: `the gate threw: ${(e && e.message) || String(e)}`, checks: [], facts: h.last.facts });
    }
  };
  const runDebug = () => guarded(dbg, tickDebug);
  const runSession = () => guarded(ses, tickSession);

  function tick() {
    timer = null;
    if (stopped) return;
    if (!dbg.done) runDebug();
    if (!ses.done) runSession();
    if (!stopped && !(dbg.done && ses.done)) timer = setT(tick, pollMs);
  }
  tick();

  function finalize() {
    if (finalP) return finalP;
    stopped = true;
    if (timer !== null) { clearT(timer); timer = null; }
    finalizing = true;
    if (!dbg.done) runDebug(); // the last read: picks up the cues and any decisive result
    if (switched) {
      // The record is kept only when the resumed file is there with a row newer than the launch; otherwise it says why it holds none.
      // The session half is settled either way below (resumed, undecided): a record that cannot be made never fails a run.
      let rec; let why = null;
      try {
        const p = findSessionFile({ projectsDir, cwd, sessionId: movedId, exists: deps.exists, readdir: deps.readdir });
        rec = p ? RR.record({ id: movedId, file: p, spawnedAt, tail: deps.readTail || RR.readTail }) : { session_id: movedId, session_file: null, found: false, fresh: false };
        if (!rec.found) why = 'its session file was not found'; else if (!rec.fresh) why = 'no readable row newer than the launch';
      } catch (e) { rec = { session_id: movedId, session_file: null, found: false, fresh: false }; why = `its session file could not be read (${(e && (e.code || e.message)) || e})`; }
      const { fresh, ...shown } = rec;
      resumedFact = why ? { session_id: shown.session_id, session_file: shown.session_file, found: shown.found, error: why } : shown;
    }
    if (!ses.done) runSession();
    // The spawned session file is there with local commands only, but the debug log shows a request went out: the conversation
    // was resumed (a /resume after a local command) and its prompts are the ones asked about. Decide as when a prompt was seen.
    if (firstAt === null && sessionPath) { const dt = read(debugFile); if (dt && RE_VERSION.test(dt)) noteReached(); }
    if (firstAt === null) {
      // Never reached: nothing but a leak or a stale log can fail. The halves keep what they learned.
      finish(dbg, undecided(dbg, 'not reached'));
      finish(ses, undecided(ses, 'not reached'));
    } else {
      final = true;
      if (!dbg.done) runDebug();
      if (!ses.done) runSession();
      // A resumed conversation is the user's own: its surface is recorded as a fact, and the half settles undecided (never failed).
      if (!ses.done && resumedFact) {
        // The launch's own facts (permission mode, model, version) stay as launched; the resumed conversation's are in `resumed`.
        finish(ses, { ok: null, resumed: true, reason: 'resumed: recorded, not checked', checks: [], facts: { ...ses.last.facts, session_file: resumedFact.session_file, resumed: resumedFact } });
      }
    }
    resolveFirst(firstAt);
    finalP = Promise.all([dbg.promise, ses.promise]).then(([debug, session]) => ({ debug, session }));
    return finalP;
  }

  return {
    debug: dbg.promise,
    session: ses.promise,
    firstMessage,
    current: () => ({ debug: dbg.last, session: ses.last, resumed: resumedFact }),
    finalize,
    surfaceRecord: () => { const d = read(debugFile); return d === null ? lastRecord : (recordNow(d, sessionPath ? read(sessionPath) : null) || lastRecord); },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) { clearT(timer); timer = null; }
      for (const h of [dbg, ses]) finish(h, undecided(h, 'stopped'));
      resolveFirst(firstAt);
    },
  };
}

module.exports = { encodeCwd, sessionFilePath, findSessionFile, checkDebugLog, checkSessionFile, createInteractiveGate };
