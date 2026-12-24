// The panel's model: belay's JSON in, plain facts out. Pure; no `$`, no drawing. Everything is read
// defensively. A field that is missing or the wrong type becomes null and its column hides or falls
// back, and nothing here invents a value (belay invariant 4: every fact names what established it).

import type {
  BelayAgent, BelayCache, BelayDisplayState, BelayEntry, BelayNotice, BelayPanelFooter, BelayPanelSnap,
  BelayPanelUi, BelaySettings, BelayMemoryNotice,
} from '../../types/index'
import { cells, clipCells } from './wrap'
import { agentsReadState, bandBelay, bandTail, belayView, normAgentExtras, normBelay, pausedText } from './activity'
import { mergeNotice, name } from './merges'
import { normRetrievalModels } from './warm'
import { ctxColor, CTX_WARN_PCT, ERR, MUTED, OK, WARN } from './theme'

// `brk` marks the first segment of a part that may be dropped whole when the line is too wide (fitSegs).
export type Seg = { t: string; c?: string; dim?: boolean; bold?: boolean; brk?: true }

export const DEFAULT_SETTINGS: BelaySettings = {
  pane: 'docked', marks: 'shapes', cache: 'both', context: 'both', band: 'two-lines', task: 'kind',
}
export const DEFAULT_UI: BelayPanelUi = { open: false, selected: null, legend: false, foldOpen: false, noticesFold: false, groups: [], placed: false, seen: [], confirm: null, memTab: null, memConfirm: null, memNote: null, routeDraft: null }

// Every press that is not the review button cancels a pending confirm.
export const calm = (u: BelayPanelUi): BelayPanelUi => (u.confirm || u.memConfirm ? { ...u, confirm: null, memConfirm: null } : u)

export const num = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null)
export const str = (x: unknown): string | null => (typeof x === 'string' && x !== '' ? x : null)
export const obj = (x: unknown): Record<string, unknown> | null =>
  x !== null && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null
export const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : [])
// Control characters and line breaks never reach a Text: one line, one row.
export const clean = (s: string, cap = 200): string => {
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  return t.length > cap ? t.slice(0, cap - 1) + '…' : t
}

// ---- settings -----------------------------------------------------------------------------------

const ALLOWED: { [K in keyof BelaySettings]: readonly BelaySettings[K][] } = {
  pane: ['docked', 'above-prompt'], marks: ['shapes', 'words', 'colour'], cache: ['countdown', 'bar', 'both'],
  context: ['figure', 'bar', 'both'], band: ['one-line', 'two-lines', 'minimal'], task: ['kind', 'title', 'off'],
}

// `belay settings --json` is { found, path, parse_error, settings: [{ key, value, source, allowed }] }.
// A value outside the allowed set is ignored and the default stands.
export function parseSettings(json: unknown): BelaySettings {
  const out: BelaySettings = { ...DEFAULT_SETTINGS }
  for (const r of arr(obj(json)?.settings)) {
    const o = obj(r)
    const key = o && str(o.key)
    if (!o || !key || !key.startsWith('mod.')) continue
    const name = key.slice(4) as keyof BelaySettings
    if (name in ALLOWED && (ALLOWED[name] as readonly unknown[]).includes(o.value)) (out as Record<string, unknown>)[name] = o.value
  }
  return out
}

// `belay settings --json` says `memory_heavy` when any tier the settings resolve names a GPU model (the routing resolver decides, not the panel).
// Then the panel reads the Memory menu's badge beside its rounds; a config that leaves memory at its defaults costs no extra read.
export function heavyConfigured(json: unknown): boolean {
  return obj(json)?.memory_heavy === true
}

// `belay settings --json` carries `memory_notice` (null once a project is set). A malformed one is no notice.
export function parseMemoryNotice(json: unknown): BelayMemoryNotice | null {
  const n = obj(obj(json)?.memory_notice)
  const title = n && str(n.title), why = n && str(n.why), fix = n && str(n.fix)
  if (!n || !title || !why || !fix) return null
  return { title: clean(title, 80), why: clean(why, 240), fix: clean(fix, 400), configLine: clean(str(n.config_line) ?? '"memory": { "project": "<name>" }', 80), short: clean(str(n.short) ?? fix, 160) }
}

// The band's one-line warning and the plain-surface line for the notice (view.tsx draws exactly these).
export function memoryTitleSegs(n: BelayMemoryNotice): Seg[] {
  return [{ t: '▲ ', c: 'warning' }, { t: n.title, c: 'warning', bold: true }]
}
export function memoryFallbackSegs(n: BelayMemoryNotice): Seg[] {
  return [{ t: `▲ ${n.title}. ${n.short}`, c: 'warning' }]
}

// ---- agents -------------------------------------------------------------------------------------

const STATES: readonly BelayDisplayState[] = ['running', 'waiting', 'idle', 'stalled', 'permission', 'parked', 'dead', 'done', 'starting', 'stopping', 'unknown']
// Without a valid `display_state` the mark is unknown: the row's own state is never mapped to a rung.

function normCache(raw: unknown): BelayCache | null {
  const c = obj(raw)
  if (!c) return null
  const s = c.state
  return {
    ttlS: num(c.ttl_s), ttlBy: str(c.ttl_established_by), lastRequestAtMs: num(c.last_request_at_ms),
    ageMs: num(c.age_ms), leftMs: num(c.left_ms),
    state: s === 'warm' || s === 'low' || s === 'cold' ? s : 'unknown',
  }
}

function normAgent(raw: unknown): BelayAgent | null {
  const a = obj(raw)
  const id = a && str(a.id)
  if (!a || !id) return null
  const rawState = str(a.state)
  const ds = str(a.display_state)
  const fromDisplay = ds && (STATES as readonly string[]).includes(ds) ? (ds as BelayDisplayState) : null
  const t = obj(a.task)
  const task = t && str(t.id) ? { id: str(t.id) as string, title: str(t.title), titleSource: str(t.title_source), source: str(t.source) } : null
  return {
    id, role: str(a.role), substrate: str(a.substrate), model: str(a.model), effort: str(a.effort),
    state: fromDisplay ?? 'unknown',
    stateRaw: rawState,
    stateBy: fromDisplay ? str(a.display_state_established_by) : null,
    ctxTokens: num(a.context_tokens), ctxWindow: num(a.context_window), ctxPct: num(a.context_pct),
    costUsd: num(a.cost_usd), costSource: str(a.cost_source), costBasis: str(a.cost_basis),
    cache: normCache(a.cache), task,
    launchMode: str(a.permission_mode) ?? str(a.launch_mode), version: str(a.claude_code_version) ?? str(a.version),
    pid: num(a.pid), startedAtMs: num(a.started_at_ms), exitedAtMs: num(a.exited_at_ms), ...normAgentExtras(a),
  }
}

export type AgentsRead = Pick<BelayPanelSnap, 'runId' | 'mode' | 'startedAtMs' | 'pausedAtMs' | 'pausedBy' | 'belay' | 'endedAtMs' | 'tasks' | 'maxFixRounds' | 'fixHardCap' | 'fixHardCapSource' | 'embedder' | 'retrievalModels' | 'agents' | 'footer'>

// Only belay's two words count; anything else is an unknown mode.
const modeOf = (m: string | null): 'headless' | 'interactive' | null => (m === 'headless' || m === 'interactive' ? m : null)

export function normAgents(json: unknown): AgentsRead {
  const j = obj(json) ?? {}
  const agents = arr(j.agents).map(normAgent).filter((a): a is BelayAgent => a !== null)
  const f = obj(j.footer)
  const footer: BelayPanelFooter | null = f ? {
    agents: num(f.agents) ?? agents.length, totalCostUsd: num(f.total_cost_usd), notRecorded: num(f.cost_not_recorded) ?? 0,
    asOfMs: num(f.as_of_ms), highestCtxPct: num(f.highest_context_pct),
  } : null
  const run = obj(j.run) ?? {}
  const tc = obj(j.tasks) ?? obj(run.tasks)
  const held = new Set(agents.filter(a => a.task).map(a => a.task!.id)).size
  const tasks = tc ? { done: num(tc.done), total: num(tc.total), held } : held ? { done: null, total: null, held } : null
  return {
    runId: str(j.run_id), mode: modeOf(str(j.mode) ?? str(run.mode)),
    startedAtMs: num(j.started_at_ms), pausedAtMs: num(j.paused_at_ms), pausedBy: str(j.paused_by), belay: normBelay(j.belay), endedAtMs: num(j.ended_at_ms),
    tasks, maxFixRounds: num(j.max_fix_rounds), fixHardCap: num(j.fix_hard_cap), fixHardCapSource: str(j.fix_hard_cap_source),
    embedder: str(j.embedder) ?? str(run.embedder), retrievalModels: normRetrievalModels(j.retrieval_models), agents, footer,
  }
}

// ---- notices ------------------------------------------------------------------------------------

export const TONE: Record<BelayNotice['tone'], { glyph: string; color: string; rank: number }> = {
  permission: { glyph: '▲', color: 'permission', rank: 0 },
  dead: { glyph: '✕', color: 'error', rank: 1 },
  refuted: { glyph: '✕', color: 'error', rank: 2 },
  stalled: { glyph: '◌', color: 'warning', rank: 3 },
  paused: { glyph: '‖', color: WARN, rank: 4 },
  changed: { glyph: '▲', color: 'warning', rank: 5 },
  holds: { glyph: '✓', color: OK, rank: 6 },
  stopped: { glyph: '✓', color: 'inactive', rank: 7 },
  ended: { glyph: '✓', color: 'inactive', rank: 8 },
  memory: { glyph: '◇', color: 'warning', rank: 9 },
}

export function normNotices(json: unknown): BelayNotice[] {
  const out: BelayNotice[] = []
  for (const raw of arr(obj(json)?.events)) {
    const e = obj(raw)
    const kind = e && str(e.kind)
    if (!e || !kind) continue
    const ts = num(e.ts)
    const w = str(e.worker_id)
    const mk = (tone: BelayNotice['tone'], id: string, text: string, ids: string, cmd: string | null, agentId: string | null = w, taskId: string | null = null): void => {
      out.push({ key: `${kind}|${id}|${ts ?? ''}`, kind, tone, ts, agentId, taskId, text: clean(text), ids: clean(ids), cmd })
    }
    if (kind === 'permission_pending') {
      const r = str(e.request_id) ?? '?'
      mk('permission', r, `${r} · ${w ?? '?'} wants ${str(e.tool) ?? 'a tool'}`, r, `belay approve ${r}   ·   belay deny ${r}`)
    } else if (kind === 'worker_dead') {
      if (w && /^archreview-/.test(w)) mk('stopped', w, `${w} cut off before it answered`, `exit ${e.exit_code ?? '?'}`, `belay worker rm ${w}`) // a review's death is its outcome, not an alert
      else mk('dead', w ?? '?', `${w} dead · established by ${str(e.death_established_by) ?? 'not recorded'}`, `exit ${e.exit_code ?? '?'}`, `belay logs ${w}`)
    } else if (kind === 'worker_stopped') {
      mk('stopped', w ?? '?', `${w} stopped`, `exit ${e.exit_code ?? '?'}`, `belay logs ${w}`)
    } else if (kind === 'worker_stalled') {
      const age = num(e.last_event_age_ms)
      mk('stalled', w ?? '?', `${w} stalled · no event for ${age === null ? '?' : dur(age, true)}`, `pid ${e.pid ?? '?'}`, `belay logs ${w}`)
    } else if (kind === 'review_verdict') {
      const t = str(e.task_id) ?? '?'
      const by = str(e.judged_by) ? ` · ${str(e.judged_by)}` : ''
      if (e.executable === false) { // the reviewer gave a verdict and belay did not take it (its own work, a stale hand-back): it counts for nothing, so it is drawn as neither
        if (e.verdict === 'holds' || e.verdict === 'refuted') mk('changed', t, `review verdict "${e.verdict}" not accepted${by} · ${str(e.reason) ?? 'reason not recorded'}`, name(t), null, null, t)
        continue
      }
      const holds = e.passed !== false && (e.verdict === 'holds' || (e.passed === true && e.verdict == null))
      if (!holds && e.verdict !== 'refuted' && e.passed !== false) continue
      mk(holds ? 'holds' : 'refuted', t, `review ${holds ? 'holds' : 'refuted'}${by}`, name(t), null, null, t)
    } else if (kind === 'instructions_changed') {
      const t = str(e.task_id) ?? '?'
      const paths = arr(e.paths).map(p => str(p)).filter((p): p is string => !!p)
      if (!paths.length) continue
      const more = (num(e.count) ?? paths.length) - Math.min(2, paths.length)
      const merged = !str(e.merged_into) ? 'not merged' : e.review_held === true ? 'merged, review holds' : e.review_held === false ? 'merged, no review holds' : 'merged'
      mk('changed', `${t}:${str(e.digest) ?? ''}`, `${name(t)} changes ${paths.slice(0, 2).map(p => clean(p, 60)).join(', ')}${more > 0 ? ` +${more}` : ''} · ${merged}`, '', str(e.command), w, t)
    } else if (kind === 'researcher_changed') {
      const paths = arr(e.paths).map(p => str(p)).filter((p): p is string => !!p)
      if (!paths.length) continue
      const n = num(e.count) ?? paths.length, many = arr(e.workers).length, more = n - Math.min(2, paths.length)
      const where = e.own === true ? `in researcher ${w ?? '?'}'s own tree` : many > 1 ? `while ${many} researchers ran commands` : `while researcher ${w ?? '?'} ran a command`
      mk('changed', w ?? '?', `${n} file${n === 1 ? '' : 's'} changed ${where} · ${paths.slice(0, 2).map(p => clean(p, 60)).join(', ')}${more > 0 ? ` +${more}` : ''}`, '', str(e.command))
    } else if (kind === 'run_paused') {
      mk('paused', str(e.run_id) ?? '?', `run paused${str(e.paused_by) ? ` by ${str(e.paused_by)}` : ''}`, str(e.run_id) ?? '', null, null)
    } else if (kind === 'notes_unembedded') {
      const n = num(e.count) ?? 0
      if (n <= 0) continue
      const names = Object.keys(obj(e.by_project) ?? {}).sort()
      mk('memory', String(n), `${n} note${n === 1 ? '' : 's'} unembedded`, names.join(' '), `belay memory embed --project ${names.length === 1 ? names[0] : '<p>'}`, null)
    } else if (kind === 'holds_unreadable') {
      // A held row the read filter cannot read: its note, or every note of its project, is withheld from workers closed until it is fixed.
      const n = num(e.count) ?? 0
      if (n <= 0) continue
      const closed = arr(e.closed_projects).map(p => str(p)).filter((p): p is string => !!p).map(p => clean(p, 64))
      mk('memory', String(n), `${n} held row${n === 1 ? '' : 's'} unreadable${closed.length ? ` · every note of ${closed.join(', ')} withheld` : ''}`, closed.join(' '), 'belay memory held', null)
    } else if (kind === 'run_ended') {
      mk('ended', str(e.run_id) ?? '?', `run ended · ${str(e.exit_reason) ?? 'reason not recorded'}`, str(e.run_id) ?? '', null, null)
    } else if (kind === 'merge') {
      const m = mergeNotice(e) // null for a merge that is settled
      if (m) mk(m.tone, m.id, m.text, m.ids, m.cmd, null)
    }
  }
  return out
}

// The pane draws the newest NOTICE_ROWS notices and counts the older ones under them ("and N older"). A merge is listed only while it is open, so it
// leads the others however old it is.
export const NOTICE_ROWS = 8
export const byNewest = (ns: BelayNotice[]): BelayNotice[] => [...ns].sort((a, b) => Number(b.kind === 'merge') - Number(a.kind === 'merge') || (b.ts ?? 0) - (a.ts ?? 0))
// The notices that opening or watching the pane marks seen (decision 3): every one while the NOTICES list is open, older ones counted under it
// included (marking only the drawn rows would leave the older ones new for ever); none while the list is folded or the Memory menu covers the pane.
export const noticesSeen = (ns: BelayNotice[], ui: BelayPanelUi): BelayNotice[] => (ui.noticesFold || ui.memTab !== null ? [] : ns)

// A stopped worker is not one of decision 5's notices: it is listed in the pane, never in the band or the count.
export const unseenNotices = (ns: BelayNotice[], ui: BelayPanelUi): BelayNotice[] =>
  ns.filter(n => n.tone !== 'stopped' && !ui.seen.includes(n.key)).sort((a, b) => TONE[a.tone].rank - TONE[b.tone].rank || (b.ts ?? 0) - (a.ts ?? 0))

// ---- transcript ---------------------------------------------------------------------------------

export function normTranscript(json: unknown): BelayEntry[] {
  const out: BelayEntry[] = []
  for (const raw of arr(obj(json)?.entries)) {
    const e = obj(raw)
    const kind = e && str(e.kind)
    if (!e || !kind) continue
    let text = ''
    if (kind === 'tool') {
      const ids = Object.entries(obj(e.ids) ?? {}).map(([k, v]) => `${k}=${v}`).join(' ')
      const res = e.result === null || e.result === undefined ? 'no result yet' : e.result === 'ok' ? 'ok' : (str(e.error_code) ?? 'error')
      text = `${(str(e.tool) ?? 'tool (call outside the window)').replace(/^mcp__belay__/, '')}${ids ? ' ' + ids : ''} → ${res}`
    } else if (kind === 'result') {
      text = `turn end${num(e.total_cost_usd) !== null ? ` · $${(e.total_cost_usd as number).toFixed(2)}` : ''}`
    } else text = str(e.text) ?? ''
    const at = typeof e.ts === 'string' ? Date.parse(e.ts) : NaN // belay gives an ISO string
    if (text) out.push({ kind, text: clean(text, kind === 'text' ? 4000 : 400), ts: Number.isFinite(at) ? at : null })
  }
  return out
}

export const lastWords = (t: BelayEntry[] | null): BelayEntry | null => {
  for (let i = (t?.length ?? 0) - 1; i >= 0; i -= 1) if (t![i]!.kind === 'text') return t![i]!
  return null
}

// Two periods of the slowest poll (the band's 5 s): older than this, or after a failed read, the line is stale.
export const TRANSCRIPT_STALE_MS = 10000

// ---- figures ------------------------------------------------------------------------------------

export function dur(ms: number, fine = false): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return fine && s % 60 ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${m}m`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}
export const money = (x: number | null): string => (x === null ? '$ —' : `$${x.toFixed(2)}`)

export function bar(frac: number, width: number): { on: string; off: string } {
  const p = Math.max(0, Math.min(1, frac))
  const n = Math.round(p * width)
  return { on: '▰'.repeat(n), off: '▱'.repeat(width - n) }
}

// The cache's time left now: the fetched left_ms less the time since the fetch (a local tick between
// fetches). null when belay did not give a left_ms; the state then falls back to belay's own word.
export function cacheNow(c: BelayCache | null, fetchedAt: number, now: number): { leftMs: number | null; state: BelayCache['state'] } {
  if (!c) return { leftMs: null, state: 'unknown' }
  if (c.leftMs === null) return { leftMs: null, state: c.state }
  const left = c.leftMs - Math.max(0, now - fetchedAt)
  const low = Math.min(600000, (c.ttlS ?? 3600) * 1000 * 0.2)
  return { leftMs: left, state: left <= 0 ? 'cold' : left < low ? 'low' : 'warm' }
}
const CACHE_COLOR = { warm: 'success', low: 'warning', cold: 'inactive', unknown: 'inactive' } as const

export function cacheSegs(a: BelayAgent, s: BelaySettings, fetchedAt: number, now: number): Seg[] {
  const { leftMs, state } = cacheNow(a.cache, fetchedAt, now)
  const c = CACHE_COLOR[state]
  if (state === 'unknown' || (leftMs === null && state !== 'cold')) return [{ t: '—', dim: true }]
  const txt = state === 'cold' ? 'cold' : dur(leftMs as number)
  const b = state === 'cold' || leftMs === null || !a.cache?.ttlS ? null : bar(leftMs / (a.cache.ttlS * 1000), 5)
  const barSegs: Seg[] = b ? [{ t: b.on, c }, { t: b.off, dim: true }] : []
  if (s.cache === 'countdown') return [{ t: txt, c }]
  if (s.cache === 'bar') return barSegs.length ? barSegs : [{ t: txt, c }]
  return barSegs.length ? [...barSegs, { t: ' ' }, { t: txt, c }] : [{ t: txt, c }]
}

// 18247 -> 18.2k, 1234567 -> 1.2M: the context in tokens, when belay knows the count but has no window to make a percentage of.
export const tokensShort = (n: number): string => (n >= 999_950 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)))

// The context column: the token count always, and the percent of the window when belay knows the window (`18.2k` or `18.2k · 2%`), so one rule reads the same for
// every row. The bar, when the setting asks for it, is drawn only with a percent. `mode` is how much room the column has: `full` (the setting's own form), `mid`
// (tokens and percent, no bar) or `tokens` (the narrow form: the percent and the bar are dropped first).
export type CtxMode = 'full' | 'mid' | 'tokens'
export function ctxSegs(a: BelayAgent, s: BelaySettings, mode: CtxMode = 'full'): Seg[] {
  const tok: Seg | null = a.ctxTokens !== null ? { t: tokensShort(a.ctxTokens) } : null
  const pct = a.ctxPct
  if (pct === null) return [tok ?? { t: '—', dim: true }]
  const c = ctxColor(pct) // the pressure: the default colour, amber from 70%, red from 90%
  const fig: Seg = { t: `${Math.round(pct)}%`, ...(pct >= CTX_WARN_PCT ? { c } : {}) }
  if (mode === 'tokens') return [tok ?? fig]
  const b = bar(pct / 100, 6)
  const barSegs: Seg[] = [{ t: b.on, c }, { t: b.off, dim: true }]
  const both: Seg[] = tok ? [tok, { t: ' · ', dim: true }, fig] : [fig]
  if (mode === 'mid' || s.context === 'figure') return both
  if (s.context === 'bar') return tok ? [...barSegs, { t: ' ' }, tok] : barSegs
  return [...barSegs, { t: ' ' }, ...both]
}

// ---- marks --------------------------------------------------------------------------------------

const GLYPH: Record<BelayDisplayState, string> = { running: '●', waiting: '◐', idle: '○', stalled: '◌', permission: '▲', parked: '‖', dead: '✕', done: '✓', starting: '●', stopping: '●', unknown: '?' }
const WORD: Record<BelayDisplayState, string> = { running: 'run ', waiting: 'wait', idle: 'idle', stalled: 'stal', permission: 'perm', parked: 'park', dead: 'dead', done: 'done', starting: 'star', stopping: 'stop', unknown: '?   ' }
export const STATE_COLOR: Record<BelayDisplayState, string> = {
  running: 'success', waiting: 'success', idle: 'inactive', stalled: 'warning', permission: 'permission', parked: 'inactive', dead: 'error', done: 'inactive', starting: 'inactive', stopping: 'inactive', unknown: 'inactive',
}
export const STATE_NAME: Record<BelayDisplayState, string> = {
  running: 'running', waiting: 'waiting inside a call', idle: 'idle, no turn running', stalled: 'stalled', permission: 'waiting on a permission',
  parked: 'parked, session kept', dead: 'dead', done: 'finished', starting: 'starting, no pid recorded yet', stopping: 'stopping', unknown: 'state unknown (belay gave no display_state)',
}

export function markSeg(state: BelayDisplayState, marks: BelaySettings['marks']): Seg {
  const c = STATE_COLOR[state]
  if (marks === 'colour') return { t: '●', c }
  if (marks === 'words') return { t: `[${WORD[state]}]`, c }
  return { t: GLYPH[state], c }
}
export const markWidth = (m: BelaySettings['marks']): number => (m === 'words' ? 6 : 1)

// ---- run summary --------------------------------------------------------------------------------

// In an interactive run the orchestrator is a person's own session: belay derives no state for it, and its words are in its own window.
export const interactiveOrch = (a: BelayAgent, snap: BelayPanelSnap): boolean => a.role === 'orchestrator' && snap.mode === 'interactive' && a.state === 'unknown'
export function interactiveMark(marks: BelaySettings['marks']): Seg {
  if (marks === 'words') return { t: '[intv]', c: 'inactive' }
  return { t: marks === 'colour' ? '●' : '◇', c: 'inactive' }
}

// A review worker (`archreview-…`) that died is a review that was cut, failed or abandoned: finished, with its outcome, not live. A dead coder or tester stays in the
// live part because someone should look at it.
export const isReviewWorker = (a: BelayAgent): boolean => /^archreview-/.test(a.id)
export const isLive = (a: BelayAgent): boolean => a.state !== 'done' && !(a.state === 'dead' && isReviewWorker(a))
export const isBusy = (a: BelayAgent): boolean => ['running', 'waiting', 'stalled', 'permission'].includes(a.state)

// The time beside the run's state: how long a paused run has been paused, else the run's elapsed time, frozen at the end and where the orchestrator
// was first read dead.
export function elapsedMs(snap: BelayPanelSnap, now: number): number | null {
  if (snap.runState === 'paused' && snap.pausedAtMs !== null) return Math.max(0, now - snap.pausedAtMs)
  if (snap.startedAtMs === null) return null
  return (snap.endedAtMs ?? snap.pausedAtMs ?? snap.frozenAtMs ?? now) - snap.startedAtMs
}

// The dim line for a round whose reads did not all land: when the data was last all fresh, and which read timed out or failed.
// null when every read of the latest round succeeded.
export function staleLine(snap: BelayPanelSnap): string | null {
  const bad = snap.readIssues ?? []
  if (!bad.length) return null
  const slow = bad.filter(i => i.timedOut).map(i => i.verb)
  const failed = bad.filter(i => !i.timedOut).map(i => (i.text ? `${i.verb} failed: ${i.text}` : `${i.verb} failed`))
  const what = [...(slow.length ? [`reads slow (${slow.join(', ')} timed out)`] : []), ...failed].join(' · ')
  return snap.goodAt !== null ? `as of ${new Date(snap.goodAt).toTimeString().slice(0, 8)} · ${what}` : what
}

// The run line is parts: brand and id; state and elapsed; stale; agents; cost. A narrow width drops parts from the
// END and never shrinks a kept one; the brand and id come first and stay whole while they fit.
export function runBrief(snap: BelayPanelSnap, now: number): Seg[] {
  const segs: Seg[] = [{ t: 'belay', c: 'claude', bold: true }, { t: ` ${snap.runId ?? '—'}` }]
  if (snap.runState) {
    const c = snap.runState === 'paused' ? WARN : snap.runState === 'dead' ? ERR : snap.runState === 'ended' ? MUTED : OK
    segs.push({ t: '  ', brk: true }, { t: '●', c }, { t: ` ${snap.runState}` })
    const el = elapsedMs(snap, now)
    if (el !== null) segs.push({ t: ` ${dur(el)}` })
  }
  if (snap.stale) segs.push({ t: `  stale: ${({ failed: 'last read failed', timeout: 'last read timed out', unread: 'not read this round' })[agentsReadState(snap)]}`, dim: true, brk: true })
  return segs
}

export function runLine(snap: BelayPanelSnap, now: number): Seg[] {
  const live = snap.agents.filter(isLive).length
  const busy = snap.agents.filter(isBusy).length
  const segs: Seg[] = [...runBrief(snap, now), { t: '  │  ', dim: true, brk: true }, { t: `${live} agents · ${busy} busy` }]
  if (snap.footer) segs.push({ t: '  │  ', dim: true, brk: true }, snap.footer.totalCostUsd === null ? { t: 'no cost yet', dim: true } : { t: money(snap.footer.totalCostUsd) })
  if (snap.footer?.asOfMs) segs.push({ t: ` @${new Date(snap.footer.asOfMs).toTimeString().slice(0, 5)}`, dim: true })
  return segs
}

const width = (xs: Seg[]): number => xs.reduce((n, s) => n + cells(s.t), 0)

// Fit a line to `room` cells: whole parts are kept while they fit and the rest are dropped from the end.
// If the first part alone is too long, it is cut at its end with an ellipsis. Nothing is ever shrunk.
export function fitSegs(segs: Seg[], room: number): Seg[] {
  const parts: Seg[][] = []
  for (const s of segs) {
    if (s.brk || !parts.length) parts.push([s])
    else parts[parts.length - 1]!.push(s)
  }
  const out: Seg[] = []
  let used = 0
  for (let i = 0; i < parts.length; i += 1) {
    const w = width(parts[i]!)
    if (used + w <= room) { out.push(...parts[i]!); used += w; continue }
    if (i === 0) {
      for (const s of parts[0]!) {
        const left = room - used
        if (left <= 0) break
        const w = cells(s.t)
        if (w <= left) { out.push(s); used += w } else { out.push({ ...s, t: clipCells(s.t, left) }); used = room; break }
      }
    }
    break
  }
  return out
}

export const plain = (segs: Seg[]): string => segs.map(s => s.t).join('')

// The band's second element: the newest unseen notice wins, else the orchestrator's latest line
// (headless only, with its age, marked stale when the last read failed or is old), else a plain statement.
// `cols` bounds the text so the band never wraps.
export function bandMessage(snap: BelayPanelSnap, ui: BelayPanelUi, cols: number, now: number): Seg[] {
  const top = unseenNotices(snap.notices, ui)[0]
  if (top) {
    const t = TONE[top.tone]
    return [{ t: `${t.glyph} ${top.text}`, c: t.color }]
  }
  const bv = belayView(snap)
  const doing = bandBelay(bv) // belay's own line leads the plain fallbacks whenever it is not idle
  if (doing) {
    // belay's line leads; in a headless run the orchestrator's latest line stays beside it when there is room for it.
    const last = snap.mode === 'headless' ? lastWords(snap.transcript) : null
    const lead = clipCells(doing.map(s => s.t).join(''), last ? Math.max(20, Math.floor(cols * 0.6)) : cols)
    const first: Seg = { ...doing[0]!, t: lead }
    if (!last) return [first]
    const stale = !snap.transcriptOk || snap.transcriptAt === null || now - snap.transcriptAt > TRANSCRIPT_STALE_MS
    const label = `orch${last.ts !== null ? ` ${dur(now - last.ts)} ago` : ''}${stale ? ' (stale)' : ''}: `
    const left = cols - cells(lead) - 5 - cells(label)
    return left >= 10 ? [first, { t: '  │  ', dim: true, brk: true }, { t: label, dim: true }, { t: clipCells(last.text, left), dim: stale }] : [first]
  }
  const tail = bandTail(bv) // idle or not known: said beside the fallback, dropped whole when the band is narrow
  const paused = pausedText(snap, now)
  if (paused) return fitSegs([{ t: paused, c: WARN }, tail], cols)
  if (snap.mode === 'interactive') return fitSegs([{ t: 'orchestrator is in its own window', dim: true }, tail], cols)
  if (snap.mode !== 'headless') return fitSegs([{ t: 'run mode unknown', dim: true }, tail], cols)
  const last = lastWords(snap.transcript)
  if (!last) return fitSegs([{ t: 'no orchestrator line yet', dim: true }, tail], cols)
  const stale = !snap.transcriptOk || snap.transcriptAt === null || now - snap.transcriptAt > TRANSCRIPT_STALE_MS
  const age = last.ts !== null ? ` ${dur(now - last.ts)} ago` : ' (kept, age unknown)'
  const room = Math.max(10, cols - 30)
  return [
    { t: `orch${age}${stale ? ' (stale)' : ''}: `, dim: true },
    { t: clipCells(last.text, room), dim: stale },
    tail,
  ]
}

export function bandLines(snap: BelayPanelSnap, ui: BelayPanelUi, now: number, cols: number): Seg[][] {
  const head = runLine(snap, now)
  const un = unseenNotices(snap.notices, ui)
  if (snap.settings.band === 'minimal') {
    const t = un[0] ? TONE[un[0].tone] : null
    return [[...runBrief(snap, now), ...(t ? [{ t: `  ${t.glyph}${un.length}`, c: t.color, brk: true as const }] : belayView(snap).kind === 'doing' ? [{ t: '  ◐ belay busy', c: 'success', brk: true as const }] : [])]]
  }
  const msg = bandMessage(snap, ui, cols, now)
  // The message is fitted to what is left after the run line (the toggle and badge keep about 16 cells), so Line never drops it whole.
  if (snap.settings.band === 'one-line') return [[...head, { t: '  │  ', dim: true, brk: true }, ...fitSegs(msg, Math.max(1, cols - width(head) - 5 - 16))]]
  return [head, msg]
}

// A worker whose id is a bare uuid reads as its role and the first six characters of the id (`coder-3f2a9c`); any other id is shown whole. The full id
// stays the row's key and is what the detail's commands name.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const rowName = (a: BelayAgent): string => (UUID.test(a.id) ? `${(a.role || 'worker').slice(0, 9)}-${a.id.slice(0, 6)}` : a.id)
