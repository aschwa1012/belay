// What belay itself is doing, and what each agent is doing, as plain facts and lines. Pure (no `$`, no drawing, no host import) so a cjs test can load it.
// Read from `belay agents --json` (the agents part of `belay panel-read`): the `belay` field, each row's `doing`, `silent_since` / `silent_kind` and
// `stopped_by`, and the run's `paused_by`. A field that is missing or the wrong type is null and draws nothing; nothing here is invented, and a
// belay whose activity is absent is "not read" (or its read failed or timed out), never "idle".

import type { BelayActivity, BelayAgent, BelayDoing, BelayPanelSnap, BelayStep } from '../../types/index'
import { arr, clean, dur, num, obj, str, type Seg } from './model'

const bool = (x: unknown): boolean | null => (typeof x === 'boolean' ? x : null)

// ---- belay's own activity ---------------------------------------------------------------------------

// null when the field is absent, null, or has no usable idle flag: that is "not known". idle:true is idle whatever else it carries; idle:false needs a
// step or a line to say what, else it is not known too (a busy belay that names nothing is not shown as a fact).
export function normBelay(raw: unknown): BelayActivity | null {
  const b = obj(raw)
  if (!b) return null
  const idle = bool(b.idle)
  if (idle === null) return null
  const steps: BelayStep[] = []
  for (const r of arr(b.steps)) {
    const s = obj(r), text = s && str(s.text)
    if (!s || !text) continue
    steps.push({ kind: str(s.kind) ?? 'step', text: clean(text, 300), taskId: str(s.task_id), ms: num(s.ms), ...(s.unproven === true ? { unproven: true } : {}) })
  }
  const l = str(b.line)
  const line = l ? clean(l, 600) : null
  if (idle) return { idle: true, line: null, steps: [], ownerPid: num(b.owner_activity_pid), by: str(b.established_by) }
  if (!steps.length && !line) return null
  return { idle: false, line: line ?? steps.map(s => s.text).join('; '), steps, ownerPid: num(b.owner_activity_pid), by: str(b.established_by) }
}

// Why there is no activity: 'unread' (no read was made this round, or belay's answer carried no usable activity field), 'failed' or 'timeout' (the
// agents read of this round, from the snapshot's readIssues; the reason itself is the stale line's to say, not repeated here).
export type UnknownWhy = 'unread' | 'failed' | 'timeout'
export type BelayView = { kind: 'doing'; a: BelayActivity } | { kind: 'idle'; a: BelayActivity } | { kind: 'unknown'; why: UnknownWhy }
export function agentsReadState(snap: Partial<Pick<BelayPanelSnap, 'readIssues'>>): UnknownWhy {
  const i = (snap.readIssues ?? []).find(r => r.verb === 'agents')
  return i ? (i.timedOut ? 'timeout' : 'failed') : 'unread'
}
export function belayView(snap: Pick<BelayPanelSnap, 'belay'> & Partial<Pick<BelayPanelSnap, 'readIssues'>>): BelayView {
  const a = snap.belay ?? null
  return !a ? { kind: 'unknown', why: agentsReadState(snap) } : a.idle ? { kind: 'idle', a } : { kind: 'doing', a }
}

// A step's age now: the fetched `ms` plus the time since the fetch (it ticks between fetches, as the cache countdown does). null when belay gave none.
export const stepAgeMs = (s: BelayStep, fetchedAt: number, now: number): number | null => (s.ms === null ? null : s.ms + Math.max(0, now - fetchedAt))

// One pane row per step in flight: how long it has run (ticking), then belay's own words for it. A step with no age (a wait) is its words alone.
export function stepSegs(s: BelayStep, fetchedAt: number, now: number): Seg[] {
  const age = stepAgeMs(s, fetchedAt, now)
  return age === null ? [{ t: s.text }] : [{ t: `${dur(age, true)} `, dim: true }, { t: s.text }]
}

export const IDLE_TEXT = 'belay is idle · nothing in flight'
export const UNKNOWN_TEXT = 'belay activity not read'
export const unknownText = (v: { why: UnknownWhy }): string =>
  v.why === 'failed' ? 'belay activity not known · the read failed' : v.why === 'timeout' ? 'belay activity not known · the read timed out' : UNKNOWN_TEXT

export function pausedText(snap: Pick<BelayPanelSnap, 'pausedAtMs' | 'pausedBy' | 'endedAtMs'>, now: number): string | null {
  if (snap.pausedAtMs === null || snap.endedAtMs !== null) return null
  return `run paused ${dur(Math.max(0, now - snap.pausedAtMs))} ago${snap.pausedBy ? ` by ${snap.pausedBy}` : ' (by whom is not recorded)'}`
}

// The pane section's summary: what is in flight, or one dim word for the other two states.
// A step is in flight when belay does something now: a wait on a gate and a claim belay could not prove running are not.
export const inFlight = (s: BelayStep): boolean => s.kind !== 'waiting' && s.unproven !== true
export function activitySummary(v: BelayView): Seg[] {
  if (v.kind === 'doing') {
    const n = v.a.steps.length ? v.a.steps.filter(inFlight).length : 1
    const w = v.a.steps.length - (v.a.steps.length ? n : 0)
    return [...(n ? [{ t: `${n} in flight` } as Seg] : []), ...(w ? [{ t: `${n ? ' · ' : ''}${w} waiting`, dim: true } as Seg] : [])]
  }
  return [{ t: v.kind === 'idle' ? 'idle' : v.why === 'failed' ? 'read failed' : v.why === 'timeout' ? 'read timed out' : 'not read', dim: true }]
}

// The band's belay element. doing: belay's line (precedes the orchestrator and plain fallbacks). idle / unknown: a short dim tail that the caller
// appends and may drop whole when the band is narrow. null for a doing view: it is the message itself.
export function bandBelay(v: BelayView): Seg[] | null {
  if (v.kind === 'doing') return [v.a.steps.length === 0 || v.a.steps.some(inFlight) ? { t: `◐ belay ${v.a.line}`, c: 'success' } : { t: `◌ belay ${v.a.line}`, dim: true }]
  return null
}
export const bandTail = (v: BelayView): Seg => ({ t: v.kind === 'idle' ? ' · belay idle' : v.kind === 'unknown' ? (v.why === 'failed' ? ' · belay read failed' : v.why === 'timeout' ? ' · belay read timed out' : ' · belay activity not read') : '', dim: true, brk: true })

// ---- what an agent is doing -------------------------------------------------------------------------

function normTool(raw: unknown, ageKey: string): { name: string; summary: string | null; ageMs: number | null } | null {
  const t = obj(raw), name = t && str(t.name)
  return t && name ? { name: clean(name, 40), summary: str(t.summary) ? clean(str(t.summary)!, 120) : null, ageMs: num(t[ageKey]) } : null
}

// null unless belay read a stream for the worker (exists true).
export function normDoing(raw: unknown): BelayDoing | null {
  const d = obj(raw)
  if (!d || d.exists !== true) return null
  const t = str(d.turn)
  return {
    turn: t === 'in_turn' || t === 'between_turns' ? t : 'unknown', lastEventAgeMs: num(d.last_event_age_ms),
    lastTool: normTool(d.last_tool, 'age_ms'), openTool: normTool(d.open_tool, 'open_ms'), tailKb: num(d.tail_bytes) === null ? null : Math.round(num(d.tail_bytes)! / 1024),
  }
}

export type AgentExtras = Pick<BelayAgent, 'doing' | 'silentSinceMs' | 'silentKind' | 'stoppedBy'>
export function normAgentExtras(a: Record<string, unknown>): AgentExtras {
  return { doing: normDoing(a.doing), silentSinceMs: num(a.silent_since), silentKind: str(a.silent_kind) ? clean(str(a.silent_kind)!, 40) : null, stoppedBy: str(a.stopped_by) ? clean(str(a.stopped_by)!, 80) : null }
}

// belay's line form of `doing` (src/core/stream-doing.cjs line()), with its ages moved on by `since` ms (the time since the fetch).
export function doingLine(d: BelayDoing | null | undefined, since = 0): string | null {
  if (!d) return null
  const age = (ms: number | null): number | null => (ms === null ? null : ms + Math.max(0, since))
  const ev = age(d.lastEventAgeMs)
  const evText = ev === null ? '' : `last event ${dur(ev, true)} ago`
  const o = d.openTool, l = d.lastTool
  const tool = o ? `${o.name}${o.summary ? ` ${o.summary}` : ''} open${age(o.ageMs) !== null ? ` ${dur(age(o.ageMs)!, true)}` : ''}`
    : !l ? d.tailKb === null ? 'no tool call in the tail of its stream' : `no tool call in the last ${d.tailKb} KB of its stream`
    : `last tool ${l.name}${l.summary ? ` ${l.summary}` : ''}${age(l.ageMs) !== null ? ` ${dur(age(l.ageMs)!, true)} ago` : ''}`
  const turn = d.turn === 'between_turns' ? 'between turns' : d.turn === 'in_turn' ? 'in a turn' : 'turn state unknown'
  return `${turn}; ${tool}${evText ? `; ${evText}` : ''}`
}

export const silentText = (a: BelayAgent, now: number): string | null =>
  a.silentSinceMs === null ? null : `silent since ${dur(Math.max(0, now - a.silentSinceMs), true)} ago (last event ${a.silentKind ?? 'kind not recorded'}): a model reply is owed and no event has come`
export const stoppedText = (a: BelayAgent): string | null => (a.stoppedBy ? `stopped by ${a.stoppedBy}` : null)

// The one dim line under an agent's row, or null when there is nothing to say. A worker's `doing` shows only while it is busy (between turns it is
// in the detail), silence and who stopped it always show. Parts drop whole from the end when the pane is narrow.
export function agentNote(a: BelayAgent, busy: boolean, fetchedAt: number, now: number): Seg[] | null {
  const parts: Seg[] = []
  const stop = stoppedText(a)
  const sep = (): Seg[] => (parts.length ? [{ t: ' · ', dim: true, brk: true }] : [])
  if (stop) parts.push({ t: stop, dim: true, brk: true })
  if (a.silentSinceMs !== null) parts.push(...sep(), { t: `silent ${dur(Math.max(0, now - a.silentSinceMs))}${a.silentKind ? ` (after ${a.silentKind})` : ''}`, c: 'warning', ...(parts.length ? {} : { brk: true as const }) })
  const d = busy || a.silentSinceMs !== null ? doingLine(a.doing, now - fetchedAt) : null
  if (d) parts.push(...(parts.length ? [{ t: ' · ', dim: true, brk: true } as Seg] : []), { t: d, dim: true })
  return parts.length ? parts : null
}
