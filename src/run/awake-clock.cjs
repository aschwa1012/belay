'use strict';
// awake-clock.cjs — "the host was suspended for N ms between these two ticks", and quiet time that counts only the time the host was awake.
//
// A laptop that sleeps suspends every process; on wake `Date.now()` has jumped and a worker that was waiting on a model reply has "had no event"
// for as long as the lid was closed. The wall clock cannot tell that from a hung model call, and neither can a monotonic clock (on Windows it may
// keep counting through a sleep). What can: the run manager's own poll fires every POLL_MS, so a gap between two firings far beyond that is a
// suspend (or a loop blocked for the same time, which also processed nothing). `tick` is called on every poll and records such a gap as an interval
// of suspended time; `awakeMs(from, to)` is `to - from` less the part of it inside a recorded interval.
//
// The threshold, JUMP_MS = 60 s, is sixty polls: a slow or loaded host runs a poll late by seconds, never by a minute, and is not taken for a suspend.
// Nothing is hidden by it: a worker that is really silent is counted in awake time and is marked after the threshold of awake time, so repeated
// suspends postpone the mark by exactly the time they lasted, never forever. Memory is bounded: the newest MAX_KEPT intervals are kept exactly and the
// older ones are folded into one total that only ever overcounts sleep, never undercounts it. Only `tick` writes them. The clock is injected (`now`) so a test never sleeps.

const JUMP_MS = 60000;
const MAX_KEPT = 32;

function createAwakeClock({ now = () => Date.now(), jumpMs = JUMP_MS } = {}) {
  let last = null;
  const slept = []; // [{ from, to }] oldest first
  // What the oldest intervals were folded into when more than MAX_KEPT were held: their total, and where the last of them ended. Dropping an interval
  // must never make a later answer say MORE awake time, because that is a false silent mark: a span that starts before `foldedEnd` is charged the whole
  // folded total (at most the span's own part before `foldedEnd`), which can only overcount sleep, i.e. postpone a mark, by sleeps already taken.
  let foldedTotal = 0; let foldedEnd = -Infinity;
  return {
    // Call on every poll. -> the suspended ms this gap held (0 when it was an ordinary poll).
    tick(t = now()) {
      const gap = last === null ? 0 : t - last;
      if (gap > jumpMs) {
        slept.push({ from: last, to: t });
        if (slept.length > MAX_KEPT) { const d = slept.shift(); foldedTotal += d.to - d.from; foldedEnd = d.to; }
      }
      last = t;
      return gap > jumpMs ? gap : 0;
    },
    // Suspended ms inside [from, to].
    suspendedMs(from, to) {
      let n = from < foldedEnd ? Math.min(foldedTotal, foldedEnd - from) : 0;
      for (const s of slept) n += Math.max(0, Math.min(to, s.to) - Math.max(from, s.from));
      return n;
    },
    // Awake ms between two instants.
    awakeMs(from, to) { return Math.max(0, to - from - this.suspendedMs(from, to)); },
    // The instant at which `ms` of awake time have passed since `from`: the inverse of awakeMs, for a bound added to a past instant ("its last event plus the bound").
    afterAwake(from, ms) {
      let t = from; let left = ms;
      if (t < foldedEnd) { const awakeFolded = Math.max(0, (foldedEnd - t) - Math.min(foldedTotal, foldedEnd - t)); if (awakeFolded >= left) return t + left; left -= awakeFolded; t = foldedEnd; }
      for (const s of slept) {
        if (s.to <= t) continue;
        const start = Math.max(t, s.from);
        if (start - t >= left) return t + left;
        left -= start - t; t = s.to;
      }
      return t + left;
    },
    intervals: () => slept.map((s) => ({ ...s })),
  };
}

// Ticks `clock` once a second from a timer of its own, whatever the process is awaiting: a pass that takes a minute, a slow store or a long poll interval is
// then never mistaken for the host sleeping, and only a real gap in the process's own timers is. The timer is unref'd (it never keeps the process alive); the
// caller stops it where it stops the thing it serves. `setTimer` and `clearTimer` are test seams. -> { stop }
function keepTicking(clock, { now = () => Date.now(), everyMs = 1000, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  clock.tick(now());
  const handle = setTimer(() => clock.tick(now()), everyMs);
  if (handle && typeof handle.unref === 'function') handle.unref();
  return { stop() { clearTimer(handle); } };
}

module.exports = { createAwakeClock, keepTicking, JUMP_MS, MAX_KEPT };
