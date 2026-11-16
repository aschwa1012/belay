'use strict';
// escalation-answer.cjs -- ADR 0074 amendment 4 (proposed amendment: the orchestrator's other answers): whether the orchestrator has answered a
// hand-back's escalation by acting on the task row after it. Pure, over the task row. Three answers, each read from the row itself:
//   re-assign or cancel   the row's last writer is the orchestrator, after the hand-back, and the task is assigned or cancelled;
//   amend                 the row's `amended` list (task.create amend: spec or acceptance) holds an entry written by the orchestrator at or after the hand-back
//                         (an amend of a leased task is refused, so every earlier entry was made before the lease that handed back);
//   evaluate to done      the task is done on an evaluation that is not belay's release evaluation (results.trigger is not `release`) made at or after the hand-back.
// Both clocks are the store owner's own Date.now() on rows it wrote; a worker's message is none of these.
function answered(x) {
  const h = x && x.handoff;
  if (!h) return false;
  const at = Number(h.at) || 0;
  if (x.written_by === 'orchestrator' && x.acted_by !== 'policy' && Number(x.written_at) > at && (x.state === 'assigned' || x.state === 'cancelled')) return true;
  if (Array.isArray(x.amended) && x.amended.some((a) => a && a.by === 'orchestrator' && Number(a.at) >= at)) return true;
  const r = x.results;
  return x.state === 'done' && !!r && typeof r === 'object' && r.trigger !== 'release' && r.evaluated_at != null && Number(r.evaluated_at) >= at && x.acted_by !== 'policy';
}
module.exports = { answered };
