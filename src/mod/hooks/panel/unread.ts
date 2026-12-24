// What the NOTICES section says when its list is not the whole, current truth: never read, read earlier but not this round, or read without the notes.
// Pure; no `$`.

import type { BelayNoticesUnread, BelayPanelSnap } from '../../types/index'
import type { Ran } from './fetch'
import { clean, obj, str } from './model'

const AGAIN = 'The panel reads again by itself; belay notices in a terminal shows the whole answer'

// `part` is this round's notices read; null: the round ended before it. `prev` says whether an earlier round ever read them.
export function noticesUnread(part: Ran | null, prev: BelayPanelSnap | null): BelayNoticesUnread | null {
  if (part && 'json' in part) {
    const g = obj(obj(part.json)?.not_read)
    return g ? { gap: 'notes', why: clean(`Missing: ${str(g.what) ?? 'notes'}. ${str(g.why) ?? 'Reason not recorded'}`, 450), fix: clean(str(g.do) ?? AGAIN, 500) } : null
  }
  const why = !part ? 'the round ended before this read' : part.timedOut ? 'the read timed out' : clean(part.error.replace(/^belay notices(?: \S+)? (?:exit \d+|did not run): /, ''), 300)
  return { gap: !prev || prev.noticesUnread?.gap === 'never' ? 'never' : 'round', why, fix: AGAIN }
}

// The words beside the heading: "none" is said only of a list that was read whole.
const WORD: Record<BelayNoticesUnread['gap'], string> = { never: 'not read', round: 'not current', notes: 'notes not read' }
export const unreadWord = (u: BelayNoticesUnread): string => WORD[u.gap]
export const unreadLine = (u: BelayNoticesUnread): string => `${u.why.replace(/\.$/, '')}. ${u.fix.replace(/\.$/, '')}.`
