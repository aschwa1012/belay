'use strict';
// surface-default.cjs - the `worker_surface` an agent launches with when no setting says otherwise. The one place the default lives:
// src/run/worker-surface.cjs reads it for every launch, and src/cli/config.cjs for what `belay settings` shows. It is its own file so
// that the settings command can name the default without loading a run module (a read command loads none).
// `pass` launches a Claude Code agent on the user's own setup; `locked` (set in the config) restores the fixed launch.

module.exports = 'pass';
