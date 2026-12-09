// the account meters, read out of the sampler's log.
//
// data-quality rules are the attribution proof's, not new here:
//   - only `src: "api"` rows. a statusline payload is whatever that one terminal
//     last heard, so an idle tab redrawn later republishes a stale number; 26%
//     of the statusline rows with an api row within two minutes disagreed by two
//     points or more.
//   - `resets_at` jitters by a second between samples of the same block, so the
//     block key is `round(resets_at / 60) * 60`.
//   - inside a block the meter only climbs; a lower reading is stale.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readAppended, type Cursor } from './appended'

export const FIVE_HOURS = 5 * 3600

export interface ScopedMeter {
  model: string
  pct: number
  resetsAt: number | null
}

export interface Sample {
  /** unix seconds */
  t: number
  pct: number
  resetsAt: number
  /** `resets_at` rounded to the minute; the block identity */
  resetKey: number
  weeklyPct: number | null
  weeklyResetsAt: number | null
  scoped: ScopedMeter[]
  /** paid overflow, when the endpoint reported any */
  extra: { used: number | null; limit: number | null; currency: string | null } | null
  otherLimits: unknown[]
  rawExtra: Record<string, unknown>
  /**
   * every top-level field of the sample row that tally does not model. the
   * September boost ("weekly limit 50% higher through the 13th") has no field in
   * the payload today; if the endpoint grows a boost or scope key, the sampler
   * will carry it here and the page shows it as a note. nothing computes on it.
   */
  unknown: Record<string, unknown>
}

export interface Block {
  resetKey: number
  /** block start, five hours before the reset */
  start: number
  samples: Sample[]
}

/**
 * a sampler file under `~/.cache/tally`, falling back to the `cc-browse-tray`
 * dir it used to live in when only the old copy exists. `install.sh` moves the
 * files, so the fallback only matters on a machine where it has not run: that
 * machine still shows its history instead of an empty page. with neither file
 * present the new path wins, so a fresh install names the path the sampler is
 * about to write rather than one nothing will ever create.
 */
export function cacheFile(home: string, name: string): string {
  const next = join(home, '.cache', 'tally', name)
  if (existsSync(next)) return next
  const legacy = join(home, '.cache', 'cc-browse-tray', name)
  return existsSync(legacy) ? legacy : next
}

export function limitsLogPath(home = homedir()): string {
  return cacheFile(home, 'limits.jsonl')
}

const KNOWN_KEYS = new Set(['t', 'src', 'limits', 'scoped', 'extra', 'other_limits', 'raw_extra'])

/** api-sourced meter readings, oldest first */
export function readSamples(path = limitsLogPath()): Sample[] {
  return readLog(path).samples
}

/** one log line: the reading time of an api row, and its sample when it carried a five-hour meter */
function parseRow(line: string): { t: number | null; sample: Sample | null } | null {
  if (!line.trim()) return null
  let row: Record<string, any>
  try {
    row = JSON.parse(line)
  } catch {
    return null
  }
  if (row.src !== 'api') return null
  const t = Number.isFinite(Number(row.t)) ? Number(row.t) : null
  const fiveHour = row.limits?.five_hour
  if (!fiveHour?.resets_at) return { t, sample: null }
  const sevenDay = row.limits?.seven_day ?? null
  const unknown: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    if (!KNOWN_KEYS.has(key)) unknown[key] = value
  }
  return {
    t,
    sample: {
      t: Number(row.t),
      pct: Number(fiveHour.used_percentage),
      resetsAt: Number(fiveHour.resets_at),
      resetKey: Math.round(Number(fiveHour.resets_at) / 60) * 60,
      weeklyPct: sevenDay?.used_percentage ?? null,
      weeklyResetsAt: sevenDay?.resets_at ?? null,
      scoped: (row.scoped ?? []).map((s: any) => ({
        model: String(s.model ?? '?'),
        pct: Number(s.percent),
        resetsAt: s.resets_at ?? null,
      })),
      extra: row.extra
        ? {
            used: row.extra.used ?? null,
            limit: row.extra.limit ?? null,
            currency: row.extra.currency ?? null,
          }
        : null,
      otherLimits: Array.isArray(row.other_limits) ? row.other_limits : [],
      rawExtra:
        row.raw_extra && typeof row.raw_extra === 'object' && !Array.isArray(row.raw_extra) ? row.raw_extra : {},
      unknown,
    },
  }
}

const byTime = (a: Sample, b: Sample) => a.t - b.t

interface ParsedLog {
  cursor: Cursor
  samples: Sample[]
  lastRead: number | null
}

// the log only grows, so each path keeps what its lines already parsed into
const parsedLogs = new Map<string, ParsedLog>()

/**
 * the samples, plus when the account was last read at all. right after a reset
 * the endpoint reports the five-hour meter at 0 with no `resets_at` until the
 * next message opens a block; that row is no sample, but it is a reading.
 *
 * only lines appended since the last call are parsed. the result is the caller's
 * own array; the sample objects are shared with the next call and are not to be
 * changed.
 */
export function readLog(path = limitsLogPath()): { samples: Sample[]; lastRead: number | null } {
  const known = parsedLogs.get(path)
  const read = readAppended(path, known?.cursor ?? null)
  if (!read) {
    parsedLogs.delete(path)
    return { samples: [], lastRead: null }
  }
  const kept = known && !read.reset ? known : null
  let lastRead = kept?.lastRead ?? null
  const added: Sample[] = []
  for (const line of read.lines) {
    const row = parseRow(line)
    if (!row) continue
    if (row.t !== null) lastRead = Math.max(lastRead ?? 0, row.t)
    if (row.sample) added.push(row.sample)
  }
  // every new line parsed, so only now does the cursor move past them: a row
  // that throws keeps throwing on each read, as it did when the whole file was read
  const samples = kept ? kept.samples : []
  // the sampler writes in time order, but a pulled reading can land late
  let ordered = true
  for (const sample of added) {
    const previous = samples.at(-1)
    if (previous && byTime(previous, sample) > 0) ordered = false
    samples.push(sample)
  }
  // a stable sort of the kept order plus the new lines is the order a sort of the whole file gives
  if (!ordered) samples.sort(byTime)
  const log: ParsedLog = { cursor: read.cursor, samples, lastRead }
  parsedLogs.set(path, log)
  // a line still being written counts this once, the way a full read would see it
  const pending = read.tail === null ? null : parseRow(read.tail)
  if (!pending) return { samples: log.samples.slice(), lastRead: log.lastRead }
  const readAt = pending.t === null ? log.lastRead : Math.max(log.lastRead ?? 0, pending.t)
  if (!pending.sample) return { samples: log.samples.slice(), lastRead: readAt }
  return { samples: [...log.samples, pending.sample].sort(byTime), lastRead: readAt }
}

/** samples grouped into five-hour blocks, oldest block first */
export function blocks(samples: Sample[]): Block[] {
  const by = new Map<number, Sample[]>()
  for (const sample of samples) {
    const list = by.get(sample.resetKey)
    if (list) list.push(sample)
    else by.set(sample.resetKey, [sample])
  }
  return [...by.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([resetKey, rows]) => ({ resetKey, start: resetKey - FIVE_HOURS, samples: rows }))
}

/** within a block the meter only climbs; a lower reading is stale */
export function monotonic(rows: Sample[]): Sample[] {
  const kept: Sample[] = []
  let high = -1
  for (const row of rows) {
    if (row.pct >= high) {
      high = row.pct
      kept.push(row)
    }
  }
  return kept
}

export interface CurrentBlock {
  block: Block
  /** the monotonic-filtered samples */
  samples: Sample[]
  first: Sample
  last: Sample
  /** measured meter movement across the observed span, in points */
  delta: number
  /** the block's reset is in the past, so the five-hour meter sits at 0 until a message opens the next block */
  ended: boolean
  /** the block ended over `EXPIRED_GRACE` ago and nothing has read the account since: the sampler is behind */
  expired: boolean
  /** seconds since the account was last read, counting readings that carry no block */
  sampleAge: number
  /** the meter hit 100 inside this block, so later movement is censored */
  saturated: boolean
  /** the largest gap between consecutive samples, seconds */
  maxGap: number
}

/** two sampler periods: a reset that recent may simply not have been read yet */
export const EXPIRED_GRACE = 600

/** the newest block in the log, with everything the page derives from it */
export function currentBlock(all: Block[], now: number, lastRead: number | null = null): CurrentBlock | null {
  // blocks are keyed by their reset, so the newest key is the newest block. a
  // page frozen at an earlier instant (`?at=`) must never pick a block that had
  // not opened yet, so a block whose first sample is in the future is skipped.
  const block = all.filter((candidate) => (candidate.samples[0]?.t ?? Infinity) <= now).at(-1)
  if (!block) return null
  const samples = monotonic(block.samples)
  const first = samples[0]!
  const last = samples.at(-1)!
  let maxGap = 0
  for (let i = 1; i < samples.length; i++) maxGap = Math.max(maxGap, samples[i]!.t - samples[i - 1]!.t)
  const read = Math.max(last.t, lastRead ?? 0)
  const ended = block.resetKey <= now
  return {
    block,
    samples,
    first,
    last,
    delta: last.pct - first.pct,
    ended,
    expired: ended && read < block.resetKey && now - block.resetKey > EXPIRED_GRACE,
    sampleAge: now - read,
    saturated: last.pct >= 100,
    maxGap,
  }
}
