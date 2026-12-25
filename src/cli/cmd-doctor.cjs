'use strict';
// cmd-doctor.cjs — CLI slice 3a, mode R unless --fix. The contract is in src/cli/belay.cjs:
// run(ctx) -> { code, text, json }, never printing, never calling process.exit, always returning the
// receipt that proves what happened (invariant 5). The acceptance criterion is
// tests/cli/slice-3a.test.cjs, written before this file and not edited to make it pass.
//
// command table §3: reads config, store and substrate binaries; per check a verdict and the
// evidence; read-only unless --fix. Two rules shape every line below.
//
// P8, the truth ladder: no check prints a bare word. `verdict` is never returned without `evidence`
// saying what established it — a path that was stat'd, a parse that failed and why, a directory that
// was looked for and is not there. The default is read-only: a diagnostic that repairs things
// nobody asked it to is worse than none.
//
// The 300 ms cold-start budget (command table §5) is why nothing here spawns. A substrate binary is
// checked by stat, and the evidence says so in as many words: this establishes that a file is on
// disk at the path the launch table names, not that it runs. Claude Code's version is read from the
// file itself (exe-version.cjs); where it cannot be read, the row says that it was not established.

const fs = require('node:fs');

const C = require('./config.cjs');

const OK = 'ok';
const MISSING = 'missing';
const ERROR = 'error';

function statOf(p) {
  try { return fs.statSync(p); } catch { return null; }
}

// One row. `fixable` is stated on every check so that `--fix` never has to guess, and so that a
// reader can see which findings it would have left alone.
function row(check, verdict, evidence, extra = {}) {
  return { check, verdict, evidence, fixable: false, ...extra };
}

function configChecks(found) {
  const out = [];
  if (found.found) {
    out.push(row('config-present', OK, `read ${found.path}`, { path: found.path }));
    out.push(found.parse_error
      ? row('config-parses', ERROR, found.parse_error, { path: found.path })
      : row('config-parses', OK, `parsed as a JSON object with ${Object.keys(found.config).length} key(s)`, { path: found.path }));
  } else {
    out.push(row('config-present', MISSING,
      `no ${C.CONFIG_NAME} in ${found.searched.length} director${found.searched.length === 1 ? 'y' : 'ies'} up to ${found.stopped_because}; last looked at ${found.searched[found.searched.length - 1] || found.stopped_at}`,
      { searched: found.searched, fix: 'belay init' }));
    out.push(row('config-parses', MISSING, 'there is no config file to parse'));
  }
  return out;
}

function storeChecks(dataDir) {
  const dir = statOf(dataDir);
  const out = [];
  if (dir && dir.isDirectory()) {
    out.push(row('data-dir', OK, `${dataDir} exists`, { path: dataDir }));
  } else if (dir) {
    out.push(row('data-dir', ERROR, `${dataDir} exists but is not a directory`, { path: dataDir }));
  } else {
    // The one finding --fix can repair: creating an empty directory is not a repair of anyone's
    // data.
    out.push(row('data-dir', MISSING, `${dataDir} does not exist; belay init creates it (as does belay doctor --fix)`, { path: dataDir, fixable: true, fix: 'mkdir' }));
  }

  const dbPath = `${dataDir}/memory.db`;
  const db = statOf(dbPath);
  out.push(db
    ? row('store-db', OK, `memory.db is ${db.size} bytes`, { path: dbPath, bytes: db.size })
    // No store is the normal state before anything has run. It is reported, not scolded: the core
    // creates it on first write (api.md §1) and invariant 2 forbids a read path from doing so.
    : row('store-db', MISSING, `no memory.db at ${dbPath}; the store is created by the first write, and no read path may create it`, { path: dbPath }));
  return out;
}

// The Claude Code file that is there: too old is an error, since a run would be stopped at its launch check.
function claudeRow(check, r, st, from) {
  const { MIN_CLAUDE_CODE_VERSION: floor, compareVersions } = require('../run/ready.cjs');
  const version = require('../run/exe-version.cjs').claudeVersion(r.path);
  const extra = { path: r.path, source: r.source, bytes: st.size, version };
  const file = `a file of ${st.size} bytes is at ${r.path} (${from})`;
  if (!version) return row(check, OK, `${file}; stat only, so this does not establish that it runs or its version (belay needs Claude Code ${floor} or later: run that file with --version to check)`, extra);
  if (compareVersions(version, floor) < 0) return row(check, ERROR, `Claude Code ${version} is at ${r.path} (${from}), and belay needs ${floor} or later: update Claude Code, or set BELAY_CLAUDE_EXE to a newer install`, extra);
  return row(check, OK, `${file}; it says it is Claude Code ${version} (belay needs ${floor} or later). It was read, not started, so this does not establish that it runs`, extra);
}

// The Node that runs belay against the floor package.json states. npm only warns about it at the install, and nothing refuses a run for it, so an
// old one is said at the top as "check first", not as a run that cannot start. `version` is given by a test.
function nodeCheck(version = process.versions.node) {
  const floor = /\d+(\.\d+)*/.exec(require('../../package.json').engines.node)[0];
  const extra = { path: process.execPath, version };
  if (require('../run/ready.cjs').compareVersions(version, floor) < 0) return row('node-version', ERROR, `Node.js ${version} runs belay (${process.execPath}), and belay needs ${floor} or later: install Node.js 24 from https://nodejs.org, then open a new terminal`, extra);
  return row('node-version', OK, `Node.js ${version} runs belay (it needs ${floor} or later)`, extra);
}

function substrateChecks(found) {
  const L = require('../run/launch.cjs');
  const ED = require('../run/exe-discovery.cjs');
  const out = [];
  for (const [check, which] of [['claude-binary', 'claude'], ['codex-binary', 'codex']]) {
    const eff = C.effective(found, ED.SPECS[which].key, {});
    const r = ED.resolveTool(which, { configured: eff && eff.resolved ? eff.resolved : null });
    if (!r.path) { out.push(row(check, MISSING, r.error, { path: null })); continue; }
    const st = statOf(r.path);
    const from = r.source === 'config' ? `configured in ${eff.source}` : r.source === 'env' ? `from ${ED.SPECS[which].env}` : 'found on PATH';
    if (st && which === 'claude') { out.push(claudeRow(check, r, st, from)); continue; }
    out.push(st
      ? row(check, OK, `a file of ${st.size} bytes is at ${r.path} (${from}); stat only, so this does not establish that it runs`, { path: r.path, source: r.source, bytes: st.size })
      : row(check, MISSING, `nothing at ${r.path} (${from})`, { path: r.path, source: r.source }));
  }
  const adapter = L.mcpServerPath();
  const st = statOf(adapter);
  out.push(st
    ? row('mcp-adapter', OK, `the belay MCP adapter is at ${adapter}, ${st.size} bytes`, { path: adapter, bytes: st.size })
    : row('mcp-adapter', ERROR, `the belay MCP adapter is missing from ${adapter}; this is a broken installation, not a configuration problem`, { path: adapter }));
  return out;
}

// ADR 0027: is the embedding package installed and the default model in belay's cache? Stat only. It
// never requires embedder.cjs or the library (invariant 9), and absence is a finding that names its fix,
// not a failure: a harness without an embedder still runs, and its vector calls are refused E_MODEL_ABSENT.
function embedderChecks(project) {
  const M = require('../core/models.cjs');
  const K = require('../core/model-cache.cjs');
  const entry = M.MODELS[M.DEFAULT_MODEL];
  const found = K.packageInfo();
  const pkg = K.packageDir();
  const chk = K.checkPresent(entry);
  if (pkg && chk.present) {
    return [row('embedder', OK, `${K.PKG_NAME} is at ${pkg} and ${entry.id}@${entry.sha.slice(0, 8)} is in the model cache at ${chk.dir} (stat only: every file at the table's size and the manifest naming the table's commit; nothing was hashed or loaded)`, { path: chk.dir, package: pkg })];
  }
  const fixes = [];
  if (!pkg) fixes.push('npm install');
  if (!chk.present) fixes.push(`belay embedder fetch`);
  const why = [
    pkg ? null : (found ? `${K.PKG_NAME} at ${found.dir} is version ${found.version} and belay pins ${K.PKG_VERSION}` : `${K.PKG_NAME} is not installed in belay's node_modules`),
    chk.present ? null : `${entry.id} is not in the model cache at ${chk.dir} (${[...chk.missing, ...chk.wrong_size.map(p => `${p} wrong size`)].join(', ')})`,
  ].filter(Boolean).join('; ');
  const notNeeded = require('./embedder-required.cjs').effectiveMode(project) === 'memory_off' ? '; this project\'s memory is off, so a run does not need it' : '';
  return [row('embedder', MISSING, `${why}; vector calls are refused E_MODEL_ABSENT until fixed: run ${fixes.join(' then ')}${notNeeded}`, { path: chk.dir, package: pkg, fix: fixes.join(' then ') })];
}

// ADR 0043 decision 3: is the keyword index there? Reads `meta.memory_fts_version` out of a copy of the
// store (invariant 6: never the live file, no sidecar), with a plain handle so nothing migrates the copy.
// '1' is present, '0' is an owner that found no FTS5 in this SQLite, no marker is an index nobody built yet.
// Imports no embedder: the copy reader and node:sqlite only.
const ABSENT = 'absent (no owner has opened this store since the index landed)';

async function memoryIndexCheck(dataDir) {
  const dbPath = `${dataDir}/memory.db`;
  if (!statOf(dbPath)) return row('memory-index', MISSING, `${ABSENT}; there is no memory.db at ${dbPath} yet`, { path: dbPath, state: 'absent' });
  try {
    const { withCopy, closeAtExit } = require('../core/copy-read.cjs');
    const { DatabaseSync } = require('node:sqlite');
    const marker = await withCopy(dataDir, async (copy) => {
      const db = new DatabaseSync(copy, { readOnly: true }); // reads one meta row: nothing to heal, nothing to fold in
      closeAtExit(copy, () => db.close());
      try {
        if (!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()) return null;
        const r = db.prepare("SELECT value FROM meta WHERE key = 'memory_fts_version'").get();
        return r ? String(r.value) : null;
      } finally { db.close(); }
    });
    if (marker === '1') return row('memory-index', OK, 'present (meta.memory_fts_version is 1, read from a copy of the store; the index itself was not opened)', { path: dbPath, state: 'present' });
    if (marker === '0') return row('memory-index', ERROR, 'unsupported (FTS5 not compiled): meta.memory_fts_version is 0, so keyword and hybrid search report E_NO_INDEX on this machine', { path: dbPath, state: 'unsupported' });
    return row('memory-index', MISSING, `${ABSENT}${marker === null ? '' : `; meta.memory_fts_version is ${JSON.stringify(marker)}, which this build does not know`}; the first run that opens this store builds it`, { path: dbPath, state: 'absent' });
  } catch (e) {
    return row('memory-index', ERROR, `the store could not be copied and read: ${e.message}`, { path: dbPath });
  }
}

function applyFix(checks, makeDir) {
  const fixed = [];
  for (const c of checks) {
    if (!c.fixable || c.verdict === OK) continue;
    if (c.check === 'data-dir') {
      makeDir(c.path);
      c.verdict = OK;
      c.evidence = `${c.path} did not exist and --fix created it`;
      c.fixed = true;
      fixed.push(c.check);
    }
  }
  return fixed;
}

// A warning in the table's own terms: `missing` (nothing is broken, a thing is not set), with the fix line.
function memoryProjectCheck(found) {
  const n = require('../core/memory-notice.cjs').noticeForConfig(found);
  return n
    ? row('memory-project', MISSING, `${n.title} (checked in the config file only; a run whose spec sets memory.project has notes on). ${n.why} ${n.fix}`, { fix: n.config_line, notice: n })
    : row('memory-project', OK, 'notes are off, or memory.project is set in the config file');
}

// The machine-wide spawn register (src/core/spawn-register.cjs): a file there that cannot be read (an unclean shutdown can leave one
// of all NUL bytes) is unproven. While its process is alive the operator check refuses the chains it could cover; once it is gone the
// next operator write reads a bounded lifetime from it (one written since the boot) and moves it to corrupt/. Read only: the boot rule
// and a pid check (the owner's check also compares creation times, which needs a process snapshot), no move.
function spawnRegisterCheck() {
  const p = require('../core/spawn-register.cjs').problems();
  const extra = { path: p.dir, unproven: p.unproven, moved: p.moved };
  if (p.error) return row('spawn-register', ERROR, p.error, extra);
  const parts = [];
  const live = p.unproven.filter((u) => u.alive);
  const gone = p.unproven.filter((u) => !u.alive);
  if (live.length) parts.push(`${live.length} unreadable file(s) name a pid a process holds now; while it is the file's process (the owner compares creation times, and a younger process is a reuse of the pid), a keyless operator write from a chain it could cover is refused: ${live.map((u) => `${u.file} (${u.why})`).join('; ')}`);
  if (gone.length) parts.push(`${gone.length} unreadable file(s) name a pid no process holds; the next operator write reads a bounded lifetime from each one written since the boot, refuses the processes it left behind, and moves it to ${p.corrupt}: ${gone.map((u) => `${u.file} (${u.why})`).join('; ')}`);
  if (p.moved.length) parts.push(`${p.moved.length} unreadable file(s) were moved to ${p.corrupt} and are no longer read: ${p.moved.join(', ')}; read them, then delete them`);
  return parts.length ? row('spawn-register', ERROR, parts.join('. '), extra) : row('spawn-register', OK, `no unreadable file in ${p.dir}, and nothing in ${p.corrupt}`, extra);
}

// Before a first run the rows that name a file belay has not made yet are expected to be absent. `expected` marks them (the verdict
// stays `missing`, so the JSON shape is as before plus this field) and the text says "not yet" for them; a row that needs action keeps its word.
function markExpected(checks, found, dataDir) {
  const noConfig = !found.found;
  const noStore = !statOf(`${dataDir}/memory.db`);
  for (const c of checks) {
    if (c.verdict !== MISSING) continue;
    if (noConfig && (c.check === 'config-present' || c.check === 'config-parses' || c.check === 'data-dir')) c.expected = true;
    if (noStore && (c.check === 'store-db' || c.check === 'memory-index')) c.expected = true;
  }
  if (noConfig) return { state: 'not_set_up', blocking: [] };
  // A row that stops a run from starting and needs action is named before anything says the project is ready.
  // The embedder blocks a run only where the project's effective on_embedder_failure is `required`; keyword and off start without it.
  const needsModel = require('./embedder-required.cjs').effectiveMode(found) === 'required';
  const blocking = checks.filter((c) => c.verdict !== OK && !c.expected && BLOCKS_RUN.has(c.check) && (c.check !== 'embedder' || needsModel)).map((c) => c.check);
  if (blocking.length) return { state: 'needs_action', blocking };
  return { state: noStore ? 'ready' : 'in_use', blocking: [] };
}

const BLOCKS_RUN = new Set(['config-parses', 'config-data-dir', 'claude-binary', 'mcp-adapter', 'embedder', 'prices', 'run-config', 'repository']);

const STATE_LINE = {
  not_set_up: () => 'not set up here yet: run `belay init`',
  needs_action: (b) => `not ready to run: ${b.join(', ')} ${b.length === 1 ? 'needs' : 'need'} action (see below)`,
  ready: () => 'ready to run: there is no store here yet; the first run creates it',
  in_use: () => null,
};

// The lines above the table: the state, then what can make a run fail and does not stop it from starting.
const CHECK_FIRST = ['node-version', 'git-identity'];
function topLines(checks, state, blocking) {
  const first = CHECK_FIRST.filter((n) => checks.some((c) => c.check === n && c.verdict !== OK));
  return [STATE_LINE[state](blocking), first.length ? `check first: ${first.join(', ')} (see below)` : null].filter(Boolean);
}

// The `prices` block of belay.config.json, checked as `belay run` checks it: a bad block refuses the run.
function pricesChecks(found) {
  if (!found.found || found.parse_error || !found.config || found.config.prices === undefined) return [];
  const r = require('./prices-config.cjs').apply(found);
  return [r.error ? row('prices', ERROR, `${r.error}; belay run refuses to start until it is fixed (belay settings shows the table in force)`, { path: found.path, fix: 'edit the prices block of belay.config.json' }) : row('prices', OK, `${r.models.length} model${r.models.length === 1 ? '' : 's'} priced in belay.config.json, merged over the built-in table`, { path: found.path })];
}

// Why a run in `mode` refuses a spec that parsed, as cmd-run.cjs decides it, or null. With no prompt_file, belay's own template stands in.
function modeRefusal(mode, parsed) {
  if (parsed.shippedOnly && mode !== 'interactive') return 'a headless run has no brief: the spec names neither "brief_file" nor "prompt_file"';
  const promptText = parsed.promptText === null ? require('./run-brief.cjs').shippedTemplate(mode).text : parsed.promptText;
  return require('./run-interactive.cjs').refusal(mode, { ...parsed, promptText });
}

// The config, and belay-spec.json when there is one, checked as `belay run` checks them. A spec can be run in its own mode or with
// --interactive: refused in both is an error, refused only in its own mode is said. { rows, parsed }: `parsed` is null when there is
// nothing to parse, or the parse was refused.
function runConfigCheck(found, cwd) {
  if (!found.found || found.parse_error) return { rows: [], parsed: null };
  const chosen = require('./run-default-spec.cjs').resolveSpec([], true, cwd, found);
  const parsed = require('./run-spec.cjs').parseSpec(chosen.specPath, cwd, { found, defaultSpec: chosen.defaultSpec, interactive: true });
  const read = chosen.specPath ? `${found.path} and ${chosen.specPath}` : found.path;
  const own = parsed.error || modeRefusal(parsed.mode, parsed);
  const refused = parsed.error || (own && modeRefusal('interactive', parsed) ? own : null);
  if (refused) return { rows: [row('run-config', ERROR, `${refused}; belay run refuses to start until it is fixed`, { path: chosen.specPath || found.path })], parsed: parsed.error ? null : parsed };
  return { rows: [row('run-config', OK, own ? `belay run --interactive accepts the settings in ${read}; without --interactive the spec is refused: ${own}` : `belay run accepts the settings in ${read}`, { path: found.path })], parsed };
}

// belay cuts each worker's tree from a commit: with no repository, or one with no commit, the plan's first build fails. A project whose plan
// is off can run without git. `parsed` is the run's own parse (its worktree is the folder a run uses), or null. Read from .git's files; no git process.
function repositoryCheck(found, cwd, parsed, dataDir) {
  const R = require('./repo-state.cjs');
  const FC = require('./first-commit.cjs');
  const dir = parsed ? parsed.worktree : found.found ? found.dir : C.writeDirOf(cwd);
  const r = R.repoState(dir);
  const planOff = !!parsed && !parsed.levers.policy_default;
  if (!planOff && !statOf(require('../core/git-safe.cjs').gitPath())) return row('repository', ERROR, 'git was not found on PATH, and belay builds each task in its own git worktree: install Git for Windows, then open a new terminal', { path: dir, state: 'git_not_found' });
  if (r.state === 'no_commit' || (r.state === 'no_git' && !planOff)) {
    const a = FC.firstCommit({ dir, dataDir, cwd });
    const steps = r.state === 'no_git' ? ['git init', ...a.steps] : a.steps;
    const says = r.state === 'no_git' ? FC.noGitMessage(a, dir) : `${FC.noCommitMessage(a)} (in ${dir})`;
    return row('repository', ERROR, says, { path: dir, fix: `${a.by_hand ? `${a.by_hand}; then ` : ''}${FC.listed(steps)}`, fix_commands: steps, ...(a.by_hand ? { fix_first: a.by_hand } : {}), state: r.state }); // one command at a time: Windows PowerShell 5.1 has no &&, and with ; a failed ignore step would not stop the git add
  }
  const what = { no_git: 'not a git repository: this project has the plan off, so a run works, with no worker trees', detached: `HEAD is detached at ${(r.sha || '').slice(0, 12)}: trees are cut from that commit`, branch: `on ${r.ref}, which has a commit`, unknown: 'the repository layout is not one doctor reads; belay will find out when it cuts a tree' }[r.state];
  return row('repository', OK, what, { path: dir, state: r.state });
}

// The commits and merges of a run need a name and an email. `missing` and never blocking: without running git, doctor cannot prove that a commit fails.
function identityCheck(found, cwd, parsed) {
  const I = require('./git-identity.cjs');
  const { state } = I.gitIdentity(parsed ? parsed.worktree : found.found ? found.dir : C.writeDirOf(cwd));
  if (state === 'not_set') return row('git-identity', MISSING, `no name and email for git in its configuration files, so the commits and merges of a run can fail. Run ${I.FIX.map((c) => `\`${c}\``).join(', then ')}`, { fix: I.FIX.join(' && '), state });
  return row('git-identity', OK, state === 'set' ? 'git has a name and an email for commits' : 'not established: git was not found on PATH, or its configuration includes other files, which doctor does not follow (`git var GIT_COMMITTER_IDENT` shows what git uses)', { state });
}

async function run(ctx) {
  if (ctx.argv.length) {
    const message = `unknown argument ${ctx.argv[0]}`;
    return {
      code: 2,
      text: `belay doctor: ${message}\n\nusage: belay doctor [--fix] [--data <dir>] [--json]\n`,
      json: { error: message },
    };
  }

  const found = C.discover(ctx.cwd);
  // A data_dir the config may not name is a failed check, and the store is looked at where --data or the default puts it.
  const refused = C.effective(found, 'data_dir', { dataDirOverride: C.overrideOf(ctx) }).refused;
  const dataDir = refused ? C.dataDirOf(found, { ...ctx, dataDir: `${found.dir}/${C.KEYS.data_dir.default}`, dataDirGiven: true }) : C.dataDirOf(found, ctx);
  const { rows: runConfig, parsed } = runConfigCheck(found, ctx.cwd);
  const checks = [nodeCheck(), ...configChecks(found), ...pricesChecks(found), ...runConfig, repositoryCheck(found, ctx.cwd, parsed, dataDir), identityCheck(found, ctx.cwd, parsed),...(refused ? [row('config-data-dir', ERROR, refused, { path: found.path })] : []), ...storeChecks(dataDir), ...substrateChecks(found), ...embedderChecks(found), await memoryIndexCheck(dataDir), memoryProjectCheck(found), spawnRegisterCheck()];

  const { state, blocking } = markExpected(checks, found, dataDir);
  const fixed = ctx.fix ? applyFix(checks, (dir) => require('./first-commit.cjs').makeDataDir(dir, found, ctx)) : [];

  const counts = { ok: 0, missing: 0, error: 0 };
  for (const c of checks) counts[c.verdict] = (counts[c.verdict] || 0) + 1;

  const payload = {
    // An inspection that ran is a success even when everything it found is broken: a dead system is
    // a valid answer (ADR 0010 §2), and an unconfigured directory is a finding rather than a usage
    // error. `code` stays 0 and the verdict lives in the rows.
    checks,
    counts,
    data_dir: dataDir,
    config_path: found.path,
    mode: ctx.fix ? 'fix' : 'read-only',
    fixed,
    state,
    ...(blocking.length ? { blocking } : {}),
  };
  if (ctx.json) return { code: 0, text: '', json: payload };

  const width = Math.max(...checks.map((c) => c.check.length));
  const notYet = checks.filter((c) => c.expected && c.verdict === MISSING).length;
  const top = topLines(checks, state, blocking);
  const lines = [
    ...(top.length ? [...top, ''] : []),
    found.found ? `config: ${found.path}` : 'config: none found',
    `store:  ${dataDir}`,
    `mode:   ${payload.mode}`,
    '',
    ...checks.map((c) => `  ${(c.expected && c.verdict === MISSING ? 'not yet' : c.verdict).padEnd(7)} ${c.check.padEnd(width)}  ${c.evidence}`),
    '',
    `${counts.ok} ok, ${(counts.missing || 0) - notYet} missing, ${counts.error || 0} error${notYet ? `, ${notYet} not yet` : ''}`
      + (fixed.length ? `; --fix repaired ${fixed.join(', ')}` : ''),
    '',
  ];
  return { code: 0, text: lines.join('\n'), json: payload };
}

module.exports = { run, markExpected, runConfigCheck, nodeCheck, topLines };
