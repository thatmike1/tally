// what tally parsed out of each Codex rollout, kept on disk so the parse
// outlives the file. rollouts are pruned once the Drive backup holds them (the
// mirrored ones after 14 days), and history must still count the calls and
// meter readings they carried.
//
// one sqlite table keyed on the path, with the mtime and size that were parsed
// and the rollout as JSON. a stored parse stands in for a file only while it
// matches the file's mtime and size, or once the file is gone from every root.
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { CodexRollout } from './codex-sessions'

/** bump when `parseRolloutLines` starts reading something new, so files still on disk are read again */
export const CODEX_PARSER_VERSION = 2

export function codexStorePath(home = homedir()): string {
  return join(home, '.cache', 'tally', 'codex-rollouts.sqlite')
}

export interface StoredRollout {
  path: string
  mtime: number
  size: number
  rollout: CodexRollout | null
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rollouts (
  path TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mtime REAL NOT NULL,
  size INTEGER NOT NULL,
  parser INTEGER NOT NULL,
  json TEXT
);
CREATE INDEX IF NOT EXISTS rollouts_name ON rollouts(name);
`

export class CodexRolloutStore {
  private readonly db: DatabaseSync
  private readonly statements: { get: StatementSync; put: StatementSync; listing: StatementSync }

  constructor(path = codexStorePath()) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    // a sort that misses an index stays in memory instead of a temp file in /var/tmp
    this.db.exec('PRAGMA temp_store = MEMORY')
    this.db.exec(SCHEMA)
    this.statements = {
      get: this.db.prepare('SELECT mtime, size, parser, json FROM rollouts WHERE path = ?'),
      put: this.db.prepare(
        `INSERT INTO rollouts (path, name, mtime, size, parser, json) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET name = excluded.name, mtime = excluded.mtime, size = excluded.size,
         parser = excluded.parser, json = excluded.json`,
      ),
      listing: this.db.prepare('SELECT path, name, mtime, size FROM rollouts'),
    }
  }

  /** the stored parse of a file still on disk, when it was made from exactly this mtime and size */
  fresh(path: string, mtime: number, size: number): StoredRollout | null {
    const row = this.statements.get.get(path) as Record<string, any> | undefined
    if (!row || Number(row.mtime) !== mtime || Number(row.size) !== size || Number(row.parser) !== CODEX_PARSER_VERSION) return null
    return { path, mtime, size, rollout: row.json === null ? null : (JSON.parse(String(row.json)) as CodexRollout) }
  }

  put(path: string, mtime: number, size: number, rollout: CodexRollout | null): void {
    this.statements.put.run(path, basename(path), mtime, size, CODEX_PARSER_VERSION, rollout === null ? null : JSON.stringify(rollout))
  }

  /**
   * rollouts the store read under one of `roots` whose name no listed file
   * carries any more: pruned, so the stored parse is all that is left. a name
   * held under two roots keeps the longer copy, the way `rolloutFiles` does.
   */
  pruned(roots: string[], listed: Set<string>): { path: string; mtime: number; size: number }[] {
    const prefixes = roots.map((root) => (root.endsWith(sep) ? root : root + sep))
    const byName = new Map<string, { path: string; mtime: number; size: number }>()
    for (const row of this.statements.listing.all() as Record<string, any>[]) {
      const name = String(row.name)
      const path = String(row.path)
      if (listed.has(name) || !prefixes.some((prefix) => path.startsWith(prefix))) continue
      const entry = { path, mtime: Number(row.mtime), size: Number(row.size) }
      const seen = byName.get(name)
      if (!seen || entry.size > seen.size) byName.set(name, entry)
    }
    return [...byName.values()]
  }

  /** whatever the store holds for a path, whatever its version: a pruned file has nothing better */
  any(path: string): CodexRollout | null {
    const row = this.statements.get.get(path) as Record<string, any> | undefined
    return row?.json ? (JSON.parse(String(row.json)) as CodexRollout) : null
  }

  close(): void {
    this.db.close()
  }
}
