'use strict';
// The body of a task's first message: `Task: <spec>`, then the orchestrator's `prompt` as added instructions. belay sends the
// spec itself, at a spawn (manager.cjs) and at a task_assign (mcp/compose.cjs), so the orchestrator never repeats it.
function body(spec, prompt) {
  const s = typeof spec === 'string' && spec.trim() ? `Task: ${spec}` : '';
  const p = typeof prompt === 'string' && prompt.trim() ? prompt : '';
  return s && p ? `${s}\n\n${p}` : s || p;
}
// The one standing line every worker's first message carries (a spawn and a fresh restart, which start a new session; a resume, a park-resume and a task_assign to a running worker do not repeat it).
const PROCESS_LINE = '\n\nOther processes on this machine are not yours: stop a process only by its exact pid. Your TEMP is a folder belay made for you: put scratch files there, never in /tmp or C:\\tmp.';
// A pass-mode researcher can run commands; it is asked, not forced, to change nothing with them and to reach the web only through its web tools.
const RESEARCHER_LINE = '\nYou are a researcher: look, and change nothing in the project. You may run commands to look, search and run tests. Do not edit, create, move or delete project files with a command, do not commit, and do not install packages. Fetch web pages with WebFetch and WebSearch only, never through a command. If a site refuses them, say so in your report; do not try another way. If the answer needs a change, describe it in your report. If a command changed a file in the project, name the file in your report.';
// A researcher's product is its report, and the orchestrator is shown the first 4 KB of a last message (mcp/last-reply.cjs TEXT_MAX); a hand-back's result has the same limit.
const REPORT_LINE = '\nThe orchestrator reads only the first 4 KB of your report: put your conclusions first, and keep the whole report under 4 KB.';
// What a worker is told of its tools and, for a researcher on either surface, of its report.
const toolsLine = (w) => narrowedLine(w) + (w && w.agentType === 'researcher' ? REPORT_LINE : '');
// A worker whose built-in tools were narrowed at spawn (by its agent type or by the spawn's allowed_tools) is told what it has and why,
// so it does not guess ("the Bash tool was disabled"). A worker with all six, or a harness job, gets nothing added.
function narrowedLine(w) {
  if (w && w.surfaceMode === 'pass') { // a pass worker has no ceiling: it is told only what the spawn narrowed and what its type leaves out
    const parts = [];
    if (Array.isArray(w.passTools) && w.passTools.length) parts.push(`Your built-in tools are ${w.passTools.join(', ')}, set by the spawn that started you (your MCP tools are not narrowed; skills need the Skill tool).`);
    if (Array.isArray(w.typeDenied) && w.typeDenied.length) parts.push(`Your agent type (${w.agentType}) does not have ${w.typeDenied.join(', ')}.`);
    return (parts.length ? `\n${parts.join(' ')} You cannot add a tool; if the task needs one you lack, say so in your hand-back.` : '') + (require('./researcher-watch.cjs').looksOnly(w) ? RESEARCHER_LINE : '');
  }
  if (!w) return '';
  let tools = w.tools; try { tools = require('./deny-tools.cjs').effectiveLocked(w) || tools; } catch { /* the launch itself was refused */ } // a narrowed pass worker launched locked: what it launches with
  if (!Array.isArray(tools) || tools.length === 0) return '';
  // toolsBy is known to the manager that made the spawn; a worker adopted from its row has not got it, and then no source is claimed.
  const why = w.toolsBy === 'spawn' ? 'by the spawn that started you' : w.toolsBy === 'type' && w.agentType ? `by your agent type (${w.agentType})` : 'when you were spawned';
  return `
Your built-in tools are ${tools.join(', ')}, set ${why}. You cannot add one; if the task needs a tool you lack, say so in your hand-back.`;
}
module.exports = { body, PROCESS_LINE, toolsLine };
