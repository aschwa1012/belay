// The panel's drawing: the band, the pane and a plain fallback. Colours are theme keys only. Nothing
// here fetches, writes or submits: a press only calls one of the `Act` handlers the caller passes.

import type { BelayAwaitingNote, BelayEntry, BelayMemoryNotice, BelayPanelSettle, BelayPanelSnap, BelayPanelUi } from '../../types/index'
import {
  bandLines, cacheSegs, ctxSegs, isBusy, isLive, markSeg, money, rowName, runLine, TONE,
  memoryTitleSegs, memoryFallbackSegs, staleLine, type Seg,
} from './model'
import { CONFIRM_MS, confirmLine, heldCount, heldDetail, heldLine, reviewLine, reviewProject, runningReview, SETTLE_ACTIONS, SETTLE_REASONS, settleCommand, settleConfirm, settleEntryView, settledActive, shortId } from './held'
import { askLine, askOpen } from './held'
import { cells, wordWrap, wrapHard } from './wrap'
import { clip, INDENT, Line, Section, shortModel, type Act, type Ctx, type Els } from './base'
import { Table } from './table'
import { badgeOf } from './memory'
import { MemoryPane } from './memview'
import { agentNote, belayView, IDLE_TEXT, pausedText, unknownText } from './activity'
import { Activity, Fatal, Footer, Header, hhmm, Legend, Notices, taskSegs, widthOf } from './sections'
import { BRAND, ERR, headSeg, OK, WARN } from './theme'
import { modelRows } from './warm'
import { unreadLine, unreadWord } from './unread'

export type { Act, Ctx, Els }

// ---- the band ----------------------------------------------------------------------------------

export function Band({ E, snap, ui, now, cols, act, menu }: Ctx) {
  const { Box, Button } = E
  const badge = badgeOf(menu)
  if (snap.fatal) return <Fatal E={E} text={snap.fatal} cols={cols} />
  const lines = bandLines(snap, ui, now, cols)
  const err = snap.errors[0]
  const stale = staleLine(snap)
  // The toggle shrinks to a bare mark on a narrow band so the run line keeps its room.
  const toggle = cols >= 60 ? (ui.open ? '  ▾ panel' : '  ▸ panel') : (ui.open ? ' ▾' : ' ▸')
  return (
    <Box flexDirection="column">
      {snap.memoryNotice && <MemoryNotice E={E} snap={snap} cols={cols} />}
      {lines.map((segs, i) => (
        <Box key={`band${i}`}>
          <Line E={E} segs={segs} k={`l${i}`} w={i === 0 ? cols - toggle.length - (badge > 0 ? String(badge).length + 3 : 0) : cols} />
          {i === 0 && <Button key="open" label={toggle} plain dimColor onPress={act.toggle} />}
          {i === 0 && badge > 0 && <Line E={E} segs={[{ t: ` [${badge}]`, c: WARN }]} k="badge" />}
        </Box>
      ))}
      {stale && wrapHard(stale, cols).map((t, i) => <Line E={E} w={cols} segs={[{ t, dim: true }]} k={`stale${i}`} />)}
      {err && <Line E={E} w={cols} segs={[{ t: err, dim: true }]} k="err" />}
    </Box>
  )
}

export function BandWaiting({ E, runId, errors, cols = 80 }: { E: Els; runId: string | null; errors: string[]; cols?: number }) {
  const { Box } = E
  return (
    <Box flexDirection="column">
      <Line E={E} w={cols} segs={[{ t: 'belay', c: BRAND, bold: true }, { t: ` ${runId ?? 'latest run'}  `, dim: false }, { t: 'reading…', dim: true }]} k="w" />
      {errors[0] && <Line E={E} w={cols} segs={[{ t: errors[0], dim: true }]} k="we" />}
    </Box>
  )
}

// ---- orchestrator ------------------------------------------------------------------------------

const ATTN = WARN // the one accent for what waits on the operator; a failure keeps `error`

type Item = { kind: 'text'; e: BelayEntry } | { kind: 'line'; e: BelayEntry } | { kind: 'tools'; key: string; calls: BelayEntry[] }

// The orchestrator's last 8 text entries in full. Between (and after) them the tool calls collapse to one
// dim line, "· N tool calls", that opens on a press. A wake, an operator line or a note stays its own dim line.
export function orchestratorItems(entries: BelayEntry[]): Item[] {
  const items: Item[] = []
  let run: BelayEntry[] = []
  let lastText = ''
  const flush = () => { if (run.length) items.push({ kind: 'tools', key: lastText, calls: run }); run = [] }
  for (const e of entries) {
    if (e.kind === 'tool') run.push(e)
    else if (e.kind === 'text') { flush(); items.push({ kind: 'text', e }); lastText = String(e.ts ?? e.text.slice(0, 24)) }
    else if (e.kind === 'belay' || e.kind === 'operator' || e.kind === 'note') { flush(); items.push({ kind: 'line', e }) }
  }
  flush()
  const texts = items.map((it, i) => (it.kind === 'text' ? i : -1)).filter(i => i >= 0)
  const from = texts.length > 8 ? texts[texts.length - 8]! : 0
  return items.slice(from)
}

// Buttons in lines: they wrap onto more lines when they do not all fit.
function buttonRows<T extends string>(words: readonly T[], cols: number): T[][] {
  const rows: T[][] = [[]]
  let w = 0
  for (const a of words) {
    const lw = cells(`  ▸ ${a}`)
    if (w > 0 && w + lw > cols) { rows.push([]); w = 0 }
    rows[rows.length - 1]!.push(a)
    w += lw
  }
  return rows
}

// A note waiting on the operator, one line: a mark, its short id, the title and why the review could not decide. A press opens it (state
// only, nothing runs): the whole title and the whole reason on their own lines, then archive / release / reoffer. Only an open note has buttons.
// One of the three asks why: a button per reason, cancel, and the command that takes a reason in the person's own words.
// The fourth button gives the note to the orchestrator: pressed, it becomes "cancel" at the same place, and the confirm is the last button of the section
// (Held). `ask` is that question when it is about this note.
function SettleRow({ E, cols, n, act, open, pend, ask, done }: { E: Els; cols: number; n: BelayAwaitingNote; act: Act; open: boolean; pend: BelayPanelSettle | null; ask: BelayPanelUi['ask']; done: { label: string; unknown: boolean; pending: boolean } | null }) {
  const { Box, Text, Button } = E
  const mine = open && pend && pend.id === n.id ? pend : null // this note's settle in progress: the reason, then the confirm
  const own = mine ? settleCommand(mine.action, n.id, mine.run.dataDir) : null
  const room = Math.max(0, cols - 4 - 8) // the attention mark, the open mark and the id
  const whole = (n.title ? ` "${n.title}"` : '') + (n.reason ? ` · ${n.reason}` : '')
  const fits = cells(whole) <= room
  // Whole when it fits; otherwise the title takes at most 40% of the room (none under 9 cells) and the reason the rest, clipped with an ellipsis.
  const title = fits ? (n.title ? ` "${n.title}"` : '') : n.title && room >= 9 ? ` "${clip(n.title, Math.max(6, Math.floor(room * 0.4)))}"` : ''
  const left = room - cells(title)
  const reason = n.reason && (fits || left >= 8) ? ` · ${fits ? n.reason : clip(n.reason, left - 3)}` : ''
  const press = () => act.note(n.id)
  const lines = (text: string, k: string, seg: Omit<Seg, 't'>) => wrapHard(text, Math.max(8, cols - 2)).map((t, i) => <Line E={E} w={cols} k={`${k}-${n.id}-${i}`} segs={[{ t: `  ${t}`, ...seg }]} />)
  return (
    <Box flexDirection="column" key={`aw-${n.id}`}>
      <Box>
        <Text color={ATTN}>▲ </Text>
        <Button key={`note:${n.id}`} plain dimColor label={`${open ? '▾' : '▸'} ${shortId(n.id)}`} onPress={press} />
        {title ? <Button key={`note-t:${n.id}`} plain label={title} onPress={press} /> : null}
        {reason ? <Button key={`note-r:${n.id}`} plain dimColor label={reason} onPress={press} /> : null}
      </Box>
      {open && n.title ? wrapHard(`"${n.title}"`, Math.max(8, cols - 2)).map((t, i) => <Line E={E} w={cols} k={`awt-${n.id}-${i}`} segs={[{ t: `  ${t}` }]} />) : null}
      {open && n.reason ? wrapHard(n.reason, Math.max(8, cols - 2)).map((t, i) => <Line E={E} w={cols} k={`awr-${n.id}-${i}`} segs={[{ t: `  ${t}`, dim: true }]} />) : null}
      {open && n.givenTo !== undefined ? lines(`with the orchestrator of run ${shortId(n.givenTo)}; you can still settle it yourself`, 'awg', { dim: true }) : null}
      {open && n.back ? lines(`back with you: ${n.back}`, 'awg', { dim: true }) : null}
      {/* The reasons and cancel stay in place at the confirm stage, and the confirm comes after them. Claude Code keeps the mark at its place in the Tab order when a
          row changes; the actions and the reasons have the first three places and the confirm the fourth or fifth, so a repeated Enter, like a repeated click, picks
          the same reason again. Only a Tab or a click of its own reaches the confirm. */}
      {mine ? (
        <Box flexDirection="column">
          {lines(`${mine.action}: why?`, 'awy', { c: ATTN })}
          {buttonRows(SETTLE_REASONS[mine.action], cols).map((r, i) => <Box key={`aww-${n.id}-${i}`}>{r.map(why => <Button key={`why:${why}-${n.id}`} plain label={`  ▸ ${why}`} onPress={() => act.reason(why)} />)}</Box>)}
          <Button key={`cancel:${n.id}`} plain label="  ▸ cancel" onPress={act.cancel} />
        </Box>
      ) : null}
      {mine && mine.stage === 'reason' ? (
        <Box flexDirection="column">
          {own!.whole ? <Button key={`copy:${n.id}`} plain label="  ▸ own reason: copy command" onPress={act.copy} /> : lines('own reason, in a terminal:', 'awo', { dim: true })}
          {lines(own!.text, 'awc', { dim: true })}
          {lines('then add your reason in quotes', 'awr2', { dim: true })}
        </Box>
      ) : null}
      {mine && mine.stage === 'confirm' ? (
        <Box flexDirection="column">
          {wrapHard(settleConfirm(mine.action, n.id, mine.reason, n.title), Math.max(8, cols - 2)).map((t, i) => <Line E={E} w={cols} k={`awq-${n.id}-${i}`} segs={[{ t: `  ${t}`, c: ATTN }]} />)}
          <Button key={`commit:${n.id}`} plain label={`  ▸ ${mine.action} it`} onPress={() => act.commit(n.id)} />
        </Box>
      ) : null}
      {open && done ? <Line E={E} w={cols} k={`awd-${n.id}`} segs={[{ t: `  ${done.label}`, dim: true }]} /> : null}
      {open && done && done.unknown && !ask ? <Button key={`recheck:${n.id}`} plain label="  ▸ re-check (after belay memory held)" onPress={() => act.recheck(n.id)} /> : null}
      {/* Once this note's question was confirmed the buttons stay (they refuse until the next read), so the confirm keeps its place in the Tab order. */}
      {open && !mine && (!done || ask) && buttonRows(SETTLE_ACTIONS, cols).map((r, i) => <Box key={`awb-${n.id}-${i}`}>{r.map(a => <Button key={`${a}-${n.id}`} plain label={`  ▸ ${a}`} onPress={() => act.settle(a, n.id)} />)}</Box>)}
      {open && !mine && (!done || ask) && <Button key={`orchestrator-${n.id}`} plain label={ask && !ask.sent ? '  ▸ cancel · asked below' : n.givenTo !== undefined ? '  ▸ with the orchestrator' : '  ▸ let the orchestrator decide'} onPress={() => act.askNote('orchestrator', n.id)} />}
    </Box>
  )
}

// The memory section. Its heading carries the summary (how many are held, how many await the operator); under it the review lines,
// the detail line, the awaiting notes with their buttons and the review button. Pressed, that button asks: it becomes "cancel" at the same place, and the
// question and the start button come under it. Claude Code keeps the mark at its place in the Tab order when a row changes, so a repeated or held Enter only
// asks and cancels; the start takes a Tab or a click of its own (unless a row above leaves meanwhile: docs/known-limits.md). The timeout or any other press cancels too. The start Button is the ONLY caller of
// act.review, and act.review is the only way to the dispatch (index.tsx).
function Held({ E, snap, ui, now, act, cols, pend, settled }: Ctx) {
  const { Box, Button } = E
  const hd = snap.held
  const off = snap.memoryNotice
  if (!hd && !off) return null
  const inner = cols - INDENT
  const project = reviewProject(hd)
  const busy = hd !== null && project !== null && runningReview(hd, project) !== null // a review of that project holds its claim: no second dispatch
  const asking = !busy && !!ui.confirm && project !== null && ui.confirm.project === project && now - ui.confirm.at <= CONFIRM_MS
  const awaiting = hd?.awaiting ?? 0
  const notes = hd?.awaitingNotes ?? []
  const openId = ui.openNote ?? null // one at a time; a note that leaves the list is closed by the fetch that drops it
  const list = hd?.awaitingList
  // The "+N more" count is the list's own: its total less the rows shown, from the one read. A list kept from an earlier round says when it was read instead.
  const more = list && !list.carried ? Math.max(0, list.total - notes.length) : 0
  const carriedAt = list?.carried && notes.length ? list.at : null
  const ask = askOpen(ui, now)
  const askOf = (kind: 'orchestrator' | 'undo', id: string) => (ask && ask.kind === kind && ask.id === id ? ask : null)
  // The orchestrator's decisions. One just taken back keeps its row while the confirm's place is kept, so that place does not move up; the note's own row
  // among those that wait does the same once it is listed.
  const listed = hd?.decidedNotes ?? []
  const decided = ask?.sent && ask.row && ![...listed, ...notes].some(d => d.id === ask.id) ? [...listed, ask.row] : listed
  const moreDecided = Math.max(0, (hd?.decided ?? 0) - listed.length)
  const summary: Seg[] = [
    ...(off ? [{ t: 'off', c: ATTN } as Seg, ...(hd ? [{ t: ' · ', dim: true } as Seg] : [])] : []),
    ...(hd ? [{ t: hd.count > 0 ? heldCount(hd) : 'none held', dim: true } as Seg] : []),
    ...(awaiting > 0 ? [{ t: ' · ', dim: true } as Seg, { t: `${awaiting} await${awaiting === 1 ? 's' : ''} you`, c: ATTN } as Seg] : []),
  ]
  return (
    <Section E={E} k="sm" title="NOTES" cols={cols} summary={summary}>
      {off && <MemoryOff E={E} n={off} cols={inner} />}
      {hd && hd.reviews.flatMap((r, i) => {
        const bad = r.state === 'failed' // a review cut off (its claimant gone) is finished, so dim; only a failed one with a reason is red
        return wrapHard(reviewLine(r, now), Math.max(8, inner - 2)).map((t, j) => <Line E={E} w={inner} k={`hr${i}-${j}`} segs={[{ t: j === 0 ? '◇ ' : '  ', c: bad ? ERR : undefined, dim: !bad }, { t, c: bad ? ERR : undefined }]} />)
      })}
      {hd && hd.count > 0 && wrapHard(heldDetail(hd, now), Math.max(8, inner)).map((t, i) => <Line E={E} w={inner} k={`hl${i}`} segs={[{ t, dim: true }]} />)}
      {notes.map(n => <SettleRow E={E} cols={inner} n={n} act={act} open={n.id === openId} pend={pend} ask={askOf('orchestrator', n.id)} done={settledActive(settled[n.id], snap, n.id) ? settleEntryView(settled[n.id]!, now) : null} />)}
      {carriedAt !== null && <Line E={E} w={inner} k="awc" segs={[{ t: `list from ${hhmm(carriedAt)}`, dim: true }]} />}
      {decided.map(d => {
        const q = askOf('undo', d.id)
        const said = settledActive(settled[d.id], snap, d.id) ? settleEntryView(settled[d.id]!, now).label : null
        return (
          <Box flexDirection="column" key={`dc-${d.id}`}>
            {wrapHard(`orchestrator ${d.decision} ${shortId(d.id)}${d.title ? ` "${clip(d.title, 60)}"` : ''}: ${d.reason}`, Math.max(8, inner - 2)).map((t, i) => <Line E={E} w={inner} k={`dcl-${d.id}-${i}`} segs={[{ t: i === 0 ? '◇ ' : '  ', dim: true }, { t }]} />)}
            {said ? <Line E={E} w={inner} k={`dcd-${d.id}`} segs={[{ t: `  ${said}`, dim: true }]} /> : null}
            <Button key={`undo:${d.id}`} plain label={q && !q.sent ? '  ▸ cancel · asked below' : '  ▸ undo'} onPress={() => act.askNote('undo', d.id)} />
          </Box>
        )
      })}
      {moreDecided > 0 && wrapHard(`+${moreDecided} more decided by the orchestrator · belay memory held`, inner).map((t, i) => <Line E={E} w={inner} k={`dcm${i}`} segs={[{ t, dim: true }]} />)}
      {more > 0 && wrapHard(`+${more} more · belay memory held --awaiting`, inner).map((t, i) => <Line E={E} w={inner} k={`awm${i}`} segs={[{ t, dim: true }]} />)}
      {hd && project !== null && !busy && <Button key="review-ask" plain label={asking ? '  ▸ cancel' : `  ▸ review the held notes${Object.keys(hd.byProject).length > 1 ? ` (${project} first)` : ''}`} onPress={act.ask} />}
      {hd && project !== null && asking && wrapHard(confirmLine(hd, project, snap.runState === 'paused'), Math.max(8, inner - 2)).map((t, i) => <Line E={E} w={inner} k={`hq${i}`} segs={[{ t: `  ${t}`, c: ATTN }]} />)}
      {asking && <Button key="review" plain label="  ▸ start the review" onPress={act.review} />}
      {/* Last in the section: opening or dropping this question moves no button that can ask it. */}
      {ask && wrapHard(askLine(ask), Math.max(8, inner)).map((t, i) => <Line E={E} w={inner} k={`akq${i}`} segs={[{ t, c: ask.sent ? undefined : ATTN, dim: !!ask.sent }]} />)}
      {ask && <Button key="confirm-note" plain label={ask.sent ? '  ▸ sent' : `  ▸ yes, ${ask.kind === 'undo' ? 'undo' : 'give'} ${shortId(ask.id)}`} onPress={act.confirmNote} />}
    </Section>
  )
}

function Orchestrator({ E, snap, ui, act, cols }: Ctx) {
  const { Box, Text, Button } = E
  const inner = cols - INDENT
  const note = (t: string, k: string) => <Section E={E} k="so" title="ORCHESTRATOR" cols={cols}>{wrapHard(t, inner).map((l, i) => <Line E={E} w={inner} k={`${k}${i}`} segs={[{ t: l, dim: true }]} />)}</Section>
  if (snap.mode === 'interactive') return note('Interactive: its words are already in its own window.', 'oi')
  if (snap.mode !== 'headless') return note('run mode unknown', 'ou')
  const entries = snap.transcript ?? []
  if (!entries.length) return note(snap.transcript === null ? 'no transcript read yet' : 'no lines yet', 'oe')
  return (
    <Section E={E} k="so" title="ORCHESTRATOR" cols={cols}>
      {orchestratorItems(entries).map((it, i) => {
        if (it.kind === 'text' || it.kind === 'line') {
          return (
            <Box key={`o${i}`}>
              <Box width={6} flexShrink={0}><Text dimColor>{hhmm(it.e.ts)}</Text></Box>
              <Box flexGrow={1} flexShrink={1}><Text dimColor={it.kind === 'line'} wrap="wrap">{it.e.text}</Text></Box>
            </Box>
          )
        }
        const open = ui.groups.includes(it.key)
        return (
          <Box key={`o${i}`} flexDirection="column">
            <Button key={`tools:${it.key}`} plain dimColor label={`${open ? '▾' : '·'} ${it.calls.length} tool call${it.calls.length === 1 ? '' : 's'}`} onPress={() => act.group(it.key)} />
            {open && it.calls.map((c, j) => <Box key={`o${i}-${j}`} paddingLeft={2}><Text dimColor wrap="wrap">{c.text}</Text></Box>)}
          </Box>
        )
      })}
    </Section>
  )
}

// The compact notice in the band, while no memory.project is set: a title and one short line with the fix (the full text is in the CLI).
function MemoryNotice({ E, snap, cols }: { E: Els; snap: BelayPanelSnap; cols: number }) {
  const n = snap.memoryNotice
  if (!n) return null
  const { Box } = E
  const body = (t: string, k: string, dim = false) => wordWrap(t, cols - 2).map((l, i) => <Line E={E} w={cols} k={`${k}${i}`} segs={[{ t: `  ${l}`, dim }]} />)
  return (
    <Box flexDirection="column">
      <Line E={E} w={cols} k="mnt" segs={memoryTitleSegs(n)} />
      {body(n.short, 'mns', true)}
    </Box>
  )
}

// The same notice in the pane's memory section: dim, the title and the fix command, nothing more.
function MemoryOff({ E, n, cols }: { E: Els; n: BelayMemoryNotice; cols: number }) {
  return (
    <>
      {wrapHard(n.title, Math.max(8, cols - 2)).map((l, i) => <Line E={E} w={cols} k={`mot${i}`} segs={[{ t: i === 0 ? '▲ ' : '  ', c: ATTN }, { t: l, c: ATTN, bold: true }]} />)}
      {wrapHard(n.short, cols).map((l, i) => <Line E={E} w={cols} k={`mos${i}`} segs={[{ t: l, dim: true }]} />)}
    </>
  )
}

// ---- the memory row ----------------------------------------------------------------------------

// One line: the heading, the Memory menu button with its badge, and the run's embedder (the Memory menu's one way in from the pane). The run's retrieval models follow, one row each.
export function MemoryRow({ E, snap, act, cols, menu }: Ctx) {
  const { Box, Button } = E
  const badge = badgeOf(menu)
  const label = '◇ memory menu'
  const emb: Seg[] = snap.embedder ? [{ t: '  embedder ', dim: true }, { t: snap.embedder, c: snap.embedder === 'ok' ? OK : WARN }] : []
  const used = cells('MEMORY  ') + cells(label) + (badge > 0 ? cells(` [${badge}]`) : 0)
  const tight = used > cols // a very narrow pane: the button goes under the heading
  const beside = !tight && emb.length > 0 && used + widthOf(emb) <= cols
  const button = (
    <Box key="smem-b">
      <Button key="mem" plain dimColor label={label} onPress={() => act.mem({ kind: 'tab', tab: 'profiles' })} />
      {badge > 0 && <Line E={E} k="badge" segs={[{ t: ` [${badge}]`, c: WARN }]} />}
    </Box>
  )
  return (
    <Box key="smem" flexDirection="column" marginTop={1}>
      <Box key="smem-h">
        <Line E={E} k="smem-t" segs={[headSeg('MEMORY'), { t: '  ' }]} />
        {!tight && button}
        {beside && <Line E={E} k="smem-e" segs={emb} />}
      </Box>
      {tight || (emb.length > 0 && !beside) || snap.retrievalModels.length
        ? <Box paddingLeft={INDENT} flexDirection="column">
          {tight && button}
          {emb.length > 0 && !beside && <Line E={E} w={cols - INDENT} k="smem-e2" segs={[{ ...emb[0]!, t: emb[0]!.t.trimStart() }, emb[1]!]} />}
          {modelRows(snap.retrievalModels).map((segs, i) => <Line E={E} w={cols - INDENT} k={`pm${i}`} segs={segs} />)}
        </Box>
        : null}
    </Box>
  )
}

// ---- the pane ----------------------------------------------------------------------------------

export function Pane(c: Ctx) {
  const { E, snap, ui, now, act, cols, menu } = c
  const { Box } = E
  if (snap.fatal) return <Fatal E={E} text={snap.fatal} cols={cols} />
  const inner = { ...c, cols: cols - INDENT }
  const live = snap.agents.filter(isLive).length
  const busy = snap.agents.filter(isBusy).length
  if (ui.memTab !== null) return <Box flexDirection="column"><Header {...c} /><MemoryPane E={E} state={menu} ui={ui} now={now} cols={cols} act={act} /></Box>
  return (
    <Box flexDirection="column">
      <Header {...c} />
      {ui.legend && <Legend {...c} />}
      <Section E={E} k="sa" title="AGENTS" cols={cols} summary={snap.agents.length ? [{ t: `${live} live` }, ...(busy ? [{ t: ` · ${busy} busy`, dim: true } as Seg] : [])] : []}>
        {snap.agents.length ? <Table {...inner} /> : <Line E={E} w={cols - INDENT} k="pn" segs={[{ t: 'no agents read', dim: true }]} />}
      </Section>
      <Activity {...c} />
      {(snap.held || snap.memoryNotice) && <Held {...c} />}
      <MemoryRow {...c} />
      <Notices {...c} />
      <Orchestrator {...c} />
      <Footer {...c} />
    </Box>
  )
}

// ---- other surfaces: the same facts as plain lines ---------------------------------------------

export function Fallback(c: Ctx) {
  const { E, snap, ui, now, cols } = c
  const { Box } = E
  const tasks = taskSegs(snap, cols)
  const lines: Seg[][] = [runLine(snap, now), ...(tasks.length ? [tasks] : [])] // the run line carries the cost
  const bv = belayView(snap), paused = pausedText(snap, now)
  lines.push(bv.kind === 'doing' ? [{ t: `◐ belay ${bv.a.line}`, c: OK }] : [{ t: bv.kind === 'idle' ? IDLE_TEXT : unknownText(bv), dim: true }])
  if (paused) lines.push([{ t: `‖ ${paused}`, c: WARN }])
  for (const a of snap.agents) {
    lines.push([markSeg(a.state, snap.settings.marks), { t: ` ${rowName(a)} ${shortModel(a.model)} · ` }, ...ctxSegs(a, snap.settings), { t: ' · ' },
      ...cacheSegs(a, snap.settings, snap.fetchedAt, now), { t: ` · ${money(a.costUsd)}` }, { t: a.task ? ` · ${a.task.id}` : '', dim: true }])
    const note = agentNote(a, isBusy(a), snap.fetchedAt, now)
    if (note) lines.push([{ t: '  ', dim: true }, ...note])
  }
  if (snap.memoryNotice) lines.push(memoryFallbackSegs(snap.memoryNotice))
  if (snap.held) { // plain text: the review button is the terminal pane's alone
    for (const r of snap.held.reviews) lines.push([{ t: `◇ ${reviewLine(r)}`, c: WARN }])
    if (snap.held.decided) lines.push([{ t: `◇ the orchestrator decided ${snap.held.decided} held note${snap.held.decided === 1 ? '' : 's'} · belay memory held` }])
    if (snap.held.count > 0) lines.push([{ t: `◇ ${heldLine(snap.held, now)}`, c: WARN }])
  }
  for (const n of snap.notices) lines.push([{ t: `${TONE[n.tone].glyph} ${n.text}`, c: TONE[n.tone].color, dim: ui.seen.includes(n.key) }])
  const u = snap.noticesUnread
  if (u) for (const t of wrapHard(`${u.gap === 'notes' ? '' : 'notices '}${unreadWord(u)}: ${unreadLine(u)}`, cols)) lines.push([{ t, dim: true }])
  if (snap.mode === 'headless') for (const e of (snap.transcript ?? []).slice(-5)) lines.push([{ t: e.text, dim: e.kind !== 'text' }])
  const stale = staleLine(snap)
  if (stale) lines.push([{ t: stale, dim: true }])
  for (const e of snap.errors) lines.push([{ t: e, dim: true }])
  return <Box flexDirection="column">{lines.map((s, i) => <Line E={E} w={cols} segs={s} k={`f${i}`} />)}</Box>
}

