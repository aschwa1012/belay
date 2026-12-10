'use strict';
require('../helpers/tmp.cjs'); // a plain `node --test` of this file keeps its temp dirs out of the real temp dir
// session-guard.test.cjs: the session check: a worker's shell may not start its own Claude Code or Codex session.

const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const SS = require('../../src/run/session-guard.cjs');
const G = require('../../src/run/guard.cjs');

const NL = '\n';
// Table (b): the command word is the CLI and it starts a session.
const REFUSED = [
  'claude -p "fix it"', 'claude --print "x"', 'claude --model sonnet -p hi', 'claude.exe -p x', 'claude "do the thing"', 'CLAUDE -p x',
  'claude.cmd -p x', 'claude.ps1 -p x', '& "D:/home/AppData/Roaming/npm/claude.cmd" -p hi', 'D:/home/AppData/Roaming/npm/claude -p hi',
  '~/.local/bin/claude -p hi', './node_modules/.bin/claude -p hi', 'Start-Process claude -ArgumentList "-p","x"', 'cmd /c start claude -p x',
  'start claude -p x', 'npx @anthropic-ai/claude-code -p y', 'bunx @anthropic-ai/claude-code -p y', 'pnpm dlx @anthropic-ai/claude-code -p y',
  'npx claude -p y', 'npx -y @anthropic-ai/claude-code -p y', 'npx @anthropic-ai/claude-code@latest -p y', 'yarn dlx @anthropic-ai/claude-code -p y',
  'FOO=1 claude -p y', 'env FOO=1 claude -p y', '$env:X=1; claude -p y', 'cat p.md | claude -p', 'Get-Content p.md | claude -p',
  'x && claude -p y', 'x; claude -p y', '(claude -p y)', 'out=$(claude -p y)', 'x=`claude -p hi`', '$r=claude -p hi', '$r = claude -p hi',
  'bash -c "claude -p y"', "sh -c 'claude -p y'", 'pwsh -c "claude -p y"', 'powershell -NoProfile -Command "claude -p y"', 'powershell -Command "& {claude -p y}"',
  'cmd /c "claude -p y"', 'claude -c -p x', 'claude --resume abc -p x', 'claude -pq x', 'timeout 60 claude -p hi', 'nohup claude -p hi &',
  'codex exec x', 'codex e x', 'codex.cmd exec x', 'codex -c a=b exec x', 'codex -m gpt-6 exec fix', 'codex --full-auto exec x', 'npx @openai/codex exec x',
  'npx @openai/codex@latest exec x', `${'$r='.repeat(50000)}claude -p x`, 'claude ultrareview 12', 'claude respawn --all', 'codex review "check it"', 'codex cloud exec x', 'codex -m gpt-6 review', 'codex exec --json - < p.md', 'Get-Content p | codex exec -', 'cmd /c "codex exec x"', 'echo hi && claude -p y',
];
// Table (a): ordinary commands that only name the CLI. None may be refused.
const ALLOWED = [
  'node --test --require ./tests/helpers/tmp.cjs tests/run/fakes/fake-claude.cjs', 'node tests/run/fakes/fake-claude.cjs -p x',
  'git commit -m "run: pass --print to claude"', 'git commit -m "run: report the Claude Code version on every launch"',
  'git commit -m "run: let codex exec read the prompt from stdin"', 'git commit -m "run: pass --json to codex exec"',
  'git commit -m "run: start claude -p with --effort"', 'git commit -m "docs: say what Claude does on a resume"',
  `git commit -m "$(cat <<'EOF'${NL}run: keep the session id${NL}${NL}Claude Code reports the mode it got.${NL}EOF${NL})"`,
  'git log --grep claude -p', 'git diff -- src/run/claude-launch.cjs', 'npm run test -- claude', 'echo "claude -p" > notes.txt', 'echo claude -p',
  'Write-Output "claude -p"', 'Write-Host "Claude Code version:"', 'rg -n "claude -p" src', 'rg -n "Claude Code" docs', "grep -r 'codex exec' .",
  "grep -rn 'claude -p' src | head -20", "Select-String -Pattern 'claude -p' -Path src", "Select-String -Path src/*.cjs -Pattern 'claude -p'",
  'Get-Content claude.md', 'where claude', 'claude --version; node x.js', "$env:CLAUDE_CONFIG_DIR='x'; node y.cjs",
  'BELAY_CLAUDE_EXE=tests/run/fakes/claude.cmd node --test tests/run/launch.test.cjs', 'cd claude-code && ls', 'code claude.md', 'type claude.md',
  "python -c \"print('claude -p')\"", "node -e \"console.log('claude -p')\"", 'ls D:\\home\\claude\\bin', 'ls ~/.claude/projects',
  'cat D:/home/.claude/settings.json', `cat > notes.md <<'EOF'${NL}Run claude -p to start a session.${NL}EOF`,
  `@'${NL}run claude -p here${NL}'@ | Set-Content notes.md`, 'claude mcp add x -- node y', 'claude update', 'claude config list', 'claude --help', 'claude -h',
  'claude doctor', 'codex --version', 'codex --help', 'codex login status', 'cp -r claude backup', 'git add tests/run/claude tests/run/x.cjs',
  'node --test --test-name-pattern="codex exec" tests/run/codex.test.cjs', 'node --test --test-name-pattern="claude version" tests/run/launch.test.cjs',
  'npm test 2>&1 | Select-String claude', 'Get-ChildItem -Recurse | Where-Object { $_.Name -match "claude" }',
  'git log --oneline -5 -- src/run/codex-launch.cjs', 'git show HEAD --stat', 'git grep -n "claude -p"', 'git log --all --oneline | grep "codex exec"',
  'findstr /s "claude -p" *.cjs', 'Get-Command claude', 'which codex', 'git commit -am "test: cover the claude fake"', 'git commit -m "mcp: say why claude stopped"',
  'Write-Output "codex exec failed"', 'printf "claude -p\\n"', 'node scripts/x.cjs --name claude --other', 'git stash list; git log --grep "Claude Code"',
  'Test-Path tests/run/fakes/claude', '@{ claude = 1 } | ConvertTo-Json', 'codex cloud list', 'codex resume --last', 'git log --grep codex exec', 'git log -S "claude -p"',
];

test('the matcher refuses a command that starts a Claude Code or Codex session and allows the rest', () => {
  for (const c of REFUSED) assert.strictEqual(SS.refusal(c), SS.MESSAGE, JSON.stringify(c));
  for (const c of ALLOWED) assert.strictEqual(SS.refusal(c), null, JSON.stringify(c));
});

const tool = (tool_name, command) => ({ tool_name, tool_input: { command } });
const HOOK = path.join(__dirname, '..', '..', 'src', 'run', 'guard-hook.cjs');
const run = (args, p) => spawnSync(process.execPath, [HOOK, ...args], { input: JSON.stringify(p), encoding: 'utf8', timeout: 10000 });

test('the check applies to a worker in both shells, fits the deny bound, and allowSessions lifts it', () => {
  for (const t of ['Bash', 'PowerShell']) {
    assert.strictEqual(G.decide(tool(t, 'claude -p x'), null, { push: true }), SS.MESSAGE);
    assert.strictEqual(G.decide(tool(t, 'codex exec x'), null, { push: true, allowSessions: true }), null);
  }
  assert.strictEqual(G.decide(tool('Bash', 'claude -p x'), null), null, 'not for the orchestrator');
  assert.match(G.decide(tool('Bash', 'git push && claude -p x'), null, { push: true }), /push/);
  assert.ok(Buffer.byteLength(G.denyOutput(SS.MESSAGE), 'utf8') < 400);
  assert.match(G.hooksBlock({ push: true, allowSessions: true }).PreToolUse[0].hooks[0].command, / --push --allow-sessions$/);
  const out = JSON.parse(run(['--push'], tool('Bash', 'codex exec x')).stdout).hookSpecificOutput;
  assert.strictEqual(out.permissionDecisionReason, SS.MESSAGE);
  assert.strictEqual(run(['--push', '--allow-sessions'], tool('Bash', 'codex exec x')).stdout, '');
});
