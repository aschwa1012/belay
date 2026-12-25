'use strict';
// next-task.cjs: a step of the plan restarts a worker that has handed its last task back, to give it the next one: the shared reviewer its next review, a stopped
// builder its fix (policy-rounds-run.cjs readyWorker). The restart costs a turn of its own before the task can be given, and the ordinary words, "Continue from
// where you left off", sent the worker back to the finished task. So it is told that its next task comes, and the end of that turn wakes nobody (quiet-turn.cjs).
// A worker that got a task back as it was restarted, or that starts with a new conversation, is told what it always was, and its turn wakes as before.

const QT = require('./quiet-turn.cjs');

const text = (taskId) => `You were stopped and are resumed for your next task. You have handed task ${taskId} back and hold no task now. The next one comes in a message of its own; until then change no files, and end your turn.`;

// The restart (manager.cjs doRestart) with these words.
const restartFor = (w, doRestart) => (x, opts) => doRestart(x, {
  ...opts,
  firstTextOverride: async (branch) => {
    if (branch !== 'resume' || !w.handedBack) return undefined;
    if (!w.lostNote) QT.expect(w);
    return text(w.handedBack);
  },
}).catch((e) => { QT.forget(w); throw e; });

module.exports = { restartFor };
