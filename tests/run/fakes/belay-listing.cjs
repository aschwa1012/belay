'use strict';
// What the real belay adapter lists for a worker, for the fake substrates: the adapter's own listing function, fed the worker id
// and --notes that the launch's MCP configuration gave the adapter. A fake that lists fewer tools would fail the ready gate.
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

// The `mcp__belay__*` names for the launch in `argv`; `fallback` when the configuration names no worker adapter.
function belayToolNames(argv, fallback) {
  const a = adapterArgs(argv);
  if (a && a[a.indexOf('--role') + 1] === 'orchestrator' && !argv.includes('--strict-mcp-config')) return require('../../../src/mcp/tools.cjs').toolsFor('orchestrator', { permissions: a.includes('--permission-prompt') }).map((t) => `mcp__belay__${t.name}`); // a pass orchestrator is held to its adapter's own listing
  if (!a || a[a.indexOf('--role') + 1] !== 'worker') return fallback;
  const id = a[a.indexOf('--worker-id') + 1];
  return require('../../../src/mcp/tools.cjs').toolsFor('worker', { workerId: id, notes: a.includes('--notes') }).map((t) => `mcp__belay__${t.name}`);
}

module.exports = { belayToolNames };
