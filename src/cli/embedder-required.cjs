'use strict';
// embedder-required.cjs — the effective `memory.on_embedder_failure` of a project, read from its config file as `belay run` reads it
// (the run spec's own value can still override it for one run). Only `required` (the default) makes a missing embedding model stop a
// run from starting; `keyword` and `off` start without it. `belay init` and `belay doctor` word what stops a run from this.

const EM = require('../core/embedder-mode.cjs');

// 'required' | 'keyword' | 'off' for a discovered config (found.config), a missing or unreadable value being the default.
function effectiveMode(found) {
  const mem = found && found.config && found.config.memory;
  const v = mem && typeof mem === 'object' ? EM.normalize(mem.on_embedder_failure) : null;
  return v || EM.DEFAULT_MODE;
}

module.exports = { effectiveMode };
