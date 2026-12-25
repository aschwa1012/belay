'use strict';
// run-life.cjs — a run whose adapter is gone and that has no recorded end is either closing or was cut off. The adapter exits first in every ordinary
// close, while `belay run` still stops the workers and ends the run. `belay run` attached the run itself, so its pid is among the pids the run's
// present life recorded (run.list life_pids), and it owns the store until the end: the owner rung says whether that process is still there.

const { pidAlive } = require('../core/lock.cjs');
const { pathArgOf } = require('./shell-arg.cjs');

const inLife = (r, pid) => (r.life_pids || []).some((p) => Number(p.pid) === Number(pid));

// The command that carries the run on (run-carry-on.cjs), by how it was started. The row does not hold the spec's path, so the user fills it in.
function carryOn(row, data) {
  const tail = `--continue ${row.id}${data}`;
  if (row.run_mode === 'interactive') return `belay run --interactive ${tail} (with its spec file after "run", if it was started with one)`;
  return `belay run <spec.json> ${tail}${row.run_mode === 'headless' ? '' : ' (or --interactive, if it was)'}`;
}

// `row`: the run's row from run.list; `rungs`: status.get's; `runs`: run.list's rows. `dataDir`: only when --data was given, for the commands in `next`.
// -> { state: 'closing' | 'adapter_gone' | 'cut_off', text, next? }, or null for a run that is alive or has ended.
function lifeOf(row, rungs, runs = [], dataDir = null) {
  if (!row || row.alive || row.ended_at != null) return null;
  const owner = (rungs.find((r) => r.rung === 'owner-alive') || {});
  const d = owner.detail || {};
  const there = owner.established || (d.pid_alive === true && d.timed_out === true); // a slow owner took the request; a stale lock, or a pid another process now holds, has no pipe
  if (there && inLife(row, d.pid)) {
    return pidAlive(row.orchestrator_pid)
      ? { state: 'adapter_gone', text: `belay run (pid ${d.pid}) and its orchestrator (pid ${row.orchestrator_pid}) are there, but the orchestrator's connection to belay (pid ${row.adapter_pid}) is gone` }
      : { state: 'closing', text: `closing: its orchestrator has ended and belay run (pid ${d.pid}) is still finishing the run` };
  }
  const folder = dataDir ? pathArgOf(dataDir) : null;
  const data = folder ? ` --data ${folder}` : '';
  const how = `${carryOn(row, data)}; belay tasks ${row.id}${data} lists what it left${dataDir && !folder ? ' (add --data and the data folder the run was started with)' : ''}`;
  // One process owns the store at a time. While another has it a start is refused, and it may be this very run being carried on: a start owns the
  // store well before it writes the run's row.
  const other = there ? runs.find((r) => r.id !== row.id && r.alive && inLife(r, d.pid)) : null;
  const next = other ? `run ${other.id} is going on in this project; once it has ended, carry this one on: ${how}`
    : there ? `another belay process (pid ${d.pid}) holds the store, perhaps this run being started again: look again in a moment`
      : `to carry it on: ${how}`;
  return { state: 'cut_off', text: 'not running: its process is gone and the run was never ended (a crash, a restart of the computer or a closed window)', next };
}

module.exports = { lifeOf };
