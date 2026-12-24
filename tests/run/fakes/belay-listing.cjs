'use strict';
// What the real belay adapter lists for an agent, for the fake substrates: the adapter's own listing function, fed what the adapter
// reads: for a worker the id and --notes that the launch's MCP configuration gave it, for the orchestrator the run row's notes
// lever. A fake that lists other tools would fail the ready gate.
const fs = require('node:fs');

// The `belay` server entry of the --mcp-config file in `argv`, or null when there is none to read.
function adapterArgs(argv) {
  const at = argv.indexOf('--mcp-config');
  if (at < 0) return null;
  try {
    const srv = JSON.parse(fs.readFileSync(argv[at + 1], 'utf8')).mcpServers.belay;
    return Array.isArray(srv.args) ? srv.args : null;
  } catch { return null; }
}

// Whether the run has notes on, from the store; false where a test's core keeps none.
function runNotes(dataDir, runId) {
  const file = `${dataDir}/memory.db`;
  if (!fs.existsSync(file)) return false;
  let db = null;
  try {
    db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    return require('../../../src/run/memory-levers.cjs').leversOfRow(db.prepare('SELECT memory_levers FROM run WHERE id = ? ORDER BY seq DESC LIMIT 1').get(runId)).notes === true;
  } catch { return false; } finally { if (db) db.close(); }
}

// The `mcp__belay__*` names for the launch in `argv`; `fallback` when the configuration names no belay adapter, or a locked orchestrator's.
function belayToolNames(argv, fallback) {
  const a = adapterArgs(argv);
  const of = (flag) => a[a.indexOf(flag) + 1];
  const list = (role, opts) => require('../../../src/mcp/tools.cjs').toolsFor(role, opts).map((t) => `mcp__belay__${t.name}`);
  if (a && of('--role') === 'orchestrator' && !argv.includes('--strict-mcp-config')) return list('orchestrator', { permissions: a.includes('--permission-prompt'), notes: runNotes(of('--data'), of('--run')) }); // a pass orchestrator is held to its adapter's own listing
  if (!a || of('--role') !== 'worker') return fallback;
  return list('worker', { workerId: of('--worker-id'), notes: a.includes('--notes') });
}

module.exports = { belayToolNames };
