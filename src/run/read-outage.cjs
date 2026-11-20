'use strict';
// read-outage.cjs — the interactive publisher's answer to a store it cannot read (silent-stall audit C4, B7). Every wake the publisher derives
// needs a read, and its heartbeat goes on whether or not they work, so a wedged owner pipe left the mod a live publisher and the orchestrator silence.
// `observe` wraps the core the publisher hands its watchers: each call is bounded (a call that does not answer in `boundMs` is a failure, code
// E_READ_TIMEOUT, so a hang is not a pass that never ends) and every failure is noted by the call's name and its error code, never its message.
// `createOutage` turns the polls into the wake: a poll in which any read failed is a failed poll; failed polls in a row from `since` are an outage. Once it has lasted the stall
// threshold ONE wake is queued, then again on stall-remind.cjs's schedule; the wake needs no store read to build or deliver (name, code and span only), its id is
// the outage's own (its start) and stable, and a poll in which every read worked ends the outage (a later one is a new wake with a new id). No wake says it is over.

const SQ = require('./stall-quiet.cjs');
const RM = require('./stall-remind.cjs');

const READ_BOUND_MS = 10000;
const NAMES_MAX = 2;

const isPlain = (o) => !!o && typeof o === 'object' && (Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null);
const codeOf = (e) => String((e && (e.code || e.name)) || 'ERR').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 24) || 'ERR';

// -> { core, begin(), end() } : `core` the wrapped view; end() -> [{ name, code }] of the failures since begin().
function observe(core, { boundMs = READ_BOUND_MS, after = (ms, fn) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; }, cancel = clearTimeout } = {}) {
  let failed = [];
  const note = (name, e) => { if (!failed.some((f) => f.name === name)) failed.push({ name, code: codeOf(e) }); };
  const call = (name, fn, self, args) => {
    let r;
    try { r = fn.apply(self, args); } catch (e) { note(name, e); throw e; }
    if (!r || typeof r.then !== 'function') return r;
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = after(boundMs, () => { if (done) return; done = true; const e = Object.assign(new Error('read timed out'), { code: 'E_READ_TIMEOUT' }); note(name, e); reject(e); });
      r.then((v) => { if (done) return; done = true; cancel(timer); resolve(v); }, (e) => { if (done) return; done = true; cancel(timer); note(name, e); reject(e); });
    });
  };
  const wrap = (obj, prefix) => new Proxy(obj, {
    get(t, k) {
      const v = t[k];
      if (typeof k !== 'string') return v;
      const name = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'function') return (...a) => call(name, v, t, a);
      return isPlain(v) ? wrap(v, name) : v;
    },
  });
  // Any object is wrapped at the top: the real Core is a class instance whose namespaces are plain objects.
  return { core: core && typeof core === 'object' ? wrap(core, '') : core, begin: () => { failed = []; }, end: () => failed };
}

// `now` is injected. poll(failures) once a poll: failures = the poll's [{ name, code }] -> [] or [the wake's event].
function createOutage({ runId, now = Date.now }) {
  let since = null, slot = -1;
  const text = (span, fails) => {
    const what = fails.slice(0, NAMES_MAX).map((f) => `${f.name} ${f.code}`).join(', ') + (fails.length > NAMES_MAX ? ` +${fails.length - NAMES_MAX}` : '');
    return `belay: cannot read its store for ${Math.round(span / 1000)}s (${what}); no wake can be derived until it can. The store owner may be wedged.`;
  };
  function poll(fails) {
    if (!fails.length) { since = null; slot = -1; return []; }
    const t = now();
    if (since === null) since = t;
    const span = t - since, th = SQ.thresholdMs();
    const reminding = th === SQ.STALL_WAKE_MS; // the schedule is the stall wake's: only at its real marks
    const idx = span < th ? -1 : reminding ? Math.max(0, RM.indexOf(span)) : 0;
    if (idx < 0 || idx <= slot) return [];
    slot = idx;
    return [{ event: 'read_outage', worker_id: `read-outage:${runId}:${since}${idx ? `:r${idx}` : ''}`, turn: 0, seq: 0, text: text(span, fails) }];
  }
  return { poll };
}

module.exports = { observe, createOutage, READ_BOUND_MS };
