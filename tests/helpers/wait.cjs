'use strict';
// wait.cjs — how a test waits on a child process without guessing a time. A wait names the real event it needs and
// a deadline that only says "something is wrong": the deadline is generous (a slow runner, a Defender scan on each
// process start, a 15.6 ms timer tick) and is never a product bound. A product bound is asserted by advancing an
// injected clock (fake-timers.cjs), or, for an upper bound on real time, with upTo().

const { CLOSE_GRACE_MS, KILL_WAIT_MS } = require('../../src/core/gpu.cjs');

const UP_DEADLINE = 30000; // a child is up: a cold node start with a virus scan, on a loaded machine
const GRACE = 3000; // slack on a product's own upper bound, for a slow runner
const upTo = (boundMs) => boundMs + GRACE;
// A timer of N ms and a Date.now() difference measured around it can disagree by a millisecond or two (the timer counts
// from the loop's cached time on a different clock, and both truncate to whole ms). Subtract it from an exact LOWER bound
// that equals a delay the test set; never add it to an upper bound, and never use it on a minimum the product promises.
const CLOCK_SLACK_MS = 2;
const GONE_DEADLINE = CLOSE_GRACE_MS + KILL_WAIT_MS + GRACE + 2000; // a close's worst case (grace, then the kill wait) plus slack

const STALL_GAP_MS = 2000; // a poll timer this much later than asked means the process itself did not run
const MAX_CREDIT_MS = 300000; // the most a waitFor gives back for such gaps, in all
const tick = (ms) => new Promise(r => setTimeout(r, ms));

// waitFor(pred, { deadlineMs, label }) polls a predicate until it returns something truthy and resolves with it.
// waitFor({ emitter, event, match }, { deadlineMs }) resolves with the arguments of the first matching event as an array.
async function waitFor(what, { deadlineMs = UP_DEADLINE, label = 'the condition', pollMs = 10 } = {}) {
  if (typeof what === 'function') {
    let t0 = Date.now();
    let credited = 0;
    for (;;) {
      const v = await what();
      if (v) return v;
      if (Date.now() - t0 >= deadlineMs) throw new Error(`timed out after ${deadlineMs} ms waiting for ${label}`);
      // A poll timer that fires seconds late means this process did not run (a stalled host, a suspended laptop), not that the
      // event is late: the time it did not run is credited back, so the event still gets its deadline of running time. The credit
      // is capped so a process that never runs again still ends in the error.
      const before = Date.now();
      await tick(pollMs);
      const slept = Date.now() - before;
      if (slept > pollMs + STALL_GAP_MS) { const give = Math.min(slept - pollMs, MAX_CREDIT_MS - credited); t0 += give; credited += give; }
    }
  }
  const { emitter, event, match } = what;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { emitter.removeListener(event, on); reject(new Error(`timed out after ${deadlineMs} ms waiting for ${event}`)); }, deadlineMs);
    const on = (...args) => { if (match && !match(...args)) return; clearTimeout(timer); emitter.removeListener(event, on); resolve(args); };
    emitter.on(event, on);
  });
}

// The child's announcement { event, ...} (a message with no id), optionally one that satisfies `match`.
const waitEvent = (child, event, { deadlineMs = UP_DEADLINE, match } = {}) => waitFor({ emitter: child, event: 'message', match: (m) => m && m.event === event && (!match || match(m)) }, { deadlineMs }).then(([m]) => m);

// Counts the child's progress messages; resolves when `n` have arrived (for a rank, one per chunk).
function countProgress(child) {
  let n = 0;
  const waiters = [];
  child.on('message', (m) => { if (m && m.progress) { n += 1; for (const w of waiters.filter(x => n >= x.n)) { waiters.splice(waiters.indexOf(w), 1); w.res(n); } } });
  return { get count() { return n; }, reach: (k, deadlineMs = UP_DEADLINE) => (n >= k ? Promise.resolve(n) : new Promise((res, rej) => { const w = { n: k, res }; waiters.push(w); setTimeout(() => rej(new Error(`timed out waiting for ${k} progress messages (saw ${n})`)), deadlineMs).unref(); })) };
}

// waitComplete(file, parse, what, { deadlineMs, label }) polls until `parse(text)` returns a value other than undefined (a throw means "not yet")
// and resolves with it. A file another process creates exists before it is full, so "it exists" is not "it is ready": the content is the
// event. At the deadline the error says which it was: the file never appeared, it could not be read (with the code), or it appeared and
// never became complete (with the last parse error and the length of the last content). The content itself is not quoted, but a parser's
// own message can carry a few characters of it (JSON.parse quotes about ten).
function waitComplete(file, parse, what, { deadlineMs, label }) {
  const fs = require('node:fs');
  let last = null;
  return waitFor(() => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { last = { unreadable: e.code !== 'ENOENT', error: e.code || e.message, length: null }; return undefined; }
    try { const v = parse(text); if (v !== undefined) return { v }; last = { error: 'the content was not accepted', length: text.length }; } catch (e) { last = { error: String(e && e.message).slice(0, 80), length: text.length }; }
    return undefined;
  }, { deadlineMs, label: `${what} in ${label}` }).then((r) => r.v, (e) => {
    const base = require('node:path').basename(file);
    if (!/^timed out/.test(String(e && e.message)) || !last) throw e;
    const why = last.length !== null ? `${base} appeared but never became complete (last read: ${last.error}; ${last.length} characters)`
      : last.unreadable ? `${base} could not be read (${last.error})` : `${base} never appeared (${last.error})`;
    throw new Error(`${e.message}: ${why}`);
  });
}

// waitJson(file, { deadlineMs, label }) resolves with the parsed JSON once the file holds a complete document, and names the file at the deadline.
const waitJson = (file, { deadlineMs = UP_DEADLINE, label = file } = {}) => waitComplete(file, JSON.parse, 'a complete JSON document', { deadlineMs, label });

// waitText(file, { accept, deadlineMs, label }) resolves with the trimmed text once it satisfies `accept` (a RegExp; default: any non-empty text),
// for a pid or another plain value a fixture writes.
const waitText = (file, { accept = /\S/, deadlineMs = UP_DEADLINE, label = file } = {}) => waitComplete(file, (s) => (accept.test(s.trim()) ? s.trim() : undefined), 'complete text', { deadlineMs, label });

// Resolves with the first JSON line a child prints on `stream` that has `key` (a fixture's one-line report), or rejects at the deadline.
function waitLine(stream, key, { deadlineMs = UP_DEADLINE } = {}) {
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`no ${key} line within ${deadlineMs} ms; output so far: ${out}`)), deadlineMs);
    stream.on('data', (d) => { out += d; for (const l of out.split(/\r?\n/)) if (l.includes(key)) { try { const j = JSON.parse(l); clearTimeout(timer); return resolve(j); } catch { /* a partial line */ } } });
  });
}

// Resolves true once the process is gone, false at the deadline (which defaults to a close's worst case plus slack). `target` is a
// ChildProcess handle the test holds, or an identity from proc-gone.identify() taken while the process was alive. A bare pid is refused:
// once the process exits, Windows may hand its number to an unrelated one, which a pid check reads as "still alive" (ADR 0039).
async function waitGone(target, { deadlineMs = GONE_DEADLINE } = {}) {
  const G = require('./proc-gone.cjs');
  if (target && typeof target.once === 'function') return G.childExited(target, { deadlineMs });
  if (!target || typeof target !== 'object' || !Number.isInteger(target.pid)) throw new TypeError('waitGone needs a child handle or an identity from proc-gone.identify(), not a bare pid');
  return G.waitGone(target, { deadlineMs, intervalMs: 20 });
}

module.exports = { waitLine, waitJson, waitText, waitFor, waitEvent, waitGone, countProgress, upTo, tick, UP_DEADLINE, GRACE, GONE_DEADLINE, CLOCK_SLACK_MS };
