// a per-file cache of the request records `transcripts.ts` parses, so a window
// of history never streams the transcript tree again (9.8 GB, 6531 files on
// 16 Sep 2026).
//
// one sqlite db, two tables: `files` keyed on the path with the mtime and size
// that were parsed, `requests` with exactly the `RequestRecord` fields. a file
// whose mtime and size still match is never reread, so the pass after the first
// one costs a stat per file.
//
// the first build walks newest-mtime-first, so the block the page is showing is
// indexed within seconds of a cold start; `covers()` says how far back the
// build has reached and `buildState` falls back to a live `scan()` until it is
// deep enough.
//
// a file that leaves the tree keeps its rows, marked `gone`: transcripts are
// pruned once the Drive backup holds them (a Claude transcript after 60 days,
// a mirrored one after 14), and the history they priced must outlive them.
// only a file another copy of the same session now stands in for is dropped.
//
// a parser change that adds a field bumps `PARSER_VERSION`. every file stored
// under an older one is reread in the background, newest first, a few seconds
// at a time between the ordinary passes, so the page keeps answering off the
// old rows (the new field null on them) while the index fills.
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { IndexProgress } from './history-types'
import { costOf, familyOf, isPriced, priceTableKey } from './prices'
import {
  parseTranscript,
  projectsRoot,
  transcriptFiles,
  uniqueRequests,
  type ParsedTranscript,
  type RequestRecord,
  type SessionMeta,
  type TranscriptFile,
} from './transcripts'

/** the index db; `~/.cache/tally/transcripts.sqlite` */
export function indexPath(home = homedir()): string {
  return join(home, '.cache', 'tally', 'transcripts.sqlite')
}

/** what one pass over the tree did, for the log line */
export interface RefreshCounts {
  /** transcript files found on disk */
  seen: number
  /** files read and reparsed: new, changed in mtime or size */
  parsed: number
  /** files whose mtime and size still matched the index */
  skipped: number
  /** indexed files dropped because another copy of the same session file replaced them */
  dropped: number
  /** indexed files no longer on disk whose rows are kept (pruned after backup) */
  gone: number
  /**
   * files whose parse or store threw and that are still on disk afterwards.
   * they are left out of `files`, so the next pass reads them again.
   */
  failed: number
  /** records written by this pass */
  records: number
  /** files reread only because they were stored under an older `PARSER_VERSION` */
  reread: number
  /**
   * files still stored under an older `PARSER_VERSION` when the pass ended. the
   * reread stops after `REREAD_BUDGET` seconds so a new request is never kept
   * waiting behind it; the caller runs another pass while this is above 0.
   */
  stale: number
  seconds: number
}

/**
 * the parser generation the stored rows were written under. 1 added `effort`;
 * a file stored under an older one is reread even when its mtime and size match.
 */
export const PARSER_VERSION = 1

/** seconds one pass spends rereading files stored under an older parser */
export const REREAD_BUDGET = 10

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  project TEXT NOT NULL,
  agent INTEGER NOT NULL,
  mtime REAL NOT NULL,
  size INTEGER NOT NULL,
  title TEXT,
  cwd TEXT,
  first_t REAL,
  last_t REAL,
  lines INTEGER,
  parser INTEGER NOT NULL DEFAULT 0,
  gone INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS files_session ON files(session_id);
CREATE INDEX IF NOT EXISTS files_mtime ON files(mtime);
CREATE TABLE IF NOT EXISTS requests (
  file_id INTEGER NOT NULL,
  mid TEXT NOT NULL,
  t REAL NOT NULL,
  agent INTEGER NOT NULL,
  model TEXT NOT NULL,
  family TEXT NOT NULL,
  priced INTEGER NOT NULL,
  cost REAL NOT NULL,
  tin INTEGER NOT NULL,
  cw1h INTEGER NOT NULL,
  cw5m INTEGER NOT NULL,
  cr INTEGER NOT NULL,
  tout INTEGER NOT NULL,
  effort TEXT,
  PRIMARY KEY (file_id, mid)
);
CREATE INDEX IF NOT EXISTS requests_t ON requests(t);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`

/** one row of `files`, as the detail view asks about a single transcript */
export interface FileState {
  id: number
  mtime: number
  size: number
  title: string | null
  cwd: string | null
}

/** how many files a pass handles before it gives the event loop a turn */
const YIELD_EVERY = 250

/** one session file whichever root holds it: `transcriptFiles` keeps one copy per key */
function copyKey(sessionId: string, path: string): string {
  return `${sessionId}/${basename(path)}`
}

function toRecord(row: Record<string, any>): RequestRecord {
  const model = String(row.model)
  return {
    t: Number(row.t),
    file: String(row.path),
    mid: String(row.mid),
    project: String(row.project),
    sessionId: String(row.session_id),
    agent: Boolean(row.agent),
    model,
    // recomputed rather than cast, so a price-table edit can never disagree with `scan`
    family: familyOf(model),
    priced: Boolean(row.priced),
    cost: Number(row.cost),
    in: Number(row.tin),
    cw1h: Number(row.cw1h),
    cw5m: Number(row.cw5m),
    cr: Number(row.cr),
    out: Number(row.tout),
    effort: row.effort === null || row.effort === undefined ? null : String(row.effort),
  }
}

const RECORD_COLUMNS = `f.path AS path, f.session_id AS session_id, f.project AS project,
  r.mid AS mid, r.t AS t, r.agent AS agent, r.model AS model, r.family AS family,
  r.priced AS priced, r.cost AS cost, r.tin AS tin, r.cw1h AS cw1h, r.cw5m AS cw5m,
  r.cr AS cr, r.tout AS tout, r.effort AS effort`

export interface IndexOptions {
  /** `~/.claude/projects` unless a test points elsewhere */
  root?: string
  /** the db file; `:memory:` for a throwaway one */
  path?: string
  home?: string
}

/**
 * the transcript index: incremental, safe to read while it builds, and never
 * the thing a request waits on.
 */
export class TranscriptIndex {
  readonly root: string
  readonly path: string
  private readonly db: DatabaseSync
  private readonly statements: {
    fileByPath: StatementSync
    insertFile: StatementSync
    updateFile: StatementSync
    deleteRequests: StatementSync
    insertRequest: StatementSync
    deleteFile: StatementSync
    markGone: StatementSync
    allFiles: StatementSync
    window: StatementSync
    bySession: StatementSync
    byFile: StatementSync
    sessions: StatementSync
    goneBySession: StatementSync
    setMeta: StatementSync
    getMeta: StatementSync
  }
  private builtAt: number | null = null
  private building = false
  private done = 0
  private total = 0
  /** files the pass could not read, still on disk when it looked again */
  private failed = 0
  /** the oldest mtime this build has reached; everything newer is indexed */
  private frontier = Number.POSITIVE_INFINITY
  /** files stored under an older `PARSER_VERSION`, as of the last pass */
  private stale = 0
  private running: Promise<RefreshCounts> | null = null

  constructor(options: IndexOptions = {}) {
    const home = options.home ?? homedir()
    this.root = options.root ?? projectsRoot(home)
    this.path = options.path ?? indexPath(home)
    if (this.path !== ':memory:') mkdirSync(dirname(this.path), { recursive: true })
    this.db = new DatabaseSync(this.path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    // a sort that misses an index stays in memory instead of a temp file in /var/tmp
    this.db.exec('PRAGMA temp_store = MEMORY')
    this.db.exec(SCHEMA)
    this.migrate()
    this.statements = {
      fileByPath: this.db.prepare('SELECT id, mtime, size, title, cwd, parser FROM files WHERE path = ?'),
      insertFile: this.db.prepare(
        `INSERT INTO files (path, session_id, project, agent, mtime, size, title, cwd, first_t, last_t, lines, parser)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      updateFile: this.db.prepare(
        `UPDATE files SET session_id = ?, project = ?, agent = ?, mtime = ?, size = ?, title = ?, cwd = ?,
         first_t = ?, last_t = ?, lines = ?, parser = ?, gone = 0 WHERE id = ?`,
      ),
      deleteRequests: this.db.prepare('DELETE FROM requests WHERE file_id = ?'),
      insertRequest: this.db.prepare(
        `INSERT INTO requests (file_id, mid, t, agent, model, family, priced, cost, tin, cw1h, cw5m, cr, tout, effort)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      deleteFile: this.db.prepare('DELETE FROM files WHERE id = ?'),
      markGone: this.db.prepare('UPDATE files SET gone = ? WHERE id = ?'),
      allFiles: this.db.prepare('SELECT id, path, session_id, mtime, size, parser, gone FROM files'),
      window: this.db.prepare(
        `SELECT ${RECORD_COLUMNS} FROM requests r JOIN files f ON f.id = r.file_id
          WHERE r.t >= ? AND r.t < ? ORDER BY r.t`,
      ),
      bySession: this.db.prepare(
        `SELECT ${RECORD_COLUMNS} FROM requests r JOIN files f ON f.id = r.file_id
          WHERE f.session_id = ? ORDER BY r.t`,
      ),
      byFile: this.db.prepare(
        `SELECT ${RECORD_COLUMNS} FROM requests r JOIN files f ON f.id = r.file_id
          WHERE f.path = ? ORDER BY r.t`,
      ),
      sessions: this.db.prepare(
        'SELECT session_id, project, title, cwd, mtime FROM files WHERE agent = 0 AND mtime >= ?',
      ),
      goneBySession: this.db.prepare(
        'SELECT path, session_id, project, agent, mtime, size FROM files WHERE session_id = ? AND gone = 1',
      ),
      setMeta: this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = ?'),
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
    }
    const stored = this.statements.getMeta.get('built_at') as { value?: string } | undefined
    this.builtAt = stored?.value ? Number(stored.value) : null
    this.repriceIfStale()
    this.stale = Number(
      (this.db.prepare('SELECT COUNT(*) AS n FROM files WHERE parser < ? AND gone = 0').get(PARSER_VERSION) as { n: number }).n,
    )
  }

  /**
   * brings a db written by an older tally up to the current schema in place.
   *
   * the columns are added rather than the db rebuilt, so the page keeps its
   * whole history while the files are reread: an added `effort` reads null on
   * every old row until its file is reread, and a file whose stored parser is
   * older than `PARSER_VERSION` is reread by the next passes. a file that
   * yielded no request at all has nothing a reread could add, so it is marked
   * current straight away.
   */
  private migrate(): void {
    const columns = (table: string) =>
      new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name))
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (!columns('files').has('parser')) {
        this.db.exec('ALTER TABLE files ADD COLUMN parser INTEGER NOT NULL DEFAULT 0')
      }
      if (!columns('requests').has('effort')) {
        this.db.exec('ALTER TABLE requests ADD COLUMN effort TEXT')
        this.db.exec('UPDATE files SET parser = 1 WHERE parser < 1 AND first_t IS NULL')
      }
      if (!columns('files').has('gone')) {
        this.db.exec('ALTER TABLE files ADD COLUMN gone INTEGER NOT NULL DEFAULT 0')
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * a stored cost is frozen at the price table it was parsed under, and an
   * unchanged file is never reread, so a price edit reprices every row from the
   * tokens it kept. runs once per table change, keyed in `meta`, and is checked
   * again at every pass, since models.json can change under a running server.
   */
  private repriceIfStale(): void {
    const key = priceTableKey()
    const stored = this.statements.getMeta.get('prices') as { value?: string } | undefined
    if (stored?.value === key) return
    const rows = this.db.prepare('SELECT rowid, model, tin, cw1h, cw5m, cr, tout FROM requests').all()
    const update = this.db.prepare('UPDATE requests SET priced = ?, cost = ? WHERE rowid = ?')
    this.db.exec('BEGIN')
    try {
      for (const row of rows) {
        const model = String(row.model)
        const cost = costOf(model, {
          in: Number(row.tin),
          cw1h: Number(row.cw1h),
          cw5m: Number(row.cw5m),
          cr: Number(row.cr),
          out: Number(row.tout),
        })
        update.run(isPriced(model) ? 1 : 0, cost, Number(row.rowid))
      }
      this.statements.setMeta.run('prices', key, key)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** what `/api/state` prints while the tree is being read */
  progress(): IndexProgress {
    return {
      building: this.building,
      done: this.done,
      total: this.total,
      builtAt: this.builtAt,
      cold: this.builtAt === null,
      failed: this.failed,
      stale: this.stale,
    }
  }

  /**
   * every file with an mtime at or after `from` is indexed, so a window opening
   * at `from` can be answered from the db alone.
   */
  covers(from: number): boolean {
    if (this.builtAt !== null) return true
    return this.frontier <= from
  }

  /** one incremental pass; concurrent callers share the pass already running */
  refresh(): Promise<RefreshCounts> {
    if (this.running) return this.running
    this.repriceIfStale()
    const pass = this.pass().finally(() => {
      this.running = null
      this.building = false
      // a pass that threw leaves no coverage claim behind
      this.frontier = this.builtAt === null ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
    })
    this.running = pass
    return pass
  }

  private async pass(): Promise<RefreshCounts> {
    const started = Date.now()
    // newest first, so the block the page is showing lands in the index first
    const files = transcriptFiles(this.root).sort((a, b) => b.mtime - a.mtime)
    const known = new Map<string, { id: number; path: string; sessionId: string; mtime: number; size: number; parser: number; gone: boolean }>()
    for (const row of this.statements.allFiles.all() as Record<string, any>[]) {
      known.set(String(row.path), {
        id: Number(row.id),
        path: String(row.path),
        sessionId: String(row.session_id),
        mtime: Number(row.mtime),
        size: Number(row.size),
        parser: Number(row.parser),
        gone: Number(row.gone) === 1,
      })
    }
    this.building = true
    this.done = 0
    this.total = files.length
    if (this.builtAt === null) this.frontier = Number.POSITIVE_INFINITY
    let parsed = 0
    let skipped = 0
    let records = 0
    let dropped = 0
    let gone = 0
    let reread = 0
    this.failed = 0
    // unchanged files stored under an older parser, newest first: their rows
    // still answer every window, so they wait until the changed files are in
    const older: { file: TranscriptFile; id: number }[] = []

    /** parse and store one file; false when it could not be read */
    const read = async (file: TranscriptFile, id: number | null): Promise<boolean> => {
      try {
        const result = await parseTranscript(file)
        this.store(file, result, id)
        records += result.records.length
        return true
      } catch {
        // nothing was written: `store` rolls back. a file that is still on disk
        // is a failure: its old rows go too, so nothing claims it is indexed and
        // the next pass reads it again. a file that vanished mid-pass is not a
        // failure, it was pruned, and it keeps what was read of it before
        if (existsSync(file.path)) {
          if (id !== null) {
            this.statements.deleteRequests.run(id)
            this.statements.deleteFile.run(id)
          }
          this.failed++
        } else if (id !== null) {
          this.statements.markGone.run(1, id)
          gone++
        }
        return false
      }
    }

    for (const file of files) {
      const row = known.get(file.path)
      known.delete(file.path)
      if (row && row.mtime === file.mtime && row.size === file.size) {
        skipped++
        // a pruned file copied back unchanged is simply on disk again
        if (row.gone) this.statements.markGone.run(0, row.id)
        if (row.parser < PARSER_VERSION) older.push({ file, id: row.id })
      } else if (await read(file, row?.id ?? null)) {
        parsed++
      }
      this.done++
      this.frontier = file.mtime
      if (this.done % YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve))
    }
    // what is left in `known` is not on the list. a file still on disk lost the
    // dedupe to another copy, and a session file now read from another path is
    // that copy's to count: both are dropped. the rest were pruned, and keep
    // their rows so the history they priced stays
    const listed = new Set(files.map((file) => copyKey(file.sessionId, file.path)))
    for (const missing of known.values()) {
      if (existsSync(missing.path) || listed.has(copyKey(missing.sessionId, missing.path))) {
        this.statements.deleteRequests.run(missing.id)
        this.statements.deleteFile.run(missing.id)
        dropped++
      } else {
        if (!missing.gone) this.statements.markGone.run(1, missing.id)
        gone++
      }
    }
    // a file that can never be read must not hold the build open forever, so the
    // pass completes and `progress().failed` carries what it could not index
    this.builtAt = Math.round(Date.now() / 1000)
    this.statements.setMeta.run('built_at', String(this.builtAt), String(this.builtAt))
    // every file is indexed from here on; what is left only fills a new field in
    this.building = false

    this.stale = older.length
    const budgetEnds = Date.now() + REREAD_BUDGET * 1000
    for (const { file, id } of older) {
      if (Date.now() >= budgetEnds) break
      if (await read(file, id)) {
        skipped--
        parsed++
        reread++
      }
      // a failed reread has had its rows removed, so it is no longer stale either
      this.stale--
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    return {
      seen: files.length,
      parsed,
      skipped,
      dropped,
      gone,
      failed: this.failed,
      records,
      reread,
      stale: this.stale,
      seconds: (Date.now() - started) / 1000,
    }
  }

  /** one file's rows, replaced inside a transaction so a reader never sees half of it */
  private store(file: TranscriptFile, parsed: ParsedTranscript, id: number | null): void {
    let first: number | null = null
    let last: number | null = null
    for (const record of parsed.records) {
      if (first === null || record.t < first) first = record.t
      if (last === null || record.t > last) last = record.t
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      let fileId = id
      if (fileId === null) {
        const inserted = this.statements.insertFile.run(
          file.path,
          file.sessionId,
          file.project,
          file.agent ? 1 : 0,
          file.mtime,
          file.size,
          parsed.title,
          parsed.cwd,
          first,
          last,
          parsed.lines,
          PARSER_VERSION,
        )
        fileId = Number(inserted.lastInsertRowid)
      } else {
        this.statements.updateFile.run(
          file.sessionId,
          file.project,
          file.agent ? 1 : 0,
          file.mtime,
          file.size,
          parsed.title,
          parsed.cwd,
          first,
          last,
          parsed.lines,
          PARSER_VERSION,
          fileId,
        )
        this.statements.deleteRequests.run(fileId)
      }
      for (const record of parsed.records) {
        this.statements.insertRequest.run(
          fileId,
          record.mid,
          record.t,
          record.agent ? 1 : 0,
          record.model,
          record.family,
          record.priced ? 1 : 0,
          record.cost,
          record.in,
          record.cw1h,
          record.cw5m,
          record.cr,
          record.out,
          record.effort,
        )
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** every indexed request with `from <= t < to`, and the sessions behind them */
  query(from: number, to: number): { records: RequestRecord[]; sessions: Map<string, SessionMeta> } {
    const records = (this.statements.window.all(from, to) as Record<string, any>[]).map(toRecord)
    const sessions = new Map<string, SessionMeta>()
    for (const row of this.statements.sessions.all(from) as Record<string, any>[]) {
      sessions.set(String(row.session_id), {
        sessionId: String(row.session_id),
        project: String(row.project),
        title: row.title === null || row.title === undefined ? null : String(row.title),
        modified: Number(row.mtime),
        cwd: row.cwd === null || row.cwd === undefined ? null : String(row.cwd),
      })
    }
    return { records: uniqueRequests(records), sessions }
  }

  /** every indexed request of one session, parent and subagent files together */
  sessionRecords(sessionId: string): RequestRecord[] {
    return uniqueRequests((this.statements.bySession.all(sessionId) as Record<string, any>[]).map(toRecord))
  }

  /** what the index holds for one transcript file, or null when it has never read it */
  fileState(path: string): FileState | null {
    const row = this.statements.fileByPath.get(path) as Record<string, any> | undefined
    if (!row) return null
    return {
      id: Number(row.id),
      mtime: Number(row.mtime),
      size: Number(row.size),
      title: row.title === null || row.title === undefined ? null : String(row.title),
      cwd: row.cwd === null || row.cwd === undefined ? null : String(row.cwd),
    }
  }

  /** a session's files that were pruned from disk, as the index last saw them */
  goneFiles(sessionId: string): TranscriptFile[] {
    return (this.statements.goneBySession.all(sessionId) as Record<string, any>[]).map((row) => ({
      path: String(row.path),
      sessionId: String(row.session_id),
      project: String(row.project),
      agent: Number(row.agent) === 1,
      mtime: Number(row.mtime),
      size: Number(row.size),
    }))
  }

  /** one file's indexed records, oldest first */
  fileRecords(path: string): RequestRecord[] {
    return (this.statements.byFile.all(path) as Record<string, any>[]).map(toRecord)
  }

  close(): void {
    this.db.close()
  }
}
