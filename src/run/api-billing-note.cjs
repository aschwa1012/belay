'use strict';
// api-billing-note.cjs: the headless orchestrator's reported apiKeySource, written to the run row when the user opted in to API-key billing
// (run.setBilling), so `belay status` shows it for the life of the run. Off, nothing is written. A failed write is logged; the loop carries on.

function noteOrchestratorSource(core, ev, log) {
  if (!require('./env.cjs').apiKeyAllowed() || typeof ev.api_key_source !== 'string') return;
  Promise.resolve().then(() => core.run.setBilling({ orchestrator_source: ev.api_key_source }))
    .catch((e) => { try { log(`the orchestrator's billing source was not written to the run row: ${(e && e.message) || e}`); } catch { /* the loop never depends on this */ } });
}

module.exports = { noteOrchestratorSource };
