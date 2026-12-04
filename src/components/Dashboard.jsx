import { useState, useCallback, useMemo, useEffect, useRef, Suspense } from 'react'
import { createPortal } from 'react-dom'
import FlightMap from './FlightMap'
import SyncedChart from './SyncedChart'
import FlightModeBar from './FlightModeBar'
import StatsPanel from './StatsPanel'
import DebriefPanel from './DebriefPanel'
import InsightsPanel from './InsightsPanel'
import HighlightChips from './HighlightChips'
import { computeHighlights } from '../utils/flightHighlights'
import { lazyWithReload } from '../utils/lazyWithReload'
import { reportDebriefErrors } from '../utils/sentry'
import { SEVERITY_RANK } from '../debrief/detectors.js'
import FullscreenButton from './FullscreenButton'
import ViewErrorBoundary, { ViewUnavailable } from './ViewErrorBoundary'
import { webglAvailable } from '../utils/webgl'
import { fmtMMSS } from '../utils/format'
import { track, usageBeacon } from '../utils/analytics'

// FlightSummaryModal is now rendered at the App level so it can be
// shown during async blackbox parsing (before the log object exists)
// and survive the parsing→log transition without remounting. This file
// no longer imports it.

// GlobeView pulls in Cesium (external via vite-plugin-cesium) and the
// Three.js GLB exporter. AltitudeAttitudeView pulls in the Three.js runtime.
// Both are heavy and only needed for the active view mode — lazy chunks let
// users on the alternate view skip the download entirely until they switch.
const GlobeView = lazyWithReload(() => import('./GlobeView'), 'globeview')
const AltitudeAttitudeView = lazyWithReload(() => import('./AltitudeAttitudeView'), 'altattview')
// The READOUT/72 telemetry bar lives OUTSIDE the globe view (below it),
// and OUTSIDE the view-mode branch so Classic-view and no-GPS logs get
// telemetry too. It exposes an imperative `update(row)` method;
// GlobeView's preRender callback drives it in 3D view (single-rAF UI, no
// backdrop-filter over the WebGL canvas), and a cursor effect below
// drives it everywhere else.
const TelemetryBar = lazyWithReload(() => import('./telemetry/TelemetryBar'), 'telemetrybar')

const SPEEDS = [0.1, 0.5, 1, 2, 5, 10, 30, 60]

function ds(label, data, color, extra = {}) {
  return {
    label,
    data,
    borderColor: color,
    backgroundColor: color + '18',
    borderWidth: 1.5,
    pointRadius: 0,
    pointHoverRadius: 3,
    tension: 0.15,
    fill: false,
    ...extra,
  }
}

export default function Dashboard({ log, theme = 'light', viewMode = 2, autoPlay = false, onAutoPlayConsumed, onViewModeChange }) {
  // Probed once per page (cached). Without WebGL neither the globe nor the
  // attitude view can start, so their panes show a message instead.
  const webgl = useMemo(() => webglAvailable(), [])
  const switchToClassic = onViewModeChange ? () => onViewModeChange(1) : undefined
  // viewMode is owned by App (the header hosts the Classic / 3D-Globe toggle).
  const [cursorIndex, setCursorIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [speedExpanded, setSpeedExpanded] = useState(false)
  // Fullscreen element (globe/map wrap) when active, else null. The playback
  // dock is a DOM *sibling* of the fullscreened wrap, so it is not rendered
  // while fullscreen — we portal a compact control bar INTO the fullscreen
  // element instead (document.fullscreenElement is the wrap itself).
  const [fsEl, setFsEl] = useState(null)
  useEffect(() => {
    const onFs = () => setFsEl(document.fullscreenElement || null)
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])
  const [bookmarks, setBookmarks] = useState([]) // sorted ascending row indices
  const speedRef = useRef(speed)
  const virtualTimeRef = useRef(0)
  // The telemetry bar's ref is owned at this level (above GlobeView)
  // because the bar renders below the visualization in BOTH view modes.
  // In 3D view, GlobeView's Cesium preRender drives it (we pass the ref
  // down); everywhere else the cursor effect below drives it.
  const telemetryBarRef = useRef(null)
  // Latest cursor row, readable by the bar's attach callback below —
  // the lazy chunk can finish loading AFTER the cursor effect last ran,
  // and without this the bar would sit at '– –' until the next cursor
  // move (acute for no-GPS logs where no Cesium loop drives it).
  const cursorRowRef = useRef(null)
  const dockRef = useRef(null)
  // Mirror bookmarks into a ref so the rAF playback loop can read the
  // latest list without restarting every time the array changes.
  const bookmarksRef = useRef(bookmarks)
  useEffect(() => { speedRef.current = speed }, [speed])
  useEffect(() => { bookmarksRef.current = bookmarks }, [bookmarks])

  const { rows, events } = log

  // ── Bookmarks: per-log, persisted to localStorage ───────────────────────────
  // Stable fingerprint = filename + row-count + first-row-tSec. Two
  // different logs with the same filename (recorded after a reset, or
  // re-opened after re-parsing) get distinct keys via the row metadata.
  const bookmarkKey = useMemo(() => {
    const fname = log.filename || 'untitled'
    const t0 = rows[0]?._tSec ?? 0
    return `bm:${fname}:${rows.length}:${Math.round(t0)}`
  }, [log.filename, rows])

  // Load bookmarks when the log (or its fingerprint) changes.
  useEffect(() => {
    try {
      const raw = localStorage.getItem(bookmarkKey)
      const parsed = raw ? JSON.parse(raw) : []
      setBookmarks(Array.isArray(parsed) ? parsed.filter(i => Number.isInteger(i) && i >= 0 && i < rows.length) : [])
    } catch { setBookmarks([]) }
  }, [bookmarkKey, rows.length])

  // Save bookmarks on change. Skip the very first run (initial empty array
  // from useState) — the load effect above writes the canonical value.
  const bmFirstRun = useRef(true)
  useEffect(() => {
    if (bmFirstRun.current) { bmFirstRun.current = false; return }
    try { localStorage.setItem(bookmarkKey, JSON.stringify(bookmarks)) } catch {}
  }, [bookmarkKey, bookmarks])

  // True when the current cursor position matches an existing bookmark
  // (within a small tolerance of ±2 rows, so users don't have to land on
  // the exact same frame to "remove" it).
  const cursorOnBookmark = useMemo(() => {
    return bookmarks.some(i => Math.abs(i - cursorIndex) <= 2)
  }, [bookmarks, cursorIndex])

  const saveBookmark = useCallback(() => {
    setBookmarks(prev => {
      // Toggle: if cursor is on (or near) an existing bookmark, remove it
      const near = prev.find(i => Math.abs(i - cursorIndex) <= 2)
      if (near != null) {
        track('bookmark_removed')
        return prev.filter(i => i !== near)
      }
      track('bookmark_saved', { count: prev.length + 1 })
      return [...prev, cursorIndex].sort((a, b) => a - b)
    })
  }, [cursorIndex])

  const jumpToBookmark = useCallback((direction) => {
    if (bookmarks.length === 0) return
    let target
    if (direction === 'next') {
      target = bookmarks.find(i => i > cursorIndex)
      if (target == null) target = bookmarks[0]                  // wrap → first
    } else {
      target = [...bookmarks].reverse().find(i => i < cursorIndex)
      if (target == null) target = bookmarks[bookmarks.length - 1] // wrap → last
    }
    setCursorIndex(target)
    virtualTimeRef.current = rows[target]._tSec
    setPlaying(false)
    track('bookmark_jumped', { direction })
  }, [bookmarks, cursorIndex, rows])

  // ── Flight Debrief wiring ──────────────────────────────────────────
  const [debriefOpen, setDebriefOpen] = useState(false)
  const jumpToTime = useCallback(tSec => {
    let idx = rows.findIndex(r => r._tSec >= tSec)
    if (idx < 0) idx = rows.length - 1
    setCursorIndex(idx)
    virtualTimeRef.current = rows[idx]._tSec
    setPlaying(false)
    track('debrief_jumped')
  }, [rows])
  // Warning+ findings with a time range become red markers on the
  // flight-mode bar (same affordance as the event chips).
  const debriefEvents = useMemo(() => {
    const list = log.debrief?.findings || []
    return list
      .filter(f => f.t && SEVERITY_RANK[f.severity] >= SEVERITY_RANK.warning)
      .map(f => {
        let idx = rows.findIndex(r => r._tSec >= f.t[0])
        if (idx < 0) idx = rows.length - 1
        return { type: 'debrief', index: idx }
      })
  }, [log.debrief, rows])

  // ── Flight highlights (map-view chips) ──────────────────────────────────────
  // Notable moments (argmax of each supported metric). Clicking a chip seeks to
  // ~10 s before the moment, plays the approach at 1×, and leaves a labelled
  // marker on the flight-mode bar at the moment itself.
  const highlights = useMemo(() => computeHighlights(log), [log])
  const [highlightMarks, setHighlightMarks] = useState([])
  const playHighlight = useCallback(h => {
    const startT = Math.max(0, h.tSec - 10)
    let idx = rows.findIndex(r => r._tSec >= startT)
    if (idx < 0) idx = rows.length - 1
    setCursorIndex(idx)
    virtualTimeRef.current = rows[idx]._tSec
    setSpeed(1)
    setPlaying(true)
    // mark the moment itself (dedupe by key so repeat clicks don't stack)
    setHighlightMarks(prev =>
      prev.some(m => m.key === h.key)
        ? prev
        : [...prev, { type: 'highlight', index: h.index, label: `${h.label} ${h.value} ${h.unit}`, key: h.key }],
    )
  }, [rows])

  // ── Per-log analytics summary (privacy-safe aggregates only) ────────────────
  // Fired once per loaded log. No GPS, no flight content — just shape metrics
  // that help us see what kinds of flights people are analysing.
  useEffect(() => {
    track('log_summary', {
      duration_sec: Math.round(log.stats?.duration ?? 0),
      row_count: rows.length,
      has_gps: !!log.hasGPS,
      has_battery: !!log.hasBattery,
      has_current: !!log.hasCurrent,
      mode_count: log.flightModes?.length ?? 0,
      event_count: events?.length ?? 0,
    })
    track('debrief_shown', { any_warning: !!log.debrief && !log.debrief.clean, outcome: log.debrief?.outcome })
    usageBeacon('log_summary', log.hasGPS ? 'gps' : 'nogps')
    if (log.debrief) {
      // outcome: clean | warning | critical ('critical' = crash-grade).
      usageBeacon('debrief_shown', log.debrief.outcome || (log.debrief.clean ? 'clean' : 'warning'))
      // Anonymous fleet dims — no GPS, no filename, no log content.
      const fam = { INAV: 'inav', BETAFLIGHT: 'betaflight', EMUFLIGHT: 'emuflight', CLEANFLIGHT: 'inav' }[
        String(log.debrief.context?.firmwareFamily || '').toUpperCase()
      ]
      if (fam) usageBeacon('fw_family', fam) // blackbox only; CSV has no FC firmware
      if (log.debrief.craft) usageBeacon('craft', log.debrief.craft) // quad | wing | unknown
      // Battery cell count + which debrief detectors fired (the "top issues" signal).
      const cells = log.debrief.context?.cells
      if (cells) usageBeacon('cells', cells >= 8 ? '8S+' : cells + 'S')
      const fired = new Set((log.debrief.findings || [])
        .filter((f) => (SEVERITY_RANK[f.severity] || 0) >= SEVERITY_RANK.notice && f.cls !== 'meta')
        .map((f) => String(f.id).slice(0, 4)))
      fired.forEach((id) => usageBeacon('detector', id))
    }
    // Flight-envelope buckets — anonymous: duration, max AGL, speed magnitude (no coordinates).
    const s = log.stats || {}
    const bkt = (v, cuts, labels) => { for (let i = 0; i < cuts.length; i++) if (v < cuts[i]) return labels[i]; return labels[labels.length - 1] }
    if (s.duration > 0) usageBeacon('log_duration', bkt(s.duration, [60, 180, 360, 900], ['<1m', '1-3m', '3-6m', '6-15m', '15m+']))
    if (s.maxAlt > 0) usageBeacon('peak_alt', bkt(s.maxAlt, [10, 50, 120, 400], ['<10m', '10-50m', '50-120m', '120-400m', '400m+']))
    if (s.maxSpeed > 0) usageBeacon('peak_speed', bkt(s.maxSpeed, [20, 60, 100, 150], ['<20', '20-60', '60-100', '100-150', '150+']))
    if (log.debrief?.errors?.length) reportDebriefErrors(log.debrief.errors)
  }, [log.filename]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Animation loop ──────────────────────────────────────────────────────────
  // Driven by requestAnimationFrame so virtualTimeRef updates land at the
  // monitor's actual refresh rate (60 / 120 / 144 Hz). The previous
  // setInterval(33ms) ran at a fixed ~30 Hz which caused visible
  // stuttering at higher playback speeds: each tick advanced the virtual
  // time by `33 ms × speed`, so at 10× a single visual update covered
  // 330 ms of motion — the screen could render that as one big jump
  // instead of a smooth slide. With RAF, the gap between paints is one
  // vsync frame, so even at 30× speed the motion is smooth: GlobeView's
  // preRender uses interpRows(rows, vt) to compute a continuous in-between
  // position regardless of how dense the source rows are.
  useEffect(() => {
    if (!playing) return

    // Seed virtual time from the cursor's current position
    virtualTimeRef.current = rows[cursorIndex]?._tSec ?? 0
    let lastReal = performance.now()
    let raf = 0

    const tick = () => {
      const now = performance.now()
      // Cap per-frame vt delta. The browser's rAF cadence isn't strict
      // 16.67 ms — under load (screen recording, GC, tab switching) it
      // can stall for 50–100 ms then deliver bursts. With raw dt
      // advancement, those stalls translate to one frame jumping
      // 6–10× the typical aircraft motion, visible as flicker
      // amplified at zoomed-in chase camera (a 1.8 m world step at
      // 50 m chase distance = ~40 px of scroll-jerk in one frame
      // while neighboring frames are 3 px). Capping at 33 ms keeps
      // the per-frame motion bounded; under sustained slow-rAF the
      // playback runs slightly slow rather than juddering, which is
      // far less noticeable.
      const rawDt = (now - lastReal) / 1000
      const dtSec = Math.min(rawDt, 0.033)
      virtualTimeRef.current += dtSec * speedRef.current
      lastReal = now
      const vt = virtualTimeRef.current

      setCursorIndex(prev => {
        if (prev >= rows.length - 1) {
          setPlaying(false)
          return prev
        }
        let next = prev
        while (next < rows.length - 1 && rows[next + 1]._tSec <= vt) next++
        // Pause on bookmark crossing. We only fire when the cursor has
        // ADVANCED into a bookmark — i.e. there's a bookmark strictly
        // greater than `prev` and at-or-before `next`. Pressing play
        // while parked on a bookmark therefore doesn't immediately
        // re-pause; we keep going until we cross the NEXT one.
        if (next > prev) {
          const bms = bookmarksRef.current
          // bms is sorted ascending — first match is the closest one
          // we just rolled past.
          const hit = bms.find(b => b > prev && b <= next)
          if (hit != null) {
            setPlaying(false)
            virtualTimeRef.current = rows[hit]._tSec
            track('bookmark_auto_pause')
            return hit
          }
        }
        // React bails on a state set if the value is identical, so frames
        // where the source row didn't change are essentially free.
        return next
      })

      raf = requestAnimationFrame(tick)
    }

    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing, rows])

  // ── Keep the dashboard's bottom reserve in sync with the dock ────────────────
  // The fixed dock's height varies (event-marker row, wrapped cursor-info,
  // mobile speed popover). Publish its measured height as --dock-h so
  // App.css padding-bottom matches it exactly — a hardcoded reserve used to
  // be shorter than the dock and clipped the bottom of the globe/gauge
  // column behind it.
  useEffect(() => {
    const el = dockRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const apply = () => {
      const h = Math.ceil(el.getBoundingClientRect().height)
      // Clamp so a degenerate measurement (e.g. a 0-width viewport that
      // wraps the dock into a tall column) can't blow out the reserve.
      if (h > 0) document.documentElement.style.setProperty('--dock-h', `${Math.min(h + 8, 360)}px`)
    }
    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(el)
    // window-resize fallback for environments that miss RO deliveries.
    window.addEventListener('resize', apply)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', apply)
      document.documentElement.style.removeProperty('--dock-h')
    }
  }, [])

  // ── Telemetry bar fallback driver ────────────────────────────────────────────
  // In 3D view Cesium's preRender calls telemetryBarRef.update(r) with a
  // smoothly interpolated row. In Classic view (and for no-GPS logs)
  // there is no Cesium loop, so drive the bar from cursor changes here.
  // Running unconditionally is safe: update() is idempotent, cheap, and
  // this also covers scrubs while the 3D scene is idle.
  useEffect(() => {
    const row = rows[cursorIndex]
    if (row) telemetryBarRef.current?.update(row)
  }, [cursorIndex, rows, viewMode])

  // Attach callback for the lazy bar: push the current row the moment
  // the imperative handle exists, instead of waiting for a cursor move.
  const attachTelemetryBar = useCallback(node => {
    telemetryBarRef.current = node
    if (node && cursorRowRef.current) node.update(cursorRowRef.current)
  }, [])

  // ── Deep-link autoplay (&autoplay=1) ────────────────────────────────────────
  // Consumed once on mount so a subsequent manually-loaded log doesn't
  // inherit the deep link's intent.
  useEffect(() => {
    if (!autoPlay) return
    setPlaying(true)
    track('playback_started', { speed, source: 'deep-link' })
    onAutoPlayConsumed?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── North-star event: playback completed ────────────────────────────────────
  // Fires when playback STOPS at the last row (playing true → false at the
  // end of the flight). Deliberately outside the rAF/state updaters —
  // React updaters must stay pure (StrictMode double-invokes them), so we
  // watch the transition instead.
  const wasPlayingRef = useRef(false)
  useEffect(() => {
    if (wasPlayingRef.current && !playing && cursorIndex >= rows.length - 1 && rows.length > 1) {
      track('playback_completed', {
        duration_sec: Math.round(rows[rows.length - 1]._tSec ?? 0),
        speed,
      })
    }
    wasPlayingRef.current = playing
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing])

  // ── Space bar to play/pause ─────────────────────────────────────────────────
  useEffect(() => {
    const onKey = e => {
      if (document.querySelector('#nn-share-dialog[open]')) return
      if (e.code === 'Space' && e.target === document.body) {
        e.preventDefault()
        setPlaying(p => !p)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Move cursor + keep virtualTime in sync for smooth interpolation
  const handleCursor = useCallback(
    idx => {
      if (idx >= 0 && idx < rows.length) {
        setCursorIndex(idx)
        virtualTimeRef.current = rows[idx]._tSec
      }
    },
    [rows]
  )

  // ── Chart data ──────────────────────────────────────────────────────────────
  const labels = useMemo(
    () =>
      rows.map(r => {
        const s = Math.round(r._tSec)
        return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`
      }),
    [rows]
  )

  const attitudeDatasets = useMemo(
    () => [
      ds('Pitch°', rows.map(r => r._pitchDeg?.toFixed(1) ?? null), '#f7768e'),
      ds('Roll°', rows.map(r => r._rollDeg?.toFixed(1) ?? null), '#7aa2f7'),
      ds('Yaw°', rows.map(r => r._yawDeg?.toFixed(1) ?? null), '#bb9af7', { borderDash: [4, 3] }),
    ],
    [rows]
  )

  const altDatasets = useMemo(
    () => [
      ds('Alt (m)', rows.map(r => r['Alt(m)']), '#9ece6a'),
      ds('VSpd (m/s)', rows.map(r => r['VSpd(m/s)']), '#7dcfff', { yAxisID: 'y1' }),
    ],
    [rows]
  )

  const speedDatasets = useMemo(
    () => [
      ds('Speed (km/h)', rows.map(r => r['GSpd(kmh)']), '#ff9e64'),
      ds('Heading (°)', rows.map(r => r['Hdg(°)']), '#e0af68', { borderDash: [4, 3], yAxisID: 'y1' }),
    ],
    [rows]
  )

  const batteryDatasets = useMemo(() => {
    const result = []
    if (log.hasBattery)
      result.push(ds('Voltage (V)', rows.map(r => r['RxBt(V)'] || null), '#e0af68'))
    if (log.hasCurrent)
      result.push(ds('Current (A)', rows.map(r => r['Curr(A)'] || null), '#f7768e', { yAxisID: 'y1' }))
    return result
  }, [rows, log.hasBattery, log.hasCurrent])

  const signalDatasets = useMemo(
    () => [
      ds('RSSI-1 (dB)', rows.map(r => r['1RSS(dB)']), '#9ece6a'),
      ds('RSSI-2 (dB)', rows.map(r => (r['2RSS(dB)'] ? r['2RSS(dB)'] : null)), '#7dcfff'),
      ds('Link Qual%', rows.map(r => r['RQly(%)']), '#bb9af7', { yAxisID: 'y1' }),
    ],
    [rows]
  )

  // ── Cursor info string ──────────────────────────────────────────────────────
  const cursorRow = rows[cursorIndex]
  cursorRowRef.current = cursorRow ?? null
  const fmtClock = fmtMMSS
  const totalSec = rows.length ? rows[rows.length - 1]._tSec : 0
  // Dock cursor string is just position-in-flight now; the telemetry bar
  // owns the live values (mode / altitude / speed), so we don't duplicate them.
  const tStr = cursorRow ? `T+${fmtClock(cursorRow._tSec)} / ${fmtClock(totalSec)}` : ''

  return (
    <div className="dashboard">
      <div className="dashboard-main">
        <div className="dashboard-left">
          <HighlightChips highlights={highlights} onPlay={playHighlight} />
          {viewMode === 2 ? (
            /* ── 3D Globe view ── */
            log.hasGPS ? (
              <>
                <div className="globe-wrap">
                  {webgl ? (
                    <ViewErrorBoundary
                      name="globe"
                      fallback={err => <ViewUnavailable view="globe" error={err} onSwitchToClassic={switchToClassic} />}
                    >
                      <FullscreenButton targetClass="globe-wrap" />
                      <Suspense fallback={<div className="lazy-fallback">Loading 3D globe…</div>}>
                        <GlobeView
                          key={log.filename}
                          rows={rows}
                          cursorIndex={cursorIndex}
                          virtualTimeRef={virtualTimeRef}
                          telemetryBarRef={telemetryBarRef}
                        />
                      </Suspense>
                    </ViewErrorBoundary>
                  ) : (
                    <ViewUnavailable view="globe" onSwitchToClassic={switchToClassic} />
                  )}
                </div>
              </>
            ) : (
              <div className="no-gps-msg">No GPS data</div>
            )
          ) : (
            /* ── Classic: 2D map + attitude ── */
            <>
              <div className="map-wrap">
                <FullscreenButton targetClass="map-wrap" />
                {log.hasGPS ? (
                  <FlightMap rows={rows} cursorIndex={cursorIndex} />
                ) : (
                  <div className="no-gps-msg">No GPS data</div>
                )}
              </div>
              {webgl ? (
                <ViewErrorBoundary
                  name="attitude"
                  fallback={err => <ViewUnavailable view="attitude" error={err} className="attitude-view" />}
                >
                  <Suspense fallback={<div className="lazy-fallback attitude-view">Loading attitude view…</div>}>
                    <AltitudeAttitudeView rows={rows} cursorIndex={cursorIndex} virtualTimeRef={virtualTimeRef} />
                  </Suspense>
                </ViewErrorBoundary>
              ) : (
                <ViewUnavailable view="attitude" className="attitude-view" />
              )}
            </>
          )}

          {/* READOUT/72 telemetry bar — below the visualization in BOTH
              view modes, and present for no-GPS logs too (battery is
              never hidden). Replaces the gauge cluster + RC controller. */}
          <Suspense fallback={<div className="tm-bar-placeholder" aria-hidden="true" />}>
            <TelemetryBar ref={attachTelemetryBar} log={log} />
          </Suspense>
        </div>

        <div className="dashboard-right">
          {/* Phase 1: the old mega-scroll (stats → debrief → 5 stacked charts)
              is split into a tabbed panel. SUMMARY leads with the AI read
              (hero), then the flight stats (passed into DebriefPanel's
              statsSlot so they sit between the AI card and the findings),
              then the debrief findings. CHARTS holds the stacked synced
              time-series charts. Both tabs read the same prop-driven
              `cursorIndex` / `handleCursor`, so the playhead stays in sync
              across a tab switch. */}
          <InsightsPanel
            summary={
              <DebriefPanel
                log={log}
                onJumpToTime={jumpToTime}
                forceOpen={debriefOpen}
                onClose={() => setDebriefOpen(false)}
                statsSlot={<StatsPanel log={log} />}
              />
            }
            charts={
              <>
                <SyncedChart title="Attitude" datasets={attitudeDatasets} labels={labels} yLabel="degrees" cursorIndex={cursorIndex} onCursorChange={handleCursor} theme={theme} />
                <SyncedChart title="Altitude & Vertical Speed" datasets={altDatasets} labels={labels} yLabel="m" y1Label="m/s" cursorIndex={cursorIndex} onCursorChange={handleCursor} theme={theme} />
                <SyncedChart title="Speed & Heading" datasets={speedDatasets} labels={labels} yLabel="km/h" y1Label="degrees" cursorIndex={cursorIndex} onCursorChange={handleCursor} theme={theme} />
                {batteryDatasets.length > 0 && (
                  <SyncedChart title="Battery" datasets={batteryDatasets} labels={labels} yLabel="V" y1Label="A" cursorIndex={cursorIndex} onCursorChange={handleCursor} theme={theme} />
                )}
                <SyncedChart title="Signal" datasets={signalDatasets} labels={labels} yLabel="dBm" y1Label="%" cursorIndex={cursorIndex} onCursorChange={handleCursor} theme={theme} />
              </>
            }
          />
        </div>
      </div>

      <div className="dashboard-bottom" ref={dockRef}>
        {/* Playback controls */}
        <div className="playback-row">
          <button
            className="bookmark-btn nav-btn-prev"
            onClick={() => jumpToBookmark('prev')}
            disabled={bookmarks.length === 0}
            title="Jump to previous bookmark"
            aria-label="Jump to previous bookmark"
          >
            ⏮
          </button>

          <button
            className={`play-btn${playing ? ' active' : ''}`}
            onClick={() => {
              setPlaying(p => {
                const next = !p
                if (next) track('playback_started', { speed })
                return next
              })
            }}
            title="Play / Pause (Space)"
          >
            {playing ? '⏸' : '▶'}
          </button>

          <button
            className="bookmark-btn nav-btn-next"
            onClick={() => jumpToBookmark('next')}
            disabled={bookmarks.length === 0}
            title="Jump to next bookmark"
            aria-label="Jump to next bookmark"
          >
            ⏭
          </button>

          <button
            className={`bookmark-btn save-bookmark${cursorOnBookmark ? ' active' : ''}`}
            onClick={saveBookmark}
            title={cursorOnBookmark ? 'Remove bookmark here' : 'Save bookmark at current position'}
            aria-label={cursorOnBookmark ? 'Remove bookmark here' : 'Save bookmark at current position'}
            aria-pressed={cursorOnBookmark}
          >
            {cursorOnBookmark ? '★' : '☆'}
          </button>

          {/* Speed picker — full row of pills on desktop, single chip
              that opens a popover scroller on mobile (CSS handles the swap). */}
          <div className={`speed-picker${speedExpanded ? ' expanded' : ''}`}>
            <button
              type="button"
              className="speed-current"
              onClick={() => setSpeedExpanded(e => !e)}
              aria-expanded={speedExpanded}
              aria-label={`Playback speed ${speed}×, tap to change`}
            >
              {speed}×
            </button>
            <div className="speed-pills">
              {SPEEDS.map(s => (
                <button
                  key={s}
                  type="button"
                  className={`speed-btn${speed === s ? ' active' : ''}`}
                  onClick={() => {
                    if (s !== speed) {
                      setSpeed(s)
                      track('playback_speed_changed', { speed: s })
                    }
                    setSpeedExpanded(false)
                  }}
                >
                  {s}×
                </button>
              ))}
            </div>
          </div>

          <div className="cursor-info" style={{ marginLeft: 'auto' }}>{tStr}</div>
        </div>

        {/* Flight mode bar with event markers */}
        <FlightModeBar
          rows={rows}
          cursorIndex={cursorIndex}
          onCursorChange={idx => { handleCursor(idx); setPlaying(false) }}
          events={[...events, ...debriefEvents, ...highlightMarks]}
          onSegmentClick={mode => track('flight_mode_clicked', { mode })}
          onEventClick={type => track('event_marker_clicked', { type })}
        />

        {/* Timeline scrubber + bookmark markers. Markers sit in an
            overlay div positioned over the scrubber — they don't
            intercept clicks (pointer-events: none in CSS) so the
            scrubber's drag still works through them. */}
        <div className="scrubber-wrap">
          <input
            type="range"
            className="timeline-scrubber"
            min={0}
            max={rows.length - 1}
            value={cursorIndex}
            onChange={e => {
              const idx = Number(e.target.value)
              setCursorIndex(idx)
              virtualTimeRef.current = rows[idx]._tSec
              setPlaying(false)
            }}
          />
          {bookmarks.length > 0 && (
            <div className="bookmark-marks" aria-hidden="true">
              {bookmarks.map(idx => (
                <span
                  key={idx}
                  className="bookmark-mark"
                  style={{ left: `${(idx / (rows.length - 1)) * 100}%` }}
                />
              ))}
            </div>
          )}
        </div>

        {/* Fullscreen playback bar — portaled into the fullscreened wrap
            (the dock above is a sibling of it and thus invisible while
            fullscreen). Solid dark surface deliberately outside the theme
            token system (terrain is its backdrop), and NO backdrop-filter
            (the no-blur-over-WebGL rule). */}
        {fsEl && createPortal(
          <div className="fs-dock" role="group" aria-label="Playback controls">
            <button
              className={`fs-play${playing ? ' active' : ''}`}
              onClick={() => {
                setPlaying(p => {
                  const next = !p
                  if (next) track('playback_started', { speed })
                  return next
                })
              }}
              title="Play / Pause (Space)"
            >
              {playing ? '⏸' : '▶'}
            </button>
            <div className="fs-speeds">
              {SPEEDS.map(s => (
                <button
                  key={s}
                  className={`fs-speed${speed === s ? ' active' : ''}`}
                  onClick={() => { if (s !== speed) { setSpeed(s); track('playback_speed_changed', { speed: s }) } }}
                >
                  {s}×
                </button>
              ))}
            </div>
            <input
              type="range"
              className="fs-scrub"
              min={0}
              max={rows.length - 1}
              value={cursorIndex}
              aria-label="Timeline"
              onChange={e => {
                const idx = Number(e.target.value)
                setCursorIndex(idx)
                virtualTimeRef.current = rows[idx]._tSec
                setPlaying(false)
              }}
            />
            <span className="fs-time">{tStr}</span>
          </div>,
          fsEl,
        )}
      </div>
    </div>
  )
}
