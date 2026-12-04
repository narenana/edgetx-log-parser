import { describe, it, expect } from 'vitest'
import { fmtMMSS } from './format'

describe('fmtMMSS', () => {
  it('formats m:ss', () => {
    expect(fmtMMSS(0)).toBe('0:00')
    expect(fmtMMSS(65)).toBe('1:05')
    expect(fmtMMSS(153.6)).toBe('2:34')
  })

  it('carries a rounded-up 60 into the minutes', () => {
    // The old formatters printed these as "1:60" and "249:60".
    expect(fmtMMSS(119.6)).toBe('2:00')
    expect(fmtMMSS(14999.9)).toBe('250:00')
  })

  it('shows a dash for missing values', () => {
    expect(fmtMMSS(null)).toBe('—')
    expect(fmtMMSS(NaN)).toBe('—')
  })
})
