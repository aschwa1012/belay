'use strict';
// A fake Claude Code substrate: reads stream-json user messages on stdin and answers with the same
// event shapes the real binary emits — system/init (one per user message, ADR 0008 §5), an
// assistant message with a tool_use and per-call usage, a user tool_result, and a cumulative
// result. Exits 0 when stdin closes, which is the graceful-stop path (ADR 0001 §5).
// Pointed at through BELAY_CLAUDE_EXE; launch.resolveExe runs a .cjs path under this Node binary.
// build step 6e-4 (ADR 0023 amendment 2): FAKE_ORPHAN_CHILD=1 spawns one plain child (stdio ignored,
// detached, its own process group) that sleeps 120 s and writes its own pid to FAKE_CHILD_PID_FILE;
// detached so it escapes Windows's own job-object cascade on a graceful exit, and nothing here takes it
// along on stdin close either way — the descendant a park's own kill-after-exit step exists to catch.

if (process.env.FAKE_ORPHAN_CHILD === '1') {
  const fs = require('node:fs');
  const { spawn } = require('node:child_process');
  const kid = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { windowsHide: true, stdio: 'ignore', detached: true });
  kid.unref();
  if (process.env.FAKE_CHILD_PID_FILE) fs.writeFileSync(process.env.FAKE_CHILD_PID_FILE, String(kid.pid));
}

// ADR 0054 amendment 2: FAKE_ADAPTER_CHILD=1 starts a detached stand-in for the orchestrator's MCP adapter (helper-adapter.cjs, which starts
// a worker of its own); FAKE_SIBLING_CHILD=<pidfile> starts a detached child that writes its pid there (a process the spawn register may name).
const KID_OPTS = { windowsHide: true, stdio: 'ignore', detached: true };
if (process.env.FAKE_ADAPTER_CHILD === '1') {
  require('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, 'helper-adapter.cjs')], KID_OPTS).unref();
}
if (process.env.FAKE_SIBLING_CHILD) {
  require('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, 'helper-sleeper.cjs')], { ...KID_OPTS, env: { ...process.env, FAKE_HELPER_PIDFILE: process.env.FAKE_SIBLING_CHILD } }).unref();
}

// ADR 0045 (audit D06): FAKE_SPAWN_SCRIPT=<path> starts that script as an ordinary child of this process, the way a worker's Bash starts one.
if (process.env.FAKE_SPAWN_SCRIPT) {
  require('node:child_process').spawn(process.execPath, [process.env.FAKE_SPAWN_SCRIPT], { windowsHide: true, stdio: 'ignore' }).unref();
}

// FAKE_FAIL_RESUME=1: a launch with --resume ends at once with the error Claude Code gives for a session it cannot find.
// FAKE_FAIL_RESUME_RESULT=1 also prints the error result the real binary prints first (subtype error_during_execution, num_turns 0).
if (process.env.FAKE_FAIL_RESUME === '1' && process.argv.includes('--resume')) { if (process.env.FAKE_FAIL_RESUME_RESULT === '1') process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: 'none', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } }) + String.fromCharCode(10)); process.stderr.write('No conversation found with session ID: ' + process.argv[process.argv.indexOf('--resume') + 1] + String.fromCharCode(10)); process.exit(1); }
if (process.env.FAKE_ENV_FILE) require('node:fs').writeFileSync(process.env.FAKE_ENV_FILE, JSON.stringify({ off: process.env.ENABLE_CLAUDEAI_MCP_SERVERS, nonblocking: process.env.MCP_CONNECTION_NONBLOCKING })); // what a connector launch's environment carried
const SESSION = process.env.FAKE_SESSION_ID || 'fake-session-0000-0000-0000-000000000001';
const EXTRA_INIT = process.env.FAKE_EXTRA_INIT === '1'; // simulate an inbound cross-session turn
// 5b-2: the unsolicited turn's own init lands right after the answer it rides in on; its own
// assistant/result can be held back so a test can write a wake into the gap between the two.
const EXTRA_INIT_DELAY_MS = Number(process.env.FAKE_EXTRA_INIT_DELAY_MS || 0);
const HANG = process.env.FAKE_HANG === '1'; // accept input, never answer
// 5b-2: messages after the n-th are accepted (so a poll can still write) and never answered.
const HANG_AFTER = process.env.FAKE_HANG_AFTER === undefined ? null : Number(process.env.FAKE_HANG_AFTER);
let msgsSeen = 0;
// belay run (step 5a): hold every answer this many ms, so a test can observe a turn end mid-orchestrator-turn.
const ANSWER_DELAY_MS = Number(process.env.FAKE_ANSWER_DELAY_MS || 0);
const DELAY_FROM_MSG = Number(process.env.FAKE_ANSWER_DELAY_FROM_MSG || 0); // the delay applies only from this message on (1-based)
// Hold every answer until this file exists, so a test decides when a turn ends instead of guessing a delay.
const ANSWER_GATE_FILE = process.env.FAKE_ANSWER_GATE_FILE || null;
// FAKE_ANSWER_GATE_ONCE=1: turn k is held until the file `<gate>.<k>` exists (`.1`, `.2`, ...), so each turn (a queued text's own included) has its own gate and none is deleted.
const GATE_ONCE = process.env.FAKE_ANSWER_GATE_ONCE === '1';
const HEARTBEAT_MS = Number(process.env.FAKE_HEARTBEAT_MS || 0);
// The belay MCP server's reported status: 'connected', any other, 'none' (empty list), 'absent' (no key).
const MCP = process.env.FAKE_MCP || 'connected';
// build step 6d: the smallest env echo a test can drive, to stderr so it never disturbs stream-json.
if (process.env.FAKE_ECHO_MCP_TOOL_TIMEOUT === '1') {
  process.stderr.write(`FAKE_ENV MCP_TOOL_TIMEOUT=${process.env.MCP_TOOL_TIMEOUT === undefined ? '(absent)' : process.env.MCP_TOOL_TIMEOUT} BELAY_WORKER_ID=${process.env.BELAY_WORKER_ID === undefined ? '(absent)' : process.env.BELAY_WORKER_ID}\n`);
}
// ADR 0021: the mode the session actually started in and the build's version, overridable by FAKE_PERMISSION_MODE.
const modeAt = process.argv.indexOf('--permission-mode');
const PERMISSION_MODE = process.env.FAKE_PERMISSION_MODE || (modeAt >= 0 ? process.argv[modeAt + 1] : 'default');
const VERSION = process.env.FAKE_CLAUDE_CODE_VERSION || '2.1.354-fake';
// ADR 0024, build step S2: the fake follows the real binary, never the reverse (6i-2's own rule). Its
// built-ins are exactly the comma-split `--tools` value (none if absent); its belay tools are the ones
// it lists today, less `permit` when `--permission-prompt-tool` is on this launch (decision 7).
const BELAY_TOOLS_TODAY = ['mcp__belay__memory_store'];
// The MCP servers this launch was actually given (--mcp-config, a file; --strict-mcp-config means nothing else): the real binary
// lists a server's tools only if the server is in that file, and the belay adapter lists none for a job worker (a reserved id prefix).
function launchedBelay() {
  const at = process.argv.indexOf('--mcp-config');
  if (at < 0) return { present: true, job: false }; // a launch without a config file: the old behaviour
  try {
    const cfg = JSON.parse(require('node:fs').readFileSync(process.argv[at + 1], 'utf8'));
    const srv = cfg && cfg.mcpServers && cfg.mcpServers.belay;
    if (!srv) return { present: false, job: false };
    const a = Array.isArray(srv.args) ? srv.args : [];
    const wid = a.indexOf('--worker-id');
    const id = wid >= 0 ? a[wid + 1] : null;
    return { present: true, job: a[a.indexOf('--role') + 1] === 'worker' && typeof id === 'string' && require('../../../src/core/job-ids.cjs').isJobId(id) };
  } catch { return { present: true, job: false }; }
}
function surfaceTools() {
  const idx = process.argv.indexOf('--tools');
  const builtins = idx >= 0 ? process.argv[idx + 1].split(',').filter(Boolean) : [];
  // S2 fix round 3 (review 2 should-fix): the real binary lists no mcp__belay__* tools when the belay
  // MCP server itself failed to connect, same as it would for any other failed server. The fake must
  // follow that, never the reverse — before this it kept listing BELAY_TOOLS_TODAY even on FAKE_MCP
  // values other than 'connected', which masked the connection-vs-surface ordering defect.
  if (MCP !== 'connected') return builtins;
  const lb = launchedBelay();
  if (!lb.present || lb.job) return builtins;
  const permit = process.argv.includes('--permission-prompt-tool');
  const listed = require('./belay-listing.cjs').belayToolNames(process.argv, BELAY_TOOLS_TODAY); // a worker lists what its adapter lists; the orchestrator keeps the one name
  const belay = permit ? listed.filter((t) => t !== 'mcp__belay__permit') : listed;
  return [...builtins, ...belay];
}
// One knob corrupts the first init's own surface so surface-launch.test.cjs can drive the gate's
// refusal paths; a second applies it only once a launch is a resume (--resume in argv).
const FAKE_SURFACE = process.env.FAKE_SURFACE || null;
const FAKE_SURFACE_ON_RESUME = process.env.FAKE_SURFACE_ON_RESUME === '1';
const PLUGINS = [{ name: 'agents-md', path: 'builtin', source: 'agents-md@builtin' }];
function initEvent() {
  const isResume = process.argv.includes('--resume');
  const ev = { type: 'system', subtype: 'init', session_id: SESSION, tools: surfaceTools(),
    permissionMode: PERMISSION_MODE, claude_code_version: VERSION, plugins: PLUGINS, model: MODEL,
    apiKeySource: process.env.FAKE_API_KEY_SOURCE || 'none', cwd: process.cwd() }; // a real system/init names the folder the session started in
  if (process.env.FAKE_INIT_LISTS === '1') Object.assign(ev, { skills: ['s-one', 's-two'], agents: ['a-one'], slash_commands: ['c1', 'c2', 'c3'], messaging_socket_path: 'C:/fake/sock' }); // the lists a real init carries (surface-record.cjs)
  if (MCP === 'absent') return ev;
  ev.mcp_servers = MCP === 'none' || !launchedBelay().present ? [] : [{ name: 'belay', status: MCP }];
  if (FAKE_SURFACE && (!FAKE_SURFACE_ON_RESUME || isResume)) {
    if (FAKE_SURFACE === 'extra-tool') ev.tools = [...ev.tools, 'Task'];
    // A second server named belay replaced the adapter: the names are another server's, under belay's name.
    else if (FAKE_SURFACE === 'foreign-belay') ev.tools = [...ev.tools.filter((t) => !t.startsWith('mcp__belay__')), 'mcp__belay__stranger_tool'];
    else if (FAKE_SURFACE === 'user-plugin') ev.plugins = [...ev.plugins, { name: 'example-plugin', path: 'user', source: 'example-plugin@example' }];
    // The user's own setup beside belay's (pass mode): extra built-ins, a user plugin, a user MCP server and its tool.
    else if (FAKE_SURFACE === 'pass-extras') { ev.tools = [...ev.tools, 'PowerShell', 'WebSearch', 'mcp__user_srv__query']; ev.plugins = [...ev.plugins, { name: 'p', path: 'user', source: 'p@user' }]; ev.mcp_servers = [...ev.mcp_servers, { name: 'user_srv', status: 'connected' }]; }
    else if (FAKE_SURFACE === 'pass-subagents') { ev.tools = [...ev.tools, 'Agent', 'Task', 'SendMessage', 'mcp__user_srv__query']; ev.mcp_servers = [...ev.mcp_servers, { name: 'user_srv', status: 'connected' }]; } // a pass orchestrator: the user's server and the agent tools it keeps
    else if (FAKE_SURFACE === 'connectors' || FAKE_SURFACE === 'connectors-stubborn') { // account connectors in the init (connectors.cjs); the first form leaves out a server belay's settings file denies by name, the second lists it anyway
      let denied = [];
      try { denied = (JSON.parse(require('node:fs').readFileSync(process.argv[process.argv.indexOf('--settings') + 1], 'utf8')).deniedMcpServers || []).map((e) => e.serverName); } catch { /* no settings file */ }
      ev.mcp_servers = [...ev.mcp_servers, ...(process.env.FAKE_CONNECTORS ? process.env.FAKE_CONNECTORS.split(',').map((x) => ({ name: `claude.ai ${x.split(':')[0]}`, status: x.split(':')[1] })) : [{ name: 'claude.ai Gmail', status: 'connected' }, { name: 'claude.ai Slack', status: 'connected' }]).filter((s) => FAKE_SURFACE === 'connectors-stubborn' || !denied.includes(s.name))];
    }
    else if (FAKE_SURFACE === 'denied-tool') ev.tools = [...ev.tools, 'SendMessage']; // a tool pass mode denied, listed anyway
    else if (FAKE_SURFACE === 'wrong-cwd') ev.cwd = 'C:/elsewhere/not-the-home'; // a session that started in another folder than it was launched in
    else if (FAKE_SURFACE === 'memory') ev.memory_paths = { auto: 'C:/fake/memory/' };
    // S2 fix round F1: a malformed (non-array) plugins field — checkSurface must refuse this, never throw.
    else if (FAKE_SURFACE === 'plugins-object') ev.plugins = {};
    // ADR 0054: a binary that ignored --tools and reported the six built-ins a worker gets.
    else if (FAKE_SURFACE === 'six-tools') ev.tools = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', ...ev.tools.filter((t) => t.startsWith('mcp__'))];
  }
  return ev;
}

// A turn's closing burst (everything `finish()` says, the lifecycle lines included) goes out as one
// write, so a reader sees it in one chunk as the tests' "two turn ends in one chunk" premise needs;
// separate writes let the pipe split the burst once the wake-correlation fix added lifecycle lines.
let batch = null;
const say = (o) => { const l = JSON.stringify(o) + '\n'; if (batch) batch.push(l); else process.stdout.write(l); };
// FAKE_RECV_FILE records every user text with whether a turn was running (off by default).
let turn = 0;
let cumIn = 0;
let cumOut = 0;
// build step W2-3: the fake follows the real binary's receipt fields. system/init names the model the session
// actually started with (FAKE_MODEL); every turn does FAKE_TOOL_USES tool_use/tool_result pairs (default 1);
// the closing result carries per-turn cache tokens in usage and a modelUsage block, in the shapes of
// tests/run/fixtures/claude-stream.jsonl. total_cost_usd is session-cumulative and survives a --resume, so
// FAKE_COST_BASE seeds the running total the way a resumed session inherits it.
let MODEL = process.env.FAKE_MODEL || 'fake-claude-model-1';
// FAKE_MODEL_FALLBACK=<model>: the first answer is refused by a safeguard and the session moves to that model, as Claude Code's `model_refusal_fallback` event does; later inits name it.
let fellBack = false;
const TOOL_USES = Number(process.env.FAKE_TOOL_USES || 1);
const TURN_IN = 100; // result.usage is per turn, as the real binary reports it; modelUsage and total_cost_usd are session-cumulative
const TURN_OUT = 20;
const TURN_CACHE_READ = 1900;
const TURN_CACHE_CREATION = 7;
let cumCost = Number(process.env.FAKE_COST_BASE || 0);

// build step 6h design item 7: the real binary emits its system/init at once, and the rest of the turn
// after however long it takes to answer. `say(initEvent())` fires synchronously; `finish()` carries
// everything after it, delayed. FAKE_EXTRA_INIT's own turn still lands after this turn's own result.
// The wake-correlation fix: a user message carrying a `uuid` gets
// `command_lifecycle` events, `queued` on arrival, `started` when its turn takes it, `completed` after
// that turn's result. FAKE_FOLD=1 reproduces what the real binary does with a message that arrives
// during a running turn: no init and no turn of its own, consumed by the running turn, completed
// with it (a coalescing defect seen in an earlier probe).
const FOLD = process.env.FAKE_FOLD === '1';
// FAKE_QUEUE=1: what the real binary does with a text that arrives while the model is generating and no tool call is left: nothing until
// the running turn's result, then a new turn of its own (a new init after the result). Without it the fake answers every text at once.
const QUEUE = process.env.FAKE_QUEUE === '1';
const queuedTexts = [];
let inTurn = false;
let lastTurnCut = false;
let folded = [];
const lifecycle = (uuid, state) => { if (uuid) say({ type: 'command_lifecycle', command_uuid: uuid, state, session_id: SESSION }); };

// build step 6e (ADR 0023 decision 1): the in-flight turn's own delayed `finish`, so an interrupt
// arriving before it runs can cancel it and answer with error_during_execution instead. `null` once a
// turn's finish has run (or none is pending).
let pendingFinish = null;
const IGNORE_INTERRUPT = process.env.FAKE_IGNORE_INTERRUPT === '1';

// build step 6e-3, ADR 0023 amendment 1 decisions 1-2: with FAKE_BG_TASK=1, every turn backgrounds one
// Bash task that completes on its own FAKE_BG_TASK_MS after it started (unless stopped) and then starts
// a turn of its own (init, then a delayed success) — as bg-probe.cjs's bg-midturn receipt measured.
const BG_TASK = process.env.FAKE_BG_TASK === '1';
const BG_TASK_MS = Number(process.env.FAKE_BG_TASK_MS || 1500);
const BG_TURN_DELAY_MS = Number(process.env.FAKE_BG_TURN_DELAY_MS || 100);
const STOP_TASK_UNSUPPORTED = process.env.FAKE_STOP_TASK_UNSUPPORTED === '1';
const BG_CMD = 'sleep 20 && echo slept > marker.txt';
let bgSeq = 0;
const bgTasks = new Map();
// A turn the substrate starts on its own (a bg-task completion, or EXTRA_INIT below) — cancelable by
// `interrupt()` the same way `pendingFinish` is, but never confused with it.
let pendingUnsolicited = null;
function scheduleUnsolicited(finishFn, ms) { if (ms > 0) pendingUnsolicited = { timer: setTimeout(finishFn, ms) }; else finishFn(); }
function runningBgList() {
  const out = [];
  for (const [id, rec] of bgTasks) if (!rec.stopped && !rec.completed) out.push({ task_id: id, task_type: 'local_bash', description: BG_CMD });
  return out;
}
function finishBg() {
  pendingUnsolicited = null;
  turnLog('bg_turn');
  say({ type: 'assistant', session_id: SESSION, message: { role: 'assistant', content: [{ type: 'text', text: 'bg task done' }], usage: { input_tokens: 5, output_tokens: 5 } } });
  say({ type: 'result', subtype: 'success', is_error: false, session_id: SESSION, num_turns: turn, total_cost_usd: cumCost, result: 'bg task done', usage: { input_tokens: TURN_IN, output_tokens: TURN_OUT } });
}
function completeBgTask(taskId) {
  const rec = bgTasks.get(taskId);
  if (!rec || rec.stopped || rec.completed) return;
  rec.completed = true;
  turnLog('bg_end', { task_id: taskId });
  say({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'completed', end_time: Date.now() }, session_id: SESSION });
  say({ type: 'system', subtype: 'background_tasks_changed', tasks: runningBgList(), session_id: SESSION });
  say({ type: 'system', subtype: 'task_notification', task_id: taskId, status: 'completed', summary: BG_CMD, session_id: SESSION });
  say({ type: 'system', subtype: 'init', session_id: SESSION, tools: [], mcp_servers: [] });
  scheduleUnsolicited(finishBg, BG_TURN_DELAY_MS);
}
// design item 5: not_supported still lets the task complete and start its own turn (above).
function stopTask(requestId, taskId) {
  process.stderr.write(`FAKE_CONTROL stop_task ${taskId}\n`);
  if (STOP_TASK_UNSUPPORTED) {
    say({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'not_supported' } });
    return;
  }
  const rec = bgTasks.get(taskId);
  if (!rec || rec.completed) {
    say({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'unknown task' } });
    return;
  }
  clearTimeout(rec.timer);
  rec.stopped = true;
  say({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: {} } });
  say({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'killed', end_time: Date.now() }, session_id: SESSION });
  say({ type: 'system', subtype: 'background_tasks_changed', tasks: runningBgList(), session_id: SESSION });
}

// FAKE_TURN_LOG_FILE (test-only): one line {pid, kind, turn, at} for every turn that starts (a message's, or a background task's own), every turn that ends (turn_end; cut: true when an interrupt ended it) and every background-task end,
// so a test can assert that nothing of this worker ran after a given moment.
function turnLog(kind, extra = {}) { if (process.env.FAKE_TURN_LOG_FILE) require('node:fs').appendFileSync(process.env.FAKE_TURN_LOG_FILE, JSON.stringify({ pid: process.pid, kind, turn, at: Date.now(), ...extra }) + '\n'); }
// FAKE_INIT_GATE_FILE (test-only): the first message is read but not answered, and no init event is said, until the file exists: a worker that has been written its first message and is not ready.
function answer(text, uuid) {
  const gate = process.env.FAKE_INIT_GATE_FILE;
  if (gate && turn === 0 && !require('node:fs').existsSync(gate)) { const t = setInterval(() => { if (require('node:fs').existsSync(gate)) { clearInterval(t); answer(text, uuid); } }, 20); return; }
  inTurn = true; lastTurnCut = false;
  lifecycle(uuid, 'started');
  turn += 1;
  turnLog('turn', { text: String(text || '').slice(0, 160) });
  cumIn += 100;
  cumOut += 20;
  cumCost += 0.001;
  say(initEvent());
  if (process.env.FAKE_MODEL_FALLBACK && !fellBack) {
    fellBack = true;
    say({ type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry', scope: 'session', original_model: MODEL, fallback_model: process.env.FAKE_MODEL_FALLBACK, api_refusal_category: 'cyber', retracted_message_uuids: [], session_id: SESSION });
    MODEL = process.env.FAKE_MODEL_FALLBACK;
    say(initEvent());
  }
  if (BG_TASK) {
    const taskId = 'bgtask_' + (++bgSeq);
    say({ type: 'system', subtype: 'task_started', task_id: taskId, tool_use_id: 'tu_bg_' + taskId, description: BG_CMD, is_backgrounded: true, task_type: 'local_bash', session_id: SESSION });
    const rec = { stopped: false, completed: false };
    bgTasks.set(taskId, rec);
    rec.timer = setTimeout(() => completeBgTask(taskId), BG_TASK_MS);
    say({ type: 'system', subtype: 'background_tasks_changed', tasks: runningBgList(), session_id: SESSION });
  }
  const finish = () => {
    pendingFinish = null;
    turnLog('turn_end'); // logged before anything of the result is said: the log's order is the order of events (a test reads it by line, not by clock)
    batch = [];
    for (let k = 0; k < TOOL_USES; k += 1) {
      const tid = 'tu_' + turn + '_' + k;
      say({
        type: 'assistant',
        session_id: SESSION,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: tid, name: 'Read', input: { file_path: k === 0 ? 'input.md' : 'input' + k + '.md' } }],
          usage: { input_tokens: 90, output_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: k === 0 ? TURN_CACHE_CREATION : 0 },
        },
      });
      say({ type: 'user', session_id: SESSION, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: [{ type: 'text', text: 'file contents here' }] }] } });
    }
    say({
      type: 'assistant',
      session_id: SESSION,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'echo: ' + text }],
        usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 },
      },
    });
    // FAKE_ERROR_TURNS=2,4: those answers (1-based) end in an error result, subtype FAKE_ERROR_SUBTYPE, as a turn that failed on its own does.
    // FAKE_ERROR_TEXT is that result's text; FAKE_ERROR_EXIT=<file>: the process exits 1 by itself, and its
    // last lines reach the reader only once that file exists (a child that shares its stdout writes them), so a test can have the exit seen first.
    const failed = String(process.env.FAKE_ERROR_TURNS || '').split(',').includes(String(turn));
    say({
      type: 'result', subtype: failed ? (process.env.FAKE_ERROR_SUBTYPE || 'error_during_execution') : 'success', is_error: failed, session_id: SESSION, num_turns: turn,
      duration_ms: 5, total_cost_usd: cumCost, result: failed && process.env.FAKE_ERROR_TEXT ? process.env.FAKE_ERROR_TEXT : 'echo: ' + text,
      usage: { input_tokens: TURN_IN, output_tokens: TURN_OUT, cache_read_input_tokens: TURN_CACHE_READ, cache_creation_input_tokens: TURN_CACHE_CREATION },
      modelUsage: { [MODEL]: { inputTokens: cumIn, outputTokens: cumOut, cacheReadInputTokens: turn * TURN_CACHE_READ, cacheCreationInputTokens: turn * TURN_CACHE_CREATION, costUSD: cumCost, contextWindow: 200000 } },
    });
    for (const u of folded) lifecycle(u, 'completed');
    lifecycle(uuid, 'completed');
    folded = [];
    inTurn = false;
    if (queuedTexts.length) { const [t2, u2] = queuedTexts.shift(); setImmediate(() => answer(t2, u2)); }
    if (EXTRA_INIT) {
      // An inbound cross-session message: a second init for the same session id and a whole turn the
      // parent never wrote to stdin (ADR 0008 §5). The init itself is immediate; its assistant/result
      // can be delayed (5b-2) so a test can observe a wake written into the gap between the two.
      say({ type: 'system', subtype: 'init', session_id: SESSION, tools: [], mcp_servers: [] });
      scheduleUnsolicited(() => {
        pendingUnsolicited = null;
        say({ type: 'assistant', session_id: SESSION, message: { role: 'assistant', content: [{ type: 'text', text: 'unsolicited' }], usage: { input_tokens: 5, output_tokens: 5 } } });
        say({ type: 'result', subtype: 'success', is_error: false, session_id: SESSION, num_turns: turn, total_cost_usd: cumCost, result: 'unsolicited', usage: { input_tokens: TURN_IN, output_tokens: TURN_OUT } });
      }, EXTRA_INIT_DELAY_MS);
    }
    const burst = batch.join('');
    batch = null;
    if (failed && process.env.FAKE_ERROR_EXIT) {
      const late = require('node:child_process').spawn(process.execPath, [require('node:path').join(__dirname, 'helper-late-writer.cjs'), process.env.FAKE_ERROR_EXIT], { stdio: ['pipe', 'inherit', 'pipe'], windowsHide: true, detached: true }); // detached: Windows ends the other children of a node process with it
      late.stderr.once('data', () => process.exit(1)); // it has the lines
      late.stdin.end(burst);
      return;
    }
    process.stdout.write(burst);
  };
  const gateFile = ANSWER_GATE_FILE && GATE_ONCE ? `${ANSWER_GATE_FILE}.${turn}` : ANSWER_GATE_FILE; // ONCE: this turn's own file; nothing is deleted
  if (gateFile && !require('node:fs').existsSync(gateFile)) {
    const hb = HEARTBEAT_MS > 0 ? setInterval(() => say({ type: 'tool_progress', session_id: SESSION }), HEARTBEAT_MS) : null; // FAKE_HEARTBEAT_MS: the stream moves while the gate holds the turn
    const timer = setInterval(() => { if (require('node:fs').existsSync(gateFile)) { clearInterval(timer); if (hb) clearInterval(hb); finish(); } }, 20);
    pendingFinish = { uuid, timer, finish }; // an interrupt's clearTimeout clears this interval too
  } else if (ANSWER_DELAY_MS > 0 && msgsSeen >= DELAY_FROM_MSG) {
    // FAKE_HEARTBEAT_MS: a tool_progress line this often until the turn ends, as the real binary does mid-tool.
    const hb = HEARTBEAT_MS > 0 ? setInterval(() => say({ type: 'tool_progress', session_id: SESSION }), HEARTBEAT_MS) : null;
    const timer = setTimeout(() => { if (hb) clearInterval(hb); finish(); }, ANSWER_DELAY_MS);
    pendingFinish = { uuid, timer, finish };
  } else finish();
}

// build step 6e (ADR 0023 decision 1): answers a stream-json interrupt control_request the way the real
// binary was measured to: a control_response of subtype success at
// once, and, when a turn's own finish has not yet run, that turn's result becomes
// error_during_execution instead, followed by a cancelled lifecycle for its uuid and every folded one —
// as one write, so a reader never sees the result split from its lifecycle line.
function interrupt(requestId) {
  process.stderr.write(`FAKE_CONTROL interrupt ${requestId}\n`);
  if (IGNORE_INTERRUPT) return;
  // FAKE_INTERRUPT_RACE: the turn ends on its own as the interrupt arrives. `before`: its result is on the wire ahead of the control_response
  // (it was already in the pipe when the interrupt was written); `after`: right behind it. Either way nothing is cut (the result is a success).
  if (process.env.FAKE_INTERRUPT_RACE === 'before' && pendingFinish) { clearTimeout(pendingFinish.timer); clearInterval(pendingFinish.timer); const f = pendingFinish.finish; pendingFinish = null; f(); }
  say({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { still_queued: [] } } });
  // 6e-3: an unsolicited turn (a bg-task completion or EXTRA_INIT) this fake itself started, checked
  // first, since it is not the message-driven turn `pendingFinish` tracks below. Fix round: the
  // onInitWhilePaused interception this comment used to name is gone (6e-4 deletes it, item 5) — the
  // real substrate's own park now ends the process outright, so nothing belay writes intercepts this.
  if (pendingUnsolicited) {
    clearTimeout(pendingUnsolicited.timer);
    pendingUnsolicited = null;
    say({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: SESSION, num_turns: turn, duration_ms: 1, total_cost_usd: cumCost, usage: { input_tokens: TURN_IN, output_tokens: TURN_OUT } });
    return;
  }
  if (process.env.FAKE_INTERRUPT_RACE === 'ack-only') return; // acknowledged, and the turn runs on (a cut that never lands)
  if (pendingFinish && process.env.FAKE_INTERRUPT_RACE === 'after') { clearTimeout(pendingFinish.timer); clearInterval(pendingFinish.timer); const f = pendingFinish.finish; pendingFinish = null; f(); return; }
  if (!pendingFinish) return;
  const { uuid, timer } = pendingFinish;
  clearTimeout(timer);
  pendingFinish = null;
  batch = [];
  say({
    type: 'result', subtype: 'error_during_execution', is_error: true, session_id: SESSION,
    num_turns: turn, duration_ms: 1, total_cost_usd: cumCost,
    usage: { input_tokens: TURN_IN, output_tokens: TURN_OUT },
  });
  for (const u of folded) lifecycle(u, 'cancelled');
  lifecycle(uuid, 'cancelled');
  folded = [];
  inTurn = false;
  lastTurnCut = true;
  turnLog('turn_end', { cut: true });
  const burst = batch.join('');
  batch = null;
  process.stdout.write(burst);
}

let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString('utf8');
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    // build step 6e: a control_request is never a user message — no init, no answer, not counted by
    // FAKE_HANG_AFTER (ADR 0023 decision 1: the parser's own vocabulary keeps the two apart). 6e-2
    // (note fake-claude.cjs:180): every control_request line is kept out of the message path, not only
    // an interrupt one; any other subtype is answered an error, the way the real binary would refuse one
    // this adapter never sends.
    if (j.type === 'control_request') {
      if (j.request && j.request.subtype === 'interrupt') interrupt(j.request_id);
      else if (j.request && j.request.subtype === 'stop_task') stopTask(j.request_id, j.request.task_id);
      else say({ type: 'control_response', response: { subtype: 'error', request_id: j.request_id, error: 'unsupported in the fake' } });
      continue;
    }
    if (HANG) continue;
    msgsSeen += 1;
    if (HANG_AFTER !== null && msgsSeen > HANG_AFTER) continue; // accepted, never answered
    const text = (((j.message || {}).content || []).find((c) => c.type === 'text') || {}).text || '';
    if (process.env.FAKE_RECV_FILE) require('node:fs').appendFileSync(process.env.FAKE_RECV_FILE, JSON.stringify({ text, in_turn: inTurn }) + '\n');
    lifecycle(j.uuid, 'queued');
    if (QUEUE && inTurn) { lifecycle(j.uuid, 'queued'); queuedTexts.push([text, j.uuid]); continue; }
    if (FOLD && inTurn) { lifecycle(j.uuid, 'started'); if (j.uuid) folded.push(j.uuid); continue; }
    answer(text, j.uuid); // ANSWER_DELAY_MS is now inside answer(), between its immediate init and the rest
  }
});
// A worker that does not exit when its stdin closes: the wedged case ADR 0001 §5's graceful stop
// has to time out on before belay kills it. Without this the fake always exits on stdin end and the
// timeout branch is never reached.
// FAKE_STDIN_END_FILE: written when stdin closes, so a test waits on the close itself rather than a guess at when it came.
if (process.env.FAKE_IGNORE_STDIN_END === '1') {
  setInterval(() => {}, 1000);
  if (process.env.FAKE_STDIN_END_FILE) process.stdin.on('end', () => { try { require('node:fs').writeFileSync(process.env.FAKE_STDIN_END_FILE, String(Date.now())); } catch { /* the test reports the missing file */ } });
} else process.stdin.on('end', () => {
  // FAKE_FINISH_TURN_ON_END=1: the real binary's order. A stdin close during a turn lets the turn finish (its result is written), then the process exits 0.
  if (process.env.FAKE_FINISH_TURN_ON_END === '1' && inTurn) { const t = setInterval(() => { if (!inTurn) { clearInterval(t); setTimeout(() => process.exit(0), 50); } }, 10); return; }
  // FAKE_BG_BLOCKS_EXIT=1: a worker holding an open background task does not exit on stdin close (the hung shell of a real session).
  if (process.env.FAKE_BG_BLOCKS_EXIT === '1' && runningBgList().length) return;
  // FAKE_CUT_EXIT_1=1: the real binary's exit code when the last turn was cut by an interrupt.
  process.exit(process.env.FAKE_CUT_EXIT_1 === '1' && lastTurnCut ? 1 : 0);
});
process.stdin.resume();
