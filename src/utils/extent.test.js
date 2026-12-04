import { describe, it, expect } from 'vitest'
import { extent } from './extent'

describe('extent', () => {
  it('returns [min, max]', () => {
    expect(extent([3, -2, 7, 0])).toEqual([-2, 7])
  })

  it('skips null, NaN, Infinity and non-numbers', () => {
    expect(extent([null, 4, NaN, undefined, -1, Infinity, '9', -Infinity])).toEqual([-1, 4])
  })

  it('returns the fallback pair when nothing is finite', () => {
    expect(extent([])).toEqual([0, 0])
    expect(extent([null, NaN], -1)).toEqual([-1, -1])
  })

  it('handles arrays far past the spread-argument limit', () => {
    // Math.max(...arr) throws "Maximum call stack size exceeded" well
    // before this size (Sentry RC-LOG-VIEWER-Z); extent must not.
    const big = Array.from({ length: 500_000 }, (_, i) => Math.sin(i) * 100)
    big[123_456] = 1000
    big[400_000] = -1000
    expect(extent(big)).toEqual([-1000, 1000])
  })
})
