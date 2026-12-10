// the day lanes, off tally's own transcript records.
//
// a lane shows activity, not span: a session that idled three hours is three
// hours of nothing between two stretches of work, and drawing it as one bar
// made it look like a three-hour eater. requests closer than `LANE_GAP` merge
// into a segment, and a segment carries how many subagent transcripts were
// writing inside it, which is the thickness the page draws.
import { statSync } from 'node:fs'

/** a path component of a project is a directory; a file of the same name is not one */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
import { LANE_GAP, type Lane, type LaneSegment } from './history-types'
import { totalTokens } from './prices'
import { transcriptTitle, type Thread } from './t3'
import type { RequestRecord, SessionMeta } from './transcripts'

/** a lead transcript written this recently is a session that is still running */
export const LIVE_WINDOW = 120

/** `…/<session>/subagents/<agent>.jsonl` is a fan-out file, not the lead transcript; either separator, for windows */
export function isSubagentFile(path: string): boolean {
  return /[\\/]subagents[\\/]/.test(path)
}

/**
 * the directory a session ran in.
 *
 * the cwd off the transcript when a line carried one. otherwise Claude's own
 * encoding of it (`-home-thatmike1-git-ccChat-general`) has to be decoded, and
 * the encoding is ambiguous: a dash is both a separator and a character a
 * directory name may contain. replacing every dash with a slash guesses wrong
 * on every hyphenated directory, so the filesystem decides instead — the walk
 * takes the longest piece-join that exists at each level.
 *
 * on windows the drive's colon and every backslash are dashes too, so
 * `I:\git\ccChat-general` is `I--git-ccChat-general`: the drive is read off the
 * front and the walk joins with backslashes.
 *
 * when a level is not on disk the rest of the decode would be a guess, so the
 * encoded name comes back unchanged: a name that reads as an encoding is
 * honest, a path that was never real is not.
 *
 * @param project the project directory name, or an already-decoded path
 * @param cwd the cwd a transcript line carried, when it carried one
 * @param exists how to ask the filesystem about a directory; injected by tests
 */
export function projectPath(
  project: string,
  cwd: string | null | undefined,
  exists: (path: string) => boolean = isDirectory,
): string {
  if (cwd) return cwd
  const drive = /^([A-Za-z])--/.exec(project)
  if (!project.startsWith('-') && !drive) return project
  const sep = drive ? '\\' : '/'
  const pieces = (drive ? project.slice(drive[0].length) : project.replace(/^-+/, '')).split('-')
  let path = drive ? `${drive[1]}:` : ''
  for (let i = 0; i < pieces.length; ) {
    // longest first, so `ccChat-general` wins over `ccChat` when both exist
    let step: string | null = null
    for (let take = pieces.length - i; take >= 1; take--) {
      const candidate = `${path}${sep}${pieces.slice(i, i + take).join('-')}`
      if (exists(candidate)) {
        step = candidate
        i += take
        break
      }
    }
    if (step === null) return project
    path = step
  }
  return path
}

/**
 * merge requests into stretches of activity: a gap longer than `gap` opens a
 * new segment, and `agents` counts the distinct subagent transcripts that wrote
 * inside the one being built.
 */
export function segmentsOf(records: RequestRecord[], gap = LANE_GAP): LaneSegment[] {
  const sorted = [...records].sort((a, b) => a.t - b.t)
  const segments: LaneSegment[] = []
  let files = new Set<string>()
  for (const record of sorted) {
    const open = segments.at(-1)
    if (!open || record.t - open.end > gap) {
      files = new Set<string>()
      segments.push({ start: record.t, end: record.t, cost: 0, requests: 0, agents: 0 })
    }
    const segment = segments.at(-1)!
    segment.end = record.t
    segment.cost += record.cost
    segment.requests++
    if (isSubagentFile(record.file)) {
      files.add(record.file)
      segment.agents = files.size
    }
  }
  return segments
}

export interface LanesInput {
  /** may span more than the window; only `from <= t < to` counts */
  records: RequestRecord[]
  sessions: Map<string, SessionMeta>
  /** the non-Claude T3 threads that overlap the window */
  threads: Thread[]
  from: number
  to: number
  /** wall-clock time, or null when the view is historical */
  now: number | null
  liveWindow?: number
  /** how `projectPath` asks about a directory; injected by tests, real fs otherwise */
  exists?: (path: string) => boolean
  /** requests further apart than this open a new segment; `LANE_GAP` unless a long window coarsens it */
  gap?: number
  /** T3 thread titles by Claude session id, for `Lane.shortTitle` */
  shortTitles?: Map<string, string>
}

/**
 * one lane per Claude session with a request in the window, plus one per
 * non-Claude T3 thread: those get a span and no cost, because there is no usage
 * data for them and none is invented.
 */
export function buildLanes(input: LanesInput): Lane[] {
  const { records, sessions, threads, from, to, now } = input
  const liveWindow = input.liveWindow ?? LIVE_WINDOW
  const bySession = new Map<string, RequestRecord[]>()
  for (const record of records) {
    if (record.t < from || record.t >= to) continue
    const list = bySession.get(record.sessionId)
    if (list) list.push(record)
    else bySession.set(record.sessionId, [record])
  }

  const lanes: Lane[] = []
  for (const [sessionId, own] of bySession) {
    const meta = sessions.get(sessionId)
    const modified = meta?.modified ?? 0
    const segments = segmentsOf(own, input.gap ?? LANE_GAP)
    if (!segments.length) continue
    const agentFiles = new Set(own.filter((record) => isSubagentFile(record.file)).map((record) => record.file))
    let cost = 0
    let tokens = 0
    for (const record of own) {
      cost += record.cost
      tokens += totalTokens(record)
    }
    lanes.push({
      id: sessionId,
      kind: 'claude',
      title: transcriptTitle(meta?.title ?? null) ?? input.shortTitles?.get(sessionId) ?? sessionId.slice(0, 8),
      shortTitle: input.shortTitles?.get(sessionId) ?? null,
      project: projectPath(meta?.project ?? own[0]!.project, meta?.cwd, input.exists ?? isDirectory),
      start: segments[0]!.start,
      end: segments.at(-1)!.end,
      live: now !== null && modified > 0 && now - modified < liveWindow,
      cost,
      tokens,
      requests: own.length,
      agents: agentFiles.size,
      segments,
    })
  }

  for (const thread of threads) {
    // `otherThreads` already clipped to the window; an empty thread is not a row
    if (!thread.segments.length) continue
    lanes.push({
      id: thread.id,
      kind: thread.kind,
      title: thread.title,
      // a T3 thread's title is already the short one
      shortTitle: null,
      project: thread.project ?? 'other agents',
      start: thread.start,
      end: thread.end,
      live: now !== null && thread.live,
      // no usage data exists for a non-Claude thread, so it gets its stretches
      // of activity off T3's message times and nothing else
      cost: null,
      tokens: null,
      requests: 0,
      agents: 0,
      began: thread.began,
      segments: thread.segments.map((segment) => ({ ...segment, cost: 0, requests: 0, agents: 0 })),
    })
  }

  lanes.sort((a, b) => a.start - b.start)
  return lanes
}
