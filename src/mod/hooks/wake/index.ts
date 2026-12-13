import type { Register } from 'claude-code'
import { activeConfig, streamArgv, deliveredPath, errorsPath, parseLine, createDelivery, lineSplitter, decide, readDelivered, heldNotice, retryNotice, retriedNotice, droppedNotice, nextPause, createTimerPlan, releasedNotice, downNotice, HELD_RETRY_MS, DOWN_AFTER_CONNECTS } from './core.mjs'

// ADR 0037 amendment 5 decision 3. Thin: it decides nothing. It starts `belay wake-stream` (a child the
// engine kills on reload and at exit), and for each wake line submits the text and records the id in a file outside this copy, in
// order: a claimed wake (a halt or a death) at least once, every other wake at most once (core.mjs createDelivery). A session with no
// belay-run.json naming the orchestrator role (a watching session) does nothing. A delivered file that cannot be read (anything but a
// missing file) starts nothing and is read again later: it is never taken for "nothing delivered". A wake Claude Code refuses because
// no session is bound in its process is held, said on this plugin's status line, and tried again every few seconds ahead of every
// later wake; a claimed wake whose submit failed for another reason is tried again on its own clock (1 s, doubling, at most 30 s) beside the line and said on the status line; a toast says how many were held and for how long once they have gone out. A wake stream that keeps ending without a
// line is said on the same status line until one arrives. One delivery per module load: a
// session.start that fires again in the same load starts nothing.
export const registerWake = (on: Parameters<Register>[0]): void => {
  let active = false
  // The matcher keeps this apart from the panel's own unmatched session.start hook (one per module is allowed).
  on('session.start', { isInteractive: true }, async ($, e, next) => {
    const started = await next(e)
    let cfg
    try { cfg = activeConfig(await $.fs.read(`${$.plugin.root}/belay-run.json`)) } catch { return started }
    if (!cfg || active) return started
    active = true
    const file = deliveredPath(cfg)
    const errFile = errorsPath(cfg)
    let errors = ''
    const log = (entry: unknown) => { errors += `${JSON.stringify(entry)}\n`; void Promise.resolve($.fs.write(errFile, errors)).catch(() => undefined) }
    const sleep = (ms: number) => new Promise<void>((r) => { $.clock.after(ms, () => r()) })
    const begin = async (attempt: number): Promise<void> => {
      const content = await readDelivered({ read: () => $.fs.read(file), sleep })
      if (content === null) { // unreadable, not missing: deliver nothing and write nothing, try again later
        try { log({ at: Date.now(), stage: 'read', error: 'the delivered-wakes file could not be read; nothing is delivered until it can' }) } catch { /* nowhere to log */ }
        $.clock.after(Math.min(5000 * (2 ** attempt), 60000), () => { void begin(attempt + 1) })
        return
      }
      const delivery = createDelivery({
        file, initial: content,
        io: {
          write: (f: string, c: string) => $.fs.write(f, c),
          submit: (text: string) => $.prompt.submit({ text }),
          log,
        },
      })
      const delivered = delivery.delivered
      let chain: Promise<void> = Promise.resolve()
      let gotLine = false
      const timer = createTimerPlan()
      let retryMs = 1000
      // Held wakes are said on this plugin's status line, and cleared once they are sent, with a toast saying so.
      // A wake stream that keeps ending without one line (it cannot be started, or reaches no publisher) is said there too, ahead of
      // the held count, and cleared when a line arrives again.
      let shown = ''
      let emptyConnects = 0
      const showHeld = (): void => {
        const out = delivery.takeReleased()
        if (out.n) { try { $.ui.toast(releasedNotice(out.n, out.longestMs)) } catch { /* no surface: the status line below still clears */ } }
        const back = delivery.takeRetried()
        if (back.n) { try { $.ui.toast(retriedNotice(back.n, back.longestMs)) } catch { /* no surface */ } }
        const n = delivery.held.size
        const r = delivery.retryCount()
        const d = delivery.hookDropped()
        const said = emptyConnects >= DOWN_AFTER_CONNECTS ? downNotice() : n ? heldNotice(n) : r ? retryNotice(r, delivery.retryError()) : droppedNotice(d.n, d.reason)
        if (said === shown) return
        shown = said
        try { $.ui.status(said || undefined) } catch { /* no surface to pin it on right now: the next change tries again */ shown = '?' }
      }
      // A held wake, or a record whose write failed, is tried again with a growing pause (at most a few seconds while one is held). A claimed
      // wake whose submit failed is tried again on its own clock (1 s, doubling, at most 30 s), beside the line.
      const waiting = (): boolean => delivery.pending.size > 0 || delivery.unrecorded.size > 0
      const scheduleRetry = (): void => {
        const due = timer.plan(Date.now(), nextPause({ backoffMs: retryMs, held: delivery.held.size, waiting: waiting(), dueIn: delivery.retryDueIn() }))
        if (!due) return
        $.clock.after(due.ms, () => {
          if (!timer.fire(due.gen)) return // a sooner timer replaced this one, or a retry is still on the chain
          chain = chain.then(() => delivery.retryPending()).then(() => undefined, () => undefined).then(() => {
            timer.done()
            showHeld()
            retryMs = waiting() ? Math.min(retryMs * 2, delivery.held.size ? HELD_RETRY_MS : 30000) : 1000
            scheduleRetry()
          })
        })
      }
      const connect = async (): Promise<void> => {
        const split = lineSplitter()
        try {
          for await (const chunk of $.process.spawn({ argv: streamArgv(cfg) })) {
            if (chunk.stream !== 'stdout') continue
            for (const line of split(chunk.text)) {
              gotLine = true
              if (emptyConnects) { emptyConnects = 0; showHeld() }
              const p = parseLine(line)
              if (p.kind === 'wake' && decide(p, delivered) === 'submit') {
                const { id, text } = p
                chain = chain.then(() => delivery.deliver(id, text)).then(() => undefined, () => undefined).then(() => { showHeld(); scheduleRetry() })
              }
            }
          }
        } catch { /* the client is gone; the loop below decides */ }
      }
      let wait = 5000
      const loop = async (): Promise<void> => {
        gotLine = false
        await connect()
        await chain
        if (!gotLine) { emptyConnects += 1; showHeld() }
        wait = gotLine ? 5000 : Math.min(wait * 2, 60000)
        $.clock.after(wait, () => { void loop() })
      }
      void loop()
    }
    void begin(0)
    return started
  })
}
