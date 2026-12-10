import { describe, expect, it } from 'vitest'
import type { SessionRow } from '../api'
import { displayStretches, groupRows, groupSubtitle, mergeSegments } from './groups'

function row(id: string, share: number, family: SessionRow['family'], extra: Partial<SessionRow> = {}): SessionRow {
  return {
    sessionId: id, project: 'p', title: `first prompt of ${id}`, cost: share * 10, share, points: share * 50,
    requests: 10, subagents: 0, start: 100, end: 200, tokens: 1000, unpriced: false, kind: 'claude', live: false,
    color: '#000', fableShare: null, fablePoints: null, shortTitle: id, family,
    models: [{ model: 'claude-opus-5-5', requests: 10, cost: share * 10 }], effort: [{ effort: 'high', requests: 10 }],
    buckets: { in: 1, cw1h: 2, cw5m: 3, cr: 4, out: 5 },
    ...extra,
  }
}

const fork = (lead: boolean) => ({ id: 'fork', title: 'T3 fork upgrade', lead })

describe('groupRows', () => {
  it('sums a thread and its delegates into one line whose members add up to it', () => {
    const rows = [row('phase-1', 0.16, fork(false)), row('kick', 0.1, null), row('phase-2a', 0.09, fork(false)), row('lead', 0.06, fork(true))]
    const entries = groupRows(rows)
    expect(entries.map((entry) => entry.key)).toEqual(['thread:fork', 'kick'])
    const group = entries[0]!
    expect(group.row.share).toBeCloseTo(0.31)
    expect(group.row.points).toBeCloseTo(0.31 * 50)
    expect(group.row.cost).toBeCloseTo(3.1)
    expect(group.row.requests).toBe(30)
    expect(group.row.shortTitle).toBe('T3 fork upgrade')
    expect(group.row.models).toEqual([{ model: 'claude-opus-5-5', requests: 30, cost: expect.closeTo(3.1) }])
    expect(group.row.buckets).toEqual({ in: 3, cw1h: 6, cw5m: 9, cr: 12, out: 15 })
    expect(group.members.map((member) => member.sessionId)).toEqual(['phase-1', 'phase-2a', 'lead'])
    expect(groupSubtitle(group)).toBe('the T3 thread and 2 agents it delegated')
  })

  it('leaves a thread alone in the window, and a session T3 did not run, as they were', () => {
    const lone = row('lead', 0.5, fork(true))
    const plain = row('terminal', 0.4, null)
    expect(groupRows([lone, plain])).toEqual([
      { key: 'lead', row: lone, members: [] },
      { key: 'terminal', row: plain, members: [] },
    ])
  })

  it('says only the agents when the thread itself did not run, and keeps unknown points unknown', () => {
    const [group] = groupRows([row('a', 0.2, fork(false), { points: null }), row('b', 0.1, fork(false), { fableShare: 0.3 })])
    expect(group!.row.points).toBeNull()
    expect(group!.row.fableShare).toBeCloseTo(0.3)
    expect(groupSubtitle(group!)).toBe('2 agents this T3 thread delegated')
  })
})

describe('mergeSegments', () => {
  it('merges overlapping stretches so active time is not counted twice', () => {
    const one = { start: 0, end: 100, cost: 1, requests: 1, agents: 0 }
    expect(mergeSegments([[one], [{ ...one, start: 50, end: 150 }], [{ ...one, start: 300, end: 400 }]])).toEqual([
      { start: 0, end: 150, cost: 2, requests: 2, agents: 1 },
      { start: 300, end: 400, cost: 1, requests: 1, agents: 0 },
    ])
  })
})


describe('displayStretches', () => {
  it('joins overlapping stretches and gaps of at most a minute, clipping to the selected block', () => {
    const segments = [
      { start: 361, end: 500 },
      { start: 260, end: 300 },
      { start: 10, end: 100 },
      { start: 90, end: 200 },
      { start: 490, end: 505 },
      { start: 600, end: 660 },
    ]
    expect(displayStretches(segments, 20, 480)).toEqual([{ start: 20, end: 300 }, { start: 361, end: 480 }])
    expect(segments[2]).toEqual({ start: 10, end: 100 })
  })

  it('keeps a single-request stretch', () => {
    expect(displayStretches([{ start: 42, end: 42 }], 10, 50)).toEqual([{ start: 42, end: 42 }])
    expect(displayStretches([], 10, 50)).toEqual([])
  })
})
