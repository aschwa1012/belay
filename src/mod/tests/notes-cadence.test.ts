import { describe, expect } from 'claude-code/testing'
import { test, T0, RUN, NOTE_ID, boot, cmd, later, openPane, pane } from './support'

// The notes are read once a minute and after an action in the panel; the rounds between leave them out and what was read stands.
const flat = (s: string) => s.replace(/\s+/g, ' ')
const held = (n: number) => ({ run_id: RUN, events: n ? [{ kind: 'notes_held', ts: T0, run_id: RUN, count: n, unsupported: 0, by_project: { acme: n }, by_ground: { reported: n }, awaiting_operator: n, oldest_age_runs: 0 }] : [] })
const full = (wd: any) => wd.rounds.filter((r: any) => !r.argv.includes('--without-notes')).length

describe('the notes are read once a minute', () => {
  test('between two full reads the held note stands and nothing says not read; after a minute it is read again', async ($, on) => {
    const wd = await boot($, on, { leftOut: ['notes_held'], notices: held(1) })
    await openPane($, wd)
    const was = [full(wd), wd.rounds.length]
    wd.w.notices = held(0) // decided elsewhere
    await later(wd, 30000)
    expect(full(wd)).toBe(was[0]!)
    expect(wd.rounds.length).toBeGreaterThan(was[1]! + 3)
    let t = flat((await pane($)).text)
    expect(t).toContain('08954ec7')
    expect(t).toContain('NOTICES none') // not "notes not read"
    expect(t).not.toContain('list from')
    await later(wd, 35000)
    expect(full(wd)).toBe(was[0]! + 1)
    t = flat((await pane($)).text)
    expect(t).not.toContain('08954ec7')
  })

  const changed = { run_id: RUN, events: [{ kind: 'researcher_changed', ts: T0, run_id: RUN, worker_id: 'res-1', paths: ['of-the-first-run.js'], count: 1, workers: ['res-1'], command: 'git status' }] }
  test('a round still running when another run is watched leaves nothing of the first run behind', async ($, on) => {
    const wd = await boot($, on, { leftOut: ['researcher_changed'], notices: changed, slow: 1000 })
    await openPane($, wd)
    await later(wd, 8000)
    for (let i = 0; i < 60 && !(wd.stat.active > 0 && wd.attempts.at(-1)!.verb === 'transcript'); i += 1) await wd.clock.advance(250) // its notices are read
    expect(wd.stat.active).toBe(1)
    wd.w.runId = 'r-B'
    wd.w.notices = { run_id: 'r-B', events: [] }
    await cmd($, 'belay', 'watch r-B')
    await later(wd, 2000)
    expect((await pane($)).text).not.toContain('of-the-first-run')
    await later(wd, 6000)
    const t = (await pane($)).text
    expect(t).toContain('r-B')
    expect(t).not.toContain('of-the-first-run')
  })

  test('the round that finds the run ended is followed at once by one that reads the notes', async ($, on) => {
    const wd = await boot($, on, { leftOut: ['researcher_changed'], notices: held(0) })
    await openPane($, wd)
    wd.w.ended = T0
    wd.w.orchDisplay = 'done'
    wd.w.notices = changed
    await later(wd, 8000)
    expect((await pane($)).text).toContain('of-the-first-run')
  })

  test('a note settled in the panel is gone on the next tick, not a minute later', async ($, on) => {
    const wd = await boot($, on, { leftOut: ['notes_held'], notices: held(1) })
    await openPane($, wd)
    await later(wd, 6000)
    const { ui } = await pane($)
    await ui.press({ key: `note:${NOTE_ID}` })
    await ui.press({ key: `archive-${NOTE_ID}` })
    await ui.press({ key: `why:wrong-${NOTE_ID}` })
    wd.w.notices = held(0)
    await ui.press({ key: `commit:${NOTE_ID}` })
    await later(wd, 2000)
    expect(wd.settled.length).toBe(1)
    expect(flat((await pane($)).text)).not.toContain('08954ec7')
  })
})
