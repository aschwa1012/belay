import { describe, expect } from 'claude-code/testing'
import { test } from './support'
import { T0, RUN, boot, cmd, later, pane, openPane, words, leaves, colours } from './support'

// The memory line and its one write action (ADR 0036 amendment, proposed): the Opus archive review, started only by two presses, of two
// buttons, through a short launcher that detaches the review so a reload of the panel cannot orphan it. These tests prove the line, the
// confirm, the launch, the cancels, the review's state read back from belay (it survives a reload), and that nothing else can reach it.
const held = (n = 3, by: Record<string, number> = { acme: n }, unsupported = 0) => ({ kind: 'notes_held', ts: T0, run_id: RUN, count: n, unsupported, by_project: by, oldest_age_runs: 2, command: 'belay memory review' })
const running = (pid_alive = true) => ({ kind: 'review_running', ts: T0, run_id: RUN, project: 'acme', pid: 77, job: 'archreview-r-1', claim_id: 'me-1', pid_alive })
const ended = (ok: boolean, text: string) => ({ kind: 'review_ended', ts: T0, run_id: RUN, project: 'acme', ok, code: ok ? null : 'E_ARGS', text, job: 'archreview-r-1', claim_id: 'me-1' })
const notices = (...events: unknown[]) => ({ run_id: RUN, events })

describe('the review acts for the watched run only when it must', () => {
  const started = { exitCode: 0, stdout: JSON.stringify({ started: true, project: 'acme', run_id: 'r-1', pid: 4242, job: 'archreview-r-1', claim_id: 'me-1' }), stderr: '' }
  const notFound = (live: string | null) => ({ exitCode: 1, stdout: '', stderr: JSON.stringify({ error: { code: 'E_NOT_FOUND', message: 'the only run with notes on is live', live_run: live } }, null, 2) })
  const press = async ($: any, on: any, w: object) => {
    const wd = await boot($, on, { notices: notices(held(3)), ...w })
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: 'review-ask' })
    await later(wd, 1000)
    await ui.press({ key: 'review' })
    await later(wd, 100)
    return wd
  }
  const tail = (argv: string[]) => argv.slice(argv.indexOf('memory'))
  test('the first launch has no --run, and nothing else when it answers', async ($, on) => {
    const wd = await press($, on, { launchers: [started] })
    expect(wd.spawned.length).toBe(1)
    expect(tail(wd.spawned[0]!)).toEqual(['memory', 'review', '--project', 'acme', '--start', '--json'])
  })
  test('E_NOT_FOUND with live_run is retried once with --run <the watched run>', async ($, on) => {
    const wd = await press($, on, { launchers: [notFound('r-7f3a'), started] })
    expect(wd.spawned.length).toBe(2)
    expect(tail(wd.spawned[0]!)).toEqual(['memory', 'review', '--project', 'acme', '--start', '--json'])
    expect(tail(wd.spawned[1]!)).toEqual(['memory', 'review', '--project', 'acme', '--start', '--run', RUN, '--json'])
    expect(wd.toasts.at(-1)).toContain('started: pid 4242')
  })
  test('the retry is made once: a second E_NOT_FOUND ends it with the refusal', async ($, on) => {
    const wd = await press($, on, { launchers: [notFound('r-7f3a')] })
    expect(wd.spawned.length).toBe(2)
    expect(wd.toasts.at(-1)).toContain('E_NOT_FOUND')
  })
  test('E_NOT_FOUND without a live_run, and any other error, is not retried', async ($, on) => {
    const a = await press($, on, { launchers: [notFound(null)] })
    expect(a.spawned.length).toBe(1)
    expect(a.toasts.at(-1)).toContain('the review was not started')
  })
  test('E_NOT_FOUND naming another live run is not retried: the refusal is shown as it is', async ($, on) => {
    const wd = await press($, on, { launchers: [notFound('r-another')] })
    expect(wd.spawned.length).toBe(1)
    expect(wd.toasts.at(-1)).toContain('E_NOT_FOUND')
  })
  test('a rejected or timed-out first launch is not retried and says the outcome is unknown', async ($, on) => {
    const wd = await press($, on, { launcherReject: 'timed out' })
    expect(wd.spawned.length).toBe(1)
    expect(wd.toasts.at(-1)).toContain('unknown')
    expect(wd.toasts.at(-1)).toContain('timed out')
  })
  test('a live run whose close waits says so, with the CLI note', async ($, on) => {
    const waits = { exitCode: 0, stdout: JSON.stringify({ started: true, project: 'acme', pid: 7, job: 'j', run_live: true, close_waits: true, closing_note: 'the close of this run waits for the review' }), stderr: '' }
    const wd = await press($, on, { launchers: [waits] })
    expect(wd.toasts.at(-1)).toContain('started: pid 7')
    expect(wd.toasts.at(-1)).toContain("this run's close waits for it")
    expect(wd.toasts.at(-1)).toContain('note: the close of this run waits for the review')
    expect(wd.toasts.at(-1)).not.toContain('warning')
  })
  test('an older CLI closing_warning is still shown, and says nothing of waiting', async ($, on) => {
    const old = { exitCode: 0, stdout: JSON.stringify({ started: true, project: 'acme', pid: 7, job: 'j', closing_warning: 'this run is live; its close cuts the review off' }), stderr: '' }
    const wd = await press($, on, { launchers: [old] })
    expect(wd.toasts.at(-1)).toContain('warning: this run is live; its close cuts the review off')
    expect(wd.toasts.at(-1)).not.toContain('close waits')
  })
  test('a warning the launcher returns is in the toast', async ($, on) => {
    const warned = { exitCode: 0, stdout: JSON.stringify({ started: true, project: 'acme', pid: 7, job: 'j', closing_warning: 'this run is live; its close cuts the review off' }), stderr: '' }
    const wd = await press($, on, { launchers: [warned] })
    expect(wd.toasts.at(-1)).toContain('warning: this run is live; its close cuts the review off')
  })
})

describe('notes held for the archive reviewer', () => {
  test('the count line names the count, the oldest wait in runs and the projects, and a clean store shows none', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(3)) })
    await openPane($, wd)
    const { text } = await pane($)
    expect(text).toContain('NOTES  3 held') // the heading carries the count
    expect(text).toContain('oldest 2 runs · acme') // the detail line does not repeat it
    expect(text).toContain('review the held notes')
  })

  test('the plain line says how long the oldest held note has waited', async ($, on) => {
    const wd = await boot($, on, { notices: notices({ ...held(3), oldest_at: T0 - 2 * 3600000 + 5 * 60000 }) })
    await openPane($, wd)
    expect((await pane($)).text).toMatch(/oldest 2 runs · acme · oldest waited [0-9]h[0-9][0-9]m/) // 2h05m at the first render, the clock moves a little while it boots
  })

  test('a run that tripped the circuit breaker is flagged on the held line, briefly', async ($, on) => {
    const wd = await boot($, on, { notices: notices({ ...held(7, { acme: 7 }), oldest_at: T0 - 30000 }, { kind: 'run_disputed', ts: T0, run_id: RUN, disputed_run: 'r-breaker-9', project: 'acme', disputed: 7, limit: 5, command: 'belay memory review' }) })
    await openPane($, wd)
    expect((await pane($)).text).toContain(' · run r-breake disputed 7: review')
  })

  test('the by-ground line says it too', async ($, on) => {
    const wd = await boot($, on, { notices: notices({ ...{ ...held(4), by_ground: { reported: 3, same_claim: 1 } }, oldest_at: T0 - 90000 }) })
    await openPane($, wd)
    expect((await pane($)).text).toMatch(/NOTES  4 held[\s\S]*3 reported wrong, 1 duplicate · oldest waited [0-9]m/)
  })

  test('queued notes (reports past the breaker, hiding nothing) are named apart from the held ones, in the heading and the detail', async ($, on) => {
    const wd = await boot($, on, { notices: notices({ ...{ ...held(4), queued: 1, by_ground: { reported: 2, same_claim: 1 } }, oldest_at: T0 - 90000 }) })
    await openPane($, wd)
    expect((await pane($)).text).toMatch(/NOTES  3 held, 1 queued[\s\S]*2 reported wrong, 1 duplicate; 1 queued past the breaker · oldest waited [0-9]m/)
  })

  test('only queued notes: the heading and the detail say queued, not held', async ($, on) => {
    const wd = await boot($, on, { notices: notices({ ...held(2), queued: 2, oldest_at: T0 - 90000 }) })
    await openPane($, wd)
    expect((await pane($)).text).toMatch(/NOTES  0 held, 2 queued[\s\S]*2 queued past the breaker · oldest 2 runs/)
  })

  test('the unsupported line says it too', async ($, on) => {
    const wd = await boot($, on, { notices: notices({ ...held(3, { acme: 3 }, 3), oldest_at: T0 - 30000 }) })
    await openPane($, wd)
    expect((await pane($)).text).toMatch(/3 unsupported · oldest 2 runs · acme · oldest waited ([0-9]+s|[0-9]m)/)
  })

  test('unsupported notes are counted apart from the holds that carry a warning, and the same button reviews both', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(8, { acme: 8 }, 3)) })
    await openPane($, wd)
    const { text } = await pane($)
    expect(text).toContain('5 wrong or duplicate · 3 unsupported · oldest 2 runs · acme')
    expect(text).toContain('review the held notes')
  })

  test('only unsupported notes: the line says so alone', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(3, { acme: 3 }, 3)) })
    await openPane($, wd)
    const { text } = await pane($)
    expect(text).toContain('3 unsupported · oldest 2 runs')
    expect(text).not.toContain('held as wrong')
  })

  test('with nothing held the pane has no memory line and no button', async ($, on) => {
    const wd = await boot($, on, { notices: notices() })
    await openPane($, wd)
    expect((await pane($)).text).not.toContain('held for review')
  })

  test('a repeated press of the review button starts nothing, at any pace: the start is another button, after it', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(3)) })
    await openPane($, wd)
    const { ui } = await pane($)
    for (const gap of [30, 30, 400, 800, 1500, 1500, 3000, 30, 30]) { await ui.press({ key: 'review-ask' }); await later(wd, gap) }
    expect(wd.spawned).toEqual([])
    // Claude Code keeps the mark at its place in the Tab order when the row changes, so the button at that place must be the cancel, and no line above it may move.
    const rows = leaves(await ui.drawn())
    const at = rows.indexOf('  ▸ cancel')
    expect(rows.indexOf('  ▸ start the review')).toBeGreaterThan(at)
    await ui.press({ key: 'review-ask' })
    expect(leaves(await ui.drawn()).indexOf('  ▸ review the held notes')).toBe(at)
    await expect(ui.press({ key: 'review' })).rejects.toThrow() // no question, no start button
  })

  test('the first press asks (count, the question, cost unknown) and starts nothing; the start button runs the one launcher', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(3)) })
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: 'review-ask' })
    expect(wd.spawned).toEqual([])
    const asked = words(await ui.drawn())
    expect(asked).toContain('3 notes held in acme')
    expect(asked).toContain('dispatch the Opus archive reviewer?')
    expect(asked).toContain('cost: measured after first run')
    for (let i = 0; i < 4; i++) { await ui.press({ key: 'review' }); await later(wd, 900) } // each too soon after the one before
    expect(wd.spawned).toEqual([])
    expect(wd.toasts.at(-1)).toContain('too soon')
    await later(wd, 100)
    await ui.press({ key: 'review' })
    await later(wd, 10)
    expect(wd.spawned.length).toBe(1)
    const argv = wd.spawned[0]!
    expect(argv.slice(argv.indexOf('memory'), argv.indexOf('memory') + 5)).toEqual(['memory', 'review', '--project', 'acme', '--start'])
    expect(wd.spawned[0]).toContain('--json') // the real argv path: belay prints JSON, and the toast is the parsed line
    expect(wd.toasts).toContain('belay: archive review of acme started: pid 4242, job archreview-r-1')
    expect(wd.toasts.some(t => t.includes('{'))).toBe(false)
    expect(wd.ran.some(a => a.includes('review'))).toBe(false) // never through the read rounds
  })

  test('a launcher that refuses or fails is toasted with its exit code and first line, so the press never ends in silence', async ($, on) => {
    const launcher = { exitCode: 1, stdout: JSON.stringify({ error: { code: 'E_BUSY', message: 'an archive review of acme is already running (pid 77, job archreview-r-1)', project: 'acme' } }), stderr: '' }
    const wd = await boot($, on, { notices: notices(held(3)), launcher })
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: 'review-ask' })
    await later(wd, 1000)
    await ui.press({ key: 'review' })
    await later(wd, 10)
    expect(wd.toasts).toContain('belay: the review was not started (exit 1): E_BUSY: an archive review of acme is already running (pid 77, job archreview-r-1)')
  })

  test('a review in flight is read back from belay: the line says running, and there is no button to press over it', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(3), running()) })
    await openPane($, wd)
    const { text } = await pane($)
    expect(text).toContain('archive review of acme running · pid 77')
    expect(text).toContain('NOTES  3 held')
    expect(text).not.toContain('review the held notes')
  })

  test('an interrupted review (its process gone) says so and the button is back', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(2), running(false)) })
    await openPane($, wd)
    const a = await pane($)
    expect(a.text).toContain('cut off') // finished, dim, with its reason: not a red alert
    expect(colours(await a.ui.drawn())).not.toContain('error')
    expect(a.text).toContain('review the held notes')
  })

  test('a review that failed shows its code and reason, with the held notes still counted', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(2), ended(false, 'the archive review did not finish inside 600 s')) })
    await openPane($, wd)
    expect((await pane($)).text).toContain('archive review of acme FAILED · the archive review did not finish inside 600 s')
  })

  test('a finished review with nothing left held shows its outcome and no count line or button', async ($, on) => {
    const wd = await boot($, on, { notices: notices(ended(true, 'ran as archreview-r-1: {"applied":3}')) })
    await openPane($, wd)
    const { text } = await pane($)
    expect(text).toContain('archive review of acme done · 3 applied · job archreview-r-1')
    expect(text).not.toContain('{"applied"')
    expect(text).not.toContain('held for review')
    expect(text).not.toContain('review the held notes')
  })

  test('another press cancels the confirm, so the next press of the button asks again', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(2)) })
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: 'review-ask' })
    expect(words(await ui.drawn())).toContain('dispatch the Opus archive reviewer?')
    await ui.press({ key: 'legend' }) // any other press
    expect(words(await ui.drawn())).not.toContain('dispatch the Opus archive reviewer?')
    await ui.press({ key: 'review-ask' })
    expect(words(await ui.drawn())).toContain('dispatch the Opus archive reviewer?')
    expect(wd.spawned).toEqual([])
  })

  test('a question that waits too long is gone, and its start button with it', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(2)) })
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: 'review-ask' })
    await later(wd, 9000)
    expect(words(await ui.drawn())).not.toContain('dispatch the Opus archive reviewer?')
    await expect(ui.press({ key: 'review' })).rejects.toThrow()
    expect(wd.spawned).toEqual([])
  })

  test('with several projects the one with most held notes is reviewed first, and the line says so', async ($, on) => {
    const wd = await boot($, on, { notices: notices(held(5, { acme: 2, zeta: 3 })) })
    await openPane($, wd)
    const a = await pane($)
    expect(a.text).toContain('acme, zeta')
    expect(a.text).toContain('(zeta first)')
    await a.ui.press({ key: 'review-ask' })
    await later(wd, 1000)
    await a.ui.press({ key: 'review' })
    await later(wd, 10)
    expect(wd.spawned[0]).toContain('zeta')
  })

  test('nothing but the button reaches the dispatch: commands, prompts and notices that name it spawn nothing', async ($, on) => {
    const evil = { kind: 'worker_dead', ts: T0, run_id: RUN, worker_id: 'belay memory review --project acme', exit_code: 1, death_established_by: 'dispatch the Opus archive reviewer' }
    const wd = await boot($, on, { notices: notices(held(3), evil) })
    await openPane($, wd)
    await cmd($, 'belay', 'review acme')
    await cmd($, 'belay', 'memory review --project acme')
    await cmd($, 'orch')
    await cmd($, 'orch')
    await later(wd, 12000)
    await pane($)
    expect(wd.spawned).toEqual([])
    expect(wd.writes).toEqual([])
  })
})

describe('the held count is broken down by ground', () => {
  test('the line names the grounds and how many wait for the operator', async ($, on) => {
    const wd = await boot($, on, { notices: notices({ ...held(3), by_ground: { reported: 2, same_claim: 1 }, awaiting_operator: 1 }) })
    const text = (await pane($)).text
    expect(text).toContain('NOTES  3 held · 1 awaits you') // the heading
    expect(text).toContain('2 reported wrong, 1 duplicate') // the detail line
    void wd
  })
})
