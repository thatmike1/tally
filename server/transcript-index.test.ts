// the index against the parser it caches: same records, and a file that has not
// changed is never read twice.
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { PARSER_VERSION, TranscriptIndex } from './transcript-index'
import { projectsRoot, scan, transcriptFiles, type RequestRecord } from './transcripts'
import { sessionDetail } from './session-detail'

const FIXTURE_HOME = join(import.meta.dirname, '..', 'test', 'fixtures', 'home')
const FIXTURE_ROOT = projectsRoot(FIXTURE_HOME)
/** root reads a mode-000 file anyway, and windows ignores the mode bits, so neither can make a file unreadable */
const CHMOD_CANNOT_HIDE = process.getuid?.() === 0 || process.platform === 'win32'

const temps: string[] = []

/** a writable copy of the fixture transcripts, so a test can touch one */
function copyRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tally-index-'))
  temps.push(dir)
  const root = join(dir, 'projects')
  cpSync(FIXTURE_ROOT, root, { recursive: true })
  return root
}

function key(record: RequestRecord): string {
  return `${record.t} ${record.file} ${record.mid}`
}

function sorted(records: RequestRecord[]): RequestRecord[] {
  return [...records].sort((a, b) => key(a).localeCompare(key(b)))
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('TranscriptIndex', () => {
  it('yields exactly the records scan yields for the same window', async () => {
    const index = new TranscriptIndex({ root: FIXTURE_ROOT, path: ':memory:' })
    await index.refresh()
    const from = 0
    const to = 9_999_999_999
    const live = await scan(from, to, FIXTURE_ROOT)
    const indexed = index.query(from, to)
    expect(sorted(indexed.records)).toEqual(sorted(live.records))

    // and the same again for a window that only covers part of the fixture
    const cut = sorted(live.records)[Math.floor(live.records.length / 2)]!.t
    expect(sorted(index.query(cut, to).records)).toEqual(sorted((await scan(cut, to, FIXTURE_ROOT)).records))

    // the sessions behind them, with the titles the parser read
    expect([...indexed.sessions.keys()].sort()).toEqual([...live.sessions.keys()].sort())
    for (const [id, meta] of indexed.sessions) expect(meta.title).toBe(live.sessions.get(id)!.title)
    index.close()
  })

  it('reprices stored rows when the price table changes, without rereading files', async () => {
    const root = copyRoot()
    const path = join(root, '..', 'index.sqlite')
    const first = new TranscriptIndex({ root, path })
    await first.refresh()
    first.close()

    // a db written under an older table: every cost wrong, a different table key
    const raw = new DatabaseSync(path)
    raw.exec("UPDATE requests SET cost = 0; UPDATE meta SET value = 'stale' WHERE key = 'prices'")
    raw.close()

    const reopened = new TranscriptIndex({ root, path })
    const live = await scan(0, 9_999_999_999, root)
    expect(sorted(reopened.query(0, 9_999_999_999).records)).toEqual(sorted(live.records))
    reopened.close()
  })

  it('never reads an unchanged file twice', async () => {
    const root = copyRoot()
    const index = new TranscriptIndex({ root, path: ':memory:' })
    const first = await index.refresh()
    expect(first.seen).toBe(transcriptFiles(root).length)
    expect(first.parsed).toBe(first.seen)
    expect(first.skipped).toBe(0)
    expect(first.records).toBeGreaterThan(0)

    const second = await index.refresh()
    expect(second.parsed).toBe(0)
    expect(second.skipped).toBe(second.seen)
    expect(second.records).toBe(0)
    // and the second pass answers the same window as the first
    expect(sorted(index.query(0, 9e9).records)).toEqual(sorted((await scan(0, 9e9, root)).records))
    index.close()
  })

  it('reparses a file whose size changed, and one whose mtime moved', async () => {
    const root = copyRoot()
    const index = new TranscriptIndex({ root, path: ':memory:' })
    await index.refresh()

    const file = transcriptFiles(root).find((f) => !f.agent)!
    const before = index.query(0, 9e9).records.length
    appendFileSync(file.path, `${JSON.stringify({ type: 'other', note: 'appended' })}\n`)
    const grown = await index.refresh()
    expect(grown.parsed).toBe(1)
    expect(grown.skipped).toBe(grown.seen - 1)
    // the appended line carries no usage, so the record count holds
    expect(index.query(0, 9e9).records.length).toBe(before)

    const touched = statSync(file.path)
    utimesSync(file.path, touched.atime, new Date(touched.mtimeMs + 5000))
    const again = await index.refresh()
    expect(again.parsed).toBe(1)
    index.close()
  })

  it('keeps the rows of a file pruned from disk, and counts them again if it comes back', async () => {
    const root = copyRoot()
    const index = new TranscriptIndex({ root, path: ':memory:' })
    await index.refresh()
    const agent = transcriptFiles(root).find((f) => f.agent)!
    const before = sorted(index.query(0, 9e9).records)
    expect(before.some((r) => r.file === agent.path)).toBe(true)
    const saved = join(root, '..', 'saved.jsonl')
    cpSync(agent.path, saved, { preserveTimestamps: true })
    rmSync(agent.path)

    const pass = await index.refresh()
    expect(pass.gone).toBe(1)
    expect(pass.dropped).toBe(0)
    expect(sorted(index.query(0, 9e9).records)).toEqual(before)
    // a later pass leaves it be
    expect((await index.refresh()).gone).toBe(1)

    cpSync(saved, agent.path, { preserveTimestamps: true })
    const back = await index.refresh()
    expect(back.gone).toBe(0)
    expect(sorted(index.query(0, 9e9).records)).toEqual(before)
    index.close()
  })

  it('still details a session whose transcripts were all pruned', async () => {
    const root = copyRoot()
    const index = new TranscriptIndex({ root, path: ':memory:' })
    await index.refresh()
    const lead = transcriptFiles(root).find((f) => !f.agent)!
    const before = await sessionDetail(lead.sessionId, { root, index, now: 9e9 })
    expect(before).not.toBeNull()
    for (const file of transcriptFiles(root).filter((f) => f.sessionId === lead.sessionId)) rmSync(file.path)
    await index.refresh()
    expect(await sessionDetail(lead.sessionId, { root, index, now: 9e9 })).toEqual(before)
    index.close()
  })

  it('drops a pruned copy when another copy of the same session file stands in for it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'tally-index-home-'))
    temps.push(home)
    const root = projectsRoot(home)
    cpSync(FIXTURE_ROOT, root, { recursive: true })
    const lead = transcriptFiles(root).find((f) => !f.agent)!
    const mirror = join(home, '.cache', 'tally', 'claude-sources', 'laptop', 'projects')
    const copy = join(mirror, lead.path.slice(root.length + 1))
    mkdirSync(join(copy, '..'), { recursive: true })
    cpSync(lead.path, copy)
    // the mirror's copy is the longer one, so it is the copy the index reads
    appendFileSync(copy, `${JSON.stringify({ type: 'other', note: 'longer' })}\n`)
    const index = new TranscriptIndex({ root, path: ':memory:' })
    await index.refresh()
    expect(index.fileState(copy)).not.toBeNull()
    const before = index.query(0, 9e9).records.length

    rmSync(copy)
    const pass = await index.refresh()
    expect(pass.dropped).toBe(1)
    expect(pass.gone).toBe(0)
    expect(index.fileState(copy)).toBeNull()
    expect(index.fileState(lead.path)).not.toBeNull()
    expect(index.query(0, 9e9).records.length).toBe(before)
    index.close()
  })

  // root reads a mode-000 file anyway, so the failure this test needs cannot happen there
  it.skipIf(CHMOD_CANNOT_HIDE)('counts a file it could not read and retries it next pass', async () => {
    const root = copyRoot()
    const unreadable = transcriptFiles(root).find((f) => !f.agent)!
    chmodSync(unreadable.path, 0o000)
    const index = new TranscriptIndex({ root, path: ':memory:' })

    const first = await index.refresh()
    expect(first.failed).toBe(1)
    expect(first.parsed).toBe(first.seen - 1)
    expect(index.progress().failed).toBe(1)
    // not in `files`: nothing claims it was indexed, so the next pass reads it
    expect(index.fileState(unreadable.path)).toBeNull()
    expect(index.query(0, 9e9).records.some((r) => r.file === unreadable.path)).toBe(false)
    // the pass still completes: one unreadable file must not block the build forever
    expect(index.progress().builtAt).toBeGreaterThan(0)
    expect(index.progress().cold).toBe(false)

    chmodSync(unreadable.path, 0o644)
    const second = await index.refresh()
    expect(second.failed).toBe(0)
    expect(second.parsed).toBe(1)
    expect(index.progress().failed).toBe(0)
    expect(index.fileState(unreadable.path)).not.toBeNull()
    expect(sorted(index.query(0, 9e9).records)).toEqual(sorted((await scan(0, 9e9, root)).records))
    index.close()
  })

  it.skipIf(CHMOD_CANNOT_HIDE)('drops the old rows of an indexed file that changed and then could not be read', async () => {
    const root = copyRoot()
    const target = transcriptFiles(root).find((f) => !f.agent)!
    const index = new TranscriptIndex({ root, path: ':memory:' })
    await index.refresh()
    expect(index.fileState(target.path)).not.toBeNull()
    // the file grows, so the next pass must reread it, and then it cannot
    appendFileSync(target.path, '\n')
    chmodSync(target.path, 0o000)
    const pass = await index.refresh()
    expect(pass.failed).toBe(1)
    expect(index.fileState(target.path)).toBeNull()
    expect(index.query(0, 9e9).records.some((r) => r.file === target.path)).toBe(false)
    chmodSync(target.path, 0o644)
    const again = await index.refresh()
    expect(again.failed).toBe(0)
    expect(index.fileState(target.path)).not.toBeNull()
    index.close()
  })

  it('claims coverage only for windows the build has reached', async () => {
    const index = new TranscriptIndex({ root: FIXTURE_ROOT, path: ':memory:' })
    expect(index.progress()).toMatchObject({ building: false, cold: true, builtAt: null })
    expect(index.covers(0)).toBe(false)
    const pass = index.refresh()
    expect(index.covers(0)).toBe(false)
    await pass
    expect(index.covers(0)).toBe(true)
    const progress = index.progress()
    expect(progress.cold).toBe(false)
    expect(progress.building).toBe(false)
    expect(progress.builtAt).toBeGreaterThan(0)
    expect(progress.done).toBe(progress.total)
    index.close()
  })

  it('keeps a session\'s parent and subagent requests together', async () => {
    const index = new TranscriptIndex({ root: FIXTURE_ROOT, path: ':memory:' })
    await index.refresh()
    const all = index.query(0, 9e9).records
    const withAgents = all.find((record) => /[\\/]subagents[\\/]/.test(record.file))!
    const session = index.sessionRecords(withAgents.sessionId)
    expect(session.length).toBe(all.filter((r) => r.sessionId === withAgents.sessionId).length)
    expect(new Set(session.map((r) => r.file)).size).toBeGreaterThan(1)
    expect(session.map((r) => r.t)).toEqual([...session.map((r) => r.t)].sort((a, b) => a - b))
    index.close()
  })

  it('stores the effort level with each request, null where none was recorded', async () => {
    const index = new TranscriptIndex({ root: FIXTURE_ROOT, path: ':memory:' })
    await index.refresh()
    const records = index.query(0, 9e9).records
    expect(records.some((r) => r.effort === 'high')).toBe(true)
    expect(records.some((r) => r.effort === null)).toBe(true)
    expect(index.progress().stale).toBe(0)
    index.close()
  })

  it('migrates a db from before effort in place and fills it by rereading, answering all along', async () => {
    const root = copyRoot()
    const path = join(root, '..', 'index.sqlite')
    const first = new TranscriptIndex({ root, path })
    await first.refresh()
    first.close()

    // the db as the previous tally left it: no effort column, no parser column
    const raw = new DatabaseSync(path)
    raw.exec('ALTER TABLE requests DROP COLUMN effort; ALTER TABLE files DROP COLUMN parser')
    const empty = transcriptFiles(root).find((f) => f.agent)!
    // a file that yielded no request, to check it is not queued for a reread
    raw.prepare('INSERT INTO files (path, session_id, project, agent, mtime, size, first_t) VALUES (?, ?, ?, 1, 0, 0, NULL)').run(
      `${empty.path}.none`,
      empty.sessionId,
      empty.project,
    )
    raw.close()

    const reopened = new TranscriptIndex({ root, path })
    const live = await scan(0, 9e9, root)
    const withFiles = new Set(live.records.map((r) => r.file)).size
    // every file that holds a request waits for a reread; the old rows still answer every window
    expect(reopened.progress().stale).toBe(withFiles)
    expect(reopened.progress().cold).toBe(false)
    expect(reopened.covers(0)).toBe(true)
    const before = reopened.query(0, 9e9).records
    expect(before.length).toBe(live.records.length)
    expect(before.every((r) => r.effort === null)).toBe(true)

    const pass = await reopened.refresh()
    expect(pass.reread).toBe(withFiles)
    expect(pass.stale).toBe(0)
    expect(reopened.progress().stale).toBe(0)
    expect(sorted(reopened.query(0, 9e9).records)).toEqual(sorted(live.records))

    // and a reread file is never read again
    const again = await reopened.refresh()
    expect(again.parsed).toBe(0)
    reopened.close()

    const check = new DatabaseSync(path)
    const versions = check.prepare('SELECT DISTINCT parser FROM files').all() as { parser: number }[]
    expect(versions).toEqual([{ parser: PARSER_VERSION }])
    check.close()
  })

  it('survives a restart, reading the built index back off disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tally-index-db-'))
    temps.push(dir)
    const path = join(dir, 'transcripts.sqlite')
    const first = new TranscriptIndex({ root: FIXTURE_ROOT, path })
    await first.refresh()
    const before = first.query(0, 9e9).records
    first.close()

    const second = new TranscriptIndex({ root: FIXTURE_ROOT, path })
    expect(second.progress().cold).toBe(false)
    expect(second.covers(0)).toBe(true)
    expect(sorted(second.query(0, 9e9).records)).toEqual(sorted(before))
    const pass = await second.refresh()
    expect(pass.parsed).toBe(0)
    second.close()
  })
})

describe('TranscriptIndex on hand-written transcripts', () => {
  const T0 = Date.UTC(2026, 9, 20, 10) / 1000

  /** a projects root holding one lead transcript of the given lines */
  function oneFile(lines: object[]): { root: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'tally-index-hand-'))
    temps.push(dir)
    const root = join(dir, 'projects')
    const project = join(root, '-home-me-git-app')
    mkdirSync(project, { recursive: true })
    const path = join(project, 'lead.jsonl')
    writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    utimesSync(path, T0 + 60, T0 + 60)
    return { root, path }
  }

  const request = (mid: string, model: string) => ({
    type: 'assistant',
    timestamp: new Date(T0 * 1000).toISOString(),
    message: { id: mid, model, usage: { input_tokens: 1000, output_tokens: 100 } },
  })

  it('shares one pass between callers that ask while it runs', async () => {
    const { root } = oneFile([request('m1', 'claude-opus-5-5')])
    const index = new TranscriptIndex({ root, path: ':memory:' })
    const first = index.refresh()
    expect(index.refresh()).toBe(first)
    expect((await first).parsed).toBe(1)
    // the next call is a fresh pass, and it finds nothing new
    expect((await index.refresh()).parsed).toBe(0)
    index.close()
  })

  it('keeps a model with no price row unpriced through a reprice', async () => {
    const { root } = oneFile([request('known', 'claude-opus-5-5'), request('unknown', 'some-new-model')])
    const path = join(root, '..', 'index.sqlite')
    const first = new TranscriptIndex({ root, path })
    await first.refresh()
    first.close()
    const raw = new DatabaseSync(path)
    raw.exec("UPDATE requests SET cost = 99, priced = 1; UPDATE meta SET value = 'stale' WHERE key = 'prices'")
    raw.close()

    const reopened = new TranscriptIndex({ root, path })
    const byMid = new Map(reopened.query(0, 9_999_999_999).records.map((record) => [record.mid, record]))
    expect(byMid.get('unknown')).toMatchObject({ priced: false, cost: 0 })
    expect(byMid.get('known')?.priced).toBe(true)
    expect(byMid.get('known')?.cost).toBeGreaterThan(0)
    expect(byMid.get('known')?.cost).not.toBe(99)
    reopened.close()
  })

  it('stores a session with no user turn as untitled and keeps its cwd', async () => {
    const { root, path } = oneFile([{ type: 'system', cwd: '/home/me/git/app' }, request('m1', 'claude-opus-5-5')])
    const index = new TranscriptIndex({ root, path: ':memory:' })
    await index.refresh()
    expect(index.fileState(path)).toMatchObject({ title: null, cwd: '/home/me/git/app' })
    expect(index.query(T0 - 60, T0 + 60).sessions.get('lead')).toMatchObject({ title: null, cwd: '/home/me/git/app' })
    index.close()
  })

  it('knows nothing of a file it never read', () => {
    const index = new TranscriptIndex({ root: join(tmpdir(), 'tally-no-such-root'), path: ':memory:' })
    expect(index.fileState('/nowhere/lead.jsonl')).toBeNull()
    expect(index.fileRecords('/nowhere/lead.jsonl')).toEqual([])
    expect(index.sessionRecords('lead')).toEqual([])
    index.close()
  })

  it('stores a file with no requests and answers an empty window for it', async () => {
    const { root, path } = oneFile([{ type: 'user', message: { content: 'only a question' } }])
    const index = new TranscriptIndex({ root, path: ':memory:' })
    expect((await index.refresh()).parsed).toBe(1)
    expect(index.fileState(path)?.title).toBe('only a question')
    expect(index.query(0, 9_999_999_999).records).toEqual([])
    index.close()
  })
})

it('indexes named mirrors beside desktop, includes subagents and uses the longer duplicate once', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tally-mirror-'))
  temps.push(home)
  const local = projectsRoot(home)
  const remote = join(home, '.cache/tally/claude-sources/laptop/projects')
  const line = (id: string, output: number) => JSON.stringify({ type: 'assistant', timestamp: '2026-11-06T12:00:00Z', message: { id, model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: output } } }) + '\n'
  mkdirSync(join(local, 'project'), { recursive: true })
  mkdirSync(join(remote, 'project/session/subagents'), { recursive: true })
  writeFileSync(join(local, 'project/session.jsonl'), line('one', 1))
  writeFileSync(join(remote, 'project/session.jsonl'), line('one', 1) + line('one', 9))
  writeFileSync(join(remote, 'project/session/subagents/agent-a.jsonl'), line('two', 3))
  const index = new TranscriptIndex({ home, path: ':memory:' })
  try {
    await index.refresh()
    const indexed = index.query(0, 9_999_999_999).records
    expect(indexed).toHaveLength(2)
    expect(indexed.find((r) => r.mid === 'one')?.out).toBe(9)
    expect(indexed.find((r) => r.mid === 'two')?.agent).toBe(true)
    expect(sorted(indexed)).toEqual(sorted((await scan(0, 9_999_999_999, local)).records))
  } finally {
    index.close()
  }
})

it('counts requests inherited into a fork once, keeping completed usage across files', async () => {
  const root = copyRoot()
  const project = join(root, 'fork-test')
  mkdirSync(project)
  const row = (out: number) => JSON.stringify({ type: 'assistant', timestamp: '2030-01-01T00:00:00Z', message: { id: 'forked-message', model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: out } } }) + '\n'
  writeFileSync(join(project, 'original.jsonl'), row(8))
  writeFileSync(join(project, 'fork.jsonl'), row(3))
  const index = new TranscriptIndex({ root, path: ':memory:' })
  try {
    await index.refresh()
    const from = Date.parse('2030-01-01T00:00:00Z') / 1000
    for (const name of ['original', 'fork']) utimesSync(join(project, `${name}.jsonl`), from + 1, from + 1)
    const indexed = index.query(from, from + 1).records
    expect(indexed).toHaveLength(1)
    expect(indexed[0]!.out).toBe(8)
    expect((await scan(from, from + 1, root)).records).toEqual(indexed)
  } finally {
    index.close()
  }
})
