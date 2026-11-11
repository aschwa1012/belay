'use strict';
// pause-means.cjs — what `belay pause <worker>` leaves in force, said in the command's own output (text and JSON), true in every state the
// command can end paused in: a fresh pause, an operator's pause already in force, the orchestrator's pause taken over, a park a run pause
// holds. (A refusal, such as Codex, paused nothing and says nothing of this.) The rule itself is run/pause-owner.cjs and
// core/operator-pause-holds.cjs.

const OPERATOR_CMD = /^operator:\d+$/;

function means(workerId, receipt) {
  if (!receipt || receipt.paused !== true) return null;
  const by = String(receipt.paused_by);
  if (OPERATOR_CMD.test(by)) {
    return {
      held_by: 'operator', paused_by: by,
      orchestrator_cannot: ['resume', 'stop', 'restart', 'replace this worker', 'give its task to another worker'],
      lifted_by: `belay resume ${workerId}`,
      note: `This is the operator's pause. Until you run belay resume ${workerId}, the orchestrator cannot resume, stop, restart or replace worker ${workerId}, or give its task to another worker. You can resume it yourself (belay resume ${workerId}) or stop it; a restart of a paused worker is refused for you too, so resume it first.`,
    };
  }
  if (by.startsWith('orchestrator:')) {
    return { held_by: 'orchestrator', paused_by: by, lifted_by: `belay resume ${workerId}`, make_yours_by: `belay pause ${workerId}`, note: `Paused by the orchestrator, not by you: it can resume this worker itself. Run belay pause ${workerId} again to make the pause yours.` };
  }
  return { held_by: 'run pause', paused_by: by, lifted_by: 'belay resume <run id>', note: `Parked by a run pause (${by}); the operator lifts it with belay resume <run id>. The orchestrator cannot resume or stop it.` };
}

module.exports = { means };
