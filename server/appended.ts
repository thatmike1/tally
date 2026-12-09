// reading an append-only log without parsing it all again on every pass.
//
// the sampler's logs only ever grow, and the minute tick read the whole 46 MB
// limits log each time to learn about the last few lines (9 Dec 2026: 40% of a
// state build). a cursor remembers how far the complete lines went, and the
// next read starts there.
//
// a file that shrank, was replaced (a new inode) or no longer holds the bytes
// the cursor ended on is read from the start, and `reset` tells the caller to
// drop what it built from the old content.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

/** how many bytes before the cursor are checked to still be there */
const CHECK = 64

export interface Cursor {
  dev: number
  ino: number
  /** bytes of complete lines already handed out */
  offset: number
  /** the bytes just before `offset`, to notice a file rewritten in place */
  check: Buffer
}

export interface Appended {
  /** the read started at the beginning of the file: discard what the old cursor built */
  reset: boolean
  /** complete lines added since the cursor, newline stripped */
  lines: string[]
  /**
   * the unterminated last line, if any. it is not consumed: a writer may still
   * be appending to it, so the next read sees it again from its start
   */
  tail: string | null
  cursor: Cursor
}

function readAt(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(length)
  let got = 0
  while (got < length) {
    const n = readSync(fd, buffer, got, length - got, start + got)
    if (n === 0) break
    got += n
  }
  return got === length ? buffer : buffer.subarray(0, got)
}

/** what was appended to `path` since `cursor`; null when the file cannot be read */
export function readAppended(path: string, cursor: Cursor | null): Appended | null {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return null
  }
  try {
    const stat = fstatSync(fd)
    const resumable =
      cursor !== null &&
      cursor.dev === stat.dev &&
      cursor.ino === stat.ino &&
      stat.size >= cursor.offset &&
      readAt(fd, cursor.offset - cursor.check.length, cursor.check.length).equals(cursor.check)
    const start = resumable ? cursor!.offset : 0
    const data = readAt(fd, start, stat.size - start)
    const complete = data.lastIndexOf(0x0a) + 1
    const lines = complete ? data.subarray(0, complete - 1).toString('utf8').split('\n') : []
    const tail = complete < data.length ? data.subarray(complete).toString('utf8') : null
    const offset = start + complete
    const checkFrom = Math.max(0, offset - CHECK)
    // the check bytes usually sit inside what was just read; only a read that
    // added fewer than CHECK bytes goes back to the file for them
    const check =
      checkFrom >= start ? Buffer.from(data.subarray(checkFrom - start, complete)) : readAt(fd, checkFrom, offset - checkFrom)
    return { reset: !resumable, lines, tail, cursor: { dev: stat.dev, ino: stat.ino, offset, check } }
  } finally {
    closeSync(fd)
  }
}
