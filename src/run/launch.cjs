'use strict';
// Launch table for both substrates: ADR 0001 §1 (Claude Code launch, Codex launch), ADR 0008 §6
// (Codex resume: no -C, no -s; cwd comes from the spawn option), ADR 0007 §6 (settings file and env
// scrub). Three argv builders, the per-worker mcp.json and settings.json, the environment, and the
// argv hash. Nothing here spawns anything.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Where the Claude Code and Codex CLI executables are found: exe-discovery.cjs (env, then config, then PATH).
// belay needs Claude Code 2.1.354 or later (ready.cjs MIN_CLAUDE_CODE_VERSION). The executable itself, not
// the npm `claude.cmd` shim, since Node spawns no .cmd without a shell.
const ED = require('./exe-discovery.cjs');
const { isPathId, pathIdMessage } = require('../core/path-id.cjs'); // pure

const MCP_SERVER_NAME = 'belay';
// A test default only: production workers are Sonnet or Opus by role (ADR 0021 amendment 1).
const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-6';
const DEFAULT_ALLOWED_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'mcp__belay'];
// ADR 0021 decision 2: Claude Code's classifier stands in front of every call the rules do not
// settle. On a model without auto mode (Haiku) the session silently starts in `default` instead;
// the ready event's `permission_mode` says which one it got (decision 3).
const DEFAULT_PERMISSION_MODE = 'auto';
// ADR 0028 decision 1: the levels `--effort` takes; a worker's level is a spawn argument.
const { EFFORT_LEVELS, ORCHESTRATOR_MODEL } = require('./agent-defaults.cjs');
const { DEFAULT_CODEX_SANDBOX, codexMcpArgs, codexLaunchArgv, codexResumeArgv } = require('./codex-argv.cjs'); // moved whole (500-line rule); re-exported below
const WORKER_NAME_PREFIX = 'belay-';

const { SCRUB_EXACT, SCRUB_PREFIXES, SCRUB_CWD, CODEX_RUST_LOG, buildEnv, fwd } = require('./env.cjs'); // moved whole (500-line rule)

// build step 6d: moved verbatim to wire-log.cjs (the 500-line rule) and re-exported below unchanged.
const { wireLogPath, wireLogHasToolsList, WIRE_LOG_NAME, TOOLS_LIST } = require('./wire-log.cjs');
const S = require('./surface.cjs'); // ADR 0024: the tool list, setting-sources and cwd hygiene.
const guardHooks = require('./guard.cjs').hooksBlock; // ADR 0024 amendment 7 and ADR 0084: one PreToolUse hook that refuses kill-by-name and a write to the drive-root \tmp


function claudeExe() {
  return ED.exeFor('claude');
}
function codexExe() {
  return ED.exeFor('codex');
}
// An executable path ending in .cjs/.js/.mjs is run by this Node binary with the script as its
// first argument. That is how a fake substrate is substituted through BELAY_CLAUDE_EXE in tests
// without a shell, which Node refuses for .cmd/.bat since CVE-2024-27980. Anything else is spawned
// directly.
function resolveExe(exePath) {
  const exe = fwd(exePath);
  if (/\.(c|m)?js$/i.test(exe)) return { command: fwd(process.execPath), prefixArgs: [exe] };
  return { command: exe, prefixArgs: [] };
}

function mcpServerPath() {
  return fwd(path.resolve(__dirname, '..', 'mcp', 'belay-mcp.cjs'));
}
// The user's own settings file, in the folder Claude Code reads it from: CLAUDE_CONFIG_DIR when set, which every launch passes on (env.cjs).
function userSettingsPath() {
  return `${require('./worker-surface.cjs').configDir({ home: os.homedir(), env: process.env })}/settings.json`;
}
function workerDir(dataDir, workerId) {
  if (!isPathId(workerId)) throw Object.assign(new Error(pathIdMessage('worker_id', workerId)), { code: 'E_ARGS', detail: { field: 'worker_id' } }); // the last guard: no caller joins an id into the data dir unchecked
  return fwd(path.join(dataDir, 'workers', workerId));
}
function workerName(workerId) {
  return WORKER_NAME_PREFIX + workerId;
}

// ---------------------------------------------------------------- environment


// --------------------------------------------------------- per-worker files

// The worker adapter's own argv (contract §1): identity comes from here and nowhere else (P9).
// `logPath` appends the contract's optional `--log <file>`. Every worker adapter gets one (build 12 A1):
// ADR 0026 §3 names each keepalive tick's line as the proof the keepalive worked, and Codex's ADR 0001 §8
// tools/list check reads the same file. The argv hash is over the substrate's own argv, which names
// mcp.json by path and not by content, so adding `--log` here does not change it; a worker launched by
// an older belay keeps the mcp.json its process already read, and a restart rewrites the file.
function workerAdapterArgs({ workerId, runId, dataDir, mcpPath, logPath = null, permit = false, permitWaitMs = null, notes = false }) {
  const argv = [
    mcpPath || mcpServerPath(),
    '--role',
    'worker',
    '--worker-id',
    workerId,
    '--run',
    runId,
    '--data',
    fwd(path.resolve(dataDir)),
  ];
  // build step 6d, ADR 0020 decision 1: opt-in per spawn; a worker launched without permit gets no
  // flag and no environment change, so the listing it presents to the substrate is unchanged.
  if (permit) {
    argv.push('--permit');
    if (typeof permitWaitMs === 'number') argv.push('--permit-wait-ms', String(permitWaitMs));
  }
  if (notes) argv.push('--notes'); // ADR 0047: the run has the notes lever on; the adapter lists the notes fields
  if (logPath) argv.push('--log', fwd(logPath));
  return argv;
}

function mcpConfig({ workerId, runId, dataDir, mcpPath, logPath = null, permit = false, permitWaitMs = null, notes = false, bind = null }) {
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        type: 'stdio',
        command: fwd(process.execPath),
        args: [...workerAdapterArgs({ workerId, runId, dataDir, mcpPath, logPath, permit, permitWaitMs, notes }), ...(bind ? ['--bind', bind] : [])], // ADR 0045: the one-shot pipe the adapter claims its identity from; a public name, never a secret
      },
    },
  };
}

// ADR 0007 §6: every plugin named in the user's settings is disabled for the worker. Read at launch
// time, not cached, so a plugin added between launches is still disabled.
// A read or parse failure here means the worker's settings file disables nothing, which is the
// hygiene rule failing on the one machine it matters on. It is reported, never swallowed: the
// caller records it on the worker so a view can say the worker may have inherited the plugins.
function readPluginConfig(settingsPath) {
  const p = settingsPath || userSettingsPath();
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    const names = parsed && parsed.enabledPlugins;
    // The user's own attribution keys, for a run that allows attribution (workerSettings). A key of the wrong type makes the
    // whole result null (belay keeps its attribution-off block), so a malformed value never reaches belay's settings file.
    let attribution = {};
    const a = parsed && typeof parsed === 'object' ? parsed.attribution : undefined, c = parsed && typeof parsed === 'object' ? parsed.includeCoAuthoredBy : undefined;
    if (a !== undefined) { if (a && typeof a === 'object' && !Array.isArray(a)) attribution.attribution = a; else attribution = null; }
    if (c !== undefined && attribution) { if (typeof c === 'boolean') attribution.includeCoAuthoredBy = c; else attribution = null; }
    if (names && typeof names === 'object') return { names: Object.keys(names), read: true, path: p, error: null, attribution };
    return { names: [], read: true, path: p, error: null, attribution };
  } catch (e) {
    return {
      names: [],
      attribution: (e && e.code === 'ENOENT') ? {} : null, // null: unreadable, so belay keeps its attribution-off block
      read: false,
      path: p,
      error: (e && e.code === 'ENOENT')
        ? 'no user settings file at ' + p + ', so no plugin was named to disable'
        : 'could not read or parse ' + p + ': ' + (e && e.message) + '. The worker settings file disables nothing, so the worker may inherit the user plugins.',
      unreadable: !(e && e.code === 'ENOENT'),
    };
  }
}

function readEnabledPluginNames(settingsPath) {
  return readPluginConfig(settingsPath).names;
}

// ADR 0024: a caller that passes `cwd` gets the hygiene block merged in; one that does not is unchanged.
function workerSettings(pluginNames, { cwd, extraDirs = null, allowAttribution = false, userAttribution = null } = {}) {
  const enabledPlugins = {};
  for (const n of [...(pluginNames || []), ...S.BUILTIN_PLUGINS_OFF]) enabledPlugins[n] = false;
  // No Co-Authored-By trailer and no "Generated with" line on a commit or a pull request, whatever a model's habit: `attribution`
  // (commit and pr empty) is the current key and `includeCoAuthoredBy` the deprecated one that Claude Code still reads (2.1.321).
  // A run that sets allow_commit_attribution leaves that block out. A launch reads no user settings file, so belay copies the
  // user's own `attribution` and `includeCoAuthoredBy` keys (`userAttribution`, read from the user settings file) into this one;
  // if the user set neither, both stay out and Claude Code's own default attribution applies. A user settings file that could
  // not be read (`userAttribution` null) keeps the attribution-off block, the safe side.
  const noAttribution = allowAttribution && userAttribution ? { ...userAttribution } : { attribution: { commit: '', pr: '' }, includeCoAuthoredBy: false };
  if (!cwd) return { enabledPlugins, ...noAttribution };
  return { enabledPlugins, ...noAttribution, ...S.hygieneSettings(cwd, { extraDirs }) };
}

function writeWorkerFiles({ dir, workerId, runId, dataDir, mcpPath, settingsPath, logPath = null, permit = false, permitWaitMs = null, cwd = null, notes = false, bind = null, extraDirs = null, allowAttribution = false, pass = null, allowSessions = false }) {
  fs.mkdirSync(dir, { recursive: true });
  const mcpJsonPath = fwd(path.join(dir, 'mcp.json'));
  const workerSettingsPath = fwd(path.join(dir, 'settings.json'));
  fs.writeFileSync(
    mcpJsonPath,
    JSON.stringify(mcpConfig({ workerId, runId, dataDir, mcpPath, logPath, permit, permitWaitMs, notes, bind }), null, 2) + '\n'
  );
  const plugins = readPluginConfig(settingsPath);
  const hooks = { ...guardHooks({ push: true, allowSessions }) }; // the guard hook, with the worker flag, which turns on the push and stash checks (ADR 0085 and 0087: a worker, not the orchestrator); allowSessions: workers.allow_subagents
  // Another session of the user can message any session it sees, and the worker would act on it: Claude Code drops such a message here (its
  // stdin, belay's own channel, is untouched). Not for a pass worker the user allowed messaging, and never in an orchestrator's file, which shares workerSettings.
  const inbound = pass && allowSessions ? {} : { crossSessionInbound: 'refuse' };
  fs.writeFileSync(workerSettingsPath, JSON.stringify(require('./pass-argv.cjs').settingsFor({ ...workerSettings(plugins.names, { cwd, extraDirs, allowAttribution, userAttribution: plugins.attribution }), hooks, ...inbound }, pass), null, 2) + '\n'); // pass: no plugin-disable block (pass-argv.cjs); the attribution block is as the lever decides, in either mode
  return { mcpJsonPath, settingsPath: workerSettingsPath, plugins };
}

// ------------------------------------------------------------- argv builders

// ADR 0001 §1 plus ADR 0007 §6 (--settings). ADR 0001 §1 lists both `--append-system-prompt-file
// <task>` and "the task written to stdin immediately after spawn". The measured prototype (R5,
// prototypes/run-harness/harness.cjs) used stdin only, and contract §5 puts the resume line in the
// first message, so stdin is the default here and the flag is opt-in through
// `appendSystemPromptFile`. Sending the same task on both channels would double the injected bytes
// against the ADR 0007 §7 budget. Deviation named in the build report.
function claudeLaunchArgv(opts) {
  const {
    workerId,
    mcpJsonPath,
    settingsPath,
    model = DEFAULT_CLAUDE_MODEL,
    allowedTools = DEFAULT_ALLOWED_TOOLS,
    permissionMode = DEFAULT_PERMISSION_MODE,
    resumeSessionId = null,
    appendSystemPromptFile = null,
    permissionPromptTool = false,
    effort = null,
    tools = null,
    maxBudgetUsd = null, addDirs = null,
    pass = null, // pass-argv.cjs launchOptions: the user's own setup for a builder worker; null is the locked launch
  } = opts;
  const argv = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--name',
    workerName(workerId),
    '--model',
    model,
    '--settings',
    fwd(settingsPath), ...(Array.isArray(addDirs) && addDirs.length ? ['--add-dir', ...addDirs.map(fwd)] : []), // ADR 0089 piece 1: a worker in its home folder is given the folder that holds the trees, on every call, a resume included
    ...(pass ? [...(pass.tools ? ['--tools', pass.tools.join(',')] : []), ...(pass.settingSources ? ['--setting-sources', pass.settingSources] : [])] : [ // pass: `--tools` only when the spawn narrowed the built-ins (deny-tools.cjs; MCP tools are not in it), and a reviewer or a worker on a review task gets only the user source, any other pass worker the default sources
      '--tools', // ADR 0024 decisions 1 and 3: on every call, with or without a resume.
      (S.narrowTools(tools) || S.CLAUDE_TOOLS).join(','),
      S.SETTING_SOURCES_ARG, // ADR 0024 amendment 1: one token, no setting sources
    ]),
    '--allowedTools',
    ...allowedTools,
    '--permission-mode',
    permissionMode,
  ];
  if (pass && pass.denied.length) argv.push('--disallowedTools', pass.denied.join(',')); // pass: the tools that start agents or message sessions
  if (effort) argv.push('--effort', effort); // ADR 0028: on every launch, a resume included
  if (maxBudgetUsd) argv.push('--max-budget-usd', String(maxBudgetUsd)); // the review job's cost cap (a spawn argument)
  // build step 6d, ADR 0020 decision 1: the worker adapter's own prompt tool, named after the MCP
  // server (`belay`) as the adapter itself is configured under, and before the resume/system-prompt
  // flags, opt-in per spawn.
  if (permissionPromptTool) argv.push('--permission-prompt-tool', `mcp__${MCP_SERVER_NAME}__permit`);
  if (appendSystemPromptFile) argv.push('--append-system-prompt-file', fwd(appendSystemPromptFile));
  // belay's adapter configuration is the last MCP configuration, on a fresh launch and a resume: when two configurations name a
  // server `belay`, the later one wins, and it must be this one.
  argv.push(...(pass ? [] : ['--strict-mcp-config']), '--mcp-config', fwd(mcpJsonPath)); // pass: the user's own servers load beside belay's
  if (resumeSessionId) argv.push('--resume', resumeSessionId);
  return argv;
}

// --------------------------------------------------- headless orchestrator (ADR 0009 §1)

// The fourth launch-table entry, named in ADR 0009's consequences: `claude -p` with the orchestrator
// adapter in a strict MCP config, spawned by the CLI, which is therefore the parent of the session
// that is the parent of every worker. Invariant 1 holds through that chain.
//
// Two things differ from a worker and both are load-bearing.
//
// The adapter's argv carries no --worker-id: an orchestrator has none, and belay-mcp.cjs refuses one
// in that role. Identity is still argv-only (invariant 3).
//
// Its files cannot live in the data dir. api.md §1 fixes that layout to memory.db, owner.lock/,
// workers/<id>/ and tmp/, and says in as many words that an orchestrator adapter never logs inside
// it. So the caller supplies a directory outside the data dir and this refuses one inside, rather
// than inventing an `orchestrator/` entry the contract does not have.
// The orchestrator's built-in model is agent-defaults.cjs's ORCHESTRATOR_MODEL (Opus 5.6).
const DEFAULT_ORCHESTRATOR_MODEL = ORCHESTRATOR_MODEL;

function orchestratorAdapterArgs({ runId, dataDir, mcpPath, logPath = null, worktree = null, agentDefaultsPath = null, stopIdleOnDone = false, permissionPrompt = false }) {
  const argv = [
    mcpPath || mcpServerPath(),
    '--role',
    'orchestrator',
    '--run',
    runId,
    '--data',
    fwd(path.resolve(dataDir)),
  ];
  if (logPath) argv.push('--log', fwd(logPath));
  if (worktree) argv.push('--worktree', fwd(path.resolve(worktree))); // the run's worktree: git_read's default (ADR 0054)
  if (agentDefaultsPath) argv.push('--agent-defaults', fwd(agentDefaultsPath)); // the config's per-agent-type defaults; absent when none are set
  if (permissionPrompt) argv.push('--permission-prompt'); // the run lever permission_prompt: the adapter lists the permission tools; absent when off
  return stopIdleOnDone ? [...argv, '--stop-idle-on-done'] : argv; // ADR 0058: the run lever stop_idle_on_done; absent when off
}

function orchestratorMcpConfig({ runId, dataDir, mcpPath, logPath = null, worktree = null, agentDefaultsPath = null, bind = null, stopIdleOnDone = false, permissionPrompt = false }) {
  return {
    mcpServers: {
      [MCP_SERVER_NAME]: {
        type: 'stdio',
        command: fwd(process.execPath),
        args: [...orchestratorAdapterArgs({ runId, dataDir, mcpPath, logPath, worktree, agentDefaultsPath, stopIdleOnDone, permissionPrompt }), ...(bind ? ['--bind', bind] : [])], // ADR 0045
      },
    },
  };
}

function assertOutsideDataDir(dir, dataDir) {
  const d = fwd(path.resolve(dir));
  const dd = fwd(path.resolve(dataDir));
  if (d === dd || d.startsWith(`${dd}/`)) {
    throw new Error(
      `orchestrator files must not live inside the data dir (${dd}); api.md §1 fixes what lives there`
    );
  }
  return d;
}

// The adapter is told the run's worktree (`cwd`): git_read's default directory (ADR 0054 decision 2).
function writeOrchestratorFiles({ dir, runId, dataDir, mcpPath, settingsPath, logPath = null, cwd = null, agentDefaults = null, bind = null, stopIdleOnDone = false, permissionPrompt = false, killGuard = false, allowAttribution = false, pass = null }) {
  const outDir = assertOutsideDataDir(dir, dataDir);
  fs.mkdirSync(outDir, { recursive: true });
  const agentDefaultsPath = require('./agent-defaults.cjs').writeFile(outDir, agentDefaults); // null unless the config sets a worker type's default
  const mcpJsonPath = fwd(path.join(outDir, 'mcp.json'));
  const orchSettingsPath = fwd(path.join(outDir, 'settings.json'));
  fs.writeFileSync(
    mcpJsonPath,
    JSON.stringify(orchestratorMcpConfig({ runId, dataDir, mcpPath, logPath, worktree: cwd, agentDefaultsPath, bind, stopIdleOnDone, permissionPrompt }), null, 2) + '\n'
  );
  // Same hygiene as a worker (ADR 0007 §6): the operator's plugins and their hooks are disabled, so
  // the orchestrator's own context is not shaped by whatever is installed on the host. For the
  // context experiment that is not hygiene but the measurement itself — a plugin's hooks would
  // inject bytes into the very token series being compared.
  const plugins = readPluginConfig(settingsPath);
  fs.writeFileSync(orchSettingsPath, JSON.stringify(require('./pass-argv.cjs').settingsFor({ ...workerSettings(plugins.names, { cwd: pass ? null : cwd, allowAttribution, userAttribution: plugins.attribution }), ...(killGuard ? { hooks: guardHooks() } : {}) }, pass), null, 2) + '\n'); // the guard hook headless only: the interactive orchestrator is the operator's own session; pass: no plugin-disable block and no hygiene block (`cwd` null), so instruction files and auto memory are as in the user's own session
  return { mcpJsonPath, settingsPath: orchSettingsPath, plugins, dir: outDir };
}

// No --name: ADR 0008 §4 filters the machine-wide registry to this run's own `belay-` worker names,
// and an orchestrator carrying that prefix would be listed as one of its own workers.
function orchestratorLaunchArgv(opts) {
  const {
    mcpJsonPath,
    settingsPath,
    model = DEFAULT_ORCHESTRATOR_MODEL,
    allowedTools = null,
    permissionMode = DEFAULT_PERMISSION_MODE,
    resumeSessionId = null,
    appendSystemPromptFile = null,
    effort = null,
    pass = false, // pass-orchestrator.cjs: the headless orchestrator on the user's own setup; false is the locked launch
    disallowed = [], // pass only: what the user excluded (exclusions.cjs); the orchestrator keeps the agent and messaging tools
  } = opts;
  const argv = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    model,
    ...(pass ? [] : ['--strict-mcp-config', '--mcp-config', fwd(mcpJsonPath)]),
    '--settings',
    fwd(settingsPath),
    ...(pass ? [] : [
      '--tools', // ADR 0024 decisions 1 to 3, with the orchestrator's list (surface.cjs ORCHESTRATOR_TOOLS).
      S.ORCHESTRATOR_TOOLS.join(','),
      S.SETTING_SOURCES_ARG,
    ]),
  ];
  if (allowedTools && allowedTools.length) argv.push('--allowedTools', ...allowedTools);
  argv.push('--permission-mode', permissionMode);
  if (effort) argv.push('--effort', effort); // ADR 0028 decision 5
  if (appendSystemPromptFile) argv.push('--append-system-prompt-file', fwd(appendSystemPromptFile));
  if (pass && disallowed.length) argv.push('--disallowedTools', disallowed.join(','));
  if (pass) argv.push('--mcp-config', fwd(mcpJsonPath)); // pass: the user's own servers load beside belay's, and belay's configuration is the last, as a worker's is
  if (resumeSessionId) argv.push('--resume', resumeSessionId);
  return argv;
}

// ADR 0037 decision 2: the interactive orchestrator's argv. Headless's hygiene without `-p`, the two
// stream-json formats and `--verbose`, and without `--resume`. No positional prompt (decision 3): the
// run's prompt travels in `--append-system-prompt-file`. `--session-id` lets the launcher find the
// session file; `--debug-file` is what the surface gate reads (decision 5).
function orchestratorInteractiveArgv(opts) {
  const {
    mcpJsonPath,
    settingsPath,
    model = DEFAULT_ORCHESTRATOR_MODEL,
    allowedTools = null,
    permissionMode = DEFAULT_PERMISSION_MODE,
    appendSystemPromptFile,
    effort = null,
    sessionId,
    debugFile,
    pluginDir = null, // ADR 0037 amendment 5: belay's own mod, the spawn-time copy; the only plugin the gate admits
    pass = false, // pass-orchestrator.cjs: the operator's own setup loads (no fixed tools, sources or strict config); false is the locked launch
    disallowed = [], // pass only: what the user excluded (exclusions.cjs); the interactive orchestrator keeps the agent and messaging tools
  } = opts;
  if (!sessionId) throw new Error('orchestratorInteractiveArgv: sessionId is required');
  if (!debugFile) throw new Error('orchestratorInteractiveArgv: debugFile is required');
  if (!appendSystemPromptFile) throw new Error('orchestratorInteractiveArgv: appendSystemPromptFile is required');
  const argv = [
    '--model',
    model,
    ...(pass ? [] : ['--strict-mcp-config', '--mcp-config', fwd(mcpJsonPath)]),
    '--settings',
    fwd(settingsPath),
    ...(pass ? [] : [
      '--tools', // ADR 0054 amendment 2: the interactive orchestrator gets the same list
      S.ORCHESTRATOR_TOOLS.join(','),
      S.SETTING_SOURCES_ARG,
    ]),
  ];
  if (allowedTools && allowedTools.length) argv.push('--allowedTools', ...allowedTools);
  argv.push('--permission-mode', permissionMode);
  if (effort) argv.push('--effort', effort);
  argv.push('--append-system-prompt-file', fwd(appendSystemPromptFile));
  if (pass && disallowed.length) argv.push('--disallowedTools', disallowed.join(','));
  if (pluginDir) argv.push('--plugin-dir', fwd(pluginDir));
  if (pass) argv.push('--mcp-config', fwd(mcpJsonPath)); // pass: the user's own servers load beside belay's, and belay's configuration is the last MCP flag
  argv.push('--session-id', sessionId, '--debug-file', fwd(debugFile));
  return argv;
}

// The launch receipt (argv.json and its hash): argv-receipt.cjs.
const { argvHash, writeArgvJson } = require('./argv-receipt.cjs');

module.exports = {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_ALLOWED_TOOLS,
  DEFAULT_PERMISSION_MODE,
  DEFAULT_CODEX_SANDBOX,
  MCP_SERVER_NAME,
  EFFORT_LEVELS,
  narrowTools: S.narrowTools,
  SCRUB_EXACT,
  SCRUB_PREFIXES,
  SCRUB_CWD,
  fwd,
  claudeExe,
  codexExe,
  resolveExe,
  mcpServerPath,
  userSettingsPath,
  workerDir,
  workerName,
  buildEnv,
  workerAdapterArgs,
  mcpConfig,
  readEnabledPluginNames,
  readPluginConfig,
  wireLogPath,
  wireLogHasToolsList,
  CODEX_RUST_LOG,
  WIRE_LOG_NAME,
  TOOLS_LIST,
  workerSettings,
  writeWorkerFiles,
  claudeLaunchArgv,
  DEFAULT_ORCHESTRATOR_MODEL,
  orchestratorAdapterArgs,
  orchestratorMcpConfig,
  writeOrchestratorFiles,
  orchestratorLaunchArgv,
  orchestratorInteractiveArgv,
  codexMcpArgs,
  codexLaunchArgv,
  codexResumeArgv,
  argvHash,
  writeArgvJson,
};
