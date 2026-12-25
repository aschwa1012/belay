'use strict';
// run-before-resume.cjs — what `belay run` checks before a paused run is resumed (run-pause.cjs calls it): a budget pause needs a raised limit or an
// override, an embedder-failure pause a model that loads again or the operator's choice to go on without it. A throw keeps the run paused.

const { warmEmbedder } = require('../run/embedder-guard.cjs');
const { RESUME_WARM_MS } = require('./embedder-bounds.cjs');

// ADR 0034 decision 2: resuming an embedder-failure pause re-attempts the load; a load that still fails keeps the run paused.
// ADR 0034 amendment 1: the operator may choose at the resume (params.embedder): keyword or off. The choice sets the run's mode here
// and the resume goes ahead without re-loading the model; with no choice the model is re-loaded, and a load that still fails keeps
// the run paused.
async function beforeResume({ core, budget, guard }, row, params) {
  await budget.authorizeResume(row, params); // a budget pause resumes only with a raised limit or an override
  if (!/embedder-failure [(]/.test(row.paused_by || '')) return;
  const choice = params && params.embedder != null ? require('../core/embedder-mode.cjs').normalize(params.embedder) : null;
  if (params && params.embedder != null && (choice === null || choice === 'required')) {
    const e = new Error('run.resume embedder must be keyword or off (or leave it out to stay on required and re-load the model)');
    e.code = 'E_ARGS';
    throw e;
  }
  if (choice) { guard.setMode(choice); await core.run.setEmbedderMode({ mode: choice }); return; } // the row records the live mode, for readers without the guard
  const w = await warmEmbedder(core, { retry: true, timeoutMs: RESUME_WARM_MS });
  guard.noteReload(w);
  if (!w.ok) {
    const e = new Error(`the embedder still cannot load, so the run stays paused: ${w.code}: ${w.message}; fix: ${w.fix}`);
    e.code = w.code === 'E_INTERNAL' ? 'E_INTERNAL' : w.code;
    e.detail = { embedder: true, still_paused: true };
    throw e;
  }
}

module.exports = { beforeResume };
