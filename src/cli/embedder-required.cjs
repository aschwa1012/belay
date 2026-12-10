'use strict';
// embedder-required.cjs — whether a project's runs need the embedding model, read from its config file as `belay run` reads it
// (the run spec's own value can still override it for one run). Only `required` (the default) makes a missing embedding model stop a
// run from starting; `keyword` and `off` start without it, and so does a run whose memory is off. `belay init` and `belay doctor`
// word what stops a run from this.

const EM = require('../core/embedder-mode.cjs');

// The one rule for "memory is off": no notes and no first-message index, so nothing the run does needs vectors.
// `levers` is a run's resolved levers ({ memory_levers }), or a config's raw memory block as { memory_levers: block } with the
// block's own notes default applied by the caller (see configMemoryOff).
function memoryIsOff(levers) {
  const m = levers && levers.memory_levers;
  return !(m && (m.notes || m.first_message_index));
}

// A config whose `memory` is null, or an object that turns notes off without turning the index on. A config that says nothing
// about it leaves notes on (a project is derived), so it is not off.
function configMemoryOff(found) {
  const mem = found && found.config ? found.config.memory : undefined;
  if (mem === null) return true;
  if (!mem || typeof mem !== 'object' || Array.isArray(mem)) return false;
  return memoryIsOff({ memory_levers: { notes: mem.notes !== false, first_message_index: mem.first_message_index === true } });
}

// 'memory_off' | 'required' | 'keyword' | 'off' for a discovered config (found.config), a missing or unreadable value being the default.
function effectiveMode(found) {
  if (configMemoryOff(found)) return 'memory_off';
  const mem = found && found.config && found.config.memory;
  const v = mem && typeof mem === 'object' ? EM.normalize(mem.on_embedder_failure) : null;
  return v || EM.DEFAULT_MODE;
}

module.exports = { effectiveMode, memoryIsOff, configMemoryOff };
