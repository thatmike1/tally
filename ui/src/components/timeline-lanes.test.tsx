// a Codex lane under the chart picks up its thread's share of the Codex week by
// T3's thread id, which both sides carry, never by title
import { describe, expect, it } from 'vitest'
import type { Lane, SessionRow } from '../api'
import { buildGroups, type CodexThread } from './timeline-lanes'

const lane = (id: string, title: string): Lane => ({
  id,
  kind: 'codex',
  title,
  shortTitle: null,
  project: '/home/me/git/tally',
  start: 100,
  end: 200,
  live: false,
  cost: null,
  tokens: null,
  requests: 0,
  agents: 0,
  segments: [{ start: 100, end: 200, cost: 0, requests: 0, agents: 0 }],
})

const thread = (id: string, t3ThreadId: string | null, title: string, credits: number): CodexThread => ({
  id,
  t3ThreadId,
  title,
  via: 't3',
  project: 'tally',
  credits,
  share: 0.5,
  points: 1,
  calls: 3,
  subagents: 0,
  models: ['gpt-6.1-sol'],
  unpriced: false,
  start: 100,
  end: 200,
  live: false,
  color: '#3c6e9e',
})

const rowsOf = (lanes: Lane[], codex: CodexThread[]) =>
  buildGroups(lanes, null, { from: 0, to: 1000 }, codex).flatMap((group) => group.rows)

describe('buildGroups codex match', () => {
  it('matches a lane to the thread T3 resumes, even after a rename', () => {
    const rows = rowsOf([lane('t3-a', 'renamed in T3')], [thread('codex-a', 't3-a', 'old title', 40)])
    expect(rows[0]?.codex?.id).toBe('codex-a')
  })

  it('keeps two threads with the same title apart', () => {
    const rows = rowsOf(
      [lane('t3-a', 'Review'), lane('t3-b', 'Review')],
      [thread('codex-a', 't3-a', 'Review', 40), thread('codex-b', 't3-b', 'Review', 7)],
    )
    expect(rows.map((row) => [row.id, row.codex?.id])).toEqual([
      ['t3-a', 'codex-a'],
      ['t3-b', 'codex-b'],
    ])
  })

  it('leaves a lane without a T3 match empty rather than guessing by title', () => {
    const rows = rowsOf([lane('t3-a', 'Review')], [thread('codex-x', null, 'Review', 40)])
    expect(rows[0]?.codex).toBeNull()
  })
})


describe('buildGroups T3 families', () => {
  function session(id: string, share: number, project: string, family: SessionRow['family']): SessionRow {
    return {
      sessionId: id, project, title: id, shortTitle: null, cost: share * 10, share, points: share * 20,
      requests: 10, subagents: 0, start: 100, end: 200, tokens: 1000, unpriced: false, kind: 'claude',
      live: false, color: '#000', fableShare: null, fablePoints: null, family,
      models: [], effort: [], buckets: { in: 1, cw1h: 2, cw5m: 3, cr: 4, out: 5 },
    }
  }

  it('folds delegates across worktrees and preserves their range figures and lanes', () => {
    const lead = session('lead', 0.25, '/work/tally', { id: 't3', title: 'T3 build', lead: true })
    const child = session('delegate', 0.5, '/work/tally-ui', { id: 't3', title: 'T3 build', lead: false })
    const separate = session('launched', 0.25, '/work/tally', { id: 'launch', title: 'Launched separately', lead: true })
    const rows = [child, lead, separate]
    const lanes: Lane[] = [
      { ...lane('lead', 'lead'), kind: 'claude', project: lead.project },
      {
        ...lane('delegate', 'delegate'), kind: 'claude', project: child.project, start: 150, end: 220,
        segments: [{ start: 150, end: 220, cost: 0, requests: 0, agents: 0 }],
      },
    ]
    const groups = buildGroups(
      lanes,
      { fiveHour: { sessions: rows }, weekly: { sessions: [{ ...lead, share: 0.1 }, { ...child, share: 0.2 }] } },
      { from: 125, to: 225 },
      [],
    )
    expect(groups).toHaveLength(1)
    expect(groups[0]?.project).toBe('tally')
    expect(groups[0]?.cost).toBe(10)
    const [family, standalone] = groups[0]!.rows
    expect(family).toMatchObject({
      id: 'thread:t3', title: 'T3 build', active: 95, groupLabel: 'the T3 thread and 1 agent it delegated',
      five: { share: 0.75, points: 15, cost: 7.5, requests: 20 },
      weekly: { share: expect.closeTo(0.3) },
      lane: { segments: [{ start: 100, end: 220 }] },
    })
    expect(family?.members.map((member) => [member.id, member.active, member.five?.share])).toEqual([
      ['delegate', 70, 0.5], ['lead', 75, 0.25],
    ])
    expect(standalone).toMatchObject({ id: 'launched', members: [] })
  })
})
