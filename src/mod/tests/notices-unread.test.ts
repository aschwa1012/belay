import { describe, expect } from 'claude-code/testing'
import { test, T0, RUN, boot, later, openPane, pane } from './support'

const flat = (s: string) => s.replace(/\s+/g, ' ')
const GAP = { what: 'notes and files changed while a researcher ran commands', why: 'belay cannot tell this terminal from one of its workers', do: 'Run belay notices in a terminal opened from the Start menu' }
const WAITING = { kind: 'merge', ts: T0, run_id: RUN, into: 'main', integration_id: 'i1', state: 'prepared', attention: 'waiting', task_ids: ['t-4'], rechecked: true, checkout: 'C:/x', take_command: 'git merge --ff-only c544e11c' }
describe('a notices list that was not read whole never says none', () => {
  test('the first read times out: not read, until a read lands', async ($, on) => {
    const wd = await boot($, on, { hang: 'notices', notices: { run_id: RUN, events: [] } })
    await openPane($, wd)
    expect(flat((await pane($, 'terminal', 100)).text)).toContain('NOTICES not read')
    wd.w.hang = null
    await later(wd, 21000)
    expect(flat((await pane($, 'terminal', 100)).text)).toContain('NOTICES none')
  })

  test('without the notes: a waiting merge is drawn with its command, and the section says what is missing and what to do', async ($, on) => {
    const wd = await boot($, on, { notices: { run_id: RUN, events: [WAITING], not_read: GAP } })
    await openPane($, wd)
    const t = flat((await pane($, 'terminal', 100)).text)
    expect(t).toContain('notes not read')
    expect(t).toContain('prepared for you')
    expect(t).toContain(WAITING.take_command)
    expect(t).toContain('researcher ran commands')
    expect(t).toContain('Start menu')
    wd.w.notices = { run_id: RUN, events: [], not_read: GAP }
    await later(wd, 11000)
    expect(flat((await pane($, 'terminal', 40)).text)).toContain('0 listed · notes not read')
  })
})
