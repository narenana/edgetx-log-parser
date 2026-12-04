/**
 * Min and max of a list of numbers in one pass.
 *
 * Math.min(...values) / Math.max(...values) pass every element as a function
 * argument. Past roughly 65k elements (Safari) to 120k (Chrome/Edge) that
 * throws "RangeError: Maximum call stack size exceeded" — a long flight log
 * crashed the 3D globe that way (Sentry RC-LOG-VIEWER-Z). Loop instead.
 *
 * Non-finite entries (null, undefined, NaN, ±Infinity, non-numbers) are
 * skipped. Returns [min, max], or [fallback, fallback] when no entry is a
 * finite number.
 */
export function extent(values, fallback = 0) {
  let min = Infinity
  let max = -Infinity
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue
    if (v < min) min = v
    if (v > max) max = v
  }
  return min === Infinity ? [fallback, fallback] : [min, max]
}
