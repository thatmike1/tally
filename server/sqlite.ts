// opening another program's sqlite file (T3 Code's state db) for reading.
//
// sorts stay in memory: by default sqlite spills a sort it cannot do from an
// index to a temp file in /var/tmp, and two thread queries on the minute tick
// wrote about 7.7 MB there on every pass (9 Dec 2026), about 1 GB an hour of
// disk writes for results thrown away a second later.
import { DatabaseSync } from 'node:sqlite'

export function openReadOnly(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true })
  db.exec('PRAGMA temp_store = MEMORY')
  return db
}
