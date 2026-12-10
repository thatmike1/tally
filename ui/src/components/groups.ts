// a T3 thread and the agents it delegated to, as one line of a ledger.
//
// T3 runs each `delegate_task` child as a Claude session of its own, so the
// split lists it apart from the thread that started it. the server names every
// session's top-level thread (`family`); here the rows that share one are summed
// into a group line that opens to its members, and everything else stays the
// row it was. shares, points and costs are sums, so the members add up to the
// group exactly.
import type { Lane, SessionRow } from '../api'

/** one line of a ledger: a session on its own, or a thread with its delegates */
export interface Entry {
  key: string
  /** what the line draws: the session itself, or the members summed */
  row: SessionRow
  /** the sessions inside, most share first; empty for a session on its own */
  members: SessionRow[]
}

type Model = SessionRow['models'][number]
type EffortCount = SessionRow['effort'][number]

function sumOrNull(values: (number | null)[]): number | null {
  const known = values.filter((value): value is number => value !== null)
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null
}

/** the members of a group as one row: every figure summed, named after the thread */
export function mergeRows(members: SessionRow[]): SessionRow {
  const first = members[0]!
  const family = first.family!
  const models = new Map<string, Model>()
  const effort = new Map<string | null, EffortCount>()
  const buckets = { in: 0, cw1h: 0, cw5m: 0, cr: 0, out: 0 }
  for (const row of members) {
    for (const one of row.models) {
      const into = models.get(one.model)
      if (into) {
        into.requests += one.requests
        into.cost += one.cost
      } else models.set(one.model, { ...one })
    }
    for (const one of row.effort) {
      const into = effort.get(one.effort)
      if (into) into.requests += one.requests
      else effort.set(one.effort, { ...one })
    }
    for (const key of Object.keys(buckets) as (keyof typeof buckets)[]) buckets[key] += row.buckets[key]
  }
  const sum = (pick: (row: SessionRow) => number) => members.reduce((total, row) => total + pick(row), 0)
  return {
    ...first,
    sessionId: family.id,
    title: null,
    shortTitle: family.title,
    cost: sum((row) => row.cost),
    share: sum((row) => row.share),
    points: members.some((row) => row.points === null) ? null : sum((row) => row.points!),
    requests: sum((row) => row.requests),
    subagents: sum((row) => row.subagents),
    start: Math.min(...members.map((row) => row.start)),
    end: Math.max(...members.map((row) => row.end)),
    tokens: sum((row) => row.tokens),
    unpriced: members.some((row) => row.unpriced),
    live: members.some((row) => row.live),
    fableShare: sumOrNull(members.map((row) => row.fableShare)),
    fablePoints: sumOrNull(members.map((row) => row.fablePoints)),
    models: [...models.values()].sort((a, b) => b.cost - a.cost || b.requests - a.requests),
    effort: [...effort.values()].sort((a, b) =>
      (a.effort === null) !== (b.effort === null) ? (a.effort === null ? 1 : -1) : b.requests - a.requests,
    ),
    buckets,
  }
}

/**
 * rows into ledger lines, most share first. rows that share a T3 thread become
 * one group line; a thread alone in the window, or a session T3 did not run,
 * stays the row it was.
 */
export function groupRows(rows: SessionRow[]): Entry[] {
  const byFamily = new Map<string, SessionRow[]>()
  for (const row of rows) {
    if (!row.family) continue
    const list = byFamily.get(row.family.id)
    if (list) list.push(row)
    else byFamily.set(row.family.id, [row])
  }
  const entries: Entry[] = []
  const placed = new Set<string>()
  for (const row of rows) {
    const members = row.family ? byFamily.get(row.family.id)! : [row]
    if (members.length < 2) {
      entries.push({ key: row.sessionId, row, members: [] })
      continue
    }
    if (placed.has(row.family!.id)) continue
    placed.add(row.family!.id)
    const sorted = [...members].sort((a, b) => b.share - a.share)
    entries.push({ key: `thread:${row.family!.id}`, row: mergeRows(sorted), members: sorted })
  }
  return entries.sort((a, b) => b.row.share - a.row.share)
}

/** the members' stretches of work as one lane: overlapping stretches merge, nothing is counted twice */
export function mergeSegments(lists: Lane['segments'][]): Lane['segments'] {
  const all = lists.flat().sort((a, b) => a.start - b.start)
  const out: Lane['segments'] = []
  for (const one of all) {
    const open = out.at(-1)
    if (open && one.start <= open.end) {
      open.end = Math.max(open.end, one.end)
      open.cost += one.cost
      open.requests += one.requests
      // two members at once is a fan-out, as a subagent is within one session
      open.agents += one.agents + 1
    } else out.push({ ...one })
  }
  return out
}

const DISPLAY_GAP_SECONDS = 60

/** collapse brief pauses in the displayed clock ranges, without changing active time */
export function displayStretches(segments: { start: number; end: number }[], from: number, to: number) {
  const ranges: { start: number; end: number }[] = []
  for (const segment of [...segments].sort((a, b) => a.start - b.start)) {
    const start = Math.max(segment.start, from)
    const end = Math.min(segment.end, to)
    if (end < start) continue
    const prev = ranges.at(-1)
    if (prev && start - prev.end <= DISPLAY_GAP_SECONDS) prev.end = Math.max(prev.end, end)
    else ranges.push({ start, end })
  }
  return ranges
}

/** `the thread and 5 agents it delegated`, or just the agents when the thread itself did not run */
export function groupSubtitle(entry: Entry): string {
  const lead = entry.members.some((row) => row.family?.lead)
  const agents = entry.members.length - (lead ? 1 : 0)
  const word = `${agents} ${agents === 1 ? 'agent' : 'agents'}`
  return lead ? `the T3 thread and ${word} it delegated` : `${word} this T3 thread delegated`
}
