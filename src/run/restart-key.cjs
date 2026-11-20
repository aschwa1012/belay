'use strict';
// restart-key.cjs — the trigger id of the `restart` claim a step's worker restart makes (policy-exec.cjs restartOnce and restartTried write and read it; stall-quiet.cjs reads it to
// tell a retake that has begun a restart from one that only waits). One definition, so the writer and the readers cannot drift.
// `step`: { worker, step, trigger: { table, id, seq } } (a due candidate) -> the id.
const restartTriggerId = (step) => `${step.worker}|${step.step}|${step.trigger.table}:${step.trigger.id}:${step.trigger.seq}`;
// The same id from a policy_step row of the step itself (its worker_id and trigger columns).
const restartTriggerOfRow = (s) => `${s.worker_id}|${s.step}|${s.trigger_table}:${s.trigger_id}:${s.trigger_seq}`;
module.exports = { restartTriggerId, restartTriggerOfRow };
