// which Codex threads moved the Codex weekly meter, off Codex's own rollout files.
//
// every model call writes a `token_usage_record` (tokens, a response id) and a
// `token_count` event carrying the account's rate-limit reading at that call.
// the meter is cumulative since the window opened, so the window's movement is
// the latest reading, and it is split across threads by credits, priced from
// OpenAI's Codex rate card. subagent rollouts fold into their root thread; a
// forked subagent copies its parent's history, so calls are deduplicated on the
// response id and kept only in the file of the thread that made them.
import { createReadStream, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { codexSourceNames, codexSourcesDir } from './codex-observed'
import { CODEX_WEEK_MINUTES } from './codex-usage'
import { agentsviewUrl } from './session-detail'
import { nativeThreads, statePath, transcriptTitle, type NativeThread } from './t3'
import { codexSpeed, jsonObject, speedMultiplier, t3TurnSpeeds, type CodexSpeed } from './codex-speed'
import { modelFact, modelFacts } from './models'
import type { CodexRolloutStore } from './codex-store'

type CodexRate = { input: number; cached: number; output: number }

/** credits per million tokens by model id, the Codex rate card as models.json carries it */
export function codexRates(): Record<string, CodexRate> {
  const out: Record<string, CodexRate> = {}
  for (const [id, fact] of Object.entries(modelFacts().models)) if (fact.codexCredits) out[id] = fact.codexCredits
  return out
}

/** an unknown model is priced like GPT-5.6 Sol and flagged, so it still gets a row */
function fallbackRate(): CodexRate {
  // the literal only matters when models.json is missing entirely, and then every call is flagged
  return modelFacts().models['gpt-5.6-sol']?.codexCredits ?? { input: 100, cached: 10, output: 500 }
}

export interface CodexCall {
  t: number
  responseId: string
  model: string
  /** uncached input */
  input: number
  cached: number
  output: number
  credits: number
  priced: boolean
  turnId: string | null
  rootTurnId: string | null
  speed: CodexSpeed | null
  speedSource: 'rollout' | 't3' | 'unknown'
  /** rate-card equivalents weighted by included-allowance consumption, for meter attribution */
  allowanceCredits: number
}

export interface CodexReadingPoint {
  t: number
  pct: number
  resetsAt: number
}

export interface CodexRollout {
  path: string
  /** this rollout's own thread */
  id: string
  /** the thread a subagent was spawned under; its own id otherwise */
  rootId: string
  subagent: boolean
  /** `Herschel · worker` from a thread_spawn, `guardian` for a review, null on a lead */
  agentName: string | null
  /** `t3code_desktop`, `codex_exec`, `codex_cli_rs` … */
  originator: string | null
  cwd: string | null
  /** false for a thread routed to another provider, which never touches the Codex meter */
  openai: boolean
  firstPrompt: string | null
  calls: CodexCall[]
  readings: CodexReadingPoint[]
  /** last timestamp in the file */
  lastT: number | null
}

/** `GPT-5.6 Sol`, `gpt-5.6-sol` and `gpt-5.6-sol-2026-08` all price as `gpt-5.6-sol` */
export function codexRate(model: string): { rate: CodexRate; priced: boolean } {
  const rate = modelFact(model)?.codexCredits
  return rate ? { rate, priced: true } : { rate: fallbackRate(), priced: false }
}

/** credits for one call; `input` here already excludes the cached part */
export function codexCredits(model: string, input: number, cached: number, output: number, speed: CodexSpeed | null = 'standard'): { credits: number; priced: boolean; allowanceCredits: number } {
  const { rate, priced } = codexRate(model)
  const standard = (input * rate.input + cached * rate.cached + output * rate.output) / 1_000_000
  return { credits: standard * speedMultiplier(speed), priced, allowanceCredits: standard * speedMultiplier(speed, true) }
}

function seconds(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : ms / 1000
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** a user message Codex injected (instructions, environment) rather than one typed by a person */
function injected(text: string): boolean {
  const trimmed = text.trimStart()
  return trimmed.startsWith('<') || trimmed.startsWith('#')
}

/** parses one rollout's lines; exported for tests, `scanRollouts` streams files into it */
export function parseRolloutLines(path: string, lines: Iterable<string>): CodexRollout | null {
  let meta: CodexRollout | null = null
  let model = '?'
  let tier: unknown
  let sessionTier: unknown
  let turnId: string | null = null
  let rootTurnId: string | null = null
  const calls: CodexCall[] = []
  const readings: CodexReadingPoint[] = []
  let lastT: number | null = null
  for (const raw of lines) {
    if (!raw) continue
    // most lines are tool output and model text; skip parsing what cannot matter
    if (
      !raw.includes('"session_meta"') &&
      !raw.includes('"turn_context"') &&
      !raw.includes('"token_usage_record"') &&
      !raw.includes('"token_count"') &&
      !raw.includes('"thread_settings_applied"') &&
      !(meta && meta.firstPrompt === null && raw.includes('"role":"user"'))
    ) {
      continue
    }
    let line: Record<string, unknown> | null
    try {
      line = jsonObject(JSON.parse(raw))
    } catch {
      continue
    }
    if (!line) continue
    const t = seconds(line.timestamp)
    if (t !== null) lastT = t
    const payload = jsonObject(line.payload) ?? {}
    if (line.type === 'session_meta') {
      // a forked subagent can carry its parent's session_meta too; the first one is the file's own
      if (meta) continue
      const id = String(payload.id ?? '')
      if (!id) return null
      const subagent = jsonObject(jsonObject(payload.source)?.subagent)
      const spawn = jsonObject(subagent?.thread_spawn)
      const parent = payload.parent_thread_id ?? spawn?.parent_thread_id ?? null
      const other = subagent?.other
      const agentName = spawn
        ? [spawn.agent_nickname, spawn.agent_role].filter((part: unknown) => typeof part === 'string' && part).join(' · ') || null
        : typeof other === 'string' ? other : null
      meta = {
        path,
        id,
        rootId: String(payload.session_id ?? parent ?? id),
        subagent: parent !== null,
        agentName,
        originator: typeof payload.originator === 'string' ? payload.originator : null,
        cwd: typeof payload.cwd === 'string' ? payload.cwd : null,
        openai: (payload.model_provider ?? 'openai') === 'openai',
        firstPrompt: null,
        calls,
        readings,
        lastT: null,
      }
      sessionTier = payload.service_tier ?? payload.serviceTier
      tier = sessionTier
    } else if (line.type === 'turn_context') {
      if (typeof payload.model === 'string') model = payload.model
      turnId = typeof payload.turn_id === 'string' ? payload.turn_id : null
      rootTurnId = typeof payload.root_turn_id === 'string' ? payload.root_turn_id : turnId
      // a per-turn override does not leak into the next turn
      tier = payload.service_tier ?? payload.serviceTier ?? sessionTier
    } else if (line.type === 'token_usage_record') {
      // copied parent history in a forked subagent belongs to the parent's file
      if (!meta || payload.thread_id !== meta.id || t === null) continue
      const usage = jsonObject(payload.usage) ?? {}
      const cached = count(usage.cached_input_tokens)
      const input = Math.max(0, count(usage.input_tokens) - cached)
      const output = count(usage.output_tokens)
      const recordedTier = payload.service_tier ?? payload.serviceTier ?? tier
      const speed = codexSpeed(recordedTier)
      const { credits, priced, allowanceCredits } = codexCredits(model, input, cached, output, speed)
      calls.push({ t, responseId: String(payload.response_id ?? `${meta.id}:${line.ordinal}`), model, input, cached, output, credits, priced, allowanceCredits, speed,
        speedSource: recordedTier === undefined ? 'unknown' : 'rollout',
        turnId: typeof payload.turn_id === 'string' ? payload.turn_id : turnId,
        rootTurnId: typeof payload.root_turn_id === 'string' ? payload.root_turn_id : rootTurnId,
      })
    } else if (line.type === 'event_msg' && payload.type === 'thread_settings_applied') {
      // T3's orchestrator v2 sets the thread's speed here and leaves turn_context without one
      const settings = jsonObject(payload.thread_settings)
      const applied = settings?.service_tier ?? settings?.serviceTier
      if (applied !== undefined && applied !== null) {
        sessionTier = applied
        tier = applied
      }
    } else if (line.type === 'event_msg' && payload.type === 'token_count') {
      const limits = jsonObject(payload.rate_limits)
      if (t === null || !limits || (limits.limit_id && limits.limit_id !== 'codex')) continue
      for (const value of [limits.primary, limits.secondary]) {
        const window = jsonObject(value)
        if (window?.window_minutes === CODEX_WEEK_MINUTES && typeof window.used_percent === 'number') {
          readings.push({ t, pct: window.used_percent, resetsAt: count(window.resets_at) })
        }
      }
    } else if (line.type === 'response_item' && payload.role === 'user' && meta && meta.firstPrompt === null) {
      const content = Array.isArray(payload.content) ? payload.content : []
      const text = content.map((part: unknown) => jsonObject(part)?.text).filter((text): text is string => typeof text === 'string').join(' ')
      if (text.trim() && !injected(text)) {
        meta.firstPrompt = transcriptTitle(text.trim())?.replace(/\s+/g, ' ').slice(0, 140) ?? null
      }
    }
  }
  if (!meta) return null
  meta.lastT = lastT
  return meta
}

export function codexSessionsRoot(home = homedir()): string {
  return join(home, '.codex', 'sessions')
}

/**
 * rollouts another machine wrote, copied here by the sampler's older
 * single-source form (`CODEX_UPSTREAM`, or `USAGE_UPSTREAM` alone). kept out of
 * `~/.codex/sessions` so `codex resume` does not list threads that cannot run
 * here; absent on a machine with no upstream.
 */
export function codexUpstreamRoot(home = homedir()): string {
  return join(home, '.cache', 'tally', 'codex-upstream')
}

/**
 * every directory Tally reads rollouts from: this machine's own first, then the
 * legacy upstream copy, then each `CODEX_SOURCES` machine's own copy
 */
export function codexSessionRoots(home = homedir()): string[] {
  const sources = codexSourceNames(home).map((name) => join(codexSourcesDir(home), name, 'sessions'))
  return [codexSessionsRoot(home), codexUpstreamRoot(home), ...sources]
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/**
 * every rollout under each root's `YYYY/MM/DD/`. a file name carries the thread
 * id, so the same name under two roots is one thread, read once: rollouts only
 * grow, so the longer copy is the more complete one, and on a tie the earlier root
 */
export function rolloutFiles(roots: string | string[]): { path: string; mtime: number; size: number }[] {
  const byName = new Map<string, { path: string; mtime: number; size: number }>()
  for (const root of typeof roots === 'string' ? [roots] : roots) {
    const found: { path: string; mtime: number; size: number }[] = []
    collectRollouts(root, found)
    for (const file of found) {
      const name = basename(file.path)
      const seen = byName.get(name)
      if (!seen || file.size > seen.size) byName.set(name, file)
    }
  }
  return [...byName.values()]
}

function collectRollouts(root: string, out: { path: string; mtime: number; size: number }[]): void {
  for (const year of safeReaddir(root)) {
    for (const month of safeReaddir(join(root, year))) {
      for (const day of safeReaddir(join(root, year, month))) {
        const dir = join(root, year, month, day)
        for (const name of safeReaddir(dir)) {
          if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
          try {
            const stat = statSync(join(dir, name))
            out.push({ path: join(dir, name), mtime: stat.mtimeMs / 1000, size: stat.size })
          } catch {
            // a rollout removed between the listing and the stat
          }
        }
      }
    }
  }
}

const parsed = new Map<string, { mtime: number; size: number; rollout: CodexRollout | null }>()

let store: CodexRolloutStore | null = null

/**
 * keeps every parse on disk as well, so a rollout pruned after its backup still
 * counts. the server sets one; tests and one-off scripts parse in memory only
 */
export function useRolloutStore(next: CodexRolloutStore | null): void {
  store = next
  parsed.clear()
}

/** a stored parse priced against today's models.json, the way a fresh parse would be */
function repriced(rollout: CodexRollout): CodexRollout {
  return { ...rollout, calls: rollout.calls.map((call) => ({ ...call, ...codexCredits(call.model, call.input, call.cached, call.output, call.speed) })) }
}

/** undefined when the file could not be read at all, so no parse is stored for it */
async function parseFile(path: string): Promise<CodexRollout | null | undefined> {
  const stream = createReadStream(path, { encoding: 'utf8' })
  const lines: string[] = []
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) lines.push(line)
  } catch {
    return undefined
  }
  return parseRolloutLines(path, lines)
}

/**
 * rollouts written to since `since`; unchanged files come from memory.
 *
 * `until` freezes the scan at a past instant: calls, readings and the last
 * write after it have not happened yet. a file's mtime cannot make that cut,
 * so every rollout is trimmed line by line; the cache keeps the full parse.
 */
export async function scanRollouts(since: number, root: string | string[] = codexSessionRoots(), until?: number, t3 = statePath(dirname(dirname(typeof root === 'string' ? root : root[0]!)))): Promise<CodexRollout[]> {
  const out: CodexRollout[] = []
  const speeds = t3TurnSpeeds(t3)
  const files: { path: string; mtime: number; size: number; pruned?: boolean }[] = rolloutFiles(root)
  if (store) {
    // a rollout pruned from every root is answered from its stored parse
    const listed = new Set(files.map((file) => basename(file.path)))
    for (const gone of store.pruned(typeof root === 'string' ? [root] : root, listed)) files.push({ ...gone, pruned: true })
  }
  for (const file of files) {
    if (file.mtime < since) continue
    const cached = parsed.get(file.path)
    let rollout: CodexRollout | null
    if (cached && cached.mtime === file.mtime && cached.size === file.size) {
      rollout = cached.rollout
    } else {
      const stored = !store ? null : file.pruned ? store.any(file.path) : store.fresh(file.path, file.mtime, file.size)?.rollout
      if (stored) {
        rollout = repriced(stored)
      } else if (file.pruned) {
        rollout = null
      } else {
        const read = await parseFile(file.path)
        rollout = read ?? null
        if (read !== undefined) store?.put(file.path, file.mtime, file.size, read)
      }
      parsed.set(file.path, { mtime: file.mtime, size: file.size, rollout })
    }
    if (rollout) {
      // enrich copies so a late T3 event can fill the cached rollout on the next read
      const enriched = { ...rollout, calls: rollout.calls.map((call): CodexCall => {
        if (call.speedSource !== 'unknown') return call
        const speed = call.turnId && speeds.has(call.turnId)
          ? speeds.get(call.turnId)
          : call.rootTurnId ? speeds.get(call.rootTurnId) : null
        if (!speed) return call
        return { ...call, ...codexCredits(call.model, call.input, call.cached, call.output, speed), speed, speedSource: 't3' }
      }) }
      out.push(until === undefined ? enriched : cutRollout(enriched, until))
    }
  }
  return out
}

/** the rollout as it stood at `until`: nothing written after it, last write no later than it */
export function cutRollout(rollout: CodexRollout, until: number): CodexRollout {
  if (rollout.lastT !== null && rollout.lastT <= until) return rollout
  const calls = rollout.calls.filter((call) => call.t <= until)
  const readings = rollout.readings.filter((reading) => reading.t <= until)
  // only calls and readings keep their timestamps; the last of those stands in
  // for the last line written by `until`
  const stamps = [...calls.map((call) => call.t), ...readings.map((reading) => reading.t)]
  return { ...rollout, calls, readings, lastT: stamps.length ? Math.max(...stamps) : null }
}

/** what T3 knows about a Codex thread it ran */
export type T3CodexThread = Pick<NativeThread, 'threadId' | 'title' | 'live'>

/** T3's threads keyed by the Codex thread id T3 resumes */
export function t3CodexThreads(path: string): Map<string, T3CodexThread> {
  return new Map([...nativeThreads('codex', path)].map(([id, thread]) => [id, { threadId: thread.threadId, title: thread.title, live: thread.live }]))
}

export interface CodexThreadRow {
  /** the root Codex thread id; AgentsView knows it as `codex:<id>` */
  id: string
  /** the T3 thread that ran it, which its timeline lane is keyed on; null when T3 never saw it */
  t3ThreadId: string | null
  title: string
  /** `t3`, `exec`, `cli` or the raw originator */
  via: string
  project: string | null
  credits: number
  /** fraction of the window's credits, 0..1 */
  share: number
  /** share x the meter's movement; null when nothing has been read */
  points: number | null
  calls: number
  subagents: number
  models: string[]
  unpriced: boolean
  start: number
  end: number
  live: boolean
  color: string
}

export interface CodexWeekSplit {
  from: number
  /** the reading the split is anchored on */
  to: number
  pct: number
  totalCredits: number
  /** credits the window spent per meter point, a calibration read off this week */
  creditsPerPoint: number | null
  /** credits between the first sightings of consecutive meter points: how steady a point is; null under three steps */
  pointSteps: { min: number; max: number; count: number } | null
  /** credits after the anchoring reading, not on the meter yet */
  pendingCredits: number
  threads: CodexThreadRow[]
  unknownSpeedCalls: number
}

/**
 * credits per meter point, step by step: each whole point's first sighting in any
 * rollout's readings, and the credits of the calls between one sighting and the next
 */
export function pointSteps(rollouts: CodexRollout[], window: { from: number; resetsAt: number }, to: number): CodexWeekSplit['pointSteps'] {
  const firstSeen = new Map<number, number>()
  const readings = rollouts
    .flatMap((rollout) => rollout.readings)
    .filter((reading) => reading.t >= window.from && reading.t <= to && Math.abs(reading.resetsAt - window.resetsAt) <= 120)
    .sort((a, b) => a.t - b.t)
  for (const reading of readings) {
    const level = Math.floor(reading.pct)
    if (!firstSeen.has(level)) firstSeen.set(level, reading.t)
  }
  const calls = new Map<string, CodexCall>()
  for (const rollout of rollouts) for (const call of rollout.calls) calls.set(call.responseId, call)
  const sorted = [...calls.values()].sort((a, b) => a.t - b.t)
  const levels = [...firstSeen.entries()].sort((a, b) => a[0] - b[0])
  const perPoint: number[] = []
  let previous: [number, number] = [0, window.from]
  for (const [level, t] of levels) {
    // a level seen earlier than the one below it came from a lagging rollout; skip it
    if (level <= previous[0] || t < previous[1]) continue
    const spent = sorted.filter((call) => call.t >= previous[1] && call.t < t).reduce((sum, call) => sum + call.credits, 0)
    perPoint.push(spent / (level - previous[0]))
    previous = [level, t]
  }
  if (perPoint.length < 3) return null
  return { min: Math.min(...perPoint), max: Math.max(...perPoint), count: perPoint.length }
}

/** blues for the Codex strip, darkest for the biggest share */
export const CODEX_PALETTE = ['#3c6e9e', '#5f88b1', '#7f9fc0', '#9db5cd', '#b6c7d9', '#cbd6e2']

/** a rollout written this recently belongs to a thread that is still running */
const LIVE_WINDOW = 120

function via(originator: string | null): string {
  if (originator === 't3code_desktop') return 't3'
  if (originator === 'codex_exec') return 'exec'
  if (originator === 'codex_cli_rs') return 'cli'
  return originator ?? 'codex'
}

/**
 * splits the window's meter movement across root threads by credits.
 *
 * `anchor` is the latest weekly reading of this window, from Tally's own reader
 * or from a rollout. calls between the window opening and that reading share its
 * percentage; calls after it are pending, since no reading covers them yet.
 */
export function splitCodexWeek(
  rollouts: CodexRollout[],
  window: { from: number; resetsAt: number },
  anchor: { t: number; pct: number } | null,
  t3: Map<string, T3CodexThread>,
  now: number,
  showLive = true,
): CodexWeekSplit | null {
  const openai = rollouts.filter((rollout) => rollout.openai)
  // the rollouts' own readings can be fresher than the reader's five-minute tick.
  // `now` is the cutoff, not just the clock: frozen at a past instant, a reading
  // or a call written after it has not happened yet and must not be counted.
  let latest = anchor
  for (const rollout of openai) {
    for (const reading of rollout.readings) {
      if (Math.abs(reading.resetsAt - window.resetsAt) > 120 || reading.t < window.from || reading.t > now) continue
      if (!latest || reading.t > latest.t) latest = { t: reading.t, pct: reading.pct }
    }
  }
  if (!latest) return null
  const to = latest.t

  const seen = new Set<string>()
  const byRoot = new Map<string, { credits: number; allowanceCredits: number; calls: number; agents: Set<string>; models: Set<string>; unpriced: boolean; start: number; end: number; lastWrite: number; lead: CodexRollout | null; any: CodexRollout }>()
  let totalCredits = 0
  let totalAllowanceCredits = 0
  let unknownSpeedCalls = 0
  let pendingCredits = 0
  for (const rollout of openai) {
    for (const call of rollout.calls) {
      if (call.t < window.from || call.t > now || seen.has(call.responseId)) continue
      seen.add(call.responseId)
      if (call.t > to) {
        pendingCredits += call.credits
        continue
      }
      let row = byRoot.get(rollout.rootId)
      if (!row) {
        row = { credits: 0, allowanceCredits: 0, calls: 0, agents: new Set(), models: new Set(), unpriced: false, start: call.t, end: call.t, lastWrite: 0, lead: null, any: rollout }
        byRoot.set(rollout.rootId, row)
      }
      row.credits += call.credits
      row.allowanceCredits += call.allowanceCredits
      row.calls += 1
      row.models.add(call.model)
      row.unpriced ||= !call.priced
      row.start = Math.min(row.start, call.t)
      row.end = Math.max(row.end, call.t)
      if (rollout.subagent) row.agents.add(rollout.id)
      totalCredits += call.credits
      totalAllowanceCredits += call.allowanceCredits
      if (call.speed === null) unknownSpeedCalls++
    }
  }
  for (const rollout of openai) {
    const row = byRoot.get(rollout.rootId)
    if (!row) continue
    // a rollout not cut at `now` can carry a later write; the row never does
    const lastT = rollout.lastT ?? 0
    row.lastWrite = Math.max(row.lastWrite, lastT <= now ? lastT : row.end)
    if (!rollout.subagent) row.lead = rollout
  }

  const threads = [...byRoot.entries()]
    .map(([id, row]): Omit<CodexThreadRow, 'color'> => {
      const lead = row.lead ?? row.any
      const share = totalAllowanceCredits > 0 ? row.allowanceCredits / totalAllowanceCredits : 0
      const known = t3.get(id) ?? t3.get(lead.id)
      const project = lead.cwd ? basename(lead.cwd) : null
      return {
        id,
        t3ThreadId: known?.threadId ?? null,
        title: known?.title ?? transcriptTitle(lead.firstPrompt) ?? `${project ?? 'codex'} · ${id.slice(0, 8)}`,
        via: via(lead.originator),
        project,
        credits: row.credits,
        share,
        points: latest.pct > 0 ? share * latest.pct : null,
        calls: row.calls,
        subagents: row.agents.size,
        models: [...row.models],
        unpriced: row.unpriced,
        start: row.start,
        end: row.end,
        live: showLive && (known?.live ?? now - row.lastWrite < LIVE_WINDOW),
      }
    })
    .sort((a, b) => b.share - a.share)
    .map((row, rank) => ({ ...row, color: CODEX_PALETTE[Math.min(rank, CODEX_PALETTE.length - 1)]! }))

  return {
    from: window.from,
    to,
    pointSteps: pointSteps(openai, window, to),
    pct: latest.pct,
    totalCredits,
    creditsPerPoint: latest.pct > 0 && totalCredits > 0 ? totalCredits / latest.pct : null,
    pendingCredits,
    threads,
    unknownSpeedCalls,
  }
}

/** the same shape `/api/session/:id` returns for a Claude session, in credits */
export interface CodexSessionDetail {
  sessionId: string
  project: string
  title: string | null
  start: number
  end: number
  cost: number
  tokens: number
  requests: number
  live: boolean
  parent: CodexLane
  subagents: CodexLane[]
  /** null when no AgentsView is configured */
  agentsview: string | null
  unit: 'credits'
}

export interface CodexLane {
  file: string
  agent: boolean
  label: string
  cost: number
  tokens: number
  requests: { t: number; model: string; family: string; cost: number; tokens: { in: number; cw1h: number; cw5m: number; cr: number; out: number }; priced: boolean }[]
  start: number
  end: number
}

/** one rollout as a lane; a call already in `seen` belongs to the lane that claimed it first */
export function codexLane(rollout: CodexRollout, seen: Set<string>): CodexLane {
  const requests = rollout.calls
    .filter((call) => {
      if (seen.has(call.responseId)) return false
      seen.add(call.responseId)
      return true
    })
    .sort((a, b) => a.t - b.t)
    .map((call) => ({
      t: call.t,
      model: call.model,
      family: call.model.replace(/-\d{4}-\d{2}(-\d{2})?$/, ''),
      cost: call.credits,
      tokens: { in: call.input, cw1h: 0, cw5m: 0, cr: call.cached, out: call.output },
      priced: call.priced,
    }))
  return {
    file: rollout.path,
    agent: rollout.subagent,
    label: rollout.subagent ? rollout.agentName ?? rollout.id.slice(0, 8) : 'main',
    cost: requests.reduce((sum, r) => sum + r.cost, 0),
    tokens: requests.reduce((sum, r) => sum + r.tokens.in + r.tokens.cr + r.tokens.out, 0),
    requests,
    start: requests[0]?.t ?? rollout.lastT ?? 0,
    end: requests.at(-1)?.t ?? rollout.lastT ?? 0,
  }
}

/**
 * the earliest mtime a rollout of thread `rootId` can have, read off the lead
 * rollout's file name (`YYYY/MM/DD/rollout-…-<id>.jsonl`) without parsing it.
 * subagents are spawned after their lead, so nothing older can belong to it.
 * the directory day is local to whoever wrote it, so a day of slack either side.
 * null when no file carries the id, and the caller has to scan everything.
 */
export function threadSince(rootId: string, root: string | string[]): number | null {
  const lead = rolloutFiles(root).find((file) => file.path.endsWith(`-${rootId}.jsonl`))
  const day = lead?.path.match(/[\\/](\d{4})[\\/](\d{2})[\\/](\d{2})[\\/][^\\/]+$/)
  if (!lead || !day) return lead ? 0 : null
  return Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])) / 1000 - 86400
}

/**
 * one Codex thread exploded into its lead rollout and every subagent spawned
 * under it. null when no rollout carries that root id, or none had been
 * written by `at`.
 *
 * there is no age cutoff: the lead's file name dates the thread, so an old
 * thread parses only the rollouts written since it started. `at` freezes the
 * thread at a past instant for the history drill-in, the way `/api/state?at=` does.
 */
export async function codexSessionDetail(rootId: string, options: { root?: string | string[]; t3?: string; now?: number; at?: number; agentsviewUrl?: string | null } = {}): Promise<CodexSessionDetail | null> {
  const frozen = options.at !== undefined
  const now = options.at ?? options.now ?? Date.now() / 1000
  const root = options.root ?? codexSessionRoots()
  const since = threadSince(rootId, root) ?? 0
  const rollouts = (await scanRollouts(since, root, options.at, options.t3))
    // frozen before a rollout's first call or reading, it had not been written yet
    .filter((r) => r.rootId === rootId && (!frozen || r.lastT !== null))
  if (!rollouts.length) return null
  const seen = new Set<string>()
  const lead = rollouts.find((r) => !r.subagent) ?? rollouts[0]!
  const parent = codexLane(lead, seen)
  const subagents = rollouts.filter((r) => r !== lead).map((r) => codexLane(r, seen)).sort((a, b) => a.start - b.start)
  const lanes = [parent, ...subagents]
  const withRequests = lanes.filter((lane) => lane.requests.length)
  const t3 = options.t3 ? t3CodexThreads(options.t3) : undefined
  const known = t3?.get(rootId) ?? t3?.get(lead.id)
  const lastWrite = Math.max(0, ...rollouts.map((r) => r.lastT ?? 0))
  return {
    sessionId: `codex:${rootId}`,
    project: lead.cwd ?? 'codex',
    title: known?.title ?? transcriptTitle(lead.firstPrompt),
    start: withRequests.length ? Math.min(...withRequests.map((l) => l.start)) : parent.start,
    end: withRequests.length ? Math.max(...withRequests.map((l) => l.end)) : parent.end,
    cost: lanes.reduce((sum, l) => sum + l.cost, 0),
    tokens: lanes.reduce((sum, l) => sum + l.tokens, 0),
    requests: lanes.reduce((sum, l) => sum + l.requests.length, 0),
    live: !frozen && (known?.live ?? now - lastWrite < LIVE_WINDOW),
    parent,
    subagents,
    agentsview: agentsviewUrl(options.agentsviewUrl ?? null, `codex:${rootId}`),
    unit: 'credits',
  }
}
