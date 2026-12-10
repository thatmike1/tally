// everything the page draws, assembled once per request.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { codexSessionRoots, scanRollouts, splitCodexWeek, t3CodexThreads, type CodexWeekSplit } from './codex-sessions'
import { codexMeterLogs, meterReadings, observedReadings, runningWindow } from './codex-observed'
import { codexBinaryPath, codexPace, codexUsagePaths, codexUsageView, thinHistory, type CodexUsageView } from './codex-usage'
import { defaultConfig, type TallyConfig } from './config'
import type { IndexProgress, Lane } from './history-types'
import { buildLanes, LIVE_WINDOW } from './lanes'
import {
  blocks as groupBlocks,
  currentBlock,
  FIVE_HOURS,
  limitsLogPath,
  readLog,
  type Sample,
} from './samples'
import {
  CAVEAT,
  dailyDeltas,
  openedAtZero,
  project,
  scopedReadings,
  splitBlock,
  splitFable,
  splitWeekly,
  WEEK,
  WEEK_CAVEAT,
  weeklyReadings,
  weeklyVerdict,
  weekWindow,
  type BlockSplit,
  type Projection,
  type SessionSplit,
  type WeeklyVerdict,
  type WeekWindow,
  type WindowSplit,
} from './split'
import { claudeThreadFamilies, claudeThreadTitles, nativeThreads, otherThreads, statePath, transcriptTitle, type Thread, type ThreadFamily } from './t3'
import { dayBounds, formatLocalTime } from './time'
import { indexPath, type TranscriptIndex } from './transcript-index'
import { projectsRoot, scan, type RequestRecord, type SessionMeta } from './transcripts'

/** the strip and the list share these, in rank order, so the two always match */
export const PALETTE = ['#d94f2a', '#b5836a', '#8f8a82', '#a9a49b', '#c2bdb4', '#cfcac1', '#dcd8d0']
export const OTHER_COLOR = '#3c6e9e'

export interface Options {
  home?: string
  now?: number
  /** the machine's config; the defaults when nothing passes one */
  config?: TallyConfig
  /** whether Codex is installed; found from the binary when not given */
  codexInstalled?: boolean
  /** the transcript index; without one every window is read with a live `scan()` */
  index?: TranscriptIndex | null
  /** file that remembers when the page was last opened */
  lastLookedPath?: string
  /** false while assembling a state for a test */
  recordLook?: boolean
  codexPaths?: { history: string; status: string }
  /** `whole` splits the weekly meters over the full week since their reset, not since the last look */
  weekMode?: 'recent' | 'whole'
  /** `~/.codex/sessions` and the upstream copy, unless a test points elsewhere */
  codexSessions?: string | string[]
  /** every Codex meter log to read; defaults to this machine's reader and each copied source's */
  codexMeterLogs?: string[]
  /**
   * freeze the page at this instant (unix seconds): samples and requests after
   * it are ignored, `now` is `at`, and the "last looked" marker is neither read
   * nor written, because a frozen page is a drill-in, not a look.
   */
  at?: number
}

export interface MeterView {
  pct: number
  resetsAt: number | null
  verdict: WeeklyVerdict | null
}

export interface SessionRow extends SessionSplit {
  kind: 'claude'
  live: boolean
  /** by rank within its section, so a section's strips and list always match */
  color: string
  /** this session's share of the Fable meter's movement over the week window; null when there is no Fable split */
  fableShare: number | null
  fablePoints: number | null
  /**
   * the T3 Code thread's title when T3 ran this session, else null; the page
   * falls back to `title`, the first thing typed into the session
   */
  shortTitle: string | null
  /**
   * the top-level T3 thread this session works under, itself or the thread
   * that delegated to it, children of children included; null when T3 did not
   * run it. the page folds rows that share one into a single group
   */
  family: ThreadFamily | null
}

/** what turns a `SessionSplit` into a `SessionRow` */
export interface RowContext {
  /** wall-clock time, or null when the view is historical */
  liveNow: number | null
  sessions: Map<string, SessionMeta>
  /** T3 thread titles by Claude session id, from `claudeThreadTitles` */
  shortTitles: Map<string, string>
  /** top-level T3 threads by Claude session id, from `claudeThreadFamilies` */
  families: Map<string, ThreadFamily>
  /** the Fable split whose shares ride along on every row; null when there is none */
  fable: { sessions: SessionSplit[]; crossedReset?: boolean } | null
}

/** a split row with its colour by rank, its live tag, its Fable share and its T3 title */
export function sessionRow(row: SessionSplit, rank: number, context: RowContext): SessionRow {
  const fableRow = context.fable?.sessions.find((candidate) => candidate.sessionId === row.sessionId)
  const modified = context.sessions.get(row.sessionId)?.modified ?? 0
  return {
    ...row,
    kind: 'claude',
    title: transcriptTitle(row.title),
    live: context.liveNow !== null && modified > 0 && context.liveNow - modified < LIVE_WINDOW,
    color: PALETTE[Math.min(rank, PALETTE.length - 1)]!,
    fableShare: context.fable && !context.fable.crossedReset ? (fableRow?.share ?? 0) : null,
    fablePoints: fableRow?.points ?? null,
    shortTitle: context.shortTitles.get(row.sessionId) ?? null,
    family: context.families.get(row.sessionId) ?? null,
  }
}

/**
 * colour ranks, one per T3 thread family rather than per session, so a thread
 * and the agents it delegated to share a colour in the strip, the ledger and
 * the lanes. `lists` are ranked in turn, each by its families' summed share,
 * and a family keeps the rank of the first list it appears in; a session with
 * no family is a family of one, which is exactly the old per-session rank.
 */
export function familyRanks(lists: SessionSplit[][], families: Map<string, ThreadFamily>): Map<string, number> {
  const keyOf = (row: SessionSplit) => families.get(row.sessionId)?.id ?? `session:${row.sessionId}`
  const rankOfKey = new Map<string, number>()
  for (const list of lists) {
    const shareOf = new Map<string, number>()
    for (const row of list) shareOf.set(keyOf(row), (shareOf.get(keyOf(row)) ?? 0) + row.share)
    for (const [key] of [...shareOf].sort((a, b) => b[1] - a[1])) {
      if (!rankOfKey.has(key)) rankOfKey.set(key, rankOfKey.size)
    }
  }
  const out = new Map<string, number>()
  for (const list of lists) for (const row of list) out.set(row.sessionId, rankOfKey.get(keyOf(row))!)
  return out
}

export type WeekSplit = Omit<WindowSplit, 'sessions'> & { sessions: SessionRow[] }

export interface OtherRow extends Thread {
  color: string
}

export interface State {
  now: number
  /** base url for transcript links, or null when no AgentsView is configured */
  agentsviewUrl: string | null
  /** how far the transcript index has got; the page says so while it builds */
  index: IndexProgress
  lastLooked: number | null
  codex: CodexUsageView & {
    /** which Codex threads moved the weekly meter since the window opened */
    split: CodexWeekSplit | null
  }
  caveat: string
  fiveHour: {
    pct: number
    resetsAt: number
    sampledAt: number
    ageSeconds: number
    /** the block's reset has passed; `pct` is 0 and `resetsAt` is when it reset */
    ended: boolean
    /** when a block opened by a message right now would reset; null while a block runs */
    nextResetsAt: number | null
    /** the block ended a while ago and nothing has read the account since: the sampler is behind */
    expired: boolean
    saturated: boolean
    maxGap: number
  } | null
  weekly: MeterView | null
  fable: (MeterView & { model: string }) | null
  extra: Sample['extra']
  /** unmodelled payload fields, shown as a small note and never computed on */
  notes: string[]
  block: {
    start: number
    resetsAt: number
    from: number
    to: number
    startPct: number
    endPct: number
    delta: number | null
    samples: { t: number; pct: number }[]
    projection: Projection
  } | null
  split: (Omit<BlockSplit, 'sessions'> & { sessions: SessionRow[] }) | null
  /** which sessions moved the weekly and Fable meters, since the last look or since midnight */
  week: {
    /** the window asked for; each split snaps inside it to the samples it has */
    from: number
    to: number
    since: 'lastLooked' | 'today' | 'week'
    lastLooked: number | null
    caveat: string
    weekly: WeekSplit | null
    fable: WeekSplit | null
  }
  others: OtherRow[]
  day: {
    start: number
    end: number
    meter: { t: number; pct: number; resetKey: number; weeklyPct: number | null; scopedPct: number | null }[]
    lanes: Lane[]
  }
  sources: {
    limits: string
    transcripts: string
    t3: string
    index: string
  }
}

/**
 * a block runs five hours from the message that opens it, with the start on a
 * ten-minute mark: a first sample at 13:15 read a reset of 18:10
 */
export function nextReset(now: number): number {
  return Math.floor(now / 600) * 600 + FIVE_HOURS
}

function lastLookedFile(home: string): string {
  return join(home, '.cache', 'tally', 'last-looked')
}

function readLastLooked(path: string): number | null {
  try {
    const value = Number(readFileSync(path, 'utf8').trim())
    return Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

function writeLastLooked(path: string, now: number): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, String(Math.round(now)))
  } catch {
    // a missing marker only costs the dashed line on the chart
  }
}

export async function buildState(options: Options = {}): Promise<State> {
  const home = options.home ?? homedir()
  const now = options.at ?? options.now ?? Date.now() / 1000
  const index = options.index ?? null
  const lookPath = options.lastLookedPath ?? lastLookedFile(home)
  // a page frozen at a past instant has no "since you last looked" to draw
  const frozen = options.at !== undefined
  const liveNow = frozen ? null : now
  const lastLooked = frozen ? null : readLastLooked(lookPath)
  // frozen, the Codex meter is the reading `at` would have seen: the window
  // containing it, no reading after it, and the rollouts cut at the same instant
  const config = options.config ?? defaultConfig()
  const codexInstalled = options.codexInstalled ?? codexBinaryPath(home) !== null
  const codexPaths = options.codexPaths ?? codexUsagePaths(home)
  const codexView = codexUsageView(codexPaths, now, {
    installed: codexInstalled,
    ...(frozen ? { at: now } : {}),
  })
  let codexSplit: CodexWeekSplit | null = null
  let codexObserved = codexView
  if (codexView.windowStart !== null && codexView.resetsAt !== null) {
    const rollouts = await scanRollouts(codexView.windowStart, options.codexSessions ?? codexSessionRoots(home), frozen ? now : undefined, statePath(home))
    const anchor = codexView.status === 'fresh' && codexView.sampledAt !== null && codexView.usedPercent !== null
      ? { t: codexView.sampledAt, pct: codexView.usedPercent }
      : null
    codexSplit = splitCodexWeek(rollouts, { from: codexView.windowStart, resetsAt: codexView.resetsAt }, anchor, t3CodexThreads(statePath(home)), now, !frozen)
    // the week's line and pace from every source that read the meter, as
    // `/api/history/codex` cuts its running window, not this reader's log alone
    const meters = meterReadings(options.codexMeterLogs ?? [codexPaths.history, ...codexMeterLogs(home).slice(1)])
    const running = runningWindow(observedReadings(meters, rollouts), now)
    if (running) {
      codexObserved = { ...codexView, history: thinHistory(running), pace: codexView.pace === null ? null : codexPace(running) }
    }
  }
  const codex = { ...codexObserved, split: codexSplit }
  if (options.recordLook !== false && !frozen) writeLastLooked(lookPath, now)

  const log = readLog(limitsLogPath(home))
  // frozen: only what the sampler had read by `at` exists. `readLog` reports the
  // newest reading of the whole log, block or no block, so past `at` it falls
  // back to the newest sample, which can date a frozen page a few minutes early
  const samples = frozen ? log.samples.filter((s) => s.t <= now) : log.samples
  const lastRead = frozen
    ? log.lastRead !== null && log.lastRead <= now
      ? log.lastRead
      : (samples.at(-1)?.t ?? null)
    : log.lastRead
  const all = groupBlocks(samples)
  const current = currentBlock(all, now, lastRead)
  const [dayStart, dayEnd] = dayBounds(now)

  const weekdayWeekly = dailyDeltas(samples, (s) => s.weeklyPct)
    .filter((d) => !d.weekend)
    .slice(-6)
    .map((d) => d.delta)
  const fableName = samples.at(-1)?.scoped[0]?.model ?? null
  const weekdayFable = fableName
    ? dailyDeltas(samples, (s) => s.scoped.find((m) => m.model === fableName)?.pct ?? null)
        .filter((d) => !d.weekend)
        .slice(-6)
        .map((d) => d.delta)
    : []

  const latest = samples.at(-1) ?? null
  const weekly: MeterView | null =
    latest && latest.weeklyPct !== null
      ? {
          pct: latest.weeklyPct,
          resetsAt: latest.weeklyResetsAt,
          verdict: weeklyVerdict(latest.weeklyPct, latest.weeklyResetsAt, now, weekdayWeekly, null),
        }
      : null
  const scoped = latest?.scoped[0] ?? null
  const fable = scoped
    ? {
        model: scoped.model,
        pct: scoped.pct,
        resetsAt: scoped.resetsAt,
        verdict: weeklyVerdict(scoped.pct, scoped.resetsAt, now, weekdayFable, scoped.model),
      }
    : null

  const notes: string[] = []
  for (const key of Object.keys(latest?.unknown ?? {})) notes.push(`sample carries an extra field: ${key}`)
  for (const entry of latest?.otherLimits ?? []) {
    if (typeof entry === 'object' && entry !== null) {
      const { kind, percent, resets_at } = entry as Record<string, unknown>
      // the five-hour and weekly meters again under their newer names; the hero already shows both
      if (kind === 'session' || kind === 'weekly_all') continue
      if (kind && percent !== undefined) {
        const time = formatLocalTime(resets_at)
        notes.push(time ? `limit: ${kind} ${percent}% resets ${time}` : `limit: ${kind} ${percent}%`)
        continue
      }
    }
    notes.push(JSON.stringify(entry))
  }

  const weeklyRows = weeklyReadings(samples)
  const weekStart = latest?.weeklyResetsAt ? latest.weeklyResetsAt - WEEK : null
  const window: WeekWindow =
    options.weekMode === 'whole' && weekStart !== null
      ? { from: Math.max(weekStart, 0), to: now, since: 'week' }
      : weekWindow(now, lastLooked, latest?.weeklyResetsAt ?? null, weeklyRows, dayStart)
  // the lanes cover the whole day, so the read starts at whichever of the three
  // windows opens first
  const scanStart = Math.min(window.from, current?.block.start ?? window.from, dayStart)
  let records: RequestRecord[]
  let sessions: Map<string, SessionMeta>
  if (index && index.covers(scanStart)) {
    ;({ records, sessions } = index.query(scanStart, now))
  } else {
    // the index has not reached this far back yet: read the tree, as v1 did
    ;({ records, sessions } = await scan(scanStart, now, projectsRoot(home)))
  }

  const whole = window.since === 'week'
  const fableRows = fableName ? scopedReadings(samples, fableName) : []
  const rawWeekly = splitWeekly(records, sessions, whole ? openedAtZero(weeklyRows, latest?.weeklyResetsAt ?? null) : weeklyRows, window)
  const rawFable = fableName
    ? splitFable(records, sessions, whole ? openedAtZero(fableRows, fableRows.at(-1)?.resetsAt ?? null) : fableRows, window)
    : null
  const natives = nativeThreads('claudeAgent', statePath(home))
  const shortTitles = claudeThreadTitles(statePath(home), natives)
  const families = claudeThreadFamilies(statePath(home), natives)
  const rowContext: RowContext = { liveNow, sessions, shortTitles, families, fable: rawFable }

  // the week section ranks by Fable share, then weekly share, so the top Fable
  // mover takes the first colour and both week strips agree with its list
  const weekRank = familyRanks([rawFable?.sessions ?? [], rawWeekly?.sessions ?? []], families)
  const toRow = (row: SessionSplit, rank: number): SessionRow => sessionRow(row, rank, rowContext)
  const withRows = (raw: WindowSplit | null): WeekSplit | null =>
    raw ? { ...raw, sessions: raw.sessions.map((row) => toRow(row, weekRank.get(row.sessionId)!)) } : null

  let block: State['block'] = null
  let split: State['split'] = null
  if (current) {
    const from = current.first.t
    const to = current.last.t
    // no delta to divide means no points at all, per the proof
    const delta = to > from ? current.delta : null
    const raw = splitBlock(records, sessions, {
      from,
      to,
      delta,
      blockStart: current.block.start,
      blockEnd: current.block.resetKey,
    })
    const blockRank = familyRanks([raw.sessions], families)
    const blockContext = current.ended ? { ...rowContext, liveNow: null } : rowContext
    split = { ...raw, sessions: raw.sessions.map((row) => sessionRow(row, blockRank.get(row.sessionId)!, blockContext)) }
    block = {
      start: current.block.start,
      resetsAt: current.block.resetKey,
      from,
      to,
      startPct: current.first.pct,
      endPct: current.last.pct,
      delta,
      samples: current.samples.map((s) => ({ t: s.t, pct: s.pct })),
      projection: project(current.first, current.last, current.block.resetKey),
    }
  }

  const threads = otherThreads(dayStart, dayEnd, statePath(home))
  const lanes = buildLanes({ records, sessions, threads, from: dayStart, to: dayEnd, now: liveNow, shortTitles })

  // Codex threads have their own list under the Codex meter, with real shares on them
  const others = otherThreads(block?.start ?? dayStart, now, statePath(home))
    .filter((thread) => thread.kind !== 'codex')
    .map((thread) => ({
      ...thread,
      live: !frozen && !current?.ended && thread.live,
      color: OTHER_COLOR,
    }))

  return {
    now,
    agentsviewUrl: config.agentsviewUrl,
    index: index?.progress() ?? { building: false, done: 0, total: 0, builtAt: null, cold: true, failed: 0, stale: 0 },
    lastLooked,
    codex,
    caveat: CAVEAT,
    fiveHour: current
      ? {
          pct: current.ended ? 0 : current.last.pct,
          resetsAt: current.block.resetKey,
          sampledAt: current.last.t,
          ageSeconds: current.sampleAge,
          ended: current.ended,
          nextResetsAt: current.ended ? nextReset(now) : null,
          expired: current.expired,
          saturated: current.saturated,
          maxGap: current.maxGap,
        }
      : null,
    weekly,
    fable,
    extra: latest?.extra ?? null,
    notes,
    block,
    split,
    week: {
      ...window,
      lastLooked,
      caveat: WEEK_CAVEAT,
      weekly: withRows(rawWeekly),
      fable: withRows(rawFable),
    },
    others,
    day: {
      start: dayStart,
      end: dayEnd,
      meter: samples
        .filter((s) => s.t >= dayStart && s.t < dayEnd)
        .map((s) => ({
          t: s.t,
          pct: s.pct,
          resetKey: s.resetKey,
          weeklyPct: s.weeklyPct,
          scopedPct: fableName ? (s.scoped.find((m) => m.model === fableName)?.pct ?? null) : null,
        })),
      lanes,
    },
    sources: {
      limits: limitsLogPath(home),
      transcripts: projectsRoot(home),
      t3: statePath(home),
      index: index?.path ?? indexPath(home),
    },
  }
}
