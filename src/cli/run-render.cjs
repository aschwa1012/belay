'use strict';
// run-render.cjs — the text form of the `belay run` receipt (moved out of cmd-run.cjs to keep it under 500 lines).

const RI = require('./run-interactive.cjs'); // ADR 0037: interactive mode's CLI helpers
const { memoryText } = require('./run-levers.cjs');

// 5a-4 item 4: the two no-write paths (a refusal, an election failure) return before run.json is ever
// attempted, so the old unconditional last line told an operator to go read a receipt that was never
// written, in a directory that was never created. `receipt.receipt_path` is the path written, or
// `null`, and the line prints only when it is not.
function renderText(receipt) {
  // A refusal fills an all-null orchestrator block: no process ever existed, so there is no pid, session,
  // turn count or exit code to print. Say that, with the reason, rather than a row of "null".
  const neverStarted = receipt.orchestrator.pid == null && receipt.orchestrator.session_id == null;
  const lines = [
    `run_id: ${receipt.run_id}`,
    ...(neverStarted
      ? [`never started: ${receipt.ended_by}`]
      : [
        `orchestrator pid ${receipt.orchestrator.pid}, session ${receipt.orchestrator.session_id}, ${receipt.orchestrator.turns} turn(s)`,
        `ended_by: ${receipt.ended_by}`,
        `exit_code: ${receipt.orchestrator.exit_code}`,
      ]),
  ]; // `holds` and `polls` are the run manager's own counters: they stay in the receipt and --json, not on the console
  if (receipt.mode === 'interactive') lines.splice(1, 0, `mode: ${receipt.mode}`); // the headless text is unchanged
  // 5c: named only when a `belay stop` actually ended this run — the operator's proof that the CLI
  // exit they are looking at was an intervention, not the orchestrator ending on its own.
  if (receipt.stop) lines.push(`stopped by: pid ${receipt.stop.caller_pid}`);
  // ADR 0029: named only when the run itself closed a worker row or killed a process.
  const wc = receipt.workers_closed;
  if (wc && (wc.killed.length || (wc.marked_dead || []).length)) {
    lines.push(`workers closed: ${wc.killed.length} killed, ${(wc.marked_dead || []).length} marked dead`);
  }
  if (receipt.mode === 'interactive' && wc && (wc.left_parked || []).length) lines.push(`left parked: ${wc.left_parked.join(', ')}`); // ADR 0023 amendment 5
  const pl = receipt.mode === 'interactive' && receipt.orchestrator && receipt.orchestrator.interactive && receipt.orchestrator.interactive.plugin;
  if (pl && pl.unreadable) lines.push('plugin copy unreadable at exit');
  else if (pl && pl.unchanged === false) lines.push(`plugin copy changed after spawn: ${(pl.changed_files || []).join(', ') || 'unreadable'}`); // ADR 0037 amendment 5 decision 4
  const act = receipt.mode === 'interactive' && receipt.orchestrator && receipt.orchestrator.interactive && receipt.orchestrator.interactive.actual;
  if (act && act.model_changed_by_user) lines.push(`orchestrator model: ${act.model} (chosen by the user with /model; requested ${receipt.orchestrator.model})`);
  const askedEffort = act && (receipt.orchestrator.interactive.requested || {}).effort;
  if (askedEffort && act.effort && act.effort !== askedEffort) lines.push(`orchestrator effort: ${act.effort} (requested ${askedEffort})`);
  if (act && /^(default|plan|acceptEdits)$/.test(act.permission_mode)) lines.push(`orchestrator permission mode at the first message: ${act.permission_mode === 'default' ? 'manual' : act.permission_mode} (belay asked for auto). Outside auto mode Claude Code asks before each belay tool you have not allowed, so the run waited for you. If you did not choose it, a setting or the model rules out auto.`);
  if (act && act.resumed) lines.push(`orchestrator conversation: resumed with /resume (${act.resumed.session_id}); ${act.resumed.error ? `its surface could not be recorded: ${act.resumed.error}` : `its last recorded surface, not checked: model ${act.resumed.model || 'unknown'}, permission mode ${act.resumed.permission_mode || 'unknown'}`}`);
  if (receipt.levers) {
    const rr = receipt.review_rounds === null ? `unknown (${receipt.review_rounds_reason})` : receipt.review_rounds;
    lines.push(`levers: max_fix_rounds ${receipt.levers.max_fix_rounds}${receipt.levers.max_follow_ups !== undefined ? `, max_follow_ups ${receipt.levers.max_follow_ups}` : ''}${receipt.levers.max_conflict_rounds !== undefined ? `, max_conflict_rounds ${receipt.levers.max_conflict_rounds}` : ''}${receipt.levers.fix_hard_cap === undefined ? '' : `, fix_hard_cap ${receipt.levers.fix_hard_cap === null ? 'none' : receipt.levers.fix_hard_cap_source === require('../core/hard-cap.cjs').DEFAULT_SOURCE ? `none (a notice past belay's default of ${receipt.levers.fix_hard_cap}, no refusal)` : `${receipt.levers.fix_hard_cap} (${receipt.levers.fix_hard_cap_source})`}`}, fix_cutoff ${receipt.levers.fix_cutoff}, on_embedder_failure ${receipt.levers.on_embedder_failure}${receipt.levers.max_parallel_evaluations ? `, max_parallel_evaluations ${receipt.levers.max_parallel_evaluations}` : ''}${memoryText(receipt.levers)}; review_rounds: ${rr}`);
  }
  const costLine = require('./run-cost.cjs').costLine(receipt.cost);
  if (costLine) lines.push(costLine);
  const eo = receipt.ended_over_budget;
  if (eo) lines.push(`budget: the run ended over ${Math.round(eo.soft_threshold * 100)}% of its budget ($${eo.spent_usd.toFixed(2)} of $${eo.limit_usd.toFixed(2)} reported); nothing was left to do, so it was not paused`);
  const attentionLine = require('./run-attention.cjs').attentionLine(receipt.attention);
  if (attentionLine) lines.push(attentionLine);
  if (receipt.continue) lines.push(require('./run-continue.cjs').lineOf(receipt.continue, receipt.run_id));
  lines.push(...RI.embedderLines(receipt), ...require('../run/review-scratch.cjs').lines(receipt), ...require('./run-trees.cjs').lines(receipt), ...require('./run-temp.cjs').lines(receipt), ...require('./run-checks.cjs').lines(receipt), ...require('../run/drive-tmp.cjs').lines(receipt)); // ADR 0054 amendment 1: what the close removed
  if (receipt.receipt_path) lines.push(`receipt: ${receipt.receipt_path}`);
  lines.push('');
  return lines.join('\n');
}

module.exports = { renderText };
