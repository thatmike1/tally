// every time on the page is Europe/Prague, computed from a unix timestamp,
// never typed. the mock's hand-written reset times were wrong twice.
export const TZ = 'Europe/Prague'

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const partsFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

const weekdayFormat = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' })

/** `2026-09-11` for the Prague calendar day containing this instant */
export function dayKey(t: number): string {
  // since 1970 every UTC offset is a whole number of quarter hours, so one
  // quarter hour never straddles a local midnight and its key can be
  // remembered. the daily pace runs this over every sample in the log on each
  // state build. older instants (Prague kept local mean time until 1891) are
  // formatted every time
  if (!(t >= 0)) return dayFormat.format(new Date(t * 1000))
  const quarter = Math.floor(t / QUARTER)
  const known = dayKeys.get(quarter)
  if (known !== undefined) return known
  const key = dayFormat.format(new Date(t * 1000))
  if (Number.isFinite(quarter)) dayKeys.set(quarter, key)
  return key
}

const QUARTER = 900
const dayKeys = new Map<number, string>()

/** `Mon` … `Sun`, in Prague */
export function weekdayName(t: number): string {
  return weekdayFormat.format(new Date(t * 1000))
}

export function isWeekend(t: number): boolean {
  const name = weekdayName(t)
  return name === 'Sat' || name === 'Sun'
}

const clockFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

/** `23:20` in Europe/Prague */
export function formatHm(t: number): string {
  return clockFormat.format(new Date(t * 1000))
}

/** `Tue 00:20` or `Sat 23:00` in Europe/Prague */
export function formatLocalTime(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const d = typeof value === 'number' ? new Date(value * (value < 1e11 ? 1000 : 1)) : new Date(String(value))
  if (Number.isNaN(d.getTime())) return null
  return `${weekdayName(d.getTime() / 1000)} ${clockFormat.format(d)}`
}

/** seconds Prague is ahead of UTC at this instant */
function offsetAt(t: number): number {
  const parts = partsFormat.formatToParts(new Date(t * 1000))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const asUtc =
    Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second')) / 1000
  return asUtc - t
}

/** unix seconds of Prague midnight starting `2026-09-11`; DST-safe by re-solving once */
export function startOfDay(key: string): number {
  const naive = Date.parse(`${key}T00:00:00Z`) / 1000
  let t = naive - offsetAt(naive)
  t = naive - offsetAt(t)
  return t
}

/** the Prague day containing `t`, as [start, end) in unix seconds */
export function dayBounds(t: number): [number, number] {
  const start = startOfDay(dayKey(t))
  // 24h then snapped, so a DST day is 23 or 25 hours rather than silently wrong
  const end = startOfDay(dayKey(start + 36 * 3600))
  return [start, end]
}

/** Prague weekdays (Mon-Fri) touched by [from, to), the current day included */
export function workdaysBetween(from: number, to: number): number {
  if (to <= from) return 0
  let count = 0
  let cursor = startOfDay(dayKey(from))
  while (cursor < to) {
    if (!isWeekend(cursor)) count++
    cursor = startOfDay(dayKey(cursor + 36 * 3600))
  }
  return count
}

/** unix seconds of Prague midnight on the first of the month containing `t` */
export function startOfMonth(t: number): number {
  return startOfDay(`${dayKey(t).slice(0, 7)}-01`)
}
