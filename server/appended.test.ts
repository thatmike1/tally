// the append-only reader: a second read parses only what was added, and any
// change that is not an append starts over instead of mixing old and new.
import { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readAppended } from './appended'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function file(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'tally-appended-'))
  temps.push(dir)
  const path = join(dir, 'log.jsonl')
  writeFileSync(path, content)
  return path
}

describe('readAppended', () => {
  it('hands out the complete lines and keeps an unfinished one back', () => {
    const path = file('a\nb\npart')
    const read = readAppended(path, null)!
    expect(read).toMatchObject({ reset: true, lines: ['a', 'b'], tail: 'part' })
    expect(read.cursor.offset).toBe(4)
  })

  it('reads only what was appended, the unfinished line from its start', () => {
    const path = file('a\nb\npart')
    const first = readAppended(path, null)!
    appendFileSync(path, 'ial\nc\n')
    const second = readAppended(path, first.cursor)!
    expect(second).toMatchObject({ reset: false, lines: ['partial', 'c'], tail: null })
    const third = readAppended(path, second.cursor)!
    expect(third).toMatchObject({ reset: false, lines: [], tail: null })
  })

  it('starts over when the file shrank', () => {
    const path = file('a\nb\n')
    const first = readAppended(path, null)!
    truncateSync(path, 0)
    appendFileSync(path, 'x\n')
    expect(readAppended(path, first.cursor)).toMatchObject({ reset: true, lines: ['x'] })
  })

  it('starts over when the file was rewritten in place to at least the same length', () => {
    const path = file('aaaa\nbbbb\n')
    const first = readAppended(path, null)!
    writeFileSync(path, 'cccc\ndddd\neeee\n')
    expect(readAppended(path, first.cursor)).toMatchObject({ reset: true, lines: ['cccc', 'dddd', 'eeee'] })
  })

  it('starts over when another file took its name', () => {
    const path = file('a\nb\n')
    const first = readAppended(path, null)!
    const other = join(temps[0]!, 'next.jsonl')
    writeFileSync(other, 'a\nb\nc\n')
    renameSync(other, path)
    expect(readAppended(path, first.cursor)).toMatchObject({ reset: true, lines: ['a', 'b', 'c'] })
  })

  it('says nothing for a file that is not there', () => {
    expect(readAppended(join(tmpdir(), 'tally-no-such-log.jsonl'), null)).toBeNull()
  })

  it('keeps multi-byte text whole across reads', () => {
    const path = file('{"t":"Praha → Brno"}\n')
    const first = readAppended(path, null)!
    appendFileSync(path, '{"t":"čeština"}\n')
    expect(readAppended(path, first.cursor)!.lines).toEqual(['{"t":"čeština"}'])
  })
})

describe('readAppended against edits that are not appends', () => {
  it('starts over when an early line changed but the bytes before the cursor did not', () => {
    const filler = 'x'.repeat(100)
    const path = file(`{"t":10}\n${filler}\n`)
    const first = readAppended(path, null)!
    writeFileSync(path, `{"t":90}\n${filler}\n{"t":30}\n`)
    expect(readAppended(path, first.cursor)).toMatchObject({ reset: true, lines: ['{"t":90}', filler, '{"t":30}'] })
  })

  it('reads the whole file again once its cursor is an hour old', () => {
    const path = file('a\n')
    const first = readAppended(path, null, 0)!
    appendFileSync(path, 'b\n')
    expect(readAppended(path, first.cursor, 59 * 60_000)).toMatchObject({ reset: false, lines: ['b'] })
    expect(readAppended(path, first.cursor, 61 * 60_000)).toMatchObject({ reset: true, lines: ['a', 'b'] })
  })

  it('treats a directory where the log should be as no log', () => {
    expect(readAppended(mkdtempSync(join(tmpdir(), 'tally-appended-dir-')), null)).toBeNull()
  })
})
