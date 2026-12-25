// belay's mod: the contract of the values it keeps in `$.state`, one block per feature under the
// plugin's name. Self-contained (the engine reads this file alone). The panel's block is `panel*`;
// the wake adds its own block beside it.

export type BelayDisplayState = 'running' | 'waiting' | 'idle' | 'stalled' | 'permission' | 'parked' | 'dead' | 'done' | 'starting' | 'stopping' | 'unknown'

export type BelayCache = {
  ttlS: number | null
  ttlBy: string | null
  lastRequestAtMs: number | null
  ageMs: number | null
  leftMs: number | null
  state: 'warm' | 'low' | 'cold' | 'unknown'
}

export type BelayAgent = {
  id: string
  role: string | null
  substrate: string | null
  model: string | null
  effort: string | null
  state: BelayDisplayState
  stateRaw: string | null
  stateBy: string | null
  ctxTokens: number | null
  ctxWindow: number | null
  ctxPct: number | null
  costUsd: number | null
  costSource: string | null
  /** belay's word for how an estimated cost was made ("transcript, API rates"); null on every row today. */
  costBasis: string | null
  cache: BelayCache | null
  task: { id: string; title: string | null; titleSource: string | null; source: string | null } | null
  launchMode: string | null
  version: string | null
  pid: number | null
  /** The worker row's started_at and exited_at (epoch ms), as `belay agents --json` gives them; null when not recorded. */
  startedAtMs: number | null
  exitedAtMs: number | null
  /** What the worker's recorded stream shows it doing (`doing` of the agents JSON); null when belay read no stream or the field is malformed. */
  doing?: BelayDoing | null
  /** When the run manager marked the worker silent while owing a reply (epoch ms), and the last event's kind; null when not marked. */
  silentSinceMs?: number | null
  silentKind?: string | null
  /** Who stopped the worker (`stopped_by`); null when nobody did or belay did not say. */
  stoppedBy?: string | null
}

export type BelayDoing = {
  turn: 'in_turn' | 'between_turns' | 'unknown'
  lastEventAgeMs: number | null
  lastTool: { name: string; summary: string | null; ageMs: number | null } | null
  openTool: { name: string; summary: string | null; ageMs: number | null } | null
  tailKb: number | null
}

/** One thing belay itself has in flight: a policy step, a merge, a hand-back evaluation, or a gate it waits on. `ms` is its age at the fetch. */
export type BelayStep = { kind: string; text: string; taskId: string | null; ms: number | null; /** belay could not prove it running (a claim older than its bound). */ unproven?: boolean }

/** The `belay` field of the agents JSON. The panel holds null when belay could not read it: that is "not known", never idle. */
export type BelayActivity = { idle: boolean; line: string | null; steps: BelayStep[]; ownerPid: number | null; by: string | null }

export type BelayNotice = {
  key: string
  kind: string
  tone: 'permission' | 'dead' | 'stalled' | 'holds' | 'refuted' | 'paused' | 'changed' | 'ended' | 'stopped' | 'memory'
  ts: number | null
  agentId: string | null
  taskId: string | null
  text: string
  ids: string
  cmd: string | null
}

export type BelayEntry = { kind: string; text: string; ts: number | null }

export type BelaySettings = {
  pane: 'docked' | 'above-prompt'
  marks: 'shapes' | 'words' | 'colour'
  cache: 'countdown' | 'bar' | 'both'
  context: 'figure' | 'bar' | 'both'
  task: 'kind' | 'title' | 'off'
  band: 'one-line' | 'two-lines' | 'minimal'
}

export type BelayPanelFooter = {
  agents: number
  totalCostUsd: number | null
  notRecorded: number
  /** A session of a run that was carried on is not known or was cut short: the figure is a lower bound. */
  atLeast?: boolean
  asOfMs: number | null
  highestCtxPct: number | null
}

/** The newest archive review of a project, from belay's `review_running` / `review_ended` notices (the review's store-level claim). */
export type BelayReview = { project: string; state: 'running' | 'interrupted' | 'ok' | 'failed'; pid: number | null; text: string | null; ts: number | null; job?: string | null }

/** A held note that waits on the operator (an archive review left it undecided), from `belay memory held --awaiting`. */
export type BelayAwaitingNote = { id: string; project: string; title: string; reason: string; /** The run whose orchestrator the operator gave it to, while that is open. */ givenTo?: string; /** Why an earlier hand-over ended undecided. */ back?: string }

/** A held note the orchestrator decided, which the operator can take back. */
export type BelayDecidedNote = { id: string; title: string; decision: string; reason: string; at: number }

/** Notes held for the on-demand Opus archive reviewer, from belay's `notes_held` notice, and the state of the project's review. */
export type BelayHeld = { count: number; queued?: number; unsupported: number; byProject: Record<string, number>; oldestAgeRuns: number; oldestAt?: number; reviews: BelayReview[]; byGround?: Record<string, number>; awaiting?: number; awaitingNotes?: BelayAwaitingNote[]; awaitingList?: { total: number; at: number; carried: boolean }; /** How many notes the orchestrator decided lately, and the newest of them. */ decided?: number; decidedNotes?: BelayDecidedNote[]; breakers?: { runId: string; disputed: number }[] }

/** `belay settings`' memory_notice: notes are on by default but no memory.project is set, so memory is off. null once a project is set. */
export type BelayMemoryNotice = { title: string; why: string; fix: string; configLine: string; short: string }

export type BelayPanelSnap = {
  fetchedAt: number
  runId: string | null
  mode: string | null
  /** From the orchestrator's row in the current successful agents read only; null when unknown or stale. */
  runState: 'running' | 'paused' | 'ended' | 'dead' | null
  /** The agents read of this round failed: the data above is from an earlier read. */
  stale: boolean
  /** A configuration error that stops every read (belay-run.json, no CLI). */
  fatal: string | null
  /** The last transcript read succeeded, and when (the snapshot's fetch time). */
  transcriptOk: boolean
  transcriptAt: number | null
  startedAtMs: number | null
  pausedAtMs: number | null
  /** Who paused the run (`paused_by`); null when not recorded. */
  pausedBy?: string | null
  /** What belay itself is doing now; null or absent: not known. */
  belay?: BelayActivity | null
  /** The first read at which the orchestrator was dead: the elapsed time stops there. */
  frozenAtMs: number | null
  endedAtMs: number | null
  tasks: { done: number | null; total: number | null; held: number } | null
  /** The run row records the limit, not the rounds used. */
  maxFixRounds: number | null
  fixHardCap: number | null
  fixHardCapSource: string | null
  embedder: string | null
  agents: BelayAgent[]
  footer: BelayPanelFooter | null
  notices: BelayNotice[]
  /** Set while `notices` is not the whole, current list: why, and what the person can do. null or absent: it was read whole this round. */
  noticesUnread?: BelayNoticesUnread | null
  /** When the notes (the held line, its list and the notices that need them) were last read whole; null when the next round must read them. */
  notesAt: number | null
  /** null: belay reported no `notes_held` notice (nothing held, or not read yet). */
  held: BelayHeld | null
  transcript: BelayEntry[] | null
  settings: BelaySettings
  memoryNotice: BelayMemoryNotice | null
  /** One line per failing command: the command and its exit code. */
  errors: string[]
  /** The reads of the latest round that timed out or failed (their data is from an earlier round). Empty when every read succeeded. */
  readIssues: BelayReadIssue[]
  /** When the last round with no read issue ended; null if none has yet. */
  goodAt: number | null
}

/** never: no round has read the notices; round: this round did not, an earlier list stands; notes: read, without what the notes would add. */
export type BelayNoticesUnread = { gap: 'never' | 'round' | 'notes'; why: string; fix: string }

export type BelayReadIssue = { verb: string; timedOut: boolean; /** The failure in words, clipped; empty for a timeout. */ text: string }

export type BelayPanelWatch = {
  runId: string | null
  dataDir: string | null
  cli: string | null
  node: string | null
  /** The orchestrator's directory, from belay-run.json's orchestrator_dir: passed to `belay agents --dir` so it finds the launch marker. Absent when the file does not name it. */
  orchDir?: string | null
  /** belay-run.json exists but is unusable. Nothing is read and nothing falls back. */
  error: string | null
  /** Bound by belay-run.json: the CLI is exactly [node, cli]; a lack of either is an error, not a fallback. */
  fixed: boolean
}

export type BelayPanelUi = {
  open: boolean
  selected: string | null
  legend: boolean
  foldOpen: boolean
  /** The NOTICES section is folded to its heading (the count and how many are new). */
  noticesFold?: boolean
  /** Keys of the orchestrator's tool-call groups the person expanded. */
  groups: string[]
  /** A docked Pane is actually seated; the inline panel is drawn while it is not. */
  placed: boolean
  seen: string[]
  /** The archive review was asked for: the project it would review and when. The start button is drawn for CONFIRM_MS. */
  confirm: { project: string; at: number } | null
  /** A question about one note: give it to the orchestrator, or take the orchestrator's decision back (`row`). `sent`: it was confirmed, and the confirm's place stays taken; `said`: how that ended. */
  ask?: { kind: 'orchestrator' | 'undo'; id: string; title: string; at: number; sent?: true; said?: string; row?: BelayDecidedNote } | null
  /** The id of the awaiting note whose reason and buttons are shown; one at a time. Pure UI state: pressing runs nothing. */
  openNote?: string | null
}

/** A settle in progress, drawn inside the pane (the session has no AskUserQuestion). `reason`: the reason buttons are drawn; `confirm`: the exact reason is shown. `run` is the watch it started under. */
export type BelayPanelSettle = {
  id: string
  action: 'archive' | 'release' | 'reoffer'
  stage: 'reason' | 'confirm'
  reason: string
  title: string
  run: { runId: string | null; dataDir: string | null; cli: string | null; node: string | null }
}

/** Notes settled in this panel, by id: what the row says, and when. The row's buttons stay hidden, and a new settle on the id is refused, until a read taken after `at` has caught up. */
export type BelayPanelSettled = Record<string, { label: string; at: number; unknown?: true; pending?: true }>

declare module 'claude-code' {
  interface PluginState {
    belay: {
      panelWatch: BelayPanelWatch | null
      panelSnap: BelayPanelSnap | null
      panelUi: BelayPanelUi
      panelSettle: BelayPanelSettle | null
      panelSettled: BelayPanelSettled
    }
  }
}
