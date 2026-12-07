'use strict';
// Where Claude Code keeps a session's file (read only; nothing here writes). Split out of interactive-surface.cjs unchanged.

const os = require('node:os');

// Claude Code names a project directory by its cwd with every character outside [A-Za-z0-9] replaced
// by '-': `C:\Home\me\proj\wt` is `C--Home-me-proj-wt`, and `\.claude\` is
// `--claude-` (receipts C0 session path; ~/.claude/projects listing). A path over 200 characters is
// shortened with a hash by Claude Code; that form is not reproduced, so findSessionFile searches every
// project directory for the session id instead.
function encodeCwd(cwd) {
  return String(cwd).replace(/[^A-Za-z0-9]/g, '-');
}

function sessionFilePath({ cwd, sessionId, env = process.env, home = os.homedir() }) {
  const root = (env && env.CLAUDE_CONFIG_DIR) || `${String(home).replace(/\\/g, '/')}/.claude`;
  return `${String(root).replace(/\\/g, '/')}/projects/${encodeCwd(cwd)}/${sessionId}.jsonl`;
}

// The session file of a session id: sessionFilePath()'s own form first, then every directory under
// projectsDir (a hashed long path, an odd cwd form). Reads only; null when there is none.
function findSessionFile({ projectsDir, cwd, sessionId, exists, readdir, search = true }) {
  const ex = exists || ((p) => require('node:fs').existsSync(p));
  const rd = readdir || ((p) => require('node:fs').readdirSync(p));
  const root = projectsDir ? String(projectsDir).replace(/\\/g, '/') : null;
  const direct = root ? `${root}/${encodeCwd(cwd)}/${sessionId}.jsonl` : sessionFilePath({ cwd, sessionId });
  try { if (ex(direct)) return direct; } catch (e) { /* fall through to the search */ }
  if (!search) return null;
  const base = root || direct.slice(0, direct.indexOf('/projects/') + '/projects'.length);
  let dirs = [];
  try { dirs = rd(base); } catch (e) { return null; }
  for (const d of dirs) {
    const p = `${base}/${d}/${sessionId}.jsonl`;
    try { if (ex(p)) return p; } catch (e) { /* next */ }
  }
  return null;
}

module.exports = { encodeCwd, sessionFilePath, findSessionFile };
