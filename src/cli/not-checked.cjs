'use strict';
// not-checked.cjs: the line a command prints when the stop it made cut belay's checks of work the worker had handed back (run/cut-checks.cjs). `stopped`: the
// worker did stop, and then the orchestrator gets a wake that names the same tasks.
function line(cut, stopped = true) {
  if (!cut || !Array.isArray(cut.tasks) || !cut.tasks.length) return '';
  return `not checked: ${cut.tasks.join(', ')}. The stop cut belay's checks of this handed-back work. The orchestrator ${stopped ? 'is told and ' : ''}can run them with task_evaluate\n`;
}

module.exports = { line };
