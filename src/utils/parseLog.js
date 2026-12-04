import Papa from 'papaparse'
import { runDebrief } from '../debrief/index.js'
import { extent } from './extent.js'

const R2D = 180 / Math.PI

function normHdg(h) {
  if (h == null || h === '') return null
  return ((h % 360) + 360) % 360
}

export function parseGPS(str) {
  if (!str || typeof str !== 'string') return [null, null]
  const parts = str.trim().split(/\s+/)
  if (parts.length < 2) return [null, null]
  const lat = parseFloat(parts[0])
  const lon = parseFloat(parts[1])
  if (isNaN(lat) || isNaN(lon)) return [null, null]
  // EdgeTX logs "0.0 0.0" before the GPS has a fix (logging starts on
  // power-up, fix arrives later). 0,0 is a no-fix sentinel, not Null
  // Island — blackbox-mapper.js applies the same guard. Without this,
  // home-distance/bearing and the flight-distance stats absorb an
  // ~8,600 km hop from (0,0) to the first real fix.
  if (lat === 0 && lon === 0) return [null, null]
  return [lat, lon]
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371
  const dLat = (lat2 - lat1) * (Math.PI / 180)
  const dLon = (lon2 - lon1) * (Math.PI / 180)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

export function parseEdgeTXLog(text, filename) {
  const parsed = Papa.parse(text.trim(), {
    header: true,
    skipEmptyLines: true,
    dynamicTyping: true,
  })

  if (!parsed.data.length) {
    throw new Error('No data rows found in file')
  }

  const raw = parsed.data
  const t0 = new Date(`${raw[0]['Date']}T${raw[0]['Time']}`).getTime()

  let totalDistKm = 0
  let prevLat = null
  let prevLon = null

  const rows = raw.map((r, i) => {
    const ts = new Date(`${r['Date']}T${r['Time']}`).getTime()
    const [lat, lon] = parseGPS(r['GPS'])

    if (lat !== null && prevLat !== null) {
      totalDistKm += haversineKm(prevLat, prevLon, lat, lon)
    }
    if (lat !== null) {
      prevLat = lat
      prevLon = lon
    }

    // ── Pilot inputs from EdgeTX channel columns ───────────────────────
    // EdgeTX logs four common stick channels at the post-mixer outputs:
    //   Ail (aileron / roll), Ele (elevator / pitch),
    //   Thr (throttle),       Rud (rudder / yaw)
    // Range is -1024..+1024 (centered, with throttle stick-low = -1024).
    // Normalize to -100..+100 for sticks and 0..100 for throttle so the
    // viewer's pilot-input UI is firmware-agnostic (matches the same
    // _stick* fields the blackbox parser produces from rcCommand[0..3]).
    //
    // Some EdgeTX setups use longer column names (Aileron / Elevator /
    // etc) — fall back gracefully so logs from non-default templates
    // still drive the controls.
    const ail = r['Ail'] ?? r['Aileron']  ?? null
    const ele = r['Ele'] ?? r['Elevator'] ?? null
    const thr = r['Thr'] ?? r['Throttle'] ?? null
    const rud = r['Rud'] ?? r['Rudder']   ?? null
    const stickPct = v => (v == null ? null : (v / 1024) * 100)
    // Throttle: stick-low (-1024) → 0%, stick-high (+1024) → 100%.
    const thrPct = thr == null ? null : ((thr + 1024) / 2048) * 100

    return {
      ...r,
      _i: i,
      _tSec: (ts - t0) / 1000,
      _lat: lat,
      _lon: lon,
      // iNAV / Betaflight FCs both telemeter pitch as POSITIVE = nose-down
      // (matches MSP_ATTITUDE). Invert here so `_pitchDeg` follows the
      // aviation convention (+ve = nose-up = climb) the rest of the app
      // — AI gauge, pitch chart, etc. — naturally expects. Raw `Ptch(rad)`
      // on the row is left untouched.
      _pitchDeg: r['Ptch(rad)'] != null ? -r['Ptch(rad)'] * R2D : null,
      _rollDeg: r['Roll(rad)'] != null ? r['Roll(rad)'] * R2D : null,
      _yawDeg: r['Yaw(rad)'] != null ? r['Yaw(rad)'] * R2D : null,
      'Hdg(°)': normHdg(r['Hdg(°)']),
      _stickRoll:  stickPct(ail),
      _stickPitch: stickPct(ele),
      _stickYaw:   stickPct(rud),
      _throttle:   thrPct,
    }
  })

  const hasGPS = rows.some(r => r._lat !== null)
  const hasBattery = rows.some(r => r['RxBt(V)'] > 0)
  const hasCurrent = rows.some(r => r['Curr(A)'] > 0)
  const flightModes = [...new Set(rows.map(r => r['FM']).filter(Boolean))]

  const altVals = rows.map(r => r['Alt(m)']).filter(v => v != null && !isNaN(v))
  const spdVals = rows.map(r => r['GSpd(kmh)']).filter(v => v != null && !isNaN(v))
  const vspVals = rows.map(r => r['VSpd(m/s)']).filter(v => v != null && !isNaN(v))
  const voltVals = rows.filter(r => r['RxBt(V)'] > 0).map(r => r['RxBt(V)'])
  const capVals = rows.map(r => r['Capa(mAh)'] || 0)

  // ── Extra metrics for the pre-flight summary modal ────────────────────────
  // One pass over rows: peak distance from launch (the "how far did you
  // get" number a pilot actually cares about), peak current, worst RSSI,
  // and dominant flight mode by row count. Kept separate from the existing
  // stats block so the diff stays reviewable; fold into the main loop later
  // when we move parsing to a Web Worker.
  let maxDistFromHomeKm = 0
  let maxCurrent = 0
  let minRSSI = null
  let homeLat = null
  let homeLon = null
  const modeCounts = {}
  let totalModed = 0

  for (const r of rows) {
    if (r._lat != null) {
      if (homeLat == null) {
        homeLat = r._lat
        homeLon = r._lon
      } else {
        const d = haversineKm(homeLat, homeLon, r._lat, r._lon)
        if (d > maxDistFromHomeKm) maxDistFromHomeKm = d
      }
    }
    const cu = r['Curr(A)']
    if (typeof cu === 'number' && !isNaN(cu) && cu > maxCurrent) maxCurrent = cu
    const rs = r['1RSS(dB)']
    if (typeof rs === 'number' && !isNaN(rs)) {
      if (minRSSI == null || rs < minRSSI) minRSSI = rs
    }
    if (r['FM']) {
      modeCounts[r['FM']] = (modeCounts[r['FM']] || 0) + 1
      totalModed++
    }
  }

  let dominantMode = null
  let dominantPct = 0
  if (totalModed > 0) {
    for (const [mode, count] of Object.entries(modeCounts)) {
      const pct = count / totalModed
      if (pct > dominantPct) {
        dominantMode = mode
        dominantPct = pct
      }
    }
  }

  const stats = {
    duration: rows.length > 1 ? rows[rows.length - 1]._tSec : 0,
    // extent(), not Math.max(...arr): spreading a long log's values as
    // function arguments overflows the call stack (Sentry RC-LOG-VIEWER-Z).
    maxAlt: extent(altVals)[1],
    minAlt: extent(altVals)[0],
    maxSpeed: extent(spdVals)[1],
    // null when the log has no VSpd column; the UI then hides the tiles
    // rather than showing a made-up 0.0 m/s.
    maxClimb: vspVals.length ? extent(vspVals)[1] : null,
    maxSink: vspVals.length ? extent(vspVals)[0] : null,
    distanceKm: totalDistKm,
    maxDistFromHomeKm,
    minVoltage: voltVals.length ? extent(voltVals)[0] : null,
    maxCapacity: capVals.length ? extent(capVals)[1] : null,
    maxCurrent,
    minRSSI,
    dominantMode,
    dominantPct,
  }

  const events = detectEvents(rows)

  const log = { filename, rows, flightModes, hasGPS, hasBattery, hasCurrent, stats, events }

  // ── Flight Debrief (CSV call site — design §2) ──────────────────────
  // Radio logs have no decoded slow/main arrays; detectors that need
  // them skip via requires() and the coverage footer says so.
  try {
    const dts = []
    for (let i = 1; i < Math.min(rows.length, 50); i++) dts.push(rows[i]._tSec - rows[i - 1]._tSec)
    const cadenceS = dts.length ? dts.sort((a, b) => a - b)[Math.floor(dts.length / 2)] : 1
    log.debrief = runDebrief({
      source: 'edgetx-csv',
      rows,
      stats,
      events,
      slow: null,
      main: null,
      meta: { endMarker: null, droppedMain: 0, droppedGps: 0, padBytes: null, firmwareFamily: null, firmwareVersion: null, target: null, cadenceS },
    })
  } catch {
    log.debrief = null
  }

  return log
}

function detectEvents(rows) {
  if (rows.length < 2) return []

  const events = []
  const baseAlt = rows[0]['Alt(m)'] ?? 0
  const AIRBORNE_ALT = baseAlt + 8  // 8 m above launch point
  const AIRBORNE_SPD = 15           // km/h

  const airborne = r =>
    (r['Alt(m)'] ?? 0) > AIRBORNE_ALT || (r['GSpd(kmh)'] ?? 0) > AIRBORNE_SPD

  let wasFlying = false
  let tookOff = false
  let lastLandIdx = -1

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const prev = rows[i - 1]
    const nowFlying = airborne(r)

    if (!wasFlying && nowFlying && !tookOff) {
      events.push({ type: 'takeoff', index: i })
      tookOff = true
    }

    if (wasFlying && !nowFlying) {
      lastLandIdx = i
    }

    if (prev) {
      if (r['FM'] === 'RTH' && prev['FM'] !== 'RTH')
        events.push({ type: 'rth_on', index: i })
      if (prev['FM'] === 'RTH' && r['FM'] !== 'RTH')
        events.push({ type: 'rth_off', index: i })
    }

    wasFlying = nowFlying
  }

  if (lastLandIdx > 0) events.push({ type: 'land', index: lastLandIdx })

  return events.sort((a, b) => a.index - b.index)
}
