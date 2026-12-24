// Drawing primitives shared by the panel's views: the element and handler types, a line of segments, and the cell helpers.

import type { Elements } from 'claude-code'
import type { BelayPanelMenu, BelayPanelSettle, BelayPanelSettled, BelayPanelSnap, BelayPanelUi } from '../../types/index'
import { fitSegs, type Seg } from './model'
import { cells, clipCells } from './wrap'
import type { AskKind, SettleAction } from './held'
import type { MemAction } from './memory'
import { headSeg } from './theme'

export type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'>
export type Act = {
  select: (id: string) => void
  legend: () => void
  fold: () => void
  group: (key: string) => void
  seen: (key: string) => void
  close: () => void
  toggle: () => void
  /** Ask whether to start the archive review, or take the question back. UI state only; it runs no process. */
  ask: () => void
  /** The memory line's one write action: the start button, drawn only while the question stands (index.tsx). */
  review: () => void
  /** A held note that waits on the operator: ask for a reason, confirm, then settle it (index.tsx). */
  /** A settle button of the open note: starts the reason stage. UI state only; it runs no process. */
  settle: (action: SettleAction, id: string) => void
  /** A reason button of the pending settle: moves to the confirm stage with that word. Runs no process. */
  reason: (value: string) => void
  /** Put the pending settle's command (a reason in the person's own words) on the clipboard. Runs no process. */
  copy: () => void
  /** Cancel the pending settle. */
  cancel: () => void
  /** The operator has checked an unknown outcome (belay memory held): the row may be acted on again. UI state only. */
  recheck: (id: string) => void
  /** The confirm button of the pending settle: the only way to the write (index.tsx). */
  commit: (id: string) => void
  /** Ask whether to give a note to the orchestrator, or to take its decision back; pressed again, take the question back. UI state only: runs no process. */
  askNote: (kind: AskKind, id: string) => void
  /** The confirm of that question, the last button of the NOTES section: the only way to those two writes (index.tsx). */
  confirmNote: () => void
  /** Open an awaiting note's line (its reason and buttons), or close it when it is the open one. UI state only: runs no process. */
  note: (id: string) => void
  /** The Memory menu's actions: tabs, routing picks and the confirmed writes (index.tsx memPress). */
  mem: (a: MemAction) => void
  /** Fold the NOTICES section to its heading, or open it again. UI state only. */
  notices: () => void
}
export type Ctx = { E: Els; snap: BelayPanelSnap; ui: BelayPanelUi; now: number; cols: number; act: Act; pend: BelayPanelSettle | null; settled: BelayPanelSettled; menu: BelayPanelMenu | null }

export const tp = (s: Seg): Record<string, unknown> => ({
  ...(s.c ? { color: s.c } : {}), ...(s.dim ? { dimColor: true } : {}), ...(s.bold ? { bold: true } : {}), wrap: 'truncate-end',
})

// A line of segments. With a width, whole parts drop from the end and nothing inside is shrunk, so the
// sum of the kept texts never exceeds the room and the flex row has nothing to squeeze.
export function Line({ E, segs, k, w }: { E: Els; segs: Seg[]; k: string; w?: number }) {
  const { Box, Text } = E
  const out = w === undefined ? segs : fitSegs(segs, Math.max(1, w))
  return <Box key={k} flexShrink={0}>{out.map(s => <Text {...tp(s)}>{s.t}</Text>)}</Box>
}

// Cut a string to n cells (display width, not codepoints) with an ellipsis.
export const clip = clipCells

export const pad = (s: string, n: number): string => (s.length >= n ? s.slice(0, n) : s + ' '.repeat(n - s.length))

// An agent name that does not fit is cut with an ellipsis, so the cut shows.
export const padName = (s: string, n: number): string => (s.length > n ? s.slice(0, Math.ceil((n - 1) / 2)) + '…' + s.slice(s.length - Math.floor((n - 1) / 2)) : pad(s, n)) // a cut keeps the end, which tells archreview-… workers apart

// 'claude-sonnet-5-5' -> 'sonnet'; anything else (codex) is shown as belay gave it.
export function shortModel(m: string | null): string {
  if (!m) return '—'
  const f = /(?:claude-)?(opus|sonnet|haiku|fable)/i.exec(m)
  return f ? f[1]!.toLowerCase() : m
}

// ---- sections ----------------------------------------------------------------------------------

// Every block of the pane is a Section: one bold heading in caps, an optional summary beside it, one blank line above,
// and its rows indented by one space. A caller draws the rows at `cols - 1`. A section that folds has a dim ▾/▸ button after its heading.
export const INDENT = 1
// Pack segments onto lines of at most `room` cells, never splitting one. A bare ' · ' joiner that would start a line is dropped.
export function packSegs(segs: Seg[], room: number): Seg[][] {
  const out: Seg[][] = [[]]
  let w = 0
  for (const s of segs) {
    const sw = cells(s.t)
    if (w > 0 && w + sw > room) {
      const last = out[out.length - 1]!
      if (last.length > 1 && last[last.length - 1]!.t.trim() === '·') last.pop() // a joiner left at the end of a line goes
      out.push([])
      w = 0
    }
    if (w === 0 && s.t.trim() === '·') continue
    out[out.length - 1]!.push(s)
    w += sw
  }
  return out.filter(l => l.length)
}

export type Fold = { open: boolean; press: () => void }
export function Section({ E, k, title, summary, cols, fold, children }: { E: Els; k: string; title: string; summary?: Seg[]; cols: number; fold?: Fold; children?: unknown }) {
  const { Box, Button } = E
  const fw = fold ? 2 : 0 // the fold button: a space and one mark
  // The summary sits beside the heading when the whole of it fits; otherwise it wraps on its own lines under the heading. It is never dropped.
  const sw = (summary ?? []).reduce((n, s) => n + cells(s.t), 0)
  const beside = !summary || !summary.length || cells(title) + 2 + sw + fw <= cols
  const head: Seg[] = [headSeg(title), ...(summary && summary.length && beside ? [{ t: '  ' } as Seg, ...summary] : [])]
  const below = !beside && summary ? packSegs(summary, Math.max(1, cols - INDENT)) : []
  return (
    <Box key={k} flexDirection="column" marginTop={1}>
      {fold
        ? <Box key={`${k}-hb`}><Line E={E} w={cols - fw} k={`${k}-h`} segs={head} /><Button key={`fold:${k}`} plain dimColor label={fold.open ? ' ▾' : ' ▸'} onPress={fold.press} /></Box>
        : <Line E={E} w={cols} k={`${k}-h`} segs={head} />}
      {below.length || children ? <Box paddingLeft={INDENT} flexDirection="column">{below.map((l, i) => <Line E={E} w={cols - INDENT} k={`${k}-s${i}`} segs={l} />)}{children as never}</Box> : null}
    </Box>
  )
}
