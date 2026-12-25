'use strict';
// hooks-off.cjs — `disableAllHooks` in a settings file that a pass-mode agent loads switches every hook off, belay's own with them, and belay leaves it so.
// Two of belay's things are hooks: the guard on an agent's tool calls (guard.cjs), and the mod that gives an interactive orchestrator its panel and its
// wakes (src/mod; Claude Code does not load a mod then, measured on 2.1.357). This file finds the setting and says it:
// one line to the user, and a prompt section to such an orchestrator. It checks nothing.
// Files are ranked as Claude Code documents it: managed, project local, project, user. `find` reads files only; `startLine` also asks git what a task's tree
// will hold, since workers read their tree's settings and not the project folder's.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WS = require('./worker-surface.cjs'); // pure

const MANAGED = 'C:/Program Files/ClaudeCode'; // where Claude Code reads an organization's files on Windows; its registry policy is not read here
const LOCAL = '.claude/settings.local.json', SHARED = '.claude/settings.json';

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
// true, false, or null: the text does not say, or cannot be read.
function says(text) {
  try { const v = JSON.parse(text.replace(/^\uFEFF/, '')).disableAllHooks; return typeof v === 'boolean' ? v : null; } catch { return null; }
}

// The managed files, the one that wins first: the parts of managed-settings.d in reverse order, then the main file.
function managedFiles(dir) {
  let parts = [];
  try { parts = fs.readdirSync(`${dir}/managed-settings.d`).filter((f) => /^[^.].*\.json$/i.test(f)).sort().reverse().map((f) => `${dir}/managed-settings.d/${f}`); } catch { /* none */ }
  return [...parts, `${dir}/managed-settings.json`];
}

// The file that switches all hooks off for a session started in `dir`, as { file, source }, or null. The highest file that says anything decides, so a
// `false` above a `true` keeps them on. `userOnly`: a session on `--setting-sources user` (a reviewer), which reads no project file. `project`: the text of
// the two project files where they are not to be read from `dir`.
function find({ dir, userOnly = false, userFile = null, managedDir = MANAGED, project = null }) {
  const user = userFile || `${WS.configDir({ home: os.homedir(), env: process.env })}/settings.json`;
  const ranked = [...managedFiles(managedDir).map((file) => ({ file, source: 'managed settings' })),
    ...(userOnly || !dir ? [] : [{ file: `${dir}/${LOCAL}`, source: 'project local settings', own: LOCAL }, { file: `${dir}/${SHARED}`, source: 'project settings', own: SHARED }]),
    { file: user, source: 'user settings' }];
  for (const r of ranked) { const v = says(project && r.own ? project[r.own] : read(r.file)); if (v !== null) return v ? { file: r.file.replace(/\\/g, '/'), source: r.source } : null; }
  return null;
}

// The line `belay run` prints at its start, or null when no pass-mode agent of the run is reached. `defaults`: the run's agent defaults; `dir`: the project folder.
// The orchestrator is judged by that folder on disk, the workers by what a tree cut now holds.
async function startLine({ defaults, dir, interactive, ...from }) {
  const pass = (t) => WS.forType(defaults, t) === 'pass';
  const loads = ['coder', 'tester', 'researcher', null].some(pass), reviewer = pass('reviewer');
  const disk = find({ dir, ...from });
  const orch = pass('orchestrator') ? disk : null;
  const work = loads ? find({ dir, ...from, project: await require('../core/claude-files.cjs').inNewTree(dir, [LOCAL, SHARED]) }) : null;
  const user = reviewer ? find({ dir, userOnly: true, ...from }) : null;
  const rel = (o) => { const p = dir ? path.relative(dir, o.file).replace(/\\/g, '/') : o.file; return p.startsWith('..') || path.isAbsolute(p) ? o.file : p; };
  const committed = work && work.source.startsWith('project') && !(disk && disk.file === work.file); // only the commit says it, not the folder on disk
  const files = [...new Set([work && `${rel(work)}${committed ? ' (as committed)' : ''}`, orch && rel(orch), user && rel(user)].filter(Boolean))];
  if (!files.length) return null;
  const workers = work ? `workers${user || !reviewer ? '' : ' (not the reviewers)'}` : user ? 'reviewers' : null;
  const agents = [workers, orch && !interactive ? 'the orchestrator' : null].filter(Boolean).join(' and ');
  const acts = [...(workers ? ['pushing or writing to GitHub with gh', 'using git stash'] : []), 'killing processes by name', ...(workers && !(defaults && defaults.allowSubagents) ? ['starting Claude Code or Codex sessions'] : []), 'writing to \\tmp at the root of the drive'];
  const guard = agents ? ` belay's own guards are off too for ${workers ? 'pass-mode ' : ''}${agents}: belay does not stop them from ${acts.slice(0, -1).join(', ')} or ${acts[acts.length - 1]}.` : '';
  const panel = orch && interactive ? ' This session has no belay panel, and the orchestrator is not told when a worker finishes or fails: it is asked to check every few minutes instead, and you can ask it to check sooner.' : '';
  return `belay run: ${files.join(' and ')} ${files.length > 1 ? 'switch' : 'switches'} all Claude Code hooks off (disableAllHooks).${guard}${panel}`;
}

// The section an interactive pass-mode orchestrator's prompt gains when its session has no hooks, so no wake reaches it; '' for any other launch (a headless
// one is woken on its stdin; a locked one reads only the managed settings, and is not told when those switch hooks off). `dir`: the folder its session starts in.
function promptSection({ defaults, dir, interactive, ...from }) {
  if (!interactive || WS.forType(defaults, 'orchestrator') !== 'pass' || !find({ dir, ...from })) return '';
  return fs.readFileSync(path.join(__dirname, 'prompts', 'hooks-off.md'), 'utf8').trim();
}

module.exports = { find, startLine, promptSection };
