'use strict';
// run-interrupt.cjs — Ctrl-C in a headless `belay run`, from the moment the run is attached until run.json is written. One handler for
// the whole stretch, so no Ctrl-C meets Node's default, which ends the process with no receipt and no end on the run row:
//   1. while the run works: it ends as before (stdin closed, then the close);
//   2. while it closes: the waits are cut (the orchestrator's and the adapter's grace, the stages, the clean-ups); every step that writes the
//      run's end or the receipt still runs;
//   3. once the waits are cut: belay ends and says what was not done, so a close that hangs can always be ended. The receipt as it stands
//      when the orchestrator has ended comes first (run-early-receipt.cjs): a press before it is written waits for it, SAVE_MS at most.
// A held key repeats, first after up to a second (a Windows setting) and then many times a second. So a signal within REPEAT_MS of the
// signal before it is the key repeating, and one within PRESS_MS of the last press that counted is ignored too; presses that go on longer
// count again, so a hanging close can be ended by pressing fast. An interactive run has its own console (makeConsole).

const fs = require('node:fs');

const REPEAT_MS = 100, PRESS_MS = 1200, SAVE_MS = 5000;

// `say(line)`: tells the user (nothing under --json, whose stderr may carry the receipt). `write`, `exit` and `now` are test seams.
function createInterrupt({ runId, say = null, write = (t) => { try { fs.writeSync(2, t); } catch { /* a closed stderr changes nothing */ } }, exit = (c) => process.exit(c), now = Date.now }) {
  let run = null; // while the orchestrator lives: { stop(), closing() }
  let cut = false, pressed = false, last = -Infinity, counted = -Infinity, resolveCut = null, installed = false;
  const whenCut = new Promise((r) => { resolveCut = r; });
  const undone = new Map([
    ['workers', 'the orchestrator or a worker may still be running; `belay agents` lists them'],
    ['end', 'the end of the run is not recorded; the next `belay run` in this project records it'],
    ['trees', 'finished task trees may be left; the next `belay run` in this project removes them'],
  ]);
  let saved, dying = null; // saved: undefined until the early receipt is settled, then { file, cost } or null (it could not be written)
  const tell = (line) => { if (say) say(`belay: ${line}`); };
  function end() {
    clearTimeout(dying);
    const left = saved ? [`the receipt in ${saved.file} was written before the close, so it says nothing about the close`, saved.cost] : ['there is no receipt and no cost line'];
    write(`belay: ended before run ${runId} was closed.\n${[...undone.values(), ...left].map((l) => `  - ${l}\n`).join('')}`);
    exit(130);
  }
  function onSignal() {
    const t = now(), repeat = t - last < REPEAT_MS || t - counted < PRESS_MS;
    last = t;
    if (repeat) return;
    counted = t;
    pressed = true;
    if (cut) {
      if (saved !== undefined || dying) end(); else { dying = setTimeout(end, SAVE_MS); tell('ending as soon as the receipt is written'); }
      return;
    }
    if (run && !run.closing()) { tell('ending the run and closing its workers; press Ctrl-C again to shorten the waits'); run.stop(); return; }
    cut = true; resolveCut();
    tell('shortening the waits; the full receipt still follows. Another Ctrl-C ends belay without it');
    if (run) run.stop(); // cuts the wait for a git call (orchestrator-git-wait.cjs)
  }
  const install = () => { if (!installed) { installed = true; process.on('SIGINT', onSignal); } };
  return {
    arm(r) { run = r; install(); },
    orchestratorGone() { run = null; install(); }, // from here the run closes, also when the orchestrator never got as far as arm()
    receipt(r) { saved = r; if (dying) end(); }, // the early receipt is on disk, or null: it could not be written
    dispose() { clearTimeout(dying); installed = false; process.off('SIGINT', onSignal); },
    // `p`, or null as soon as the waits are cut.
    race: (p) => Promise.race([p, whenCut.then(() => null)]),
    done(step) { undone.delete(step); },
    pressed: () => pressed, requested: () => cut, // `requested`: the shape run-close.cjs, run-trees.cjs and run-review-wait.cjs read as `fast`
  };
}

module.exports = { createInterrupt };
