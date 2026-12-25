'use strict';
// check-bash.cjs — which `bash` a check command gets on Windows. The first bash.exe on PATH is often Microsoft's launcher for Linux,
// not Git's bash, and it fails without a Linux that has bash (Docker's has none), so correct work fails its check. When the first one
// is that launcher, the folder of Git's own bash goes first on the PATH of checks, so `bash` in an argv and inside an npm script are
// both Git's. Any other PATH, a Git with no bash, and every other platform: the environment is left as it is. `wsl` still reaches Linux.

const fs = require('node:fs');
const path = require('node:path');

const EXEC_PATH_MS = 5000;
const NO_BASH = "belay: `bash` here is Windows' Linux launcher, and belay found no Git bash to use instead. Install Git for Windows, or write the check without bash.";
// What the launcher says when it cannot start a bash. Some of its messages are UTF-16, which reads here as text with NULs between the letters.
const LAUNCHER_FAILED = /execvpe\(|Windows Subsystem for Linux|\bWsl\/|wsl\.exe/i;

const pathKeyOf = (env) => Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';

// The launcher is in the system folder, or beside the Store's aliases when Linux support came from there. The alias is a link that
// stat cannot follow, so lstat finds it.
function firstBashIsLauncher(env) {
  const root = String(env.SystemRoot || env.windir || 'C:/Windows');
  const system = ['System32', 'Sysnative', 'SysWOW64'].map((d) => path.resolve(root, d).toLowerCase());
  for (const entry of String(env[pathKeyOf(env)] || '').split(path.delimiter)) {
    const dir = entry.replace(/"/g, '');
    if (!dir || !path.isAbsolute(dir)) continue;
    try { fs.lstatSync(path.join(dir, 'bash.exe')); } catch { continue; }
    const d = path.resolve(dir).toLowerCase();
    return system.includes(d) || /\\microsoft\\windowsapps$/.test(d);
  }
  return false;
}

// The folder of Git's bash, asked of git itself: git.exe may be a package manager's stand-in, so where it lies says nothing. It is
// `bin`, not `usr/bin`, whose bash does not find the Unix tools. One question per git; a git that did not answer is asked again.
const folders = new Map();
function gitBashFolder() {
  const G = require('./git-safe.cjs'), git = G.gitPath();
  if (!folders.has(git)) {
    folders.set(git, require('./evaluate.cjs').runCommand([git, '--exec-path'], path.dirname(git), EXEC_PATH_MS, { env: G.gitEnv() }).then((r) => {
      if (!r.executable || r.exit_code !== 0 || !r.stdout.trim()) { folders.delete(git); return null; }
      const bin = path.resolve(r.stdout.trim(), '../../../bin'); // <root>/mingw64/libexec/git-core
      return fs.existsSync(path.join(bin, 'bash.exe')) ? bin : null;
    }));
  }
  return folders.get(git);
}

// The environment checks run in -> { env, held, launcher }: process.env itself when nothing differs, without the variables whose names
// look like secrets (`held`, held-env.cjs).
async function checkEnv() {
  const H = require('./held-env.cjs'), held = H.heldNames();
  const env = H.withoutHeld(process.env, held);
  if (process.platform !== 'win32' || !firstBashIsLauncher(process.env)) return { env, held, launcher: false }; // process.env finds a name in any letter case, a copy does not
  const bin = await gitBashFolder();
  if (!bin) return { env, held, launcher: true };
  const key = pathKeyOf(env);
  return { env: { ...env, [key]: `${bin}${path.delimiter}${env[key]}` }, held, launcher: false };
}

// runCommand for a check. A check the launcher failed says so on the last line of its stderr, which is what a wake quotes.
// `links`: the node_modules links belay recorded for its tree; one goes first when the check reinstalls packages (check-unlink.cjs).
async function runCheck(argv, cwd, timeoutMs, { links = [], ...opts }) {
  const { env, held, launcher } = await checkEnv(), U = require('./check-unlink.cjs');
  try { U.unlinkFor(argv, cwd, links); } catch (e) {
    return { executable: false, exit_code: null, ms: 0, timed_out: false, stdout: '', stderr: '', spawn_error: `not run: it reinstalls packages, and belay could not remove the tree's node_modules link, so your own node_modules would be emptied (${e.code || e.message})` };
  }
  const r = await require('./evaluate.cjs').runCommand(argv, cwd, timeoutMs, { ...opts, env: require('./long-paths.cjs').withLongPaths(env) });
  if (r.executable && r.exit_code === 0) return r;
  if (r.spawn_error) r.spawn_error = require('./check-start.cjs').scriptError(argv[0], cwd, r.spawn_error);
  const gone = U.goneNote(links);
  if (gone) return { ...r, stderr: `${r.stderr}${r.stderr ? '\n' : ''}${gone}` };
  const failed = launcher && (r.executable ? LAUNCHER_FAILED.test(`${r.stdout}\n${r.stderr}`.replace(/\0/g, '')) : /^bash(\.exe)?$/i.test(argv[0]));
  return failed ? { ...r, stderr: `${r.stderr}${r.stderr ? '\n' : ''}${NO_BASH}` } : require('./held-env.cjs').explain(r, cwd, held);
}

module.exports = { checkEnv, runCheck };
