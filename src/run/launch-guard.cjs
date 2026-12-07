'use strict';
// launch-guard.cjs — the refusals a Claude Code launch makes before it spawns: the permission mode the row asked for, a tools record the
// row cannot give, and a worker settings.json that is no longer the bytes this manager wrote for the worker. SYNCHRONOUS on purpose: the
// manager calls checkLaunch first in launch(), so a check-then-spawn (the Codex one-process-per-turn test) stays one tick. It returns
// when the launch may go ahead and throws the refusal otherwise; the caller then awaits refuseLaunch() for the row. Only a Claude Code
// launch is guarded. The file can still change between this check and Claude Code's own read, and that window is not closed.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const fwd = (p) => String(p).split(String.fromCharCode(92)).join('/');
const refuse = (message, detail, code) => Object.assign(new Error(message), { code, detail });

// A hash of the settings.json the harness wrote for this worker, taken straight after the write; null when it cannot be read.
function fingerprint(settingsFile) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(settingsFile)).digest('hex'); } catch { return null; }
}

function checkLaunch(w) {
  if (w.substrate !== 'claude-code') return;
  require('./permission-modes.cjs').checkRequested(w.permissionMode, { worker_id: w.id }); // every launch, a restart or resume from a stored row included
  if (w.toolsRefusal) throw w.toolsRefusal; // the row has no usable tools record for this worker
  const file = w.workerSettingsPath || fwd(path.join(w.dir, 'settings.json'));
  if (w.settingsFingerprint && fingerprint(file) !== w.settingsFingerprint) {
    throw refuse('the worker settings.json is not what the harness wrote for this worker; the launch is refused', { settings: file, reason: 'settings_changed' }, 'E_SETTINGS_MISMATCH');
  }
  if (w.launchRefused) { w.launchRefused = false; w.launchFailed = false; } // the cause is gone: this launch may write its running row
}

// A refusal is noted on the worker and, when no process of it is alive, written as a dead row naming the cause; the row is awaited
// and carried in the error, so a caller never sees a refusal before its row is confirmed. Throws `e`. An adopt (a stop, a message)
// never calls checkLaunch: a stop always goes through.
async function refuseLaunch(ctx, w, e, pidAlive) {
  w.lastError = { where: 'launch_guard', code: e.code, message: e.message };
  w.launchFailed = true; w.launchRefused = true;
  if (!(w.pid && pidAlive(w.pid))) {
    w.deathEstablishedBy = 'settings_mismatch';
    w.settled = true; w.settledState = 'dead'; // dead now: a settled state fixed by the life before (paused, stopped) must not be what the run manager's wait answers
    let row = null;
    try { row = await ctx.writeRow(w, 'dead'); } catch (err) { w.lastError = { where: 'launch_guard.write', code: err && err.code, message: err && err.message }; e.detail = { ...e.detail, dead_row_error: err && err.message }; }
    e.detail = { ...e.detail, dead_row: row ? { seq: row.seq == null ? null : row.seq, state: row.state, death_established_by: row.death_established_by == null ? null : row.death_established_by } : null };
    w.paused = null; w.parkRequested = null; // the park this refused relaunch would have cleared: the worker is dead now, so a later restart is allowed once the cause is gone
  }
  throw e;
}

module.exports = { checkLaunch, refuseLaunch, fingerprint };
