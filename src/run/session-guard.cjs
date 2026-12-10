'use strict';
// session-guard.cjs — the matcher behind the session check. A worker whose shell starts `claude -p` or `codex exec` runs a
// session belay did not spawn: it has no row, no budget and no liveness, and stopping the worker by its pid leaves it running.
// `refusal(command)` returns the one-line refusal for a shell command whose COMMAND WORD is the Claude Code or Codex CLI and that
// starts a model session (`claude -p`, `claude --print`, `claude` with a prompt argument, `claude ultrareview`, `codex exec`,
// `codex review`, `codex cloud exec`), or null. Only the command position
// of each segment is judged: text inside quotes, heredocs and here-strings, and the arguments of any other command (a commit
// message, `git log --grep claude`, `Select-String 'claude -p'`, `echo claude -p`), are never looked at. The command word may carry a
// path or a `.exe`, `.cmd`, `.ps1` or `.bat` suffix, be quoted, follow `&`, `start`, `Start-Process`, `env`, `nohup`, `timeout N`,
// `npx`/`bunx`/`pnpm dlx` with the package name, an assignment prefix, a pipe, `;` or `&&`, or be the command of `cmd /c`,
// `powershell -Command`, `bash -c` or `Invoke-Expression` (unwrapped up to three levels). `--version`, `--help`, and the subcommands
// that start no session (`claude mcp`, `claude doctor`, `codex login`, ...) pass.
// Stated limits: a safety net, not a parser. A script written to disk and run later, a command built at run time, an alias and a
// command substitution inside double quotes (`"$(claude -p x)"`) escape it; a folder named `claude` used as a command is refused.
// Plain node: guard.cjs runs it in the one hook process spawned for every shell call of a worker.
const PG = require('./push-guard.cjs');

const MESSAGE = 'Do not start another Claude Code or Codex session from a shell (claude -p, codex exec): it has no row, no budget and nothing stops it with you. Report that you need another worker.';

// Subcommands that start no model session, read from `claude --help` and `codex --help` and the help of the doubtful ones. Not on the
// lists, so refused: claude `ultrareview` (a billed cloud review) and `respawn` (restarts background sessions), codex `exec` (alias `e`),
// `review` and `cloud exec`. `codex resume` and `fork` open a terminal UI and stay allowed, as do the viewers `claude attach` and `agents`.
const CLAUDE_SUBCOMMANDS = new Set(['agents', 'attach', 'auth', 'auto-mode', 'doctor', 'gateway', 'import', 'install', 'logs', 'mcp', 'plugin', 'plugins', 'purge', 'rm', 'setup-token', 'stop', 'kill', 'update', 'upgrade', 'config', 'project', 'migrate-installer']);
const CODEX_SUBCOMMANDS = new Set(['agents', 'review', 'login', 'logout', 'mcp', 'plugin', 'app-server', 'remote-control', 'app', 'completion', 'update', 'doctor', 'sandbox', 'debug', 'apply', 'a', 'resume', 'queue', 'archive', 'delete', 'migrate-rollouts', 'migrate-nfs-db', 'unarchive', 'fork', 'cloud', 'exec-server', 'features', 'help']);
const INFO_FLAGS = new Set(['-v', '-h', '--version', '--help']);
const PACKAGE = /^(?:@anthropic-ai\/claude-code|@openai\/codex|claude|codex)(?:@[^\s/]+)?$/;
const PREFIXES = new Set(['env', 'nohup', 'time', 'exec', 'call', 'command', 'sudo', 'start', 'start-process', 'xargs', '.']);

// Drop heredoc bodies and PowerShell here-string bodies: they are text, never a command.
function stripBodies(s) {
  return s
    .replace(/<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, (_, _q, id, rest) => `<<${id}${rest}`)
    .replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, '@');
}

// Split a command into segments of unquoted words. Quotes are removed from the words and their content is never split; a segment ends
// at ; | & ( ) { } ` or a newline outside quotes, so `$(...)`, backticks and script blocks start their own segment.
function segments(text) {
  const segs = [];
  let toks = [];
  let cur = '';
  let has = false;
  let q = null;
  const word = () => { if (has) toks.push(cur); cur = ''; has = false; };
  const seg = () => { word(); if (toks.length) segs.push(toks); toks = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === q) q = null;
      else if (q === '"' && c === '\\' && text[i + 1] === '"') { cur += '"'; i++; } else cur += c;
    } else if (c === '"' || c === "'") { q = c; has = true; } else if (/\s/.test(c) && c !== '\n') word();
    else if (';|&(){}`\n'.includes(c)) seg();
    else { cur += c; has = true; }
  }
  seg();
  return segs;
}

const baseName = (t) => t.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|ps1|bat)$/, '');

function sessionStart(cli, args) {
  const a = args.flatMap((t) => (/^-\w+,/.test(t) ? t.split(',') : [t])); // Start-Process -ArgumentList "-p","x"
  if (cli === 'claude') {
    if (a.some((t) => INFO_FLAGS.has(t))) return false;
    if (a.some((t) => t === '--print' || t.startsWith('--print=') || /^-[a-z]*p[a-z]*$/.test(t))) return true;
    const first = a.find((t) => !t.startsWith('-'));
    return first !== undefined && !CLAUDE_SUBCOMMANDS.has(first); // a bare `claude` opens no headless session; a prompt word does
  }
  for (let i = 0; i < a.length; i++) { // codex: skip global options, and the value word an option takes
    const t = a[i];
    if (!t.startsWith('-')) return t === 'exec' || t === 'e' || t === 'review' || (t === 'cloud' && a[i + 1] === 'exec');
    const v = a[i + 1];
    if (!t.includes('=') && v !== undefined && !v.startsWith('-') && v !== 'exec' && v !== 'e' && !CODEX_SUBCOMMANDS.has(v)) i++;
  }
  return false;
}

// Is this segment's command a session start? `depth` bounds the unwrapping of `cmd /c`, `bash -c` and the like.
function judge(toks, depth) {
  let i = 0;
  for (;;) {
    const t = toks[i];
    if (t === undefined) return false;
    const asg = /^(\$?)[\w:]+=(.*)$/s.exec(t);
    if (asg) { // NAME=value prefix; `$r=claude -p x` runs the word after the `=`
      if (asg[1] && asg[2]) toks[i] = asg[2]; else i++; // a loop, not a recursion: a long assignment chain must not overflow the stack
      continue;
    }
    if (toks[i + 1] === '=') { // `$r = claude -p x`; a bare `claude = 1` is a hashtable key, not a command
      if (!t.startsWith('$')) return false;
      i += 2; continue;
    }
    const name = baseName(t);
    if (PREFIXES.has(name)) { i++; while (toks[i] !== undefined && /^[-/]\w/.test(toks[i]) && !/^\/\w+\//.test(toks[i])) i++; continue; }
    if (name === 'timeout') { i++; while (toks[i] !== undefined && toks[i].startsWith('-')) i++; i++; continue; }
    const rest = toks.slice(i + 1); // after the prefix loops, so a long chain of prefixes stays linear
    if (name === 'claude' || name === 'codex') return sessionStart(name, rest);
    let pkg = name;
    if (['pnpm', 'yarn', 'npm', 'bun'].includes(name) && ['dlx', 'exec'].includes(toks[i + 1])) { i++; pkg = 'npx'; }
    if (['npx', 'bunx', 'pnpx'].includes(pkg)) {
      i++;
      while (toks[i] !== undefined && toks[i].startsWith('-')) i++;
      const pk = toks[i] === undefined ? '' : toks[i].toLowerCase();
      return PACKAGE.test(pk) ? sessionStart(pk.includes('codex') ? 'codex' : 'claude', toks.slice(i + 1)) : false;
    }
    if (depth >= 3) return false;
    let inner = null;
    if (name === 'cmd') { const k = rest.findIndex((x) => /^\/[ck]$/i.test(x)); if (k >= 0) inner = rest.slice(k + 1).join(' '); }
    else if (name === 'powershell' || name === 'pwsh') { const k = rest.findIndex((x) => /^-c(?:ommand)?$/i.test(x)); if (k >= 0) inner = rest.slice(k + 1).join(' '); }
    else if (['bash', 'sh', 'zsh', 'dash'].includes(name)) { const k = rest.findIndex((x) => /^-[a-z]*c$/.test(x)); if (k >= 0) inner = rest[k + 1]; }
    else if (name === 'iex' || name === 'invoke-expression') inner = rest.join(' ');
    return inner ? judgeText(inner, depth + 1) : false;
  }
}

function judgeText(text, depth) {
  return segments(stripBodies(text)).some((toks) => judge(toks, depth));
}

function refusal(rawCommand) {
  if (typeof rawCommand !== 'string' || !rawCommand) return null;
  return PG.forms(rawCommand).some((c) => judgeText(c, 0)) ? MESSAGE : null;
}

module.exports = { refusal, MESSAGE };
