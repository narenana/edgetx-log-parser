/**
 * Adapter: WASM-side `FlightLog` (typed-array buffers) → viewer's row
 * format (the same shape `parseEdgeTXLog` produces from CSV).
 *
 * Reads the parser output's flat `Float64Array` buffers using row-major
 * indexing (`frames[i * cols + j]`) so we never allocate per-cell
 * JsValues. Stays format-aware about iNAV unit conventions (deci-degrees
 * for attitude, centivolts for vbat, etc.) so downstream charts render
 * in human-readable SI units regardless of the source firmware.
 *
 * Exported as a separate module so both the main thread and any future
 * Web Worker can share the exact same mapping logic.
 */

import { runDebrief, parseFirmware } from '../debrief/index.js'

export function mapToViewerLog(parsed, filename, diag = () => {}, opts = {}) {
  const tExtract = performance.now()
  const mainFieldNames = parsed.mainFieldNames
  const mainCols = parsed.mainCols
  const mainTimes = parsed.mainTimes
  const mainFrames = parsed.mainFrames
  diag(
    `extracted main arrays in ${(performance.now() - tExtract).toFixed(0)}ms ` +
      `(numMain=${mainTimes.length}, mainFrames.len=${mainFrames.length}, mainCols=${mainCols})`,
  )

  // ── Corrupt-tail truncation ─────────────────────────────────────────
  // SD-card logs that end in a crash / power loss never get their "End
  // of log" marker, and iNAV's AFATFS preallocates the file — so the
  // bytes after the last real frame are zero padding or STALE SECTORS
  // from older deleted logs. The decoder resyncs into that region and
  // emits a few garbage frames with random timestamps and wild values.
  // Trusting them made duration negative (last − first), blew chart
  // scales, and fed junk GPS fixes to the final rows of the flight —
  // the crash moment itself. Keep only the leading run of frames whose
  // timeline is sane (see sanitizeDecodedTimes).
  const numMain = sanitizeDecodedTimes(mainTimes)
  if (numMain < mainTimes.length) {
    diag(
      `corrupt tail: dropped ${mainTimes.length - numMain} of ` +
        `${mainTimes.length} main frames (unterminated log — power loss?)`,
    )
  }

  if (numMain === 0) {
    throw new Error('Blackbox file contains no main frames — log appears empty.')
  }

  const hasGps = parsed.hasGps
  const gpsCols = hasGps ? parsed.gpsCols : 0
  const gpsFieldNames = hasGps ? parsed.gpsFieldNames : []
  const gpsTimes = hasGps ? parsed.gpsTimes : null
  const gpsFrames = hasGps ? parsed.gpsFrames : null
  // GPS frames decoded from the same stale tail get truncated by the
  // same rule — without this the gpsPtr walk below (`gpsTimes[ptr+1]
  // <= tUs`) skips PAST the junk low timestamps and pins the last real
  // rows of the flight to garbage coordinates.
  const numGps = gpsTimes ? sanitizeDecodedTimes(gpsTimes) : 0
  if (gpsTimes && numGps < gpsTimes.length) {
    diag(`corrupt tail: dropped ${gpsTimes.length - numGps} of ${gpsTimes.length} GPS frames`)
  }

  const idxOf = (names, target) => names.indexOf(target)
  const i_attRoll = idxOf(mainFieldNames, 'attitude[0]')
  const i_attPitch = idxOf(mainFieldNames, 'attitude[1]')
  const i_attYaw = idxOf(mainFieldNames, 'attitude[2]')
  const i_vbat = idxOf(mainFieldNames, 'vbat')
  const i_amp = idxOf(mainFieldNames, 'amperage')
  const i_baroAlt = idxOf(mainFieldNames, 'BaroAlt')
  const i_rssi = idxOf(mainFieldNames, 'rssi')
  const i_motor0 = idxOf(mainFieldNames, 'motor[0]')
  const i_navState = idxOf(mainFieldNames, 'navState')
  // iNAV's own fused vertical speed (cm/s, + = up): the number its vario,
  // OSD and CRSF telemetry show. Not logged by Betaflight.
  const i_navVelZ = idxOf(mainFieldNames, 'navVel[2]')
  // Pilot input channels. Roll/pitch/yaw come from rcCommand[0..2]
  // (post-curve stick command, -500..+500 → -100..+100 %).
  //
  // Throttle is special: rcCommand[3] is NOT firmware-agnostic. Betaflight
  // logs it 1000..2000, but iNAV floors it at `minthrottle` (~1080..2000
  // on these SPEEDYBEE F405 WING logs), so dividing by the 1000..2000
  // scale made motor-idle read ~8 % instead of 0 % and shifted the whole
  // range up. rcData[3] is the RAW receiver throttle channel — 1000 idle
  // / 2000 full in BOTH firmwares, i.e. the pilot's actual stick position
  // — so we prefer it and only fall back to rcCommand[3] when rcData
  // wasn't logged. Verified against 8 real iNAV 8.0.1 DOLPHIN logs.
  const i_rcRoll  = idxOf(mainFieldNames, 'rcCommand[0]')
  const i_rcPitch = idxOf(mainFieldNames, 'rcCommand[1]')
  const i_rcYaw   = idxOf(mainFieldNames, 'rcCommand[2]')
  const i_rcDataThr = idxOf(mainFieldNames, 'rcData[3]')
  const i_rcThr   = i_rcDataThr >= 0 ? i_rcDataThr : idxOf(mainFieldNames, 'rcCommand[3]')

  const i_gpsLat = hasGps ? idxOf(gpsFieldNames, 'GPS_coord[0]') : -1
  const i_gpsLon = hasGps ? idxOf(gpsFieldNames, 'GPS_coord[1]') : -1
  const i_gpsAlt = hasGps ? idxOf(gpsFieldNames, 'GPS_altitude') : -1
  const i_gpsSpeed = hasGps ? idxOf(gpsFieldNames, 'GPS_speed') : -1
  const i_gpsHdg = hasGps ? idxOf(gpsFieldNames, 'GPS_ground_course') : -1
  const i_gpsFix = hasGps ? idxOf(gpsFieldNames, 'GPS_fixType') : -1
  // GPS velocity, NED down component, cm/s (iNAV GPS frames).
  const i_gpsVelD = hasGps ? idxOf(gpsFieldNames, 'GPS_velned[2]') : -1

  // ── Flight mode from slow frames (iNAV) ─────────────────────────────
  // iNAV's slow frames log `activeFlightModeFlags`: the FC's runtime
  // flight-mode bitmask, i.e. the mode the OSD showed. (The slow
  // `flightModeFlags` field is the switch/box selection, not the active
  // mode.) Prefer it over the main-frame navState: iNAV 9 logs navState
  // as 0 for a whole flight flown without a nav mode, so every row came
  // out with no mode and the mode bar read UNKNOWN end to end.
  const slowNames = parsed.slowFieldNames ? Array.from(parsed.slowFieldNames) : []
  const slowTimes = slowNames.length ? parsed.slowTimes : null
  const slowFrames = slowNames.length ? parsed.slowFrames : null
  const slowCols = slowNames.length ? parsed.slowCols : 0
  const numSlow = slowTimes ? sanitizeDecodedTimes(slowTimes) : 0
  const i_slowActiveFm = slowNames.indexOf('activeFlightModeFlags')
  let slowPtr = 0

  const totalSec = (mainTimes[numMain - 1] - mainTimes[0]) / 1e6
  const epoch = Date.now() - totalSec * 1000

  // ── Altitude reference ──────────────────────────────────────────────
  // iNAV's GPS_altitude is MSL (e.g. ~920 m at our Bangalore field) but
  // pilots think in "altitude above launch", same as the baro reading.
  // Anchor to the first valid GPS fix and report all subsequent
  // altitudes as AGL (= MSL - home_msl). BaroAlt stays as-is — iNAV
  // already auto-zeros it at power-on, so it's already AGL.
  //
  // We also keep the absolute MSL value around in 'AltMSL(m)' for the
  // 3D globe (Cesium needs absolute terrain-relative heights to render
  // the path at the correct altitude over the actual landscape).
  // Inline index math here — `cell` is declared further down and using
  // it before the declaration would hit JavaScript's temporal dead zone
  // and throw a silent ReferenceError mid-mapping.
  let homeAltMsl = null
  if (gpsTimes && i_gpsAlt >= 0) {
    for (let g = 0; g < numGps; g++) {
      const base = g * gpsCols
      const fixOk = i_gpsFix < 0 || gpsFrames[base + i_gpsFix] >= 2
      if (fixOk) {
        homeAltMsl = gpsFrames[base + i_gpsAlt]
        break
      }
    }
  }

  let gpsPtr = 0
  const rows = new Array(numMain)
  let totalDistKm = 0
  let prevLat = null
  let prevLon = null

  const cell = (buf, row, col, cols) => buf[row * cols + col]

  const tLoop = performance.now()
  for (let i = 0; i < numMain; i++) {
    const tUs = mainTimes[i]
    const tSec = (tUs - mainTimes[0]) / 1e6

    if (gpsTimes) {
      while (gpsPtr + 1 < numGps && gpsTimes[gpsPtr + 1] <= tUs) gpsPtr++
    }

    const rollDeg = i_attRoll >= 0 ? cell(mainFrames, i, i_attRoll, mainCols) / 10 : null
    const pitchDeg = i_attPitch >= 0 ? cell(mainFrames, i, i_attPitch, mainCols) / 10 : null
    const yawDeg = i_attYaw >= 0 ? cell(mainFrames, i, i_attYaw, mainCols) / 10 : null

    const vbat = i_vbat >= 0 ? cell(mainFrames, i, i_vbat, mainCols) / 100 : null
    const amperage = i_amp >= 0 ? cell(mainFrames, i, i_amp, mainCols) / 100 : null

    // Normalized pilot input. Sticks are ±500 → ±100 %; throttle stick
    // (rcData[3], preferred) is 1000..2000 → 0..100 %. Null when the
    // channel was not logged (some iNAV configs strip rcCommand/rcData
    // to save flash).
    const stickRoll  = i_rcRoll  >= 0 ? cell(mainFrames, i, i_rcRoll,  mainCols) / 5 : null
    const stickPitch = i_rcPitch >= 0 ? cell(mainFrames, i, i_rcPitch, mainCols) / 5 : null
    const stickYaw   = i_rcYaw   >= 0 ? cell(mainFrames, i, i_rcYaw,   mainCols) / 5 : null
    const throttlePct = i_rcThr  >= 0
      ? Math.max(0, Math.min(100, (cell(mainFrames, i, i_rcThr, mainCols) - 1000) / 10))
      : null

    let lat = null,
      lon = null,
      gpsAltMslM = null,
      gpsSpeedKmh = null,
      gpsHdg = null,
      gpsVelDCmS = null,
      hasFix = false
    if (gpsTimes && gpsPtr < numGps) {
      const fixOk = i_gpsFix < 0 || cell(gpsFrames, gpsPtr, i_gpsFix, gpsCols) >= 2
      if (fixOk) {
        // Interpolate between gpsPtr and gpsPtr+1 using this main row's
        // timestamp. Without this, every ~7-15 consecutive main rows
        // share the same GPS frame's lat/lon (GPS arrives at 5-10 Hz,
        // main at 50-70 Hz post-stride) and the aircraft visually jerks
        // forward at each GPS boundary. With it, position evolves
        // smoothly between fixes.
        const hasNext = gpsPtr + 1 < numGps
        const tA = gpsTimes[gpsPtr]
        const tB = hasNext ? gpsTimes[gpsPtr + 1] : tA
        const span = tB - tA
        const t = hasNext && span > 0
          ? Math.max(0, Math.min(1, (tUs - tA) / span))
          : 0
        const baseA = gpsPtr * gpsCols
        const baseB = hasNext ? (gpsPtr + 1) * gpsCols : baseA
        const lerp = (a, b) => a + (b - a) * t

        if (i_gpsLat >= 0) {
          lat = lerp(gpsFrames[baseA + i_gpsLat], gpsFrames[baseB + i_gpsLat]) / 1e7
        }
        if (i_gpsLon >= 0) {
          lon = lerp(gpsFrames[baseA + i_gpsLon], gpsFrames[baseB + i_gpsLon]) / 1e7
        }
        // iNAV 8 stores GPS altitude in METRES MSL (validated against 14
        // real flight logs from a Bangalore field). Older iNAV used cm.
        if (i_gpsAlt >= 0) {
          gpsAltMslM = lerp(gpsFrames[baseA + i_gpsAlt], gpsFrames[baseB + i_gpsAlt])
        }
        if (i_gpsSpeed >= 0) {
          gpsSpeedKmh = lerp(gpsFrames[baseA + i_gpsSpeed], gpsFrames[baseB + i_gpsSpeed]) * 0.036
        }
        if (i_gpsVelD >= 0) {
          gpsVelDCmS = lerp(gpsFrames[baseA + i_gpsVelD], gpsFrames[baseB + i_gpsVelD])
        }
        if (i_gpsHdg >= 0) {
          // Heading lerps through the shortest arc to avoid 359°→1°
          // shooting around the long way.
          const hA = gpsFrames[baseA + i_gpsHdg] / 10
          const hB = gpsFrames[baseB + i_gpsHdg] / 10
          const d = ((hB - hA + 540) % 360) - 180
          gpsHdg = (hA + d * t + 360) % 360
        }
        hasFix = lat !== null && lon !== null && !(lat === 0 && lon === 0)
      }
    }

    const baroAltM = i_baroAlt >= 0 ? cell(mainFrames, i, i_baroAlt, mainCols) / 100 : null
    // 'Alt(m)' is AGL — matches what pilots think of as altitude. Prefer
    // GPS-derived AGL (MSL - home_msl) when we have a fix, fall back to
    // baro (already AGL relative to power-on). 'AltMSL(m)' is the
    // absolute MSL kept for the 3D globe to render at correct terrain
    // height; null when GPS is absent.
    const gpsAltAglM =
      gpsAltMslM != null && homeAltMsl != null ? gpsAltMslM - homeAltMsl : null
    const altM = gpsAltAglM != null ? gpsAltAglM : baroAltM

    if (hasFix && prevLat !== null) {
      totalDistKm += haversineKm(prevLat, prevLon, lat, lon)
    }
    if (hasFix) {
      prevLat = lat
      prevLon = lon
    }

    // Vertical speed, m/s, + = climbing: iNAV's estimate when logged, else
    // the GPS velocity's down component. Null when neither was logged.
    let vspd = null
    if (i_navVelZ >= 0) vspd = cell(mainFrames, i, i_navVelZ, mainCols) / 100
    else if (gpsVelDCmS != null) vspd = -gpsVelDCmS / 100

    // Active flight-mode flags in force at this row (latest slow frame).
    let fmFlags = null
    if (i_slowActiveFm >= 0 && numSlow > 0) {
      while (slowPtr + 1 < numSlow && slowTimes[slowPtr + 1] <= tUs) slowPtr++
      if (slowTimes[slowPtr] <= tUs) fmFlags = slowFrames[slowPtr * slowCols + i_slowActiveFm]
    }

    const ts = epoch + tSec * 1000
    const dt = new Date(ts)
    rows[i] = {
      Date: dt.toISOString().slice(0, 10),
      Time: dt.toISOString().slice(11, 19),
      _i: i,
      _tSec: tSec,
      _lat: lat,
      _lon: lon,
      GPS: hasFix ? `${lat} ${lon}` : '',
      'Alt(m)': altM,                  // AGL (above launch)
      'AltMSL(m)': gpsAltMslM,         // absolute MSL — for 3D globe
      'GSpd(kmh)': gpsSpeedKmh,
      'VSpd(m/s)': vspd,
      'Hdg(°)': yawDeg ?? gpsHdg,
      'Ptch(rad)': pitchDeg != null ? (pitchDeg * Math.PI) / 180 : null,
      'Roll(rad)': rollDeg != null ? (rollDeg * Math.PI) / 180 : null,
      'Yaw(rad)': yawDeg != null ? (yawDeg * Math.PI) / 180 : null,
      // iNAV's `attitude.values.pitch` (MSP_ATTITUDE convention) is
      // POSITIVE when the nose is DOWN. We invert here so `_pitchDeg`
      // follows the aviation convention POSITIVE = nose-up (climb)
      // throughout the app — what the AI gauge, pitch chart, and any
      // future consumer naturally expect. The raw `Ptch(rad)` field
      // above is left as-is so anyone exporting back to an EdgeTX-style
      // CSV preserves the source convention.
      _pitchDeg: pitchDeg != null ? -pitchDeg : null,
      _rollDeg: rollDeg,
      _yawDeg: yawDeg,
      'RxBt(V)': vbat,
      'Curr(A)': amperage,
      'Capa(mAh)': 0,
      '1RSS(dB)': i_rssi >= 0 ? cell(mainFrames, i, i_rssi, mainCols) : null,
      '2RSS(dB)': null,
      'RQly(%)': null,
      FM: flightModeLabel(i_navState >= 0 ? cell(mainFrames, i, i_navState, mainCols) : null, fmFlags),
      'motor[0]': i_motor0 >= 0 ? cell(mainFrames, i, i_motor0, mainCols) : null,
      _stickRoll:  stickRoll,
      _stickPitch: stickPitch,
      _stickYaw:   stickYaw,
      _throttle:   throttlePct,
    }
  }
  diag(`row loop done in ${(performance.now() - tLoop).toFixed(0)}ms`)

  const hasGPS = rows.some(r => r._lat !== null)
  const hasBattery = rows.some(r => r['RxBt(V)'] > 0)
  const hasCurrent = rows.some(r => r['Curr(A)'] > 0)
  const flightModes = [...new Set(rows.map(r => r.FM).filter(Boolean))]

  // Single-pass min/max instead of Math.max(...arr) — avoids spread on
  // 8000+ element arrays which can stack-overflow on long flights.
  let maxAlt = -Infinity, minAlt = Infinity
  let maxSpeed = -Infinity
  let minVoltage = Infinity
  let maxClimb = -Infinity, maxSink = Infinity
  let maxCurrent = 0
  let voltageSeen = false
  let currentSeen = false
  for (const r of rows) {
    const a = r['Alt(m)']
    if (a != null && !isNaN(a)) {
      if (a > maxAlt) maxAlt = a
      if (a < minAlt) minAlt = a
    }
    const s = r['GSpd(kmh)']
    if (s != null && !isNaN(s) && s > maxSpeed) maxSpeed = s
    const vs = r['VSpd(m/s)']
    if (vs != null && Number.isFinite(vs)) {
      if (vs > maxClimb) maxClimb = vs
      if (vs < maxSink) maxSink = vs
    }
    const v = r['RxBt(V)']
    if (v > 0) {
      voltageSeen = true
      if (v < minVoltage) minVoltage = v
    }
    const c = r['Curr(A)']
    if (c > 0) {
      currentSeen = true
      if (c > maxCurrent) maxCurrent = c
    }
  }
  if (maxAlt === -Infinity) maxAlt = 0
  if (minAlt === Infinity) minAlt = 0
  if (maxSpeed === -Infinity) maxSpeed = 0

  let maxDistFromHomeKm = 0
  if (hasGPS) {
    const home = rows.find(r => r._lat !== null)
    for (const r of rows) {
      if (r._lat == null) continue
      const d = haversineKm(home._lat, home._lon, r._lat, r._lon)
      if (d > maxDistFromHomeKm) maxDistFromHomeKm = d
    }
  }

  const modeCounts = {}
  let totalModed = 0
  for (const r of rows) {
    if (r.FM) {
      modeCounts[r.FM] = (modeCounts[r.FM] || 0) + 1
      totalModed++
    }
  }
  let dominantMode = null
  let dominantPct = 0
  for (const [mode, count] of Object.entries(modeCounts)) {
    const pct = count / totalModed
    if (pct > dominantPct) {
      dominantMode = mode
      dominantPct = pct
    }
  }

  const stats = {
    duration: rows.length > 1 ? rows[rows.length - 1]._tSec : 0,
    maxAlt,
    minAlt,
    maxSpeed,
    // null = the log carries no vertical-speed source (the UI hides the
    // tiles instead of showing a made-up 0.0 m/s).
    maxClimb: maxClimb === -Infinity ? null : maxClimb,
    maxSink: maxSink === Infinity ? null : maxSink,
    distanceKm: totalDistKm,
    maxDistFromHomeKm,
    minVoltage: voltageSeen ? minVoltage : null,
    maxCapacity: null,
    maxCurrent: currentSeen ? maxCurrent : 0,
    minRSSI: null,
    dominantMode,
    dominantPct,
  }

  const log = {
    filename,
    rows,
    flightModes,
    hasGPS,
    hasBattery,
    hasCurrent,
    stats,
    events: [],
  }

  // ── Flight Debrief ──────────────────────────────────────────────────
  // Detectors run HERE — the one point all three blackbox decode paths
  // share, while `parsed` (with the slow-frame arrays the rows never
  // carry) is still alive. Never allowed to break parsing: any detector
  // error is captured as {id, error_name} for main-thread Sentry.
  try {
    // Same slow-frame arrays the flight-mode lookup above used (already
    // sanitized once — sanitizeDecodedTimes mutates in place).
    let slow = null
    if (slowNames.length) {
      slow = {
        names: slowNames,
        times: slowTimes,
        frames: slowFrames,
        cols: slowCols,
        n: numSlow,
        t0Us: mainTimes[0],
      }
    }
    // Prefer the header's revision line (family + version + target); the
    // Rust decoder's own `firmware` is a Debug string with no target.
    const fromHeader = parseFirmware(opts.revision)
    const fw = fromHeader.firmwareFamily ? fromHeader : parseFirmware(parsed.firmware)
    const cadenceS = numMain > 1 ? totalSec / (numMain - 1) : 1
    log.debrief = runDebrief({
      source: 'blackbox',
      rows,
      stats,
      events: log.events,
      slow,
      main: {
        names: Array.from(mainFieldNames),
        times: mainTimes,
        frames: mainFrames,
        cols: mainCols,
        n: numMain,
        t0Us: mainTimes[0],
      },
      meta: {
        endMarker: opts.endMarker ?? null,
        droppedMain: mainTimes.length - numMain,
        droppedGps: gpsTimes ? gpsTimes.length - numGps : 0,
        padBytes: opts.padBytes ?? null,
        ...fw,
        cadenceS,
      },
    })
    diag(`debrief: ${log.debrief.findings.length} findings, clean=${log.debrief.clean}` +
      (log.debrief.errors.length ? `, detectorErrors=${log.debrief.errors.map(e => e.id).join(',')}` : ''))
  } catch (e) {
    diag(`debrief failed entirely: ${e?.name || 'Error'}`)
    log.debrief = null
  }

  return log
}

// ── Helpers ──────────────────────────────────────────────────────────────

// micros() on the FC is 32-bit — wraps every 2^32 µs ≈ 71.6 minutes.
const WRAP_US = 2 ** 32
// Largest believable gap between two consecutive DECODED frames. Real
// cadence is ≥ 50 Hz even after stride thinning (stride caps output at
// ~8000 frames over a whole flight → worst case a few hundred ms), and
// a blackbox-switch pause can stretch that to seconds — but a jump of
// minutes inside one session means the decoder wandered into garbage.
const MAX_GAP_US = 60e6

/**
 * Validate a decoded timestamp array IN PLACE and return the length of
 * its sane leading run. Everything from the first insane step onward is
 * garbage the decoder resynced out of stale/padded bytes at the tail of
 * an unterminated SD log (crash / power loss — no "End of log" marker,
 * file preallocated by AFATFS, tail full of old sectors).
 *
 * Rules per step dt = t[i] − t[i−1] (after the running wrap offset):
 *   • 0 ≤ dt ≤ MAX_GAP_US            → sane, keep going.
 *   • dt ≈ −2^32 (within MAX_GAP_US) → legit 32-bit micros() wrap: add
 *     2^32 to this and all later times (mutates the array) and keep going.
 *   • dt < 0 otherwise               → garbage; truncate here.
 *   • dt > MAX_GAP_US                → forward jump. A real logging
 *     pause resumes with normal cadence, so peek at the NEXT step: if it
 *     is sane the gap was legit; a random garbage timestamp almost never
 *     produces a second consecutive sane step, so otherwise truncate.
 *
 * Works on both main and GPS timestamp arrays.
 */
export function sanitizeDecodedTimes(times) {
  const n = times.length
  if (n < 2) return n
  let offset = 0
  let prev = times[0]
  for (let i = 1; i < n; i++) {
    let t = times[i] + offset
    let dt = t - prev
    if (dt < 0 && dt + WRAP_US >= 0 && dt + WRAP_US <= MAX_GAP_US) {
      offset += WRAP_US
      t += WRAP_US
      dt += WRAP_US
    }
    if (dt < 0) return i
    if (dt > MAX_GAP_US) {
      const tNext = i + 1 < n ? times[i + 1] + offset : NaN
      const dtNext = tNext - t
      if (!(dtNext >= 0 && dtNext <= MAX_GAP_US)) return i
    }
    times[i] = t
    prev = t
  }
  return n
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLon = ((lon2 - lon1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

// iNAV's `NAV_PERSISTENT_ID_*` table from src/main/navigation/navigation_private.h.
// These IDs are explicitly stable across iNAV firmware versions — the
// underlying `navigationFSMState_t` enum is allowed to renumber, but
// blackbox writes the persistent ID so external tools have a fixed
// reference. Each major mode owns 1–7 sequential IDs (one per state-
// machine slot: INITIALIZE / IN_PROGRESS / ADJUSTING / FINISHING / …);
// we collapse them to the user-facing mode name.
//
// Important: ID 1 (`NAV_PERSISTENT_ID_IDLE`) means the navigation state
// machine is OFF — the pilot is flying with sticks (ACRO / ANGLE /
// HORIZON / MANUAL). Without the `flightModeFlags` slow-frame field
// (not always logged) we can't tell which manual mode was active, so
// we label these rows "MANUAL". The previous version of this table
// indexed by the live `navigationFSMState_t` enum — which made id 1
// resolve to "ALT_HOLD" instead of IDLE, so any flight where the FSM
// stayed idle (i.e. anyone flying without nav-mode autopilot engaged)
// reported ALT_HOLD as the dominant mode.
const NAV_PERSISTENT_LABELS = {
  0: '',                                             // UNDEFINED
  1: 'MANUAL',                                       // IDLE — sticks-only flying
  2: 'ALT_HOLD', 3: 'ALT_HOLD',
  // 4, 5: unused (was POSHOLD_2D — removed from iNAV)
  6: 'POS_HOLD', 7: 'POS_HOLD',
  8: 'RTH', 9: 'RTH', 10: 'RTH', 11: 'RTH', 12: 'RTH', 13: 'RTH', 14: 'RTH',
  15: 'WP', 16: 'WP', 17: 'WP', 18: 'WP', 19: 'WP', 20: 'WP', 21: 'WP',
  22: 'EMERG_LANDING', 23: 'EMERG_LANDING', 24: 'EMERG_LANDING',
  25: 'LAUNCH', 26: 'LAUNCH', 28: 'LAUNCH',          // 27 unused
  29: 'COURSE_HOLD', 30: 'COURSE_HOLD', 31: 'COURSE_HOLD',
  32: 'CRUISE', 33: 'CRUISE', 34: 'CRUISE',
  35: 'WP',                                          // WAYPOINT_HOLD_TIME
  36: 'RTH',                                         // RTH_LOITER_ABOVE_HOME
  // 37: unused (was WP_HOVER_ABOVE_HOME)
  38: 'RTH',                                         // RTH_TRACKBACK
  39: 'MIXER_TRANSITION', 40: 'MIXER_TRANSITION', 41: 'MIXER_TRANSITION',
  42: 'FW_LANDING', 43: 'FW_LANDING', 44: 'FW_LANDING', 45: 'FW_LANDING',
  46: 'FW_LANDING', 47: 'FW_LANDING', 48: 'FW_LANDING',
  49: 'SEND_TO', 50: 'SEND_TO', 51: 'SEND_TO',
}
function navStateLabel(v) {
  if (v == null) return ''
  const i = Math.round(v)
  return NAV_PERSISTENT_LABELS[i] ?? `FM${i}`
}

// iNAV `flightModeFlags_e` (src/main/fc/runtime_config.h, checked against
// 9.0.1) — the bits of the slow-frame `activeFlightModeFlags` field.
const INAV_FM = {
  ANGLE: 1 << 0,
  HORIZON: 1 << 1,
  ALTHOLD: 1 << 3,
  RTH: 1 << 4,
  POSHOLD: 1 << 5,
  LAUNCH: 1 << 7,
  MANUAL: 1 << 8,
  FAILSAFE: 1 << 9,
  WP: 1 << 11,
  COURSE_HOLD: 1 << 12,
  TURTLE: 1 << 15,
  ANGLEHOLD: 1 << 17,
  FW_AUTOLAND: 1 << 18,
  SEND_TO: 1 << 19,
}

/**
 * Name the active iNAV flight mode from `activeFlightModeFlags`. Several
 * bits can be set at once; the order follows iNAV 9's own OSD flight-mode
 * element (osd.c, OSD_FLYMODE), so the label is what the pilot saw in the
 * goggles. One addition: LAUNCH (which iNAV shows as a message rather
 * than a mode) is named, because it matters on a wing's take-off.
 */
export function inavFlightModeLabel(flags) {
  const f = flags >>> 0
  const on = bit => (f & bit) !== 0
  if (on(INAV_FM.FW_AUTOLAND)) return 'FW_LANDING'
  if (on(INAV_FM.FAILSAFE)) return 'FAILSAFE'
  if (on(INAV_FM.MANUAL)) return 'MANUAL'
  if (on(INAV_FM.SEND_TO) && !on(INAV_FM.WP)) return 'SEND_TO'
  if (on(INAV_FM.TURTLE)) return 'TURTLE'
  if (on(INAV_FM.RTH)) return 'RTH'
  if (on(INAV_FM.LAUNCH)) return 'LAUNCH'
  if (on(INAV_FM.POSHOLD)) return 'POS_HOLD'
  if (on(INAV_FM.COURSE_HOLD)) return on(INAV_FM.ALTHOLD) ? 'CRUISE' : 'COURSE_HOLD'
  if (on(INAV_FM.WP)) return 'WP'
  if (on(INAV_FM.ALTHOLD)) return 'ALT_HOLD'
  if (on(INAV_FM.ANGLE)) return 'ANGLE'
  if (on(INAV_FM.HORIZON)) return 'HORIZON'
  if (on(INAV_FM.ANGLEHOLD)) return 'ANGLE_HOLD'
  return 'ACRO'
}

/**
 * Row label: the active-flag mode when the log has it (iNAV slow frames),
 * else the nav-FSM label from navState. Two nav states the flags can't
 * express keep their navState name.
 */
export function flightModeLabel(navState, activeFlags) {
  const nav = navStateLabel(navState)
  if (activeFlags == null || !Number.isFinite(activeFlags)) return nav
  if (nav === 'EMERG_LANDING' || nav === 'MIXER_TRANSITION') return nav
  return inavFlightModeLabel(activeFlags)
}
