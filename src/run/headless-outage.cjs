'use strict';
// headless-outage.cjs — the headless loop's answer to a store it cannot read (the interactive publisher has read-outage.cjs wired in; this is the same wake for the loop's own poll).
// A poll fails when its worker.list read fails (`failed`) or its policy snapshot is unusable (`read`: the snapshot's `failed` or `readFailed`). createOutage (read-outage.cjs) turns failed polls
// in a row into one wake after the stall threshold, then reminders; a poll whose reads all worked ends the outage. The wake is written by the loop's own writeWake: it needs no store read.

const RO = require('./read-outage.cjs');
const RR = require('./read-refusal.cjs');

function create({ runId, writeWake, now = Date.now }) {
  const outage = RO.createOutage({ runId, now });
  const send = (fails) => { for (const ev of outage.poll(fails)) writeWake(ev); };
  return {
    // The poll's worker.list read failed (the loop ends that poll there). `e`: the error; only its code is kept.
    failed: (e) => (RR.isRefusal(e) ? send([]) : send([{ name: 'worker.list', code: e && /^[A-Za-z0-9_.-]{1,24}$/.test(String(e.code)) ? String(e.code) : 'ERR' }])),
    // The poll's reads worked, or the policy snapshot (null when no plan) says it could not be read.
    // A refusal the store answered (`refused`, or a snapshot whose rejected reads were all refusals) is not an outage: only a failed read counts (`refusedOnly`).
    read: (snap) => send(snap && ((snap.failed && !snap.refused) || (snap.readFailed && !snap.refusedOnly)) ? [{ name: 'policy.snapshot', code: 'E_READ' }] : []),
  };
}

module.exports = { create };
