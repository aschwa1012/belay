import { describe, expect } from 'claude-code/testing'
import { test, T0, RUN, NOTE_ID, AWAITING, boot, later, pane, openPane, leaves } from './support'

// A held note given to the orchestrator, and its decision taken back. One button asks and takes the question back; another, the last of the NOTES
// section, writes. Claude Code keeps the mark at its place in the Tab order when a row changes, so a repeated Enter presses whatever stands there next.
const OTHER = '1a2b3c4d-0000-4000-8000-000000000001'
const held = (o = {}) => ({ run_id: RUN, events: [{ kind: 'notes_held', ts: T0, run_id: RUN, count: 1, unsupported: 0, by_project: { acme: 1 }, by_ground: { reported: 1 }, awaiting_operator: 1, oldest_age_runs: 0, command: 'belay memory review', ...o }] })
const decided = [{ note_id: OTHER, title: 'loader note', decision: 'drop', reason: 'the code reads every file', at: T0 - 60000 }]
const ASK = `orchestrator-${NOTE_ID}`
const UNDO = `undo:${OTHER}`
const gave = { exitCode: 0, stdout: JSON.stringify({ id: NOTE_ID, action: 'orchestrator', outcome: 'handed_over', receipt: 'r', run_id: RUN }), stderr: '' }

const buttonsOf = (n: any, out: string[] = []): string[] => {
  if (Array.isArray(n)) n.forEach(x => buttonsOf(x, out))
  else if (n && typeof n === 'object') { if (n.type === 'Button') out.push(String(n.props?.key)); else buttonsOf(n.children, out) }
  return out
}
// Enter pressed `times` with the mark on `key`: each press lands on the button that stands at that place then.
async function hold(ui: any, wd: any, key: string, times: number, every: number) {
  const place = buttonsOf(await ui.drawn()).indexOf(key)
  expect(place).toBeGreaterThan(-1)
  for (let i = 0; i < times; i += 1) {
    const now = buttonsOf(await ui.drawn())[place]
    if (now === undefined) return
    await ui.press({ key: now })
    await later(wd, every)
  }
}
const tail = (argv: string[]) => argv.slice(argv.indexOf('memory'), argv.indexOf('--json'))

describe('giving a held note to the orchestrator', () => {
  test('asks, then one press of the confirm runs one command; the notes are read again at once', async ($, on) => {
    const wd = await boot($, on, { notices: held(), settleOut: gave })
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: `note:${NOTE_ID}` })
    await ui.press({ key: ASK })
    expect(wd.settled).toEqual([])
    const reads = wd.rounds.length
    await ui.press({ key: 'confirm-note' })
    await later(wd, 1100)
    expect(wd.settled.map(tail)).toEqual([['memory', 'held', 'settle', NOTE_ID, '--orchestrator', '--if-awaiting']])
    expect(wd.toasts.at(-1)).toBe('belay: note 08954ec7: given to the orchestrator')
    expect(wd.rounds.length).toBeGreaterThan(reads)
  })

  test('a note already with the orchestrator says so and is not given twice', async ($, on) => {
    const given = { ...AWAITING, entries: [{ ...AWAITING.entries[0], handed_over: { run_id: RUN, at: T0, open: true } }] }
    const wd = await boot($, on, { notices: held(), awaitingList: given })
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: `note:${NOTE_ID}` })
    expect(leaves(await ui.drawn()).join(' ')).toContain('with the orchestrator of run r-7f3a')
    await ui.press({ key: ASK })
    await expect(ui.press({ key: 'confirm-note' })).rejects.toThrow()
  })
})

describe('taking a decision back', () => {
  test('the decision is listed with its reason, also when nothing is held; undo asks, and the confirm runs one command', async ($, on) => {
    const wd = await boot($, on, { notices: held({ count: 0, awaiting_operator: 0, by_project: {}, by_ground: {}, decided: 1 }), awaitingList: { entries: [], decided } })
    await openPane($, wd)
    const { ui } = await pane($)
    expect(leaves(await ui.drawn()).join(' ')).toContain('orchestrator dropped 1a2b3c4d "loader note": the code reads every file')
    await ui.press({ key: UNDO })
    const asked = leaves(await ui.drawn())
    expect(asked.join(' ')).toContain('Note "loader note" (1a2b3c4d): take back')
    expect(asked).toContain('  ▸ yes, undo 1a2b3c4d')
    await ui.press({ key: 'confirm-note' })
    await later(wd, 100)
    expect(wd.settled.map(tail)).toEqual([['memory', 'held', 'undo', OTHER]])
  })

  test('a refused undo says so, and the decision leaves the list once the note is back among those that wait', async ($, on) => {
    const err = { error: { code: 'E_PRECONDITION', message: 'the decision was already undone' } }
    const wd = await boot($, on, { notices: held({ count: 0, awaiting_operator: 0, by_project: {}, by_ground: {}, decided: 1 }), awaitingList: { entries: [], decided }, settleOut: { exitCode: 1, stdout: '', stderr: JSON.stringify(err) } })
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: UNDO })
    wd.w.notices = held()
    wd.w.awaitingList = { ...AWAITING, entries: [{ ...AWAITING.entries[0], note_id: OTHER }] }
    await ui.press({ key: 'confirm-note' })
    await later(wd, 100)
    expect(wd.toasts.at(-1)).toBe('belay: the decision was not undone (exit 1): E_PRECONDITION: the decision was already undone')
    expect(leaves(await ui.drawn())).toContain('not undone: "loader note" (1a2b3c4d)')
    await later(wd, 6000)
    expect(buttonsOf(await ui.drawn())).toContain(`note:${OTHER}`)
    expect(buttonsOf(await ui.drawn())).not.toContain(UNDO)
  })
})

describe('a repeated or held Enter', () => {
  const world = () => ({ notices: held({ decided: 1 }), awaitingList: { ...AWAITING, decided }, settleOut: gave })
  for (const every of [40, 800, 1600]) {
    test(`on a button that asks, every ${every} ms, writes nothing`, async ($, on) => {
      const wd = await boot($, on, world())
      await openPane($, wd)
      const { ui } = await pane($)
      await ui.press({ key: `note:${NOTE_ID}` })
      await hold(ui, wd, ASK, 15, every)
      await hold(ui, wd, UNDO, 15, every)
      expect(wd.settled).toEqual([])
      expect(wd.spawned).toEqual([])
    })
    test(`from one question to the other, every ${every} ms, writes nothing`, async ($, on) => {
      const wd = await boot($, on, world())
      await openPane($, wd)
      const { ui } = await pane($)
      await ui.press({ key: `note:${NOTE_ID}` })
      await ui.press({ key: ASK })
      await hold(ui, wd, UNDO, 15, every)
      expect(wd.settled).toEqual([])
    })
    test(`on the confirm, every ${every} ms, writes once and reaches nothing below it`, async ($, on) => {
      const wd = await boot($, on, world())
      await openPane($, wd)
      const { ui } = await pane($)
      await ui.press({ key: `note:${NOTE_ID}` })
      await ui.press({ key: ASK })
      await hold(ui, wd, 'confirm-note', 15, every)
      expect(wd.settled.length).toBe(1)
      expect(wd.spawned).toEqual([])
      expect(wd.menuWrites).toEqual([])
      expect(wd.menuReads).toEqual([])
    })
  }
  test('on the confirm of an undo, when the note goes and nothing takes its place', async ($, on) => {
    const wd = await boot($, on, world())
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: UNDO })
    wd.w.notices = held()
    wd.w.awaitingList = AWAITING
    await hold(ui, wd, 'confirm-note', 15, 800)
    expect(wd.settled.length).toBe(1)
    expect(wd.menuReads).toEqual([])
  })
  test('a review question asked later ends the open one, also after its own time', async ($, on) => {
    const wd = await boot($, on, world())
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: UNDO })
    await later(wd, 50)
    const review = buttonsOf(await ui.drawn()).find(k => k.startsWith('review'))!
    await ui.press({ key: review })
    expect(buttonsOf(await ui.drawn())).not.toContain('confirm-note')
    await later(wd, 9000)
    expect(buttonsOf(await ui.drawn())).not.toContain('confirm-note')
  })
  test('a read that changes the rows above drops the open question', async ($, on) => {
    const wd = await boot($, on, world())
    await openPane($, wd)
    const { ui } = await pane($)
    await ui.press({ key: UNDO })
    wd.w.agentIds = ['coder-9']
    await later(wd, 6000)
    await expect(ui.press({ key: 'confirm-note' })).rejects.toThrow()
  })
})
