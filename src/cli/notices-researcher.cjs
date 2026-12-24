'use strict';
// notices-researcher.cjs: the files that changed while a researcher ran commands, as notices. Read from the run's `researcher_changed` events
// (src/run/researcher-watch.cjs writes them, one per change): nothing is written and nothing wakes.

const P = require('./panel-common.cjs');
const RC = require('../core/researcher-changes.cjs');

const SHOWN = 5;

const changeEvents = (ledger, runId) => (ledger || []).map(RC.parse).filter(Boolean).map(({ id, ...c }) => ({ kind: RC.KIND, run_id: runId, ...c, command: `belay logs ${c.worker_id}`, source: `memory_event ${id}` }));

function summaryOf(e) {
  const names = e.paths.slice(0, SHOWN).map((p) => P.v(p, 160)).join(', ') + (e.count > SHOWN ? `, +${e.count - SHOWN} more` : '');
  const n = RC.files(e.count);
  if (e.own) return `${n} changed in the worktree of researcher ${P.v(e.worker_id, 60)}'s own task: ${names}`;
  const who = e.workers.length > 1 ? `${e.workers.length} researchers ran commands (${e.workers.slice(0, SHOWN).map((w) => P.v(w, 60)).join(', ')}${e.workers.length > SHOWN ? ', ...' : ''})` : `researcher ${P.v(e.worker_id, 60)} ran a command`;
  return `${n} changed in ${P.v(e.folder, 200)} while ${who}: ${names}. belay does not know who changed them. The researcher's commands: ${P.v(e.command, 100)}`;
}

module.exports = { changeEvents, summaryOf };
