// The memory line's model: notes held for the archive reviewer and the state of its review, from belay's notices. Pure; no `$`.

import type { BelayAwaitingNote, BelayDecidedNote, BelayHeld, BelayPanelSnap, BelayPanelUi, BelayReview } from '../../types/index'
import { arr, clean, dur, num, obj, str } from './model'
import { clusters } from './wrap'

// The estimated cost of one archive review, once the batch study has produced one. Null until then: the confirm says so.
export const REVIEW_COST_ESTIMATE_USD: number | null = null
// A question waits this long for its answer (the review's start button, a Memory menu button's second press); after it, or after any other press, it is gone.
export const CONFIRM_MS = 8000

// belay's `notes_held` notice (a standing count while any hold waits) and its `review_running` / `review_ended` notices (the store-level
// claim of an archive review, which survives a reload of this panel), read defensively. Not notices of the panel's own list: they are the
// memory line, with the review button. null when there is neither a count nor a review to show.
export function normHeld(json: unknown): BelayHeld | null {
  let count = 0
  let queued = 0
  let unsupported = 0
  let oldestAgeRuns = 0
  let oldestAt: number | null = null
  const byProject: Record<string, number> = {}
  const byGround: Record<string, number> = {}
  let awaiting = 0
  let decided = 0
  const reviews: BelayReview[] = [], breakers: { runId: string; disputed: number }[] = []
  for (const raw of arr(obj(json)?.events)) {
    const e = obj(raw)
    if (!e) continue
    if (e.kind === 'notes_held') {
      count = num(e.count) ?? 0
      queued = Math.min(count, num(e.queued) ?? 0) // the part of the count past its run's breaker: reviewed, hiding nothing
      unsupported = Math.min(count, num(e.unsupported) ?? 0)
      oldestAgeRuns = num(e.oldest_age_runs) ?? 0
      oldestAt = num(e.oldest_at)
      for (const [k, v] of Object.entries(obj(e.by_project) ?? {})) if (num(v) !== null && k !== '') byProject[clean(k, 64)] = v as number
      for (const [k, v] of Object.entries(obj(e.by_ground) ?? {})) if (num(v) !== null && k !== '') byGround[clean(k, 40)] = v as number
      awaiting = Math.min(count, num(e.awaiting_operator) ?? 0)
      decided = Math.max(0, num(e.decided) ?? 0)
    } else if (e.kind === 'run_disputed') {
      if (str(e.disputed_run) && breakers.length < 3) breakers.push({ runId: clean(str(e.disputed_run)!, 64), disputed: num(e.disputed) ?? 0 })
    } else if (e.kind === 'review_running' || e.kind === 'review_ended') {
      const project = str(e.project)
      if (!project) continue
      const state: BelayReview['state'] = e.kind === 'review_running' ? (e.pid_alive === true ? 'running' : 'interrupted') : (e.ok === true ? 'ok' : 'failed')
      reviews.push({ project: clean(project, 64), state, pid: num(e.pid), text: str(e.text) === null ? (str(e.code) === null ? null : clean(str(e.code)!, 40)) : clean(str(e.text)!, 240), ts: num(e.ts), job: str(e.job) })
    }
  }
  if (count <= 0 && !reviews.length && !decided) return null
  return { count: Math.max(0, count), ...(decided ? { decided } : {}), ...(queued > 0 ? { queued } : {}), unsupported, byProject, oldestAgeRuns, ...(oldestAt !== null && oldestAt > 0 ? { oldestAt } : {}), reviews, ...(Object.keys(byGround).length ? { byGround, awaiting } : {}), ...(breakers.length ? { breakers } : {}) }
}

// The review of a project that is in flight: the panel offers no button over it.
export const runningReview = (h: BelayHeld, project: string | null): BelayReview | null =>
  h.reviews.find(r => r.state === 'running' && (project === null || r.project === project)) ?? null

// belay's summary of a finished review is `ran as <job>: {"verdicts":1,"applied":1,...}`. Words for it, or null when it is not that.
export function reviewOutcome(text: string | null): string | null {
  const m = text && /^ran as \S+: (\{.*\})$/.exec(text)
  if (!m) return null
  let c: Record<string, unknown>
  try { c = JSON.parse(m[1]!) as Record<string, unknown> } catch { return null }
  if (c === null || typeof c !== 'object') return null
  const n = (k: string): number => (typeof c[k] === 'number' && (c[k] as number) > 0 ? (c[k] as number) : 0)
  const parts = ['applied', 'refused', 'undecided', 'refused_stale'].filter(k => n(k) > 0).map(k => `${n(k)} ${k === 'refused_stale' ? 'stale' : k}`)
  const v = typeof c.verdicts === 'number' ? `${c.verdicts} verdict${c.verdicts === 1 ? '' : 's'}` : null
  return [v, parts.join(', ') || null].filter(Boolean).join(': ') || null
}

// The one line a review's state is shown as.
// A running review is shown from a pid check; belay proves identity (pid and creation time) only where it takes the claim. An old claim says so.
export const STALE_CLAIM_MS = 15 * 60 * 1000
export function reviewLine(r: BelayReview, now: number | null = null): string {
  if (r.state === 'running') return `archive review of ${r.project} running${r.pid ? ` · pid ${r.pid}` : ''}${now !== null && r.ts !== null && now - r.ts > STALE_CLAIM_MS ? ' · pid check only, may be stale: a new review checks the process' : ''}`
  if (r.state === 'interrupted') return `archive review of ${r.project} cut off · its process is gone and it gave no answer; the next review takes over`
  if (r.state === 'ok') {
    const w = reviewOutcome(r.text)
    if (w) return `archive review of ${r.project} done · ${w}${r.job ? ` · job ${r.job.length > 16 ? '…' + r.job.slice(-8) : r.job}` : ''}`
  }
  return `archive review of ${r.project} ${r.state === 'ok' ? 'ended ok' : 'FAILED'}${r.text ? ` · ${r.text}` : ''}`
}

// The project one press would review: the one with the most held notes, ties by name. null when belay named none.
export function reviewProject(h: BelayHeld | null): string | null {
  if (!h || h.count <= 0) return null
  const names = Object.keys(h.byProject).sort((a, b) => h.byProject[b]! - h.byProject[a]! || (a < b ? -1 : 1))
  return names[0] ?? null
}

const GROUND_LABEL: Record<string, string> = { reported: 'reported wrong', report_confirmed: 'reported wrong', code_contradicts: 'wrong', refuted_review: 'wrong', same_claim: 'duplicate', replaced_by_newer: 'superseded', unsupported: 'unsupported', none: 'other' }

// How long the oldest held note has waited, as a suffix, when belay reported when it was held (`now` is the panel's clock).
const waitedFor = (h: BelayHeld, now?: number): string => (now !== undefined && h.oldestAt !== undefined ? ` · oldest waited ${dur(Math.max(0, now - h.oldestAt))}` : '')
const flagFor = (h: BelayHeld): string => (h.breakers ?? []).map(b => ` · run ${b.runId.slice(0, 8)} disputed ${b.disputed}: review`).join('') // the breaker flag, ADR 0047 decision 9

// "N held, M queued": a queued note waits on the review like a held one but hides nothing (ADR 0047 amendment of 2026-10-25).
export const heldCount = (h: BelayHeld): string => ((h.queued ?? 0) > 0 ? `${h.count - h.queued!} held, ${h.queued} queued` : `${h.count} held`)
const queuedPart = (h: BelayHeld): string => ((h.queued ?? 0) > 0 ? `; ${h.queued} queued past the breaker` : '')

export function heldLine(h: BelayHeld, now?: number): string {
  if (h.count <= 0) return ''
  const w = waitedFor(h, now) + flagFor(h)
  if (h.byGround && Object.keys(h.byGround).length) {
    const parts = new Map<string, number>()
    for (const [k, n] of Object.entries(h.byGround)) parts.set(GROUND_LABEL[k] ?? k, (parts.get(GROUND_LABEL[k] ?? k) ?? 0) + n)
    const a = h.awaiting ?? 0
    const held = h.count - (h.queued ?? 0)
    return `${held} note${held === 1 ? '' : 's'} held for review (${[...parts].map(([k, n]) => `${n} ${k}`).join(', ')}${queuedPart(h)}${a > 0 ? `; ${a} await${a === 1 ? 's' : ''} you` : ''})${w}`
  }
  const names = Object.keys(h.byProject).sort()
  const warned = h.count - h.unsupported
  if (h.unsupported > 0) return `${warned > 0 ? `${warned} held as wrong or duplicate · ` : ''}${h.unsupported} unsupported awaiting review · oldest ${h.oldestAgeRuns} run${h.oldestAgeRuns === 1 ? '' : 's'}${names.length ? ` · ${names.join(', ')}` : ''}${w}`
  if ((h.queued ?? 0) > 0) return `${heldCount(h)} for review · oldest ${h.oldestAgeRuns} run${h.oldestAgeRuns === 1 ? '' : 's'}${names.length ? ` · ${names.join(', ')}` : ''}${w}`
  return `${h.count} note${h.count === 1 ? '' : 's'} held for review · oldest ${h.oldestAgeRuns} run${h.oldestAgeRuns === 1 ? '' : 's'}${names.length ? ` · ${names.join(', ')}` : ''}${w}`
}

// The MEMORY section's detail line. The heading already says how many are held and how many await the operator, so this keeps what
// the heading does not: the grounds, the oldest wait and the breaker flag. (heldLine is the plain surfaces' one line, count and all.)
export function heldDetail(h: BelayHeld, now?: number): string {
  if (h.count <= 0) return ''
  const w = waitedFor(h, now) + flagFor(h)
  if (h.byGround && Object.keys(h.byGround).length) {
    const parts = new Map<string, number>()
    for (const [k, n] of Object.entries(h.byGround)) parts.set(GROUND_LABEL[k] ?? k, (parts.get(GROUND_LABEL[k] ?? k) ?? 0) + n)
    return `${[...parts].map(([k, n]) => `${n} ${k}`).join(', ')}${queuedPart(h)}${w}`
  }
  const names = Object.keys(h.byProject).sort()
  if (h.unsupported > 0) return `${h.count - h.unsupported > 0 ? `${h.count - h.unsupported} wrong or duplicate · ` : ''}${h.unsupported} unsupported · oldest ${h.oldestAgeRuns} run${h.oldestAgeRuns === 1 ? '' : 's'}${names.length ? ` · ${names.join(', ')}` : ''}${w}`
  if ((h.queued ?? 0) > 0) return `${h.queued} queued past the breaker · oldest ${h.oldestAgeRuns} run${h.oldestAgeRuns === 1 ? '' : 's'}${names.length ? ` · ${names.join(', ')}` : ''}${w}`
  return `oldest ${h.oldestAgeRuns} run${h.oldestAgeRuns === 1 ? '' : 's'}${names.length ? ` · ${names.join(', ')}` : ''}${w}`
}

// A paused run does not hold an archive review back, so the confirm says so rather than leave the pause to suggest otherwise.
export function confirmLine(h: BelayHeld, project: string, paused = false): string {
  const cost = REVIEW_COST_ESTIMATE_USD === null ? 'cost: measured after first run' : `estimated cost $${REVIEW_COST_ESTIMATE_USD.toFixed(2)}`
  return `${h.byProject[project] ?? h.count} note${(h.byProject[project] ?? h.count) === 1 ? '' : 's'} held in ${project} · dispatch the Opus archive reviewer? ${cost}${paused ? ' · the watched run is paused; the review does not wait for it' : ''}`
}

// ---- the operator's settle of a note the archive review left undecided ------------------------------

export type SettleAction = 'archive' | 'release' | 'reoffer'
export const SETTLE_ACTIONS: readonly SettleAction[] = ['archive', 'release', 'reoffer']
export const SETTLE_SHOWN = 5 // notes listed at once, one line each; the rest are counted
export const REASON_CAP = 500 // the core's own cap on an undecided reason; the panel cuts nothing short of it
// Cut to n whole grapheme clusters, ending in an ellipsis only when something was cut.
const cutClusters = (s: string, n: number): string => { const g = clusters(s); return g.length > n ? g.slice(0, n - 1).join('') + '…' : s }

// How many notes THIS read lists as waiting on the operator, uncapped: the panel shows the first few and counts the rest from this one read.
export function countAwaiting(json: unknown): number {
  let n = 0
  for (const raw of arr(obj(json)?.entries)) { const e = obj(raw); if (e && str(e.note_id) && e.awaiting_operator === true) n += 1 }
  return n
}

// `belay memory held --awaiting --json`: the notes waiting on the operator (a read). Ids and titles are belay's, still cleaned.
export function normAwaiting(json: unknown): BelayAwaitingNote[] {
  const out: BelayAwaitingNote[] = []
  for (const raw of arr(obj(json)?.entries)) {
    const e = obj(raw)
    const id = e ? str(e.note_id) : null
    if (!e || !id || e.awaiting_operator !== true || out.length >= SETTLE_SHOWN) continue
    out.push({ id: clean(id, 64), project: clean(str(e.project) ?? '', 64), title: cutClusters(clean(str(e.title) ?? '', 100000), REASON_CAP), reason: cutClusters(clean(str(obj(e.undecided)?.reason) ?? '', 100000), REASON_CAP), ...given(obj(e.handed_over)) })
  }
  return out
}
const given = (h: Record<string, unknown> | null): { givenTo?: string; back?: string } => (!h ? {} : h.open === true ? { givenTo: clean(str(h.run_id) ?? '', 64) } : { back: clean(str(h.why) ?? 'the orchestrator did not decide it', 200) })

export const shortId = (id: string): string => id.slice(0, 8)

// ---- a note given to the orchestrator, and its decision taken back ----------------------------------

export type AskKind = 'orchestrator' | 'undo'
type Ask = NonNullable<BelayPanelUi['ask']>
export const DECIDED_SHOWN = 3 // decisions listed at once; the rest are counted
export const DECIDED_SHOWN_MS = 24 * 3600 * 1000 // how long a decision is listed: the bound of belay's own count (cmd-notices.cjs)
export const ASK_MS = 30000 // the confirm stands at the end of the section, several Tabs from the button that asked

// The orchestrator's decisions that stand, from the same answer as the awaiting list.
export function normDecided(json: unknown, now: number): BelayDecidedNote[] {
  const out: BelayDecidedNote[] = []
  for (const raw of arr(obj(json)?.decided)) {
    const e = obj(raw)
    const id = e ? str(e.note_id) : null
    const at = e ? num(e.at) : null
    if (!e || !id || at === null || now - at >= DECIDED_SHOWN_MS || out.length >= DECIDED_SHOWN) continue
    out.push({ id: clean(id, 64), title: cutClusters(clean(str(e.title) ?? '', 100000), REASON_CAP), decision: e.decision === 'drop' ? 'dropped' : 'kept', reason: cutClusters(clean(str(e.reason) ?? '', 100000), REASON_CAP), at })
  }
  return out
}

export const askArgs = (k: AskKind, id: string): string[] => (k === 'undo' ? ['memory', 'held', 'undo', id] : ['memory', 'held', 'settle', id, '--orchestrator', '--if-awaiting'])
// The question about a note that stands. One about the archive review asked after it ends it: that question's own button stands just above the confirm.
export const askOpen = ({ ask, confirm }: BelayPanelUi, now: number): Ask | null => (ask && now - ask.at <= ASK_MS && !(confirm && confirm.at >= ask.at) ? ask : null)
export function askLine(a: Ask): string {
  const note = `${a.title ? `"${cutClusters(a.title, 40)}" ` : ''}(${shortId(a.id)})`
  if (a.sent) return `${a.said ?? 'sent'}: ${note}`
  // It stands away from the button that asked, under the review's: it says which note and what the press does without help from its place.
  return a.kind === 'undo'
    ? `Note ${note}: take back the orchestrator's decision${a.row ? ` (${a.row.decision})` : ''}? The button below does it, and the note is held again.`
    : `Note ${note}: let the orchestrator decide? The button below gives it this note; it keeps or drops it at once, and you can undo that here.`
}

// What stands above the confirm in the Tab order. When a read changes it, an open question is dropped: Claude Code keeps the mark at its place, not on its button.
export const askLayout = (s: BelayPanelSnap | null): string =>
  JSON.stringify([(s?.agents ?? []).map(a => [a.id, a.state]), (s?.held?.awaitingNotes ?? []).map(n => n.id), (s?.held?.decidedNotes ?? []).map(n => n.id), reviewProject(s?.held ?? null)])

// The argv tail of the settle write. The reason is ONE element, whatever it holds: belay's parser takes the element after --reason as the value.
export const settleArgs = (action: SettleAction, id: string, reason: string): string[] => ['memory', 'held', 'settle', id, `--${action}`, '--reason', reason, '--if-awaiting']

export const settleVerb = (a: SettleAction): string => a[0]!.toUpperCase() + a.slice(1)
// The confirm line names the note by its title and its short id (two notes can share a prefix) and shows the reason exactly as it is sent.
export const settleConfirm = (a: SettleAction, id: string, reason: string, title = ''): string => `${settleVerb(a)} ${title ? `"${cutClusters(title, 40)}" ` : ''}(${shortId(id)})? reason: ${reason}`

// The reasons a press can record, each one true for its action. archive takes the note out of use; release drops the reports and keeps the note, not
// verified; reoffer gives the undecided note to the next archive review. Nothing is typed in the panel: letters go to the prompt unless a field holds the keyboard.
export const SETTLE_REASONS: Readonly<Record<SettleAction, readonly string[]>> = {
  archive: ['wrong', 'outdated', 'duplicate'],
  release: ['still true', 'not a duplicate'],
  reoffer: ['not sure', 'facts changed'],
}

// A value in a command the person pastes: the rule of src/cli/shell-arg.cjs, which this module cannot load (a run gets its own copy of the plugin). A test keeps the two equal.
const quoted = (v: string): string => (/[ ,]/.test(v) ? `"${v}"` : v)
export const pasteArg = (v: string): string | null => (/^[A-Za-z0-9][A-Za-z0-9 .,_-]*$/.test(v) ? quoted(v) : null)
export const pastePath = (p: string): string | null => (/^[A-Za-z0-9][A-Za-z0-9 .,_:/-]*$/.test(p) ? quoted(p) : null)

// The same settle with a reason in the person's own words, to run in a terminal, --if-awaiting included as in settleArgs. It ends in --reason with no value: pasted
// and run as it is, or pasted only in part, belay refuses it for want of a reason.
// `whole` is false when a value is not safe to paste: the command then lacks it, the line says so, and it is not offered for copying.
export function settleCommand(action: SettleAction, id: string, dataDir: string | null): { text: string; whole: boolean } {
  const note = pasteArg(id)
  const dir = dataDir ? pastePath(dataDir.replace(/\\/g, '/')) : null
  const text = `belay memory held settle ${note ?? '<note-id>'} --${action}${dir ? ` --data ${dir}` : ''} --if-awaiting --reason`
  if (dataDir && !dir) return { text: `${text} (add --data and the run's data folder)`, whole: false }
  return { text, whole: note !== null }
}

/** The error a belay command printed under --json: stdout, else stderr (the real CLI prints errors to stderr, pretty-printed). */
export type CliError = { code: string | null; message: string; unknown: boolean }
export function cliError(stdout: string, stderr: string): CliError | null {
  for (const text of [stdout, stderr]) {
    let j: Record<string, unknown> | null = null
    try { j = obj(JSON.parse(text)) } catch { continue }
    if (typeof j?.error === 'string' && j.error !== '') return { code: null, message: clean(j.error, 160), unknown: false } // a usage error: {"error": "<text>"}, exit 2
    const e = obj(j?.error)
    if (!e) continue
    const d = obj(e.detail) ?? {}
    const code = str(e.code)
    return { code, message: clean(str(e.message) ?? '', 160), unknown: code === 'E_TIMEOUT' || code === 'E_OWNER_LOST' || d.may_have_committed === true || d.sent === true }
  }
  return null
}

// A note settled in this panel stays hidden (and refused) until a read taken after the settle shows what is left: the snapshot's own read time and,
// while some note still awaits, the awaiting list's, must both be newer than the settle and not carried over from an earlier round.
// An unknown outcome is stricter: reads copy the db and may predate a write still queued, so a later read that still lists the note proves nothing. Such a row
// stays refused until a fresh read no longer lists the note, or the operator presses re-check on it.
export function settledActive(entry: { at: number; unknown?: true; pending?: true } | undefined, snap: { fetchedAt: number; held?: { awaitingList?: { at: number; carried: boolean }; awaitingNotes?: { id: string }[] } | null } | null, id: string): boolean {
  if (!entry) return false
  if (entry.pending === true) return true // the process is running (or was, when a reload dropped it): only the outcome, or re-check once it is unknown, ends this
  if (!snap || !(snap.fetchedAt > entry.at)) return true
  const list = snap.held?.awaitingList
  if (list && (list.carried || !(list.at > entry.at))) return true
  return entry.unknown === true && (snap.held?.awaitingNotes ?? []).some(n => n.id === id)
}

// A pending entry older than the launcher's own bound (40 s plus a margin) belongs to a settle a reload dropped: it reads as an unknown outcome, with re-check.
export const PENDING_STALE_MS = 45_000
export function settleEntryView(entry: { label: string; at: number; unknown?: true; pending?: true }, now: number): { label: string; unknown: boolean; pending: boolean } {
  if (entry.pending === true && now - entry.at > PENDING_STALE_MS) return { label: 'outcome unknown', unknown: true, pending: false }
  return { label: entry.label, unknown: entry.unknown === true, pending: entry.pending === true }
}

// The settled map keeps at most `keep` entries, and drops only resolved ones (oldest first): an entry still pending or unknown is what keeps a note refused, so it
// is never the one pruned, even if that leaves the map larger than `keep`. The entry just written is never dropped either.
export function pruneSettled<T extends { pending?: true; unknown?: true }>(m: Record<string, T>, newest: string, keep = 20): Record<string, T> {
  const out: Record<string, T> = { ...m }
  let over = Object.keys(out).length - keep
  for (const k of Object.keys(out)) {
    if (over <= 0) break
    if (k !== newest && out[k]!.pending !== true && out[k]!.unknown !== true) { delete out[k]; over -= 1 }
  }
  return out
}

// How a settle's toast reads as the row's own line.
export function settleKind(line: string): { kind: 'ok' | 'unknown' | 'refused'; label: string } {
  if (line.startsWith('belay: outcome unknown')) return { kind: 'unknown', label: 'outcome unknown' }
  const refused = /^belay: the (?:note|decision) was (not (?:settled|given|undone))/.exec(line)
  if (refused) return { kind: 'refused', label: refused[1]! }
  const word = line.split(': ')[2]?.split(' · ')[0] ?? 'done'
  return { kind: 'ok', label: word === GIVEN || word === 'undone' ? word : `settled: ${word}` }
}

const GIVEN = 'given to the orchestrator'
export const SETTLE_UNKNOWN = 'belay: outcome unknown: re-read with belay memory held'

// What `belay memory held settle --json` printed, as one toast line. Only a definite refusal says "not settled": a timeout, a lost owner,
// anything that may have committed, or output that is not a receipt says the outcome is unknown (a write lost after it was sent is not re-run).
const REFUSED: Record<'settle' | AskKind, string> = { settle: 'note was not settled', orchestrator: 'note was not given to the orchestrator', undo: 'decision was not undone' }
export function settleLine(exitCode: number, stdout: string, stderr: string, what: 'settle' | AskKind = 'settle'): string {
  let j: Record<string, unknown> | null = null
  try { j = obj(JSON.parse(stdout)) } catch { /* not a receipt */ }
  if (exitCode === 0 && j && str(j.id) && j.outcome === 'handed_over') return `belay: note ${shortId(String(j.id))}: ${GIVEN}${j.run_paused === true ? ' · the run is paused: it is told when the run resumes' : ''}`
  if (exitCode === 0 && j && str(j.id) && str(j.outcome)) return `belay: ${clean(String(j.action ?? 'settled'), 20)} ${shortId(String(j.id))}: ${clean(String(j.outcome), 40)}${str(j.receipt) ? ` · receipt ${clean(String(j.receipt), 80)}` : ''}`
  const err = cliError(stdout, stderr)
  if (exitCode !== 0 && err && !err.unknown) return `belay: the ${REFUSED[what]} (exit ${exitCode}): ${err.code ? `${err.code}: ` : ''}${err.message}`
  return `${SETTLE_UNKNOWN}${err?.code ? ` (${err.code})` : ` (exit ${exitCode})`}`
}
