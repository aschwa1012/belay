'use strict';
// connector-retry.cjs --- the one retry of a worker's start. A pass-mode worker with an allowlist of account connectors is refused at start
// when its init lists a connector outside the set (pass-argv.cjs checkPass). Claude Code lists every connector of the account under
// MCP_CONNECTION_NONBLOCKING=false, including ones the user never connected, and belay cannot know such a name before it sees an init.
// The start check has already learned the names (connectors.cjs outside), so when that was the ONLY reason for the refusal the start is made
// once more: the first process is ended by its exact pid and seen to exit, its `dead` row is not written (the worker did not die for the run,
// the same deferral a replaced resume uses: resume-fallback.cjs, start-fail.cjs), a fresh bind is opened by the launch as for any relaunch,
// and the settings file is rewritten with the names denied (pass-argv.cjs refresh). Nothing is persisted: the names live for the process.
// A second refusal, for any reason, is the one the caller reports. Pure of the manager: its verbs arrive in `env`.

// `v`: the verifyReady answer of the first attempt. `env`: { abortStart, launch, writeRow, openWith, waitReady, verifyReady, opts (launch
// options), text (the first message), ms (the startup window), begin (the site's own steps before the message) }.
// -> `v` unchanged when there is nothing to retry; else the second attempt's answer, with `.ready` on success.
async function retry(w, v, env) {
  if (!v || v.ok || v.connectorsOnly !== true || w.surfaceMode !== 'pass' || w.substrate !== 'claude-code') return v;
  w.deferDead = true; w.deferFrom = w.launches - 1; w.deadDeferred = false; w.readyAt = null; // the first process is not a death: no row, no wake (exit.cjs); it did not pass the gate, so it never reached ready
  try { await env.abortStart(w, { quiet: true, exitCode: true }); } finally { w.deferDead = false; w.deadDeferred = false; }
  if (!w.settled) return v; // its exit was not seen: no second process while the first may live; the caller's refusal ends it and writes the row
  w.connectorRetriedAt = w.launches + 1; // the record of the launch that stands says so
  await env.launch(w, env.opts);
  await env.begin();
  env.openWith(w, env.text);
  const ready = await env.waitReady(w, env.ms);
  if (!ready) return { ok: false, reason: 'the worker produced no ready event inside the startup window (the start retried once for a connector outside the allowed set)' };
  const v2 = await env.verifyReady(w, ready, Date.now() + env.ms);
  return v2.ok ? { ...v2, ready } : { ...v2, connectorsOnly: false, reason: `${v2.reason} (this was the start's one retry)` };
}

module.exports = { retry };
