'use strict';
// run-orch-cost.cjs — the interactive orchestrator's spend as the budget guard counts it. An interactive session writes no result lines,
// so its dollars are an ESTIMATE priced from its Claude Code session transcript (transcript-usage.cjs) at API rates. The estimator is read
// by the guard when it checks the budget; it returns null while no transcript can be read, and the guard then says the orchestrator's
// spend is not counted rather than counting it as zero.

const TU = require('./transcript-usage.cjs');

// createEstimator({ core, runId, orchestratorDir, projectsRoot? }) -> async () => null | { usd, partial, unpriced, source }
// `usd` is the priced part; `partial` is true when some message ran on a model with no rate (`unpriced` lists them: model, messages, tokens).
function createEstimator({ core, runId, orchestratorDir, projectsRoot }) {
  return async function estimate() {
    const got = await core.run.get();
    const run = got && got.run;
    if (!run) return null;
    const { file } = TU.sessionFileOf(orchestratorDir, { id: runId, epoch: run.epoch }, { projectsRoot });
    if (!file) return null;
    const u = TU.readUsage(file, undefined, { projectsRoot });
    if (!u.exists || !u.messages) return null;
    return { usd: u.cost_usd || 0, priced: u.cost_usd != null, partial: (u.unpriced || []).length > 0, unpriced: u.unpriced || [], source: file };
  };
}

module.exports = { createEstimator };
