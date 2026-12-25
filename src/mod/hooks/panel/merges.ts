// A merge as a notice of the panel. belay says which merges are still open (`attention` on the event, src/cli/merge-attention.cjs); every other
// merge is history and is not drawn. Pure; no `$`.

import type { BelayNotice } from '../../types/index'
import { arr, clean, str } from './model'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-/i
// A task's id as the panel writes it: a generated one by its first 8 characters, a name the orchestrator chose whole.
export const name = (id: string): string => (UUID.test(id) ? id.slice(0, 8) : clean(id, 40))
const some = (xs: string[], n: number): string => `${xs.slice(0, n).join(', ')}${xs.length > n ? ` +${xs.length - n}` : ''}`
const strings = (x: unknown): string[] => arr(x).map(v => str(v)).filter((v): v is string => v !== null)

// The tones are the ones the marks already have: ▲ waits on you, ✕ failed.
export function mergeNotice(e: Record<string, unknown>): { tone: BelayNotice['tone']; id: string; text: string; ids: string; cmd: string | null } | null {
  const waiting = e.attention === 'waiting'
  if (!waiting && e.attention !== 'failed') return null
  const state = str(e.state)
  const id = `${str(e.integration_id) ?? '?'}:${state ?? ''}`
  const one = state === 'merged' ? null : str(e.task_id)
  const tasks = some((one ? [one] : strings(e.task_ids)).map(name), 3) || 'unnamed tasks'
  const into = str(e.into) ? ` into ${clean(str(e.into)!, 60)}` : ''
  if (waiting) {
    // A squash or a cherry-pick leaves no trace belay can read, so the line claims only what belay sees.
    const where = str(e.into) ? clean(str(e.into)!, 40) : 'your branch'
    const text = `merge of ${tasks} prepared for you${e.rechecked === true ? '' : ', not checked'}; belay does not see its commit on ${where}. Brought it in another way? Then ignore this`
    const ids = [str(e.checkout) ? `run in ${str(e.checkout)} on ${where}` : '', e.branch_moved === true ? `${where} has moved: belay has not checked the result` : ''].filter(Boolean).join(' · ')
    return { tone: 'permission', id, text, ids, cmd: str(e.take_command) }
  }
  const files = strings(e.files).map(f => clean(f, 60))
  const text = state === 'conflict' ? `merge of ${tasks}${into} stopped on a conflict${files.length ? ` in ${some(files, 2)}` : ''}`
    : state === 'merged' ? `${tasks} merged${into}, but checks failed on the merged head: ${some(strings(e.checks_failing), 2) || 'not named'}`
    : `merge of ${tasks}${into} ${state === 'failed' ? 'failed' : 'was cut off'}: ${str(e.reason) ?? 'reason not recorded'}`
  return { tone: 'dead', id, text, ids: '', cmd: null }
}
