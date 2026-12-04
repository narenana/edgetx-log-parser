/**
 * Seconds → "m:ss". Rounds the TOTAL to whole seconds before splitting, so
 * 119.6 s reads "2:00". The formatters this replaces rounded only the
 * seconds part, which shows "1:60" — a 150,000-row log's summary read
 * "Duration 249:60". Null / non-finite → "—".
 */
export function fmtMMSS(sec) {
  if (sec == null || !Number.isFinite(+sec)) return '—'
  const t = Math.max(0, Math.round(+sec))
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`
}
