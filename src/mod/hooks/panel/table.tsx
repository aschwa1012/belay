// The agent table: its columns, the task label, an opened agent's detail and the rows. Drawing only.

import type { BelayAgent, BelayPanelSnap } from '../../types/index'
import { cacheSegs, ctxSegs, type CtxMode, dur, fitSegs, interactiveMark, interactiveOrch, isBusy, isLive, isReviewWorker, markSeg, markWidth, money, rowName, STATE_NAME, type Seg } from './model'
import { cells, clipCells, wrapParts } from './wrap'
import { clip, Line, pad, padName, shortModel, tp, type Act, type Ctx, type Els } from './base'
import { ATTN, ERR, OK } from './theme'
import { hhmm } from './sections'
import { name } from './merges'
import { agentNote, doingLine, silentText, stoppedText } from './activity'

type Cols = { mark: number; agent: number; id: number; model: boolean; task: number; ctx: number; ctxMode: CtxMode; cache: number; cost: number }

// Every cell is followed by one column of space. When the pane is narrow whole columns drop, the
// least needed first: task, cache, context, the model name, then the id is cut. Nothing is squeezed.
function columns({ snap, cols }: Ctx): Cols {
  const s = snap.settings
  const longest = snap.agents.reduce((m, a) => Math.max(m, rowName(a).length), 0)
  const c: Cols = {
    mark: markWidth(s.marks), agent: 0, id: Math.max(6, Math.min(16, longest)), model: true, task: 0,
    ctx: 6, ctxMode: 'tokens', cache: s.cache === 'both' ? 11 : 5, cost: 7,
  }
  const kind = s.task === 'kind'
  // `kind` is the cheapest column to keep: its label (`work`, `rev`, `research`) is reserved before the cache and the
  // context are dropped, and grows to take the review verdict and the ▲ id when there is room. Only the label is kept last.
  const labelW = kind ? Math.max(4, ...snap.agents.map(a => cells(taskSegs(a, snap, 99)[0]?.t ?? ''))) : 0
  const fullW = kind ? Math.max(labelW, ...snap.agents.map(a => cells(taskSegs(a, snap, 99).map(x => x.t).join('')))) : 0
  if (kind) c.task = fullW
  const total = (): number => (c.mark + 1) + (c.id + (c.model ? 8 : 0) + 1) + (c.ctx ? c.ctx + 1 : 0) + (c.cache ? c.cache + 1 : 0) + (c.task ? c.task + 1 : 0) + (c.cost + 1)
  const cacheW = c.cache
  if (total() > cols) c.cache = 0
  if (kind && total() > cols) { // the verdict and the ▲ drop before the context does, and give the cache back if it then fits
    c.task = labelW
    c.cache = cacheW
    if (total() > cols) c.cache = 0
  }
  if (total() > cols) c.ctx = 0
  if (total() > cols) c.model = false
  if (total() > cols) c.task = 0
  if (total() > cols) c.id = Math.max(3, c.id - (total() - cols))
  // The column starts as the tokens alone and takes the percent (and the bar) only from room the task column does not want, so the percent is what goes first.
  // What the task column still wants to show whole: the kind label with its verdict and mark, or the title (up to 24 cells). The tokens give way to that, and the
  // percent gives way first.
  const titleW = !kind && s.task !== 'off' ? Math.min(24, Math.max(8, ...snap.agents.map(a => cells(taskSegs(a, snap, 99).map(x => x.t).join(''))))) : 0
  const want = kind ? Math.max(0, fullW - c.task) : titleW
  if (c.ctx > 0 && cols - total() - 1 < want) c.ctx = 0
  if (c.ctx > 0) {
    const wide = s.context === 'both' ? 20 : 13
    for (const [mode, w] of [['full', wide], ['mid', 13]] as const) {
      if (w > c.ctx && cols - total() - 1 - want >= w - c.ctx) { c.ctx = w; c.ctxMode = mode; break }
    }
  }
  c.agent = c.id + (c.model ? 8 : 0)
  const t = cols - total() - 1
  if (kind) { if (c.task) c.task = Math.min(fullW, c.task + Math.max(0, t + 1)) }
  else c.task = s.task === 'off' || t < 8 ? 0 : t
  return c
}

// The kind of work an agent is on, from its role: a reviewer is `rev`, a researcher `research`, a worker with no
// role `work`. Any other role names itself.
function kindOf(a: BelayAgent): string {
  const r = (a.role ?? '').toLowerCase()
  if (!r || r === 'coder' || r === 'worker') return 'work'
  if (r.startsWith('review')) return 'rev'
  if (r.startsWith('research')) return 'research'
  return r
}

// One readable label, never two cut fragments: the id and title when both fit, else the title alone (the id is in the
// detail), else the id. The verdict and the permission mark are parts that drop whole from the end.
// How a dead review worker ended: cut (its process was ended with a non-zero exit, as when closing the run does), or no answer (it died without one).
const reviewOutcome = (a: BelayAgent, snap: BelayPanelSnap): string => {
  const n = snap.notices.find(x => x.kind === 'worker_dead' && x.agentId === a.id)
  return n && /^exit [1-9]/.test(n.ids) ? 'cut' : 'no answer'
}

function taskSegs(a: BelayAgent, snap: BelayPanelSnap, room: number): Seg[] {
  if (interactiveOrch(a, snap)) return [{ t: clip('interactive', room), dim: true }]
  if (a.state === 'dead' && isReviewWorker(a)) return [{ t: clip(reviewOutcome(a, snap), room), dim: true }]
  if (a.role === 'orchestrator') return [{ t: clip(snap.settings.task === 'kind' ? 'orch' : 'orchestrator', room), dim: true }]
  const perm = snap.notices.find(n => n.tone === 'permission' && n.agentId === a.id)
  const v = a.task && snap.notices.find(n => n.taskId === a.task!.id && (n.tone === 'holds' || n.tone === 'refuted'))
  const tail: Seg[] = []
  if (v) tail.push({ t: ' → ', brk: true }, { t: v.tone === 'holds' ? 'holds' : 'refuted', c: v.tone === 'holds' ? OK : ERR })
  if (perm) tail.push({ t: ` ▲ ${perm.ids}`, c: ATTN, brk: true })
  if (snap.settings.task === 'kind') {
    // The kind label is kept last: the permission mark drops first, then the verdict. A request id is about 30 cells, so
    // the mark stands alone here; the id and the commands are in the permission notice.
    const kt: Seg[] = tail.map(x => (x.c === ATTN ? { ...x, t: ' ▲' } : x))
    return fitSegs([a.task ? { t: clip(kindOf(a), room) } : { t: '—', dim: true }, ...kt], room)
  }
  const kept = fitSegs([{ t: '' }, ...tail], Math.max(1, room - 6)).slice(1)
  const label = Math.max(1, room - cells(kept.map(x => x.t).join('')))
  if (!a.task) return fitSegs([{ t: 'no task', dim: true }, ...kept], room)
  const id = name(a.task.id)
  const title = (a.task.title ?? '').trim()
  const both = title ? `${id} ${title}` : id
  if (cells(both) <= label) return [...(title ? [{ t: id, dim: true }, { t: ` ${title}` }] : [{ t: id, dim: true }]), ...kept]
  return [title ? { t: clip(title, label) } : { t: clip(id, label), dim: true }, ...kept]
}

// An estimate made from the transcript at API rates is marked with ≈; any other basis, or none, is drawn as a plain figure.
const ESTIMATE_BASIS = 'transcript, API rates'

// An estimate shows as ≈$12.34; from $100 up the cents go (≈$123), so it still fits the cost column.
const costText = (a: BelayAgent): string => (a.costUsd !== null && a.costBasis === ESTIMATE_BASIS ? (Number(a.costUsd.toFixed(2)) >= 100 ? `≈$${Math.round(a.costUsd)}` : `≈${money(a.costUsd)}`) : money(a.costUsd))

const LABEL = 8

// The context figure is right-aligned; beside the cache column it keeps one more column of space (when it fits), so the cache bar does not read as part of it.
const ctxGap = (w: Cols): boolean => w.ctxMode !== 'tokens' && w.cache > 0

// A detail row is a label and parts. The parts join with `sep` and wrap under the label instead of being cut.
type DRow = { k: string; parts: string[]; sep: string; note?: Seg }

function Detail({ E, a, snap, now, cols, last }: { E: Els; a: BelayAgent; snap: BelayPanelSnap; now: number; cols: number; last: boolean }) {
  const { Box } = E
  const rows: DRow[] = []
  rows.push({ k: 'status', sep: ' · ', parts: [interactiveOrch(a, snap) ? 'interactive — its words are in its own window' : `${STATE_NAME[a.state]} — established by ${a.stateBy ?? 'not recorded'}`, a.pid !== null ? `pid ${a.pid}` : ''] })
  if (rowName(a) !== a.id) rows.push({ k: 'id', sep: ' ', parts: [a.id] })
  // When the worker row was first started, and how long ago. belay sets started_at at the first spawn and keeps it across a restart and a resume,
  // so this is the row's age (parked time included), not the uptime of the process now running. The exit shows when one is recorded.
  if (a.startedAtMs !== null) rows.push({ k: 'started', sep: ' · ', parts: [`${hhmm(a.startedAtMs)} (${dur(Math.max(0, now - a.startedAtMs))} ago)`, a.exitedAtMs !== null ? `exited ${hhmm(a.exitedAtMs)}` : ''] })
  const launch = [a.model, a.effort ? `effort ${a.effort}` : null, a.launchMode ? `mode ${a.launchMode}` : null, a.version ? `Claude Code ${a.version}` : null]
  // What the worker is doing (its stream, as belay reads it; the ages tick from the fetch), that it is silent and since when, and who stopped it.
  const doing = doingLine(a.doing, now - snap.fetchedAt), silent = silentText(a, now), stop = stoppedText(a)
  if (doing) rows.push({ k: 'doing', sep: ' ', parts: [doing] })
  if (silent) rows.push({ k: 'silent', sep: ' ', parts: [silent] })
  if (stop) rows.push({ k: 'stopped', sep: ' ', parts: [stop.replace(/^stopped by /, 'by ')] })
  rows.push({ k: 'launch', sep: ' · ', parts: launch.filter(Boolean).length ? launch.filter(Boolean) as string[] : ['not recorded'] })
  if (a.task) {
    const src = a.task.title && a.task.titleSource ? (/spec/.test(a.task.titleSource) ? ' (from spec)' : ` (${a.task.titleSource})`) : ''
    rows.push({ k: 'task', sep: ' ', parts: [`${a.task.id} ${a.task.title ?? ''}`.trim()], ...(src ? { note: { t: src, dim: true } } : {}) })
  }
  if (a.ctxTokens !== null) rows.push({ k: 'context', sep: ' ', parts: [`${a.ctxTokens.toLocaleString('en-US')} tokens${a.ctxWindow ? ` of ${a.ctxWindow.toLocaleString('en-US')}` : ' (window unknown)'}`] })
  if (a.cache) {
    const age = a.cache.ageMs !== null ? a.cache.ageMs + Math.max(0, now - snap.fetchedAt) : null
    rows.push({ k: 'cache', sep: ' · ', parts: [`TTL ${a.cache.ttlS !== null ? dur(a.cache.ttlS * 1000) : 'unknown'}${a.cache.ttlBy ? `, read from ${a.cache.ttlBy}` : ''}`, age !== null ? `age ${dur(age, true)}` : ''] })
  }
  rows.push({ k: 'cost', sep: ' ', parts: [a.costUsd === null ? 'not yet recorded' : `${money(a.costUsd)}${a.costSource ? ` (${a.costSource})` : ''}`] })
  if (a.state === 'dead' && isReviewWorker(a)) {
    rows.unshift({ k: 'outcome', sep: ' · ', parts: [reviewOutcome(a, snap), a.stateBy ?? 'not recorded'] })
    rows.push({ k: 'clear', sep: ' ', parts: [`belay worker rm ${a.id}`] })
  }
  rows.push({ k: 'logs', sep: ' ', parts: [`belay logs ${a.id}`] })
  const room = Math.max(8, cols - 2 - LABEL)
  const flush = cols - 2 // an id wider than the value room goes on its own line with the label's indent removed
  return (
    <Box flexDirection="column" paddingLeft={2} marginBottom={last ? 0 : 1}>
      {rows.flatMap(r => {
        const note = r.note ? cells(r.note.t) : 0
        const lines = wrapParts(r.parts, r.sep, room).filter(t => t !== '')
        // The note is counted: it shares the last line when it fits there, else it takes a line of its own.
        const noteOwn = !!r.note && (lines.length === 0 || cells(lines[lines.length - 1]!) + note > (cells(lines[lines.length - 1]!) > room ? flush : room))
        const out: { t: string; flush: boolean; note?: Seg }[] = lines.map((t, i) => ({ t, flush: cells(t) > room && cells(t) <= flush, ...(i === lines.length - 1 && r.note && !noteOwn ? { note: r.note } : {}) }))
        if (!out.length) out.push({ t: '', flush: false })
        if (out[0]!.flush) out.unshift({ t: '', flush: false }) // the label alone, its flush id on the next line
        if (noteOwn) out.push({ t: '', flush: false, note: { ...r.note!, t: r.note!.t.trimStart() } })
        return out.map((l, i) => {
          const first = i === 0
          const segs: Seg[] = l.flush ? [{ t: l.t }] : [{ t: pad(first ? r.k : '', LABEL), dim: true }, { t: l.t }]
          if (l.note) segs.push(l.note)
          return <Line E={E} k={`d-${a.id}-${r.k}-${i}`} segs={segs} w={cols - 2} />
        })
      })}
    </Box>
  )
}

function AgentRow(c: Ctx & { a: BelayAgent; c: Cols; last: boolean }) {
  const { E, a, snap, ui, now, act } = c
  const { Box, Text, Button } = E
  const w = c.c
  // `gap`: one more column of space inside the cell's right edge, so a right-aligned figure keeps two columns from the cell after it.
  const cell = (key: string, width: number, segs: Seg[], end = false, gap = false) => (
    <Box key={key} width={width} flexShrink={0} marginRight={1} {...(gap ? { paddingRight: 1 } : {})} {...(end ? { justifyContent: 'flex-end' } : {})}>{segs.map(s => <Text {...tp(s)}>{s.t}</Text>)}</Box>
  )
  const io = interactiveOrch(a, snap)
  const ctx = ctxSegs(a, snap.settings, w.ctxMode)
  const note = ui.selected === a.id ? null : agentNote(a, isBusy(a), snap.fetchedAt, now) // the opened detail carries every line itself
  const mk = io ? interactiveMark(snap.settings.marks) : markSeg(a.state, snap.settings.marks)
  return (
    <Box key={`row-${a.id}`} flexDirection="column">
      <Box>
        {cell('m', w.mark, [mk])}
        <Box key="a" width={w.agent} flexShrink={0} marginRight={1}>
          <Button key={`agent:${a.id}`} label={padName(rowName(a), w.id)} plain onPress={() => act.select(a.id)} />
          {w.model ? <Text dimColor> {pad(shortModel(a.model), 7)}</Text> : null}
        </Box>
        {w.task > 0 && cell('t', w.task, taskSegs(a, snap, w.task))}
        {w.ctx > 0 && cell('x', w.ctx, ctx, true, ctxGap(w) && cells(ctx.map(s => s.t).join('')) < w.ctx)}
        {w.cache > 0 && cell('k', w.cache, cacheSegs(a, snap.settings, snap.fetchedAt, now))}
        {cell('$', w.cost, [{ t: a.costUsd === null && io ? 'n/a' : costText(a), dim: a.costUsd === null }], true)}
      </Box>
      {note && <Box key={`note-${a.id}`} paddingLeft={w.mark + 1}><Line E={E} w={Math.max(1, c.cols - w.mark - 1)} k={`an-${a.id}`} segs={note} /></Box>}
      {ui.selected === a.id && <Detail E={E} a={a} snap={snap} now={now} cols={c.cols} last={c.last} />}
    </Box>
  )
}

export function Table(c: Ctx) {
  const { E, snap, ui, act, cols } = c
  const { Box, Button } = E
  const w = columns(c)
  const live = snap.agents.filter(isLive)
  const fin = snap.agents.filter(a => !isLive(a))
  // The last row on show has no blank line under its opened detail: the next section brings its own.
  const lastRow = fin.length > 0 && !ui.foldOpen ? null : [...live, ...(ui.foldOpen ? fin : [])].at(-1)
  return (
    <Box flexDirection="column">
      <Box key="th">
        <Box width={w.mark} marginRight={1}>{null}</Box>
        <Line E={E} w={cols - w.mark - 1} k="th1" segs={[{ t: pad('agent', w.agent + 1), dim: true }, ...(w.task > 0 ? [{ t: pad('task', w.task + 1), dim: true }] : []),
          ...(w.ctx > 0 ? [{ t: ctxGap(w) ? `${' '.repeat(Math.max(0, w.ctx - 4))}ctx  ` : `${' '.repeat(Math.max(0, w.ctx - 3))}ctx `, dim: true }] : []), ...(w.cache > 0 ? [{ t: pad('cache', w.cache + 1), dim: true }] : []), { t: ' '.repeat(Math.max(0, w.cost - 4)) + 'cost', dim: true }]} />
      </Box>
      {live.map(a => <AgentRow {...c} a={a} c={w} last={a === lastRow} />)}
      {fin.length > 0 && (
        <Button key="fold" plain dimColor label={`${ui.foldOpen ? '▾' : '▸'} ${fin.length} finished`} onPress={act.fold} />
      )}
      {ui.foldOpen && fin.map(a => <AgentRow {...c} a={a} c={w} last={a === lastRow} />)}
    </Box>
  )
}
