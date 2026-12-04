import { describe, it, expect } from 'vitest'
import { parseGPS, parseEdgeTXLog } from './parseLog'

describe('parseGPS', () => {
  it('parses a "lat lon" pair', () => {
    expect(parseGPS('12.9716 77.5946')).toEqual([12.9716, 77.5946])
  })
  it('treats "0.0 0.0" as no-fix (not Null Island)', () => {
    // EdgeTX logs 0,0 before the GPS acquires a fix; without this the
    // home cell + distance stats absorb an ~8,600 km hop.
    expect(parseGPS('0.0 0.0')).toEqual([null, null])
    expect(parseGPS('0 0')).toEqual([null, null])
  })
  it('returns nulls for empty / malformed / missing input', () => {
    expect(parseGPS('')).toEqual([null, null])
    expect(parseGPS('abc def')).toEqual([null, null])
    expect(parseGPS('12.34')).toEqual([null, null])
    expect(parseGPS(null)).toEqual([null, null])
  })
})

describe('parseEdgeTXLog — stats', () => {
  const header = 'Date,Time,GPS,GSpd(kmh),Alt(m),VSpd(m/s),FM,RxBt(V)'
  const row = (i, alt, vs) =>
    `2026-01-01,00:${String(Math.floor(i / 600) % 60).padStart(2, '0')}:${String(Math.floor(i / 10) % 60).padStart(2, '0')}.${i % 10}00,` +
    `10.${String(1000 + (i % 1000)).slice(1)} 20.000,40,${alt},${vs},ANGL,16.4`

  it('survives a log far past the spread-argument limit (Sentry RC-LOG-VIEWER-Z)', () => {
    const n = 150_000
    const lines = [header]
    for (let i = 0; i < n; i++) lines.push(row(i, (i % 500) / 5, i === 777 ? 9.5 : i === 888 ? -14 : 0.5))
    const log = parseEdgeTXLog(lines.join('\n'), 'long.csv')
    expect(log.rows.length).toBe(n)
    expect(log.stats.maxAlt).toBeCloseTo(99.8)
    expect(log.stats.maxClimb).toBeCloseTo(9.5)
    expect(log.stats.maxSink).toBeCloseTo(-14)
  })

  it('leaves climb/sink null when the CSV has no VSpd column', () => {
    const csv = 'Date,Time,GPS,GSpd(kmh),Alt(m),FM\n' +
      '2026-01-01,00:00:00.000,10.0 20.0,0,0,ANGL\n2026-01-01,00:00:01.000,10.0001 20.0001,30,12,ANGL'
    const log = parseEdgeTXLog(csv, 'novspd.csv')
    expect(log.stats.maxClimb).toBeNull()
    expect(log.stats.maxSink).toBeNull()
  })
})
