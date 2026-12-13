// The wake mod's logic, kept free of the mod API so that Node tests import it (ADR 0037 amendment 5).
// Plain ES module with no globals beyond the language's own (a mod's environment has no Node, so no Buffer).

export const PLUGIN_NAME = 'belay'
// Claude Code's frame around a submitted wake adds 174 B plus the plugin name; the whole must stay under
// 400 B (wake2 VERDICTS, wake_text_215_kept), so the text is at most 226 B minus the name's length.
export const FRAME_BUDGET = 226

// UTF-8 length of one code point.
const cpBytes = (cp) => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4)

export function byteLength(s) {
  let n = 0
  for (const ch of String(s)) n += cpBytes(ch.codePointAt(0))
  return n
}

export const maxTextBytes = (name = PLUGIN_NAME) => FRAME_BUDGET - byteLength(name)

// Cuts `text` to at most `max` UTF-8 bytes, on a character boundary.
export function capText(text, max = maxTextBytes()) {
  let n = 0
  let out = ''
  for (const ch of String(text)) {
    n += cpBytes(ch.codePointAt(0))
    if (n > max) break
    out += ch
  }
  return out
}

// belay-run.json -> the config the mod acts on, or null. A watching session has no such file, and a file
// whose role is not the orchestrator's activates nothing.
export function activeConfig(jsonText) {
  let c
  try { c = JSON.parse(jsonText) } catch { return null }
  if (!c || c.role !== 'orchestrator') return null
  for (const k of ['run_id', 'data_dir', 'belay_cli', 'node', 'orchestrator_dir', 'wake_nonce']) {
    if (typeof c[k] !== 'string' || !c[k]) return null
  }
  return c
}

export const streamArgv = (c) => [c.node, c.belay_cli, 'wake-stream', '--run', c.run_id, '--nonce', c.wake_nonce, '--data', c.data_dir]
export const deliveredPath = (c) => `${String(c.orchestrator_dir).split('\\').join('/')}/wakes-delivered.jsonl`

// One line from wake-stream -> { kind: 'wake', id, text } | { kind: 'hb' } | { kind: 'ignore' }.
export function parseLine(line) {
  let o
  try { o = JSON.parse(line) } catch { return { kind: 'ignore' } }
  if (!o || typeof o !== 'object') return { kind: 'ignore' }
  if (typeof o.id === 'string' && o.id && typeof o.text === 'string' && o.text) return { kind: 'wake', id: o.id, text: o.text }
  if (typeof o.hb === 'number') return { kind: 'hb' }
  return { kind: 'ignore' }
}

// wakes-delivered.jsonl -> the Set of ids it names. A torn or foreign line is skipped.
export function parseDelivered(fileText) {
  const ids = new Set()
  for (const l of String(fileText || '').split('\n')) {
    if (!l) continue
    try { const o = JSON.parse(l); if (o && typeof o.id === 'string') ids.add(o.id) } catch { /* skip */ }
  }
  return ids
}

export const errorsPath = (c) => `${String(c.orchestrator_dir).split('\\').join('/')}/wake-errors.jsonl`
// A wake a user's hook dropped carries the reason: it names the id (so a replay is not submitted again) but is not a delivery.
export const deliveredLine = (id, at, dropped) => `${JSON.stringify(dropped ? { id, at, dropped } : { id, at })}\n`

// Splits a stream of chunks into whole lines; the unfinished tail waits for the next chunk.
export function lineSplitter() {
  let buf = ''
  return (chunk) => {
    buf += chunk
    const out = []
    let i
    while ((i = buf.indexOf('\n')) >= 0) { out.push(buf.slice(0, i)); buf = buf.slice(i + 1) }
    return out
  }
}

// The decision for one parsed line: 'submit' (record, then submit), 'skip' (id already delivered), 'none'.
export const decide = (parsed, delivered) => (parsed.kind !== 'wake' ? 'none' : delivered.has(parsed.id) ? 'skip' : 'submit')

// Only a missing file means "nothing delivered yet". Any other failure to read it (a sharing violation, a lock, EBUSY, EPERM)
// says nothing about what was delivered.
export const isMissing = (e) => !!e && (e.code === 'ENOENT' || /\bENOENT\b|no such file/i.test(String(e.message || '')))

// The delivered file's text for createDelivery's `initial`: '' when the file is missing, its text when it reads, and after
// `tries` failed reads (a pause of `delayMs`, doubling, between them) null: the caller must not deliver or write on null.
export async function readDelivered({ read, sleep, tries = 4, delayMs = 250 }) {
  for (let i = 0; i < tries; i += 1) {
    try { return String(await read()) } catch (e) {
      if (isMissing(e)) return ''
      if (i < tries - 1) await sleep(delayMs * (2 ** i))
    }
  }
  return null
}

// Claude Code's refusal of a submit made while no session is bound in its process (the text 2.1.293 gives: "$.prompt.submit is not
// available in this mode: no session is bound in this process ..."). Nothing was submitted. Only that clause counts: another mode
// refusal is permanent and is not held.
export const isUnboundSubmit = (message) => /no session is bound/i.test(String(message || ''))
// A claimed wake (a halting exception, or a worker death under a plan) carries its delivery key as a `(ref ...)` (wake-pipe.cjs) that
// ends the text or is followed only by the digest rider (" | belay did: ..."), which the publisher appends after the ref.
// ADR 0074 amendment 1 delivers exactly these at least once.
export const isClaimedWake = (text) => / \(ref [0-9a-f]{8}\)( \| |$)/.test(String(text || ''))
// While a wake is held, the mod tries again at most this far apart, so a session that comes back gets it within seconds.
export const HELD_RETRY_MS = 5000
// The status line the mod pins while wakes are held. '' when none is held.
export const heldNotice = (n) => (n > 0 ? `belay: ${n} wake${n === 1 ? '' : 's'} not delivered: Claude Code says no session is open in this window; ${n === 1 ? 'it is' : 'they are'} sent when it is back` : '')
// The wake stream sends a heartbeat as soon as it connects, so a connect that ends without one line reached no publisher. After this
// many in a row the mod says so on its status line, once, until a line arrives again.
export const DOWN_AFTER_CONNECTS = 2
export const downNotice = () => 'belay: the wake channel is down: this session is not being woken when workers finish, halt or die. belay keeps trying to reconnect; until this line clears, check on the run yourself'
// A claimed wake whose submit failed for any reason but an unbound session is retried beside the line, on its own clock: 1 s, doubling,
// capped at 30 s, never given up while the module is loaded. `failed` is how many retries have already failed (0 before the first).
export const RETRY_MIN_MS = 1000
export const RETRY_MAX_MS = 30000
export const nextRetryMs = (failed) => Math.min(RETRY_MIN_MS * (2 ** Math.max(0, Math.min(failed, 20))), RETRY_MAX_MS)
// The status line while claimed wakes are being retried; `error` is the submit's, cut to 60 bytes. '' when none is.
export const retryNotice = (n, error) => (n > 0 ? `belay: ${n} wake${n === 1 ? '' : 's'} not delivered: Claude Code refused the submit (${capText(String(error || 'unknown error'), 60)}); belay keeps trying, waiting longer each time (up to 30 s). Until this clears, check on the run yourself` : '')
// The status line after Claude Code dropped wakes for good (a hook of the user's, or its own reason, named in the text); cleared when a wake enters again. '' when none was.
export const droppedNotice = (n, reason) => (n > 0 ? `belay: ${n} wake${n === 1 ? '' : 's'} dropped by Claude Code (${capText(String(reason || 'no reason given'), 60)}); the orchestrator was not told. Check on the run yourself` : '')
// How long the scheduler waits before it calls retryPending again, or null when nothing is waiting. `backoffMs` paces held and unwritten
// wakes (at most HELD_RETRY_MS while one is held); `dueIn` is the time until the earliest retry of a failed submit, or null.
export function nextPause({ backoffMs, held = 0, waiting = false, dueIn: due = null }) {
  const dueIn = held > 0 ? null : due // no retry is submitted while a wake is held, so a due one must not spin the scheduler
  const a = waiting ? Math.min(backoffMs, held > 0 ? HELD_RETRY_MS : RETRY_MAX_MS) : null
  if (a === null) return dueIn === null ? null : Math.max(0, dueIn)
  return dueIn === null ? a : Math.max(0, Math.min(a, dueIn))
}
// The one pending timer of the retry scheduler. `plan(now, pause)` answers null when nothing is to be armed (no pause, or a timer already
// armed to fire no later than this one) and otherwise { gen, ms }: arm a timer of `ms` and pass `gen` to `fire` when it goes off. A pause that
// would fire earlier than the armed timer re-arms (a held wake, or a second failed wake with its own 1 s clock, must not wait for a long
// timer); the older timer then fires with a stale `gen` and does nothing. `fire(gen)` is true for the current timer only, and only when
// no retryPending of the caller is still queued or running: at most one is on the caller's chain at a time, so a line that arrives waits
// behind at most one slow retry submit. The caller calls `done()` when that retryPending has finished, then plans again.
export function createTimerPlan() {
  let gen = 0
  let at = null
  let queued = false
  return {
    plan(now, pause) {
      if (pause === null || pause === undefined) return null
      const want = now + Math.max(0, pause)
      if (at !== null && at <= want) return null
      gen += 1
      at = want
      return { gen, ms: Math.max(0, pause) }
    },
    fire(g) { if (g !== gen || at === null) return false; at = null; if (queued) return false; queued = true; return true },
    done() { queued = false },
  }
}
// How long, in words a toast can carry.
const spell = (ms) => (ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3600000 ? `${Math.round(ms / 60000)} min` : `${(ms / 3600000).toFixed(1)} h`)
// The toast for claimed wakes delivered after their submit had failed (they were never held for want of a session).
export const retriedNotice = (n, longestMs) => `belay: ${n} wake${n === 1 ? '' : 's'} could not be submitted at first and went out after retrying for up to ${spell(longestMs)}`
// The toast once held wakes have gone out: the status line cannot be seen while the session is away, so this names what happened.
export const releasedNotice = (n, longestMs) => `belay: ${n} wake${n === 1 ? '' : 's'} held for up to ${spell(longestMs)} while no session was open in this window, delivered now`

// Delivery (ADR 0037 amendment 5 item 7, as amended), in the order the wakes came.
// - A claimed wake (isClaimedWake) is delivered at least once, as ADR 0074 amendment 1 accepts for halts and deaths: it is submitted
//   first and recorded after, so a crash or reload between the two delivers it again and its ref names the repeat. A record write that
//   fails is written again, never submitted again. A submit that fails (other than for an unbound session) is not recorded: it is retried
//   beside the line (1 s, doubling, capped at 30 s, never given up while this module is loaded), so later wakes go on being delivered. A
//   reload loses the retry; the publisher replays the line, the file does not name it, and it is submitted again with the same ref.
// - Every other wake is delivered at most once, as before: its id is recorded (memory and file) only after the write has succeeded,
//   and submitted only after that, so a crash between the two loses it but never duplicates it. A failed write submits nothing and is
//   tried again.
// - A submit Claude Code refuses because no session is bound (isUnboundSubmit) submitted nothing: the wake is held, first in line, and
//   every later wake waits behind it. A held at-most-once wake has its record taken back first (a crash between the record and the
//   take-back loses that wake, which is the at-most-once price). Any other submit failure of an at-most-once wake stays recorded and
//   is never re-run.
// `io` = { write(file, content) -> Promise, submit(text) -> Promise, log(entry) }; `initial` is the file's text. Each id is logged
// once per kind: the first hold, the delivery after a hold, a submit failure, a failed write.
export function createDelivery({ file, initial = '', io, now = () => Date.now(), cap = capText }) {
  let content = String(initial || '')
  const delivered = parseDelivered(content)
  const pending = new Map() // id -> text, in arrival order: a held (or unwritten) wake first, then every wake that came behind it
  const held = new Map() // id -> when it was first held, for the ids in pending refused for want of a bound session
  const unrecorded = new Set() // claimed wakes submitted whose record write failed: written again, never submitted again
  const retry = new Map() // id -> { text, retries, nextAt, since, error }: claimed wakes whose submit failed, retried beside the line
  const logged = new Set()
  // A submit that resolves `{ drop: reason }` was dropped by a hook of the user's: the prompt did not enter. Any other value (no `drop`
  // key, nothing at all: an older Claude Code) is a delivery, as before.
  const hookDrops = { n: 0, reason: null } // wakes dropped for good since a wake last entered
  const droppedRows = new Map() // id -> reason, written on the id's row
  const isDrop = (r) => r !== null && typeof r === 'object'
  let released = { n: 0, longestMs: 0 } // held wakes delivered since the last takeReleased
  let retried = { n: 0, longestMs: 0 } // retried wakes delivered since the last takeRetried
  const logOnce = (id, stage, entry) => {
    if (logged.has(`${stage}:${id}`)) return
    logged.add(`${stage}:${id}`)
    try { io.log({ at: now(), id, stage, ...entry }) } catch { /* nowhere to log */ }
  }
  const write = async (id, next) => {
    try { await io.write(file, next) } catch (e) { logOnce(id, 'write', { error: String((e && e.message) || e) }); return false }
    content = next
    return true
  }
  const record = async (id) => { if (await write(id, content + deliveredLine(id, now(), droppedRows.get(id)))) unrecorded.delete(id); else unrecorded.add(id) }
  // A wake dropped for good (an unclaimed one at once, a claimed one on its second drop): it names the id so it is not submitted again,
  // says why on its row, and is said on the status line. The caller writes the row.
  const finalDrop = (id, reason) => {
    pending.delete(id); held.delete(id); delivered.add(id)
    droppedRows.set(id, reason)
    hookDrops.n += 1; hookDrops.reason = reason
    logOnce(id, 'dropped-final', { reason })
  }
  const done = new Map() // id -> how the flush that took it ended
  const hold = (id, error) => {
    const at = now()
    for (const w of pending.keys()) { if (!held.has(w)) held.set(w, at); logOnce(w, 'held', { held: true, error }) } // this one and everything behind it waits
    done.set(id, 'held')
  }
  const settle = (id, error) => {
    pending.delete(id)
    delivered.add(id)
    if (held.has(id)) { released.n += 1; released.longestMs = Math.max(released.longestMs, now() - held.get(id)); held.delete(id); logOnce(id, 'released', {}) }
    if (error !== null) logOnce(id, 'submit', { error })
    else hookDrops.n = 0 // a wake entered: the notice about dropped ones goes
    done.set(id, error !== null ? 'submit-failed' : 'submitted')
  }
  // null (it entered), the error text, or { dropped: reason } (a hook of the user's dropped it).
  const submit = async (text) => {
    try { const r = await io.submit(cap(text)); return r && typeof r.drop === 'string' ? { dropped: capText(r.drop, 60) } : null } catch (e) { return String((e && e.message) || e) }
  }
  // `dropped`: the wake was just dropped once by a hook; it is submitted once more when its first clock is due (RETRY_MIN_MS), and a second drop is final.
  const startRetry = (id, text, error, dropped = false) => {
    const since = held.has(id) ? held.get(id) : now()
    pending.delete(id)
    held.delete(id)
    retry.set(id, { text, retries: 0, nextAt: now() + nextRetryMs(0), since, error, dropped })
    logOnce(id, dropped ? 'dropped' : 'submit', dropped ? { reason: error, resent: true } : { error })
    done.set(id, 'retrying')
  }
  // Submits the oldest failed claimed wake that is due, and no more: one slow submit per call, so a line that arrived meanwhile is
  // delivered before the next retry (the scheduler asks again at once while another is due). Never while a wake is held (every submit
  // would be refused). A retry the session refuses as unbound becomes a held wake and goes first in line; any other failure waits longer.
  const walkRetry = async () => {
    for (const [id, r] of [...retry]) {
      if (held.size) return
      if (now() < r.nextAt) continue
      const error = await submit(r.text)
      if (isDrop(error) && !r.dropped) { // dropped by a hook of the user's: once more on the first clock, then final
        r.dropped = true; r.error = error.dropped; r.nextAt = now() + RETRY_MIN_MS
        logOnce(id, 'dropped', { reason: error.dropped, resent: true })
      } else if (isDrop(error)) {
        retry.delete(id)
        finalDrop(id, error.dropped)
        await record(id)
      } else if (error === null) {
        retry.delete(id)
        delivered.add(id)
        hookDrops.n = 0
        retried.n += 1
        retried.longestMs = Math.max(retried.longestMs, now() - r.since)
        logOnce(id, 'retried', { retries: r.retries })
        await record(id)
      } else if (isUnboundSubmit(error)) {
        retry.delete(id)
        const rest = [...pending]
        pending.clear()
        pending.set(id, r.text)
        for (const [k, v] of rest) pending.set(k, v)
        hold(id, error)
      } else {
        r.retries += 1
        r.error = error
        r.nextAt = now() + nextRetryMs(r.retries)
      }
      return
    }
  }
  const flush = async () => {
    for (const id of [...unrecorded]) await record(id)
    for (const [id, text] of [...pending]) {
      if (isClaimedWake(text)) {
        const error = await submit(text)
        if (error !== null && isUnboundSubmit(error)) return hold(id, error)
        if (isDrop(error)) { startRetry(id, text, error.dropped, true); continue }
        if (error !== null) { startRetry(id, text, error); continue }
        settle(id, null)
        // Only a submit that succeeded is recorded. A failed one reached no session: it is not recorded, and walkRetry submits it
        // again on its own clock, beside the line.
        await record(id)
        continue
      }
      const before = content
      if (!(await write(id, content + deliveredLine(id, now())))) { done.set(id, 'write-failed'); return } // tried again, in order
      const error = await submit(text)
      if (isDrop(error)) { // a hook of the user's dropped it: not delivered, not resent. Its row is rewritten to say so (a failed rewrite leaves the plain row)
        finalDrop(id, error.dropped)
        await write(id, before + deliveredLine(id, now(), error.dropped))
        done.set(id, 'dropped')
        continue
      }
      if (error !== null && isUnboundSubmit(error)) {
        await write(id, before) // take the record back; a failed take-back leaves it, and a reload would skip this wake
        return hold(id, error)
      }
      settle(id, error)
    }
  }
  const self = {
    delivered,
    pending,
    held,
    unrecorded,
    retry,
    // The error of the oldest wake still being retried, for the status line; null when none is.
    // A wake waiting for its one resend after a hook dropped it is not a refused submit and is left out of both.
    retryError() { for (const r of retry.values()) if (!r.dropped) return r.error; return null },
    retryCount() { let n = 0; for (const r of retry.values()) if (!r.dropped) n += 1; return n },
    // Wakes a user's hook dropped for good since a wake last entered, and the last reason. -> { n, reason }.
    hookDropped() { return { n: hookDrops.n, reason: hookDrops.reason } },
    // Milliseconds until the earliest retry is due (0 when overdue), or null when none is waiting.
    retryDueIn() { let at = null; for (const r of retry.values()) if (at === null || r.nextAt < at) at = r.nextAt; return at === null ? null : Math.max(0, at - now()) },
    // Held wakes delivered since the last call. -> { n, longestMs }.
    // Retried wakes delivered since the last call. -> { n, longestMs }.
    takeRetried() { const r = retried; retried = { n: 0, longestMs: 0 }; return r },
    takeReleased() { const r = released; released = { n: 0, longestMs: 0 }; return r },
    // Tries the held and unwritten wakes and the unwritten records again, in order; the caller schedules this while any is left.
    async retryPending() { await flush(); await walkRetry(); return pending.size + unrecorded.size + retry.size },
    // -> 'skip' (delivered before) | 'retrying' (a claimed wake whose submit failed: submitted again on its own clock) | 'held' or 'write-failed' (waits, first in line) | 'queued' (waits behind one of those) | 'submitted' | 'submit-failed' (never re-run).
    async deliver(id, text) {
      if (delivered.has(id)) return 'skip'
      if (retry.has(id)) return 'retrying' // a replay of a wake already being retried adds no submit
      if (!pending.has(id)) pending.set(id, text)
      done.delete(id)
      await flush()
      return done.get(id) || (held.has(id) ? 'held' : 'queued')
    },
  }
  return self
}
