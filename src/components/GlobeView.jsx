import { useEffect, useRef, useMemo, useState } from 'react'
import * as Cesium from 'cesium'
import * as THREE from 'three'
import 'cesium/Build/Cesium/Widgets/widgets.css'
import { interpRows } from '../utils/interpRows'
import { track } from '../utils/analytics'
import { analyzeGpsCadence, dedupeFixes, hermitePathGeodetic } from '../utils/pathSmoothing.js'
import { CAMERA_VIEWS, parseCameraViewFromUrl, DEFAULT_CHASE_M } from '../utils/cameraViews'
import { fmColor } from '../utils/flightModeColors'
import { extent } from '../utils/extent'

// Cesium Ion token comes from Vite env (VITE_CESIUM_TOKEN). Empty token still
// renders Bing-imagery fallback; a real token unlocks higher-res tiles + 3D Tiles.
Cesium.Ion.defaultAccessToken = import.meta.env.VITE_CESIUM_TOKEN || ''


// Interpolate between two angles (radians) along the shortest arc, so a
// camera azimuth easing from 350° to 10° crosses 0° rather than unwinding
// the long way round. Used by the cinematic trailing cam and the eased
// camera-view transitions.
function angLerp(a, b, t) {
  let d = b - a
  d = Math.atan2(Math.sin(d), Math.cos(d)) // wrap to (-π, π]
  return a + d * t
}
// Smooth 0→1 ease for camera-view transitions (easeInOutCubic).
function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}
// Duration of the blend when the user switches camera views.
const CAM_TRANSITION_MS = 500
// Time constant for the cinematic trailing-azimuth ease (seconds).
const CINE_TAU_S = 0.55

// The ga_single_c GLB (public/models/plane.glb) is authored nose-toward
// +Z in glTF — i.e. +X in the Cesium model frame (Cesium(x,y,z)=glTF(z,x,y)).
// Verified from the mesh: the −Z end carries the tall vertical fin + wide
// horizontal stabiliser (the tail), the +Z end is the narrow cowl (the nose).
// But the heading/pitch/roll math below was written for the legacy hand-built
// wing whose nose was −Z (−X in Cesium model frame), so applied unchanged it
// renders the Cessna 180° backwards. Post-multiplying every pose quaternion
// by a 180° spin about the model's OWN up axis (Cesium model +Z) turns the
// mesh around to face forward WITHOUT disturbing the attitude the HPR encodes
// — pitch/roll stay correct because up stays up. Applied identically to the
// aircraft model and the wingtip strobes so the lights stay glued to the tips.
const MODEL_NOSE_FIX = Cesium.Quaternion.fromAxisAngle(
  Cesium.Cartesian3.UNIT_Z, Math.PI,
)

// Respect the OS "reduce motion" preference: when set, the wingtip nav
// lights are held at a steady baseline instead of strobing (WCAG 2.3.3).
// Evaluated once at module load — good enough for this purpose.
const PREFERS_REDUCED_MOTION =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

// Catmull-Rom smooth a Cartesian3[] array
function catmullRomSmooth(pts, steps = 8) {
  if (pts.length < 2) return pts
  const out = []
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const p3 = pts[Math.min(pts.length - 1, i + 2)]
    for (let j = 0; j < steps; j++) {
      const t = j / steps, t2 = t * t, t3 = t2 * t
      const cr = (a, b, c, d) => 0.5*((2*b)+(-a+c)*t+(2*a-5*b+4*c-d)*t2+(-a+3*b-3*c+d)*t3)
      out.push(new Cesium.Cartesian3(cr(p0.x,p1.x,p2.x,p3.x), cr(p0.y,p1.y,p2.y,p3.y), cr(p0.z,p1.z,p2.z,p3.z)))
    }
  }
  out.push(pts[pts.length - 1])
  return out
}

// Bearing (°) between two GPS points
const D2R = Math.PI / 180
function gpsBearing(lat1, lon1, lat2, lon2) {
  const φ1 = lat1*D2R, φ2 = lat2*D2R, dλ = (lon2-lon1)*D2R
  const y = Math.sin(dλ)*Math.cos(φ2)
  const x = Math.cos(φ1)*Math.sin(φ2) - Math.sin(φ1)*Math.cos(φ2)*Math.cos(dλ)
  return (Math.atan2(y,x)/D2R + 360) % 360
}

function lerpHdg(from, to, t) {
  let diff = ((to - from + 540) % 360) - 180
  return from + diff * t
}

// Strobe pulse — returns 0..1 over a 2.5 s cycle. Brief 60 ms peak and
// short fade tail, then a 0.30 baseline. Earlier the cycle was 1.1 s
// with a peak that — combined with the strobe primitive's 23 px peak
// pixelSize — read as "model deforming every second" at typical
// follow distances where the model is only ~20 px wide. Stretching
// the period and lowering both peak/baseline keeps the nav-light
// effect without dominating the visible model.
function strobeBrightness(phaseMs = 0) {
  if (PREFERS_REDUCED_MOTION) return 0.30   // steady nav light, no flashing
  const PERIOD = 2500
  const t = (((Date.now() + phaseMs) % PERIOD) + PERIOD) % PERIOD / PERIOD
  if (t < 0.024) return 1.0                                       // ~60 ms peak
  if (t < 0.080) return 1.0 - ((t - 0.024) / 0.056) * 0.7         // ~140 ms decay
  return 0.30
}

// Add a point primitive at a wing-tip offset that tracks the aircraft's pose
// and flashes like a real anti-collision light.
//
// `poseRefs` provides direct refs to the aircraft pose state so the strobe
// computes its world position from the same source of truth the model
// uses, avoiding the sub-frame timing skew that the previous chained-
// getValue version exhibited (visible as wingtip dots drifting 5–7 m
// behind the aircraft for one frame in every ~10).
function addWingtipStrobe(viewer, poseRefs, localOffset, color, phaseMs) {
  const reusableMatrix = new Cesium.Matrix3()
  const reusableDelta = new Cesium.Cartesian3()
  const reusableResult = new Cesium.Cartesian3()
  const reusableHpr = new Cesium.HeadingPitchRoll()
  const reusableQuat = new Cesium.Quaternion()

  return viewer.entities.add({
    position: new Cesium.CallbackProperty((_time, result) => {
      const pos = poseRefs.posRef.current
      if (!pos) return undefined
      reusableHpr.heading = poseRefs.hdgRef.current * (Math.PI / 180) + Math.PI / 2
      reusableHpr.pitch = -poseRefs.pitchRef.current * (Math.PI / 180)
      reusableHpr.roll = -poseRefs.rollRef.current * (Math.PI / 180)
      Cesium.Transforms.headingPitchRollQuaternion(
        pos, reusableHpr, undefined, undefined, reusableQuat,
      )
      // Same nose-fix spin as the model entity, so the strobe offset is
      // transformed by the identical orientation and stays on the wingtip.
      Cesium.Quaternion.multiply(reusableQuat, MODEL_NOSE_FIX, reusableQuat)
      Cesium.Matrix3.fromQuaternion(reusableQuat, reusableMatrix)
      Cesium.Matrix3.multiplyByVector(reusableMatrix, localOffset, reusableDelta)
      return Cesium.Cartesian3.add(pos, reusableDelta, result || reusableResult)
    }, false),
    point: {
      // 4 px baseline → 12 px peak (was 5 → 23). Sized so the strobe
      // reads as a nav light next to the model, not a flare that
      // dominates the model's silhouette at close follow distances.
      pixelSize: new Cesium.CallbackProperty(
        () => 4 + strobeBrightness(phaseMs) * 8,
        false,
      ),
      color: new Cesium.CallbackProperty(
        () => color.withAlpha(0.35 + strobeBrightness(phaseMs) * 0.4),
        false,
      ),
      outlineColor: new Cesium.CallbackProperty(
        () => color.withAlpha(strobeBrightness(phaseMs) * 0.35),
        false,
      ),
      outlineWidth: 2,
      // Render through terrain — the lights stay visible even when the
      // wing tip would otherwise be occluded by a hill at low altitude.
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  })
}

// ── Build Three.js aircraft scene for GLB export ───────────────────────────────
// Nose along -Z (glTF/Cesium "forward"), up +Y, wings span X
// At Cesium HPR(0,0,0), glTF -Z maps to North, so nose points North → heading is straight compass
function buildAircraftScene() {
  const scene = new THREE.Scene()
  const mat = (hex, rough = 0.55, metal = 0.25) =>
    new THREE.MeshStandardMaterial({ color: hex, roughness: rough, metalness: metal })

  // High-vis paint scheme — safety orange body with white wings + black
  // accents reads cleanly against any satellite backdrop (forest, water,
  // snow, urban). Black canopy and tip stripes give a dark anchor for
  // light backgrounds; orange + white pop on dark backgrounds.
  const matBody  = mat(0xff7a00, 0.45, 0.25)   // safety orange fuselage
  const matWing  = mat(0xffffff, 0.55, 0.10)   // white wings
  const matDark  = mat(0x1a1a1a, 0.50, 0.30)   // black tail / wing tips
  const matGlass = mat(0x162236, 0.05, 0.65)   // very dark blue canopy

  // Nav lights — emissive so they glow within the GLB even after the
  // Three.js scene loses its lighting context (Cesium renders the model
  // with its own scene lights). Cesium-side strobe primitives (added in
  // the useEffect after the model loads) flash on top of these for the
  // anti-collision effect.
  const matRed = new THREE.MeshStandardMaterial({
    color: 0xff2020, roughness: 0.25, metalness: 0.30,
    emissive: 0xff2020, emissiveIntensity: 0.9,
  })
  const matGrn = new THREE.MeshStandardMaterial({
    color: 0x20ff60, roughness: 0.25, metalness: 0.30,
    emissive: 0x20ff60, emissiveIntensity: 0.9,
  })

  const g = new THREE.Group()

  // Fuselage cylinder along Z axis (forward = -Z)
  const fuse = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.33, 5.0, 12), matBody)
  fuse.rotation.x = Math.PI / 2
  g.add(fuse)

  // Nose cone at -Z
  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.28, 1.5, 12), matBody)
  nose.rotation.x = -Math.PI / 2
  nose.position.z = -3.25
  g.add(nose)

  // Tail cone at +Z
  const tail = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.75, 10), matDark)
  tail.rotation.x = Math.PI / 2
  tail.position.z = 2.9
  g.add(tail)

  // Cockpit canopy (on top, forward of centre)
  const canopy = new THREE.Mesh(
    new THREE.SphereGeometry(0.24, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2),
    matGlass
  )
  canopy.position.set(0, 0.26, -1.0)
  g.add(canopy)

  // Wings — each side is a single continuous tapered surface instead of
  // the previous two-box-per-wing design (which left a visible seam at
  // the join). Built from a planform Shape extruded into thickness with
  // bevelled edges, so the surfaces blend rather than stack.
  //
  // Coordinate system in the planform Shape:
  //   X axis = span (root → tip), positive = right side
  //   Z axis = chord (negative = leading edge / forward, positive = trailing)
  // Then extrude by `depth` along Y to give the wing its thickness.
  const buildWingHalf = (side, opts) => {
    const { rootChord, tipChord, span, depth, sweep = 0, mat } = opts
    const halfRoot = rootChord / 2
    const halfTip = tipChord / 2
    const tipX = span * side
    const shape = new THREE.Shape()
    // Root leading-edge → tip leading-edge → tip trailing-edge → root trailing-edge
    shape.moveTo(0, -halfRoot)
    shape.lineTo(tipX, -halfTip + sweep)
    shape.lineTo(tipX, halfTip + sweep)
    shape.lineTo(0, halfRoot)
    shape.closePath()

    const geo = new THREE.ExtrudeGeometry(shape, {
      depth,
      bevelEnabled: true,
      bevelSize: 0.04,
      bevelThickness: 0.02,
      bevelSegments: 2,
      curveSegments: 1,
    })
    // ExtrudeGeometry extrudes along +Z by default. We want thickness
    // along Y (vertical) and the planform in the XZ plane, so rotate.
    geo.rotateX(-Math.PI / 2)
    geo.translate(0, -depth / 2, 0)
    return new THREE.Mesh(geo, mat)
  }

  const addWing = (side) => {
    const wing = buildWingHalf(side, {
      rootChord: 2.1,
      tipChord: 0.9,
      span: 4.85,
      depth: 0.10,
      sweep: 0.30,         // leading edge angled aft so the tip sits slightly behind the root
      mat: matWing,
    })
    wing.position.set(0, 0.08, -0.10)
    wing.rotation.z = -side * 0.04   // subtle dihedral
    g.add(wing)

    // Winglet — small upturned plate at the tip. Reads as "modern airliner-ish"
    // without committing to a full airliner silhouette.
    const wingletGeo = new THREE.BoxGeometry(0.08, 0.55, 0.85)
    const winglet = new THREE.Mesh(wingletGeo, matDark)
    winglet.position.set(side * 4.85, 0.34, -0.10 + 0.30)
    winglet.rotation.z = -side * 0.18
    g.add(winglet)

    // Nav light at the wingtip leading edge
    const nav = new THREE.Mesh(new THREE.SphereGeometry(0.10, 8, 6), side < 0 ? matRed : matGrn)
    nav.position.set(side * 4.85, 0.30, -0.40)
    g.add(nav)
  }
  addWing(-1)
  addWing(+1)

  // Horizontal stabilisers — same single-piece treatment as the main wing.
  const hStabGeo = new THREE.ExtrudeGeometry(
    (() => {
      const s = new THREE.Shape()
      s.moveTo(-1.6, -0.42)
      s.lineTo(1.6, -0.42)
      s.lineTo(1.6, 0.42)
      s.lineTo(-1.6, 0.42)
      s.closePath()
      return s
    })(),
    { depth: 0.09, bevelEnabled: true, bevelSize: 0.025, bevelThickness: 0.015, bevelSegments: 1 }
  )
  hStabGeo.rotateX(-Math.PI / 2)
  hStabGeo.translate(0, -0.045, 0)
  const hStab = new THREE.Mesh(hStabGeo, matWing)
  hStab.position.set(0, 0.09, 2.6)
  g.add(hStab)

  // Vertical stabiliser — slightly tapered for a more realistic profile
  // than a slab box. Wider at the root, narrower at the top.
  const vStabShape = new THREE.Shape()
  vStabShape.moveTo(-0.45, 0)        // root leading edge
  vStabShape.lineTo(0.45, 0)         // root trailing edge
  vStabShape.lineTo(0.20, 1.05)      // tip trailing edge
  vStabShape.lineTo(-0.05, 1.05)     // tip leading edge
  vStabShape.closePath()
  const vStabGeo = new THREE.ExtrudeGeometry(vStabShape, {
    depth: 0.09, bevelEnabled: true, bevelSize: 0.02, bevelThickness: 0.01, bevelSegments: 1,
  })
  vStabGeo.translate(0, 0, -0.045)   // center thickness
  const vStab = new THREE.Mesh(vStabGeo, matWing)
  // ExtrudeGeometry's natural orientation has the shape in XY and depth
  // in Z — exactly what we want for the vertical stab (height in Y,
  // chord in X, thickness in Z).
  vStab.position.set(0, 0.18, 2.6)
  g.add(vStab)

  scene.add(g)
  return scene
}

// Export scene to GLB blob URL (async)
async function buildAircraftGLB() {
  const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js')
  const scene = buildAircraftScene()
  return new Promise((resolve, reject) => {
    new GLTFExporter().parse(
      scene,
      (buf) => resolve(URL.createObjectURL(new Blob([buf], { type: 'model/gltf-binary' }))),
      reject,
      { binary: true }
    )
  })
}

/**
 * GlobeView props (cockpit clusters):
 *   telemetryBarRef — forwardRef handle from TelemetryBar (readouts +
 *                     pilot-input module)
 *
 * Optional. When provided, GlobeView calls `update(r)` on it inside the
 * Cesium preRender callback so the entire UI runs on a SINGLE rAF
 * (Cesium's). interpRows runs ONCE per frame and the result is shared
 * between aircraft pose, camera math, and the bar.
 *
 * The bar lives OUTSIDE the globe-wrap (below it, owned by Dashboard) —
 * this avoids a backdrop-filter:blur rendering on top of a continuously-
 * invalidating WebGL canvas, which was the dominant cost of the earlier
 * overlay layout.
 */
export default function GlobeView({
  rows,
  cursorIndex,
  virtualTimeRef,
  telemetryBarRef,
}) {
  const containerRef  = useRef(null)
  const stateRef      = useRef(null)
  const curRowRef     = useRef(null)
  const trajHdgRef    = useRef(0)
  const trajPitchRef  = useRef(0)
  // Smoothed copy of the telemetry _pitchDeg. Used for the model's
  // attitude (matches the HUD), kept separate from trajPitchRef which
  // tracks trajectory slope.
  const attitudePitchRef = useRef(0)
  // Smoothed copy of telemetry _rollDeg. Without this the raw row
  // value goes straight into the orientation HPR each frame, and on
  // noisy logs the wings visibly jitter every few frames.
  const attitudeRollRef = useRef(0)
  // Smoothed altitude. Telemetry _altitude often has small per-row noise
  // that interpRows linearly interpolates between samples — this puts
  // tiny vertical wiggles on the aircraft position. Without smoothing,
  // the camera target (which IS smoothed via smooth.pos) lags, and the
  // aircraft visibly bobs up-down between frames against the camera.
  // Smoothing the altitude HERE and feeding the same value to both
  // aircraft entity and camera target locks them together visually.
  // Initial null → seeded from first row's alt to avoid a jump from 0.
  const smoothAltRef = useRef(null)
  // Slow EMA on the auto chase-distance target. The raw formula
  // `spdMs * 5 + alt * 1.5 + 150` is sensitive to GPS speed noise on a
  // per-frame basis — even with smoothed altitude, a 1 m/s speed spike
  // bumps the target by 5 m, and the camera following directly turns
  // that into a visible "zoom-in / zoom-out" between frames. EMA-smoothing
  // the target itself filters those spikes without affecting how the
  // camera responds to real speed/altitude changes (climb-out, descent).
  const smoothTargetDistRef = useRef(null)

  // ── Path-following aircraft pose (cosmetic / mocked) ─────────────────
  // Position + heading + pitch + roll are derived from the smoothed
  // pathPositions curve, NOT from telemetry. Telemetry altitude/pitch/
  // roll have per-sample noise that visibly jitters the model even after
  // EMA smoothing. This pose model treats the path as ground truth:
  //   - position: lerp along consecutive pathPositions by fractional idx
  //   - heading: tangent direction of the path at the cursor
  //   - pitch: slope of the path (rise vs run) over a small window
  //   - roll: simulated bank, derived from heading-change rate
  // Since position and orientation come from the SAME smooth curve,
  // there is no relative motion between aircraft and path — the bob,
  // wing-jitter, and pitch-snap that telemetry-driven attitude caused
  // are all gone by construction.
  const aircraftPosRef = useRef(null)
  const aircraftHdgRef = useRef(0)    // compass degrees
  const aircraftPitchRef = useRef(0)  // degrees, +up
  const aircraftRollRef = useRef(0)   // degrees, +right wing down
  // Terrain elevation (m, ellipsoid) sampled at the launch point. Log
  // altitudes are AGL / relative-to-launch, so we add this so the flight
  // sits on top of the 3D terrain instead of at sea level (underground).
  // Starts 0 (flat-ellipsoid equivalent); set once terrain sampling resolves.
  const baseElevRef = useRef(0)
  // Absolute ellipsoid altitude for a telemetry row = launch-terrain elevation
  // (baseElevRef — 0 until terrain sampling resolves, then updated in place) +
  // the row's home-relative / AGL altitude. Signed, NOT clamped to >=0: with 3D
  // terrain a flight can legitimately drop below its launch elevation (diving
  // off a rim into a canyon) and the aircraft should follow it down.
  // Defined at COMPONENT scope — not inside the scene-building effect — so the
  // camera-mode handlers (toggleAuto / ensureManual) can share it too; they
  // previously referenced it out of the effect's scope and threw
  // "absAlt is not defined" on every camera auto/manual toggle on a GPS flight.
  const absAlt = (row) =>
    baseElevRef.current + (Number.isFinite(row['Alt(m)']) ? row['Alt(m)'] : 0)
  const autoRef       = useRef(true)
  const glbUrlRef     = useRef(null)
  const [autoMode, setAutoMode] = useState(true)
  // Active camera view (one of CAMERA_VIEWS keys). Re-rendered through
  // React so the button-row's active state stays in sync with the
  // runtime view; the per-frame camera block reads from cameraViewRef
  // instead of `cameraView` to avoid a closure-staleness footgun.
  const [cameraView, setCameraView] = useState(() => parseCameraViewFromUrl() ?? 'chase')
  const cameraViewRef = useRef(cameraView)
  useEffect(() => { cameraViewRef.current = cameraView }, [cameraView])
  // While > performance.now(), the vt-watcher rAF keeps requesting Cesium
  // renders even when playback is paused, so a camera-view transition blend
  // (and the cinematic trailing ease into it) animates to completion instead
  // of freezing on the first painted frame. Set by the view-picker buttons.
  const camAnimUntilRef = useRef(0)
  // FPS overlay, opt-in via `?fps=1`. Not shown unless explicitly enabled.
  const fpsEnabled = useMemo(() => {
    if (typeof window === 'undefined') return false
    try { return new URLSearchParams(window.location.search).get('fps') === '1' }
    catch { return false }
  }, [])
  const [fps, setFps] = useState(0)
  const fpsEnabledRef = useRef(fpsEnabled)
  useEffect(() => { fpsEnabledRef.current = fpsEnabled }, [fpsEnabled])

  const gpsRows = useMemo(() => rows.filter(r => r._lat != null && r._lon != null), [rows])

  // Polyline points use a SUBSET of gpsRows. The blackbox mapper produces
  // ~7000 rows per log (every main frame interpolated linearly between
  // adjacent GPS frames so the aircraft moves smoothly per frame). That
  // density is great for the live aircraft entity but feeds Catmull-Rom
  // smoothing in the path polyline a problem set: subtle GPS noise
  // between adjacent frames + tight point spacing → tiny S-curves at
  // every GPS-frame boundary, visible as waves on the path.
  // Downsample to ~600 points (matches the original GPS rate) so the
  // smoother sees coarse waypoints and produces a clean curve.
  // Radio (EdgeTX) logs deliver a fresh GPS fix only every ~9 s while
  // rows tick at 0.5 s — 18 duplicate positions per fix. Feeding those
  // duplicates to the smoother degenerates the path into straight
  // chords with pointed corners. Sparse logs instead use the DISTINCT
  // fixes as waypoints and reconstruct curvature from the logged
  // heading/speed (hermitePathGeodetic). Dense logs (blackbox — the
  // mapper interpolates per row; classic 1 Hz EdgeTX GPS) keep the
  // original pipeline byte-identical.
  const gpsCadence = useMemo(() => analyzeGpsCadence(gpsRows), [gpsRows])
  const pathRows = useMemo(() => {
    if (gpsCadence.sparse) return dedupeFixes(gpsRows)
    const target = 600
    const stride = Math.max(1, Math.floor(gpsRows.length / target))
    if (stride === 1) return gpsRows
    const out = []
    for (let i = 0; i < gpsRows.length; i += stride) out.push(gpsRows[i])
    // Always include the final row so the path doesn't end short.
    if (out[out.length - 1] !== gpsRows[gpsRows.length - 1]) {
      out.push(gpsRows[gpsRows.length - 1])
    }
    return out
  }, [gpsRows, gpsCadence])

  useEffect(() => {
    if (!containerRef.current || gpsRows.length < 2) return

    const viewer = new Cesium.Viewer(containerRef.current, {
      geocoder: false, homeButton: false, sceneModePicker: false,
      navigationHelpButton: false, animation: false, timeline: false,
      baseLayerPicker: false, fullscreenButton: false,
      selectionIndicator: false, infoBox: false,
      // No default base layer. Cesium's default is Bing imagery via Cesium
      // ion, which we removed again below anyway — but its request still
      // went out to api.cesium.com on every globe load (401 without a token,
      // "Request has failed. Status Code: 401" in the console).
      baseLayer: false,
    })

    // Cesium's Viewer picks on click (select an entity) and double-click
    // (track it). We use neither: there's no info box, and trackedEntity is
    // deliberately avoided (see releaseAuto below). The pick itself could
    // throw inside Cesium — "Invalid array length" in
    // createPotentiallyVisibleSet (Sentry RC-LOG-VIEWER-X) — straight to
    // window.onerror. Remove both handlers.
    viewer.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_CLICK)
    viewer.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK)

    // Anti-aliasing: bump MSAA from Cesium's default 4 to 8 and enable
    // the FXAA post-pass. The combination came out clearly best in a
    // side-by-side review of the 1px flight-path polyline against a
    // satellite-imagery backdrop: MSAA8 alone still left visible
    // step-aliasing on shallow-angle path segments, FXAA alone slightly
    // softened those but at the cost of fuzzing surrounding imagery
    // detail; together they cancel the line aliasing without obvious
    // softness. Cost is modest — MSAA8 is supported on essentially
    // every laptop GPU released after 2014, and FXAA is a single
    // fullscreen-shader pass.
    viewer.scene.msaaSamples = 8
    if (viewer.scene.postProcessStages?.fxaa) {
      viewer.scene.postProcessStages.fxaa.enabled = true
    }

    // ── Render fidelity ───────────────────────────────────────────────────────
    // Draw at the display's NATIVE pixel resolution. Cesium's default
    // (`useBrowserRecommendedResolution = true`) renders at CSS pixels and
    // ignores devicePixelRatio, so on a HiDPI / Retina screen the globe is
    // drawn at 1x and upscaled — the single biggest source of "soft" globe.
    // false = honour devicePixelRatio = crisp. Affordable because
    // requestRenderMode means we only paint on demand, not every frame.
    viewer.useBrowserRecommendedResolution = false
    // High-detail tiles (SSE 1.5 ≈ 1.8x the tiles of the default 2) — owner's
    // call: keep fidelity high and let the cache layers absorb the cost.
    viewer.scene.globe.maximumScreenSpaceError = 1.5
    // Tile residency: the default in-memory cache (100 tiles) is far too small
    // for a terrain scene — orbiting the camera evicted the tiles behind you,
    // so every turn re-fetched and re-decoded them ("tiles always loading").
    // 900 keeps the whole neighbourhood resident at SSE 1.5 (~a few hundred MB
    // GPU worst-case, fine on WebGL2-class hardware). preloadSiblings fetches
    // the tiles just outside the view cone so a camera turn lands on warm
    // tiles.
    viewer.scene.globe.tileCacheSize = 900
    viewer.scene.globe.preloadSiblings = true
    // Both tile hosts are HTTP/2 — lift Cesium's conservative 6-per-server
    // request cap so initial fills and turn-arounds complete faster.
    Cesium.RequestScheduler.requestsByServer['services.arcgisonline.com:443'] = 18
    Cesium.RequestScheduler.requestsByServer['elevation3d.arcgis.com:443'] = 18

    const cc = viewer.cesiumWidget?.creditContainer
    if (cc) cc.style.display = 'none'

    // ── Performance defaults ──────────────────────────────────────────────────
    // 1) `requestRenderMode = true` makes Cesium repaint ONLY when a render
    //    has been explicitly requested. Combined with the vt-watcher rAF
    //    below (which triggers a render whenever virtualTimeRef advances),
    //    this drops the GPU cost to zero on a paused log and stops the
    //    flat-out repaint we were doing during normal playback even when
    //    the scene was visually static between frames. Camera input and
    //    imagery-tile loads auto-trigger renders via Cesium's own listeners.
    // 2) `maximumRenderTimeChange = Infinity` disables Cesium's clock-based
    //    auto-render — our vt watcher is the single source of truth for
    //    when to draw, so we don't want the internal clock racing it.
    // 3) Sky atmosphere is back ON (owner request): at chase-camera
    //    altitudes the horizon is in frame constantly, and a black void
    //    above the terrain reads as broken. With requestRenderMode
    //    limiting how often we draw, the scattering pass is affordable.
    //    Fog stays off — it mainly softens distant terrain and costs a
    //    full-scene pass.
    viewer.scene.requestRenderMode = true
    viewer.scene.maximumRenderTimeChange = Infinity
    viewer.scene.fog.enabled = false
    viewer.scene.skyAtmosphere.show = true
    viewer.scene.globe.showGroundAtmosphere = true

    // Sun-based shading + the sun ANGLE. Pin the clock so the light stays warm
    // and consistent (the default would track the real "now"). The aircraft and
    // path use time-independent CallbackProperties, so freezing the clock only
    // fixes the sun — it doesn't touch playback.
    //
    // Critically: place the sun at ~local mid-afternoon at the FLIGHT'S
    // longitude, not a fixed UTC instant. The old fixed 21:30Z was afternoon
    // only in the Americas; for an Asian / Indian flight that's ~3 a.m. local,
    // so the atmosphere rendered a black NIGHT sky. Local solar time ≈
    // UTC + lon/15, so for local ~13:00 we want UTC = 13 - lon/15. 13:00 (vs
    // the old 15:00) keeps the sun HIGH so the aircraft's TOP — the surface the
    // chase/cinematic cameras look down on — stays lit instead of falling into
    // shadow and reading black, while the slight off-noon angle still gives the
    // body a real light→dark gradient down its sides.
    viewer.scene.globe.enableLighting = true
    const sunLon = gpsRows.length ? gpsRows[0]._lon : 0
    let sunUtcH = (13 - sunLon / 15) % 24
    if (sunUtcH < 0) sunUtcH += 24
    const sunHH = Math.floor(sunUtcH)
    const sunMM = Math.floor((sunUtcH - sunHH) * 60)
    viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
      `2024-09-15T${String(sunHH).padStart(2, '0')}:${String(sunMM).padStart(2, '0')}:00Z`,
    )

    // Disable inertia — zoom/pan/orbit should stop the instant the user releases input
    const ssc = viewer.scene.screenSpaceCameraController
    ssc.inertiaSpin = 0
    ssc.inertiaTranslate = 0
    ssc.inertiaZoom = 0

    viewer.imageryLayers.removeAll()
    Cesium.ArcGisMapServerImageryProvider
      .fromUrl('https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer')
      .then(p => viewer.imageryLayers.addImageryProvider(p))
      .catch((err) => {
        // OpenStreetMapImageryProvider has NO .fromUrl() — it's a plain
        // constructor. The old .fromUrl() call threw a TypeError, so whenever
        // ArcGIS imagery failed (blocked origin, outage, rate limit) the globe
        // was left with no imagery at all — a black sphere. Construct it
        // directly so the fallback actually works.
        console.warn('ArcGIS imagery failed, falling back to OSM:', err?.message)
        try {
          viewer.imageryLayers.addImageryProvider(
            new Cesium.OpenStreetMapImageryProvider({ url: 'https://tile.openstreetmap.org/' }),
          )
        } catch (e2) {
          console.error('OSM imagery fallback failed:', e2?.message)
        }
      })

    // ── Flight path: FM-coloured past + faded gray future ────────────────
    // Thin (1 px) polyline rendered at the SMOOTHED vertex density so
    // it follows the same Catmull-Rom curve the aircraft path-following
    // pose uses. Same arc visually = no shading mismatch between
    // aircraft trajectory and the line drawn behind it. Each smoothed
    // vertex carries its own colour so the past/future split is sharp.
    //
    // Performance balance: rendering at 4800 verts (smoothed) is more
    // GPU work per frame than rendering at 600 (raw), but the line is
    // now 1 px wide (was 3 px) which dramatically cuts pixel coverage,
    // AND the rebuild trigger is held at pathRow granularity so the
    // primitive is reconstructed only ~4×/sec at 1× playback (one
    // rebuild per pathRow boundary cross), not 30×/sec.
    // Sparse logs get more subdivisions per (much longer) fix-to-fix
    // segment; the (n-1)*steps+1 length invariant holds either way, so
    // every downstream index mapping is untouched.
    const SMOOTH_STEPS = gpsCadence.sparse ? 24 : 8
    // absAlt (absolute ellipsoid altitude per row) is defined at COMPONENT
    // scope near baseElevRef so the camera-mode handlers can share it; it
    // reads baseElevRef.current at call time, so behaviour here is unchanged.
    const computePathPositions = () =>
      gpsCadence.sparse
        ? hermitePathGeodetic(pathRows, SMOOTH_STEPS, absAlt)
            .map(p => Cesium.Cartesian3.fromDegrees(p.lon, p.lat, p.alt))
        : catmullRomSmooth(
            pathRows.map(r => Cesium.Cartesian3.fromDegrees(r._lon, r._lat, absAlt(r))),
            SMOOTH_STEPS,
          )
    const pathPositions = computePathPositions()
    // Recompute pathPositions IN PLACE (same length) so every downstream
    // reference — aircraft-pose interpolation, camera follow, path primitive
    // — picks up the new heights without rebinding the array.
    const rebuildPathPositions = () => {
      const fresh = computePathPositions()
      for (let i = 0; i < pathPositions.length; i++) pathPositions[i] = fresh[i]
    }
    const FM_LINE_WIDTH = 1
    const FUTURE_COLOR = Cesium.Color.fromCssColorString('#bdbdbd')

    // Pre-compute FM colour per smoothed-position index. Each pathRow
    // generates SMOOTH_STEPS smoothed positions; the FM mode of that
    // pathRow's segment determines all SMOOTH_STEPS colours.
    const pathFmColors = new Array(pathPositions.length)
    {
      let segStart = 0
      let prevFM = pathRows[0]?.FM || 'UNKNOWN'
      const fillSeg = (endRowIdx) => {
        const color = Cesium.Color.fromCssColorString(fmColor(prevFM))
        const lo = segStart * SMOOTH_STEPS
        const hi = Math.min(pathPositions.length, endRowIdx * SMOOTH_STEPS + 1)
        for (let j = lo; j < hi; j++) pathFmColors[j] = color
      }
      for (let i = 1; i < pathRows.length; i++) {
        const fm = pathRows[i].FM || 'UNKNOWN'
        if (fm !== prevFM) {
          fillSeg(i)
          segStart = i - 1
          prevFM = fm
        }
      }
      fillSeg(pathRows.length - 1)
      const fallback = Cesium.Color.fromCssColorString(fmColor('UNKNOWN'))
      for (let i = 0; i < pathFmColors.length; i++) {
        if (!pathFmColors[i]) pathFmColors[i] = fallback
      }
    }

    // tubeFracIdxRef tracks the FRACTIONAL position within the smoothed
    // pathPositions array — used by updateAircraftPose for sub-step
    // lerping (smooth aircraft motion). tubeRowIdxRef tracks the
    // INTEGER index into pathRows (and equivalently pathRowPositions /
    // pathRowFmColors) — used to decide where the past/future colour
    // split lands on the rendered polyline.
    const tubeFracIdxRef = { current: 0 }
    const tubeRowIdxRef = { current: 0 }
    const updateTubeIdx = () => {
      const vt = virtualTimeRef?.current ?? rows[0]._tSec
      let lo = 0, hi = pathRows.length - 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (pathRows[mid]._tSec < vt) lo = mid + 1
        else hi = mid
      }
      let smoothFrac
      if (lo === 0) {
        smoothFrac = 0
        tubeRowIdxRef.current = 0
      } else {
        const t0 = pathRows[lo - 1]._tSec
        const t1 = pathRows[lo]._tSec
        const frac = t1 > t0 ? (vt - t0) / (t1 - t0) : 0
        const clamped = frac < 0 ? 0 : frac > 1 ? 1 : frac
        smoothFrac = (lo - 1) * SMOOTH_STEPS + clamped * SMOOTH_STEPS
        tubeRowIdxRef.current = Math.min(pathRows.length - 1, lo - 1)
      }
      const maxIdx = pathPositions.length - 1
      tubeFracIdxRef.current = Math.min(maxIdx, smoothFrac)
    }
    updateTubeIdx()

    // ── Path-following aircraft pose update ──────────────────────────────
    // Reused scratch buffers to avoid allocating per frame.
    const _scratchPos = new Cesium.Cartesian3()
    const _scratchA = new Cesium.Cartesian3()
    const _scratchB = new Cesium.Cartesian3()
    const _scratchEnu = new Cesium.Cartesian3()
    const _scratchM4 = new Cesium.Matrix4()
    const _scratchM4Inv = new Cesium.Matrix4()
    // Sub-vertex lerped behind/ahead positions — must be CONTINUOUS in
    // fracIdx, otherwise the tangent direction snaps every time fracIdx
    // crosses an integer (≈ every 250 ms at 1× playback) and the EMA on
    // hdg/pitch chases the step, producing visible ~3 px wingtip wobble
    // every few frames.
    const _scratchBehind = new Cesium.Cartesian3()
    const _scratchAhead = new Cesium.Cartesian3()
    // Window size (in smoothed-position indices) for tangent + slope
    // calculations. Bigger = smoother but laggier; ~0.5s at typical
    // playback should be plenty for a stable, smooth attitude.
    const POSE_WINDOW = 6
    // EMA-only gating: position is deterministic from fracIdx so always
    // recompute it. Heading / pitch / roll use EMA smoothing and must
    // step exactly once per playback advance, otherwise extra Cesium
    // renders (imagery loads, camera input) over-converge them.
    let lastEmaVt = null
    const updateAircraftPose = () => {
      const fracIdx = tubeFracIdxRef.current
      const i = Math.floor(fracIdx)
      const f = fracIdx - i
      const lastIdx = pathPositions.length - 1
      const i0 = Math.max(0, Math.min(i, lastIdx))
      const i1 = Math.max(0, Math.min(i + 1, lastIdx))

      // Position: lerp between two adjacent smoothed points.
      Cesium.Cartesian3.lerp(pathPositions[i0], pathPositions[i1], f, _scratchPos)
      if (!aircraftPosRef.current) aircraftPosRef.current = new Cesium.Cartesian3()
      Cesium.Cartesian3.clone(_scratchPos, aircraftPosRef.current)

      // Tangent endpoints — sub-vertex interpolated so they advance
      // CONTINUOUSLY with fracIdx. Previously these were `pathPositions[i ±
      // POSE_WINDOW]` which snapped at integer i; the snap re-introduced
      // exactly the per-step orientation discontinuity the EMA was
      // supposed to mask, manifesting as a few-pixel wingtip wobble every
      // smoothed-position crossing (~once every 250 ms at 1× playback).
      const behindFrac = Math.max(0, fracIdx - POSE_WINDOW)
      const aheadFrac  = Math.min(lastIdx, fracIdx + POSE_WINDOW)
      const bI0 = Math.max(0, Math.min(Math.floor(behindFrac), lastIdx))
      const bI1 = Math.max(0, Math.min(bI0 + 1, lastIdx))
      const bF  = behindFrac - bI0
      const aI0 = Math.max(0, Math.min(Math.floor(aheadFrac), lastIdx))
      const aI1 = Math.max(0, Math.min(aI0 + 1, lastIdx))
      const aF  = aheadFrac - aI0
      Cesium.Cartesian3.lerp(pathPositions[bI0], pathPositions[bI1], bF, _scratchBehind)
      Cesium.Cartesian3.lerp(pathPositions[aI0], pathPositions[aI1], aF, _scratchAhead)
      const behind = _scratchBehind
      const ahead = _scratchAhead

      // ECEF delta → local ENU at `behind` so we can pull heading from
      // east/north components and pitch from up/horizontal.
      Cesium.Cartesian3.subtract(ahead, behind, _scratchA)
      Cesium.Transforms.eastNorthUpToFixedFrame(behind, undefined, _scratchM4)
      Cesium.Matrix4.inverseTransformation(_scratchM4, _scratchM4Inv)
      Cesium.Matrix4.multiplyByPointAsVector(_scratchM4Inv, _scratchA, _scratchEnu)
      const east = _scratchEnu.x, north = _scratchEnu.y, up = _scratchEnu.z
      const horiz = Math.hypot(east, north)
      if (horiz > 0.5) {
        // Gate the EMA-based heading / pitch / roll updates on actual
        // playback advance. Position above is deterministic from vt so
        // it's always fresh; these EMAs are NOT and will over-converge
        // if Cesium fires extra preUpdate events at the same vt
        // (imagery loads, camera input, internal events). Skipping the
        // EMA step on a same-vt frame keeps the orientation stable.
        const vt = virtualTimeRef?.current ?? rows[0]._tSec
        if (vt === lastEmaVt) return
        lastEmaVt = vt

        // Heading: compass-CW-from-north. atan2(east, north) gives that.
        const newHdg = ((Math.atan2(east, north) * 180 / Math.PI) + 360) % 360
        const dHdg = ((newHdg - aircraftHdgRef.current + 540) % 360) - 180
        aircraftHdgRef.current = (aircraftHdgRef.current + dHdg * 0.20 + 360) % 360

        // Pitch: rise / run, in degrees.
        const newPitch = Math.atan2(up, horiz) * 180 / Math.PI
        aircraftPitchRef.current += (newPitch - aircraftPitchRef.current) * 0.10

        // Roll: derived from PATH CURVATURE, not from `dHdg / dt`.
        // The previous version computed bank from the per-frame
        // heading-EMA delta divided by the vt delta; with rAF cadence
        // varying 2.5–100 ms in the wild, that ratio swung 40× between
        // frames and the resulting target roll oscillated visibly even
        // with 0.08 EMA smoothing. (Confirmed via burst-extract from
        // flicker_retained.mp4 — wing-bank angle alternated every
        // ~33 ms between heavy-right and near-level on a steady cruise.)
        //
        // New approach: split the existing behind/ahead window into
        // two halves (behind→mid, mid→ahead) using the same scratch
        // ENU frame, compute the heading at each half, and use the
        // heading change between them as a pure-geometric "how sharply
        // is the path turning here" signal. No time involved → no
        // dt-noise. EMA still smooths transient curve discontinuities.
        Cesium.Cartesian3.subtract(_scratchPos, behind, _scratchA)
        Cesium.Matrix4.multiplyByPointAsVector(_scratchM4Inv, _scratchA, _scratchEnu)
        const hEarly = Math.atan2(_scratchEnu.x, _scratchEnu.y) * 180 / Math.PI
        Cesium.Cartesian3.subtract(ahead, _scratchPos, _scratchA)
        Cesium.Matrix4.multiplyByPointAsVector(_scratchM4Inv, _scratchA, _scratchEnu)
        const hLate = Math.atan2(_scratchEnu.x, _scratchEnu.y) * 180 / Math.PI
        const dHdgWindow = ((hLate - hEarly + 540) % 360) - 180
        // Gain 1.5: a 30° turn over the full window (~1 s of flight at
        // typical playback) reads as 45° → clamped to ±35° max bank.
        const targetRoll = Math.max(-35, Math.min(35, dHdgWindow * 1.5))
        aircraftRollRef.current += (targetRoll - aircraftRollRef.current) * 0.08
      }
    }
    updateAircraftPose()

    // Single-polyline path Primitive. Recreate when the cursor
    // crosses a smoothed-position boundary; throttle to 30Hz.
    let pathPrimitive = null
    let pathPrimIdx = -1
    let lastPathUpdateMs = 0
    // 10Hz throttle is preserved as a safety net but in practice it
    // rarely fires now: the cursor-row index changes only when playback
    // crosses a pathRow boundary (~250 ms at 1× playback), so rebuilds
    // happen 4× per second naturally. Earlier the smoothed-position
    // index changed every ~31 ms which forced the throttle to do real
    // work. Net effect: ~8× fewer rebuilds, each ~8× cheaper (600 verts
    // not 4800).
    const PATH_UPDATE_THROTTLE_MS = 100
    const buildPathColors = (cursorRowIdx) => {
      // cursorRowIdx is in pathRow space (0..pathRows.length-1).
      // Map to smoothed-vertex space for the colour split: every
      // pathRow contributes SMOOTH_STEPS smoothed vertices, so the
      // smoothed index where past meets future is rowIdx × SMOOTH_STEPS.
      // Holding the trigger at row granularity means we only rebuild
      // ~4×/sec at 1× playback, but the line itself stays smooth.
      const splitSmoothIdx = cursorRowIdx * SMOOTH_STEPS
      const out = new Array(pathPositions.length)
      for (let i = 0; i < out.length; i++) {
        out[i] = i < splitSmoothIdx ? pathFmColors[i] : FUTURE_COLOR
      }
      return out
    }
    const buildPathPrimitive = (cursorRowIdx) => {
      const colors = buildPathColors(cursorRowIdx)
      return new Cesium.Primitive({
        geometryInstances: new Cesium.GeometryInstance({
          geometry: new Cesium.PolylineGeometry({
            positions: pathPositions,
            width: FM_LINE_WIDTH,
            colors,
            colorsPerVertex: true,
            vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT,
          }),
        }),
        appearance: new Cesium.PolylineColorAppearance({
          translucent: false,
        }),
        asynchronous: false,
        releaseGeometryInstances: false,
      })
    }
    const updatePathPrimitive = () => {
      const i = tubeRowIdxRef.current
      if (i === pathPrimIdx) return
      const nowMs = performance.now()
      if (nowMs - lastPathUpdateMs < PATH_UPDATE_THROTTLE_MS) return
      lastPathUpdateMs = nowMs
      pathPrimIdx = i
      // Build + add the NEW primitive first, then remove the old one.
      // The previous order (remove-then-add) created a one-frame gap
      // where no path was rendered, perceptible as a flicker every
      // 100ms during playback.
      const newPrim = buildPathPrimitive(i)
      viewer.scene.primitives.add(newPrim)
      const oldPrim = pathPrimitive
      pathPrimitive = newPrim
      if (oldPrim) {
        try { viewer.scene.primitives.remove(oldPrim) } catch (_) {}
      }
    }
    // Build first version with cursor at start (everything is future).
    pathPrimitive = buildPathPrimitive(0)
    viewer.scene.primitives.add(pathPrimitive)
    pathPrimIdx = 0

    const addDot = (r, color) => viewer.entities.add({
      // Ground markers clamp to the terrain surface (height ignored) so
      // they sit on the 3D terrain at the launch / landing point.
      position: Cesium.Cartesian3.fromDegrees(r._lon, r._lat, 0),
      point: { pixelSize: 9, color: Cesium.Color.fromCssColorString(color), outlineColor: Cesium.Color.WHITE, outlineWidth: 2, disableDepthTestDistance: Infinity, heightReference: Cesium.HeightReference.CLAMP_TO_GROUND },
    })
    addDot(gpsRows[0], '#9ece6a')
    addDot(gpsRows[gpsRows.length - 1], '#f7768e')

    // ── 3D aircraft model ──────────────────────────────────────────────────────
    // Fly a proper GA aircraft (public/models/plane.glb — the Cessna-style
    // single from the Nanawing asset library: one PBR material + textures,
    // ~0.57 MB, ~11 m span). Same axis convention as the old UAV wing
    // (fuselage on Z, wings on X, +Y up), so the HPR math below applies.
    // Falls back to the procedural GLB if the file is missing (e.g. desktop
    // builds pre-asset-sync).
    const EXTERNAL_MODEL_URL = './models/plane.glb'
    let cancelled = false
    let aircraftEntity = null

    // ── 3D terrain ────────────────────────────────────────────────────────────
    // ArcGIS world elevation — matches the ArcGIS World Imagery above and
    // needs no Cesium-ion token. Log altitudes are AGL / relative-to-launch,
    // so once the provider loads we sample the launch-point ground elevation
    // and lift the entire flight onto the terrain (baseElevRef). If anything
    // fails we fall back to the flat ellipsoid so the flight never ends up
    // buried under the ground.
    const applyBaseElevation = (elev) => {
      if (!Number.isFinite(elev) || elev === baseElevRef.current) return
      baseElevRef.current = elev
      rebuildPathPositions()
      // Swap in a path primitive built from the lifted positions.
      const fresh = buildPathPrimitive(pathPrimIdx < 0 ? 0 : pathPrimIdx)
      viewer.scene.primitives.add(fresh)
      const old = pathPrimitive
      pathPrimitive = fresh
      if (old) { try { viewer.scene.primitives.remove(old) } catch (_) {} }
      updateAircraftPose()
      viewer.scene.requestRender()
    }
    Cesium.ArcGISTiledElevationTerrainProvider
      .fromUrl('https://elevation3d.arcgis.com/arcgis/rest/services/WorldElevation3D/Terrain3D/ImageServer')
      .then(async (tp) => {
        if (cancelled) return
        viewer.scene.terrainProvider = tp
        try {
          const launch = Cesium.Cartographic.fromDegrees(gpsRows[0]._lon, gpsRows[0]._lat)
          const [s] = await Cesium.sampleTerrainMostDetailed(tp, [launch])
          if (cancelled) return
          if (s && Number.isFinite(s.height)) applyBaseElevation(s.height)
          else viewer.scene.terrainProvider = new Cesium.EllipsoidTerrainProvider()
        } catch (_) {
          if (!cancelled) viewer.scene.terrainProvider = new Cesium.EllipsoidTerrainProvider()
        }
      })
      .catch(() => { /* provider failed to load — stays on the flat ellipsoid */ })

    fetch(EXTERNAL_MODEL_URL, { method: 'HEAD' })
      .then(res => (res.ok ? EXTERNAL_MODEL_URL : buildAircraftGLB()))
      .catch(() => buildAircraftGLB())
      .then(url => {
      if (cancelled) { if (url.startsWith('blob:')) URL.revokeObjectURL(url); return }
      glbUrlRef.current = url

      // Reusable scratch for fallback aircraft position (when ref is
      // null on first frame, before updateAircraftPose has run).
      const _acFallbackPos = new Cesium.Cartesian3()
      const _acHpr = new Cesium.HeadingPitchRoll()
      aircraftEntity = viewer.entities.add({
        // Position + orientation come from the path-following pose
        // (aircraftPosRef / Hdg/Pitch/RollRef), updated each frame in
        // preRender from the smoothed path geometry. Telemetry pitch /
        // roll / altitude noise no longer reach the model.
        //
        // CRITICAL: properly populate the `result` parameter Cesium
        // passes in. Cesium consumers (model visualizer, picking) may
        // reuse the `result` reference instead of the returned value;
        // a callback that returns its own ref without mutating result
        // leaves them reading whatever stale Cartesian3 sat in `result`
        // from a previous evaluation — visible as a one-frame backward
        // jump in aircraft position every few frames.
        position: new Cesium.CallbackProperty((_time, result) => {
          const src = aircraftPosRef.current ||
            Cesium.Cartesian3.fromDegrees(
              gpsRows[0]._lon, gpsRows[0]._lat, 0, undefined, _acFallbackPos,
            )
          return Cesium.Cartesian3.clone(src, result)
        }, false),
        orientation: new Cesium.CallbackProperty((_time, result) => {
          const pos = aircraftPosRef.current ||
            Cesium.Cartesian3.fromDegrees(
              gpsRows[0]._lon, gpsRows[0]._lat, 0, undefined, _acFallbackPos,
            )
          // Heading: compass-CW-from-north → +π/2 offset. Pitch/roll signs
          // negated — these were all tuned for the legacy wing (nose -X in
          // the Cesium model frame). The Cessna GLB is nose +X, so we spin
          // the mesh 180° about its up axis via MODEL_NOSE_FIX (see the
          // constant's note) to face it forward; that correction leaves the
          // HPR attitude untouched, so these three lines stay as-is.
          _acHpr.heading = aircraftHdgRef.current * D2R + Math.PI / 2
          _acHpr.pitch = -aircraftPitchRef.current * D2R
          _acHpr.roll = -aircraftRollRef.current * D2R
          // Capture the return value, not `result`: when getValue is called
          // without a result scratch (picking, __viewerState, __noseCheck),
          // Cesium returns a fresh quaternion and leaves `result` undefined.
          const q = Cesium.Transforms.headingPitchRollQuaternion(
            pos, _acHpr, undefined, undefined, result,
          )
          // v_world = Q_hpr · (nose-fix · v_local): post-multiply so the
          // 180° spin happens in the mesh's own frame.
          return Cesium.Quaternion.multiply(q, MODEL_NOSE_FIX, q)
        }, false),
        model: {
          uri: url,
          // Keep the wing readable at far chase distance. minimumPixelSize
          // was previously disabled because sub-pixel smooth.dist jitter made
          // the distance-driven scale "breathe"; the camera-distance smoothing
          // is monotonic now (and we no longer use trackedEntity, so the old
          // bounding-sphere fly-away is moot), and a modest on-screen floor is
          // worth far more than a ~15px speck at 700m chase.
          minimumPixelSize: 90,
          maximumScale: 8000,
          // Moderate lift on the sun contribution so the lit (top) surfaces
          // read bright against terrain without washing to flat white.
          lightColor: new Cesium.Cartesian3(1.5, 1.5, 1.5),
          // NO silhouette. Cesium's silhouette render path renders the model
          // in a separate pass and, combined with the dark outline colour we
          // used, made the aircraft read as a dark navy fill. Dropping it lets
          // the lit white/green livery + nav lights stand out on their own.
          //
          // Shade floor is baked into the GLB material itself: emissiveFactor
          // (0.5) × emissiveTexture (= the base-colour atlas). So every face
          // emits a fraction of its OWN colour — the white body never drops
          // below light-grey and the green trim never goes black, at any
          // camera angle or in a shaded canyon — while the sun still paints
          // the brighter top and a soft light→dark gradient. This lives in the
          // material (not a runtime CustomShader) on purpose: the Entity
          // ModelVisualizer wipes primitive.customShader every frame, but
          // never touches the GLB material. See scripts note / bake_emissive.
        },
      })

      // ── Wingtip strobes — Cesium point primitives that flash like real
      // anti-collision lights. Position is derived from the aircraft's
      // current pose each frame; color + size are modulated by a strobe
      // pulse with a 0.35 baseline (steady-on position light) and a sharp
      // spike to 1.0 every 1.1 s. Port and starboard are 250 ms out of
      // phase so the flashes alternate.
      //
      // Offsets are in CESIUM's model frame, Cesium(x,y,z) = glTF(z,x,y), and
      // are transformed by the SAME nose-fixed orientation as the model (so
      // they ride the actual wingtips). In that corrected frame the nose is
      // forward and up is +Z; by the right-hand rule the right/starboard wing
      // is at −Y and the left/port wing at +Y. The wingtip verts (measured
      // from the GLB mesh) sit at glTF (±5.5, 2.19, 0.33) → Cesium (0.33,
      // ±5.5, 2.19); the 2.19 up-offset keeps the lights near the top of the
      // high wing. Aviation rule: PORT = left = RED, STARBOARD = right = GREEN.
      const LEFT_WT  = new Cesium.Cartesian3(0.33,  5.5, 2.19) // port  → red
      const RIGHT_WT = new Cesium.Cartesian3(0.33, -5.5, 2.19) // starboard → green
      // Direct refs to the aircraft pose state — strobe positions read
      // these instead of chaining through ac.position.getValue, which
      // had a sub-frame timing skew that drifted the strobes off the
      // wingtips for a single frame every ~333 ms.
      const strobePoseRefs = {
        posRef: aircraftPosRef,
        hdgRef: aircraftHdgRef,
        pitchRef: aircraftPitchRef,
        rollRef: aircraftRollRef,
      }
      const leftStrobe = addWingtipStrobe(viewer, strobePoseRefs, LEFT_WT,
                       Cesium.Color.fromCssColorString('#ff2020'), 0)
      const rightStrobe = addWingtipStrobe(viewer, strobePoseRefs, RIGHT_WT,
                       Cesium.Color.fromCssColorString('#20ff60'), 250)

      // Debug hooks: lets the user isolate visual issues by turning off
      // the strobes (and altitude stem) and seeing if the model still
      // appears to deform. Console:
      //   window.__toggleStrobes()  // hide/show wingtip strobes
      //   window.__toggleAircraft() // hide/show aircraft model
      if (typeof window !== 'undefined') {
        window.__toggleStrobes = () => {
          const next = !leftStrobe.show
          leftStrobe.show = next; rightStrobe.show = next
          return next ? 'strobes ON' : 'strobes OFF'
        }
        window.__toggleAircraft = () => {
          if (!aircraftEntity) return 'aircraft entity not yet loaded'
          aircraftEntity.show = !aircraftEntity.show
          return aircraftEntity.show ? 'aircraft ON' : 'aircraft OFF'
        }
      }

      // The aircraft's shade floor lives in the GLB material (emissiveFactor ×
      // base-colour atlas) — see the model block above — so no runtime shader
      // or ambient wiring is needed here.
    }).catch(err => console.error('aircraft GLB build failed:', err))

    // Altitude stem
    viewer.entities.add({
      polyline: {
        positions: new Cesium.CallbackProperty(() => {
          const r = curRowRef.current
          if (!r || r._lat == null) return []
          const base = baseElevRef.current
          return [
            Cesium.Cartesian3.fromDegrees(r._lon, r._lat, base),
            Cesium.Cartesian3.fromDegrees(r._lon, r._lat, base + (Number.isFinite(r['Alt(m)']) ? r['Alt(m)'] : 0)),
          ]
        }, false),
        width: 1.5,
        material: new Cesium.ColorMaterialProperty(
          Cesium.Color.fromCssColorString('#ff9e64').withAlpha(0.35)
        ),
      },
    })

    // ── Per-frame: trajectory heading + pitch + camera ────────────────────────
    const smooth = {
      pos: null, hdg: 0, dist: 500,
      // Cinematic trailing-azimuth state (null = re-seed on next cine frame).
      cineHdg: null,
      // Eased camera-view transition state.
      lastView: null,        // view key rendered last frame
      lastDisplayed: null,   // { h, p, r } actually sent to lookAt last frame
      trans: null,           // { from:{h,p,r}, startMs } while a blend runs
    }
    // Reused per-frame scratch buffers for the manual-mode lookAtTransform
    // pattern — avoids allocating Cesium primitives at 60 fps.
    const manualOffsetScratch = new Cesium.Cartesian3()
    const manualTransformScratch = new Cesium.Matrix4()
    const manualTargetScratch = new Cesium.Cartesian3()

    // ── Active camera view (Phase A of the camera-director feature) ──────────
    // The auto-mode camera block reads `cameraViewRef.current` (kept in sync
    // with the React `cameraView` state by an effect at component top).
    // Default is CHASE (current behaviour); URL param `?camera=...`,
    // the on-canvas button row, and `window.__setCamera(name)` all
    // funnel through `setCameraView` so the button highlight always
    // matches what's rendering.
    if (typeof window !== 'undefined') {
      window.__setCamera = (name) => {
        const next = String(name || '').toLowerCase()
        if (!CAMERA_VIEWS[next]) {
          return `unknown view: ${name}. valid: ${Object.keys(CAMERA_VIEWS).join(', ')}`
        }
        setCameraView(next)
        camAnimUntilRef.current = performance.now() + CAM_TRANSITION_MS + 120
        viewer.scene.requestRender()
        return next
      }
      window.__listCameras = () =>
        Object.entries(CAMERA_VIEWS).map(([k, v]) => ({
          name: k, label: v.name, description: v.description,
        }))
    }

    // ── Fly-away guard state ─────────────────────────────────────────────────
    // Counts consecutive frames in which the camera/smooth state has gone
    // CATASTROPHICALLY bad (NaN/Infinity, or camera 30+ km from aircraft).
    // Tight thresholds + long debounce so that legitimate transients (the
    // initial flyTo settling, scrub teleports, brief speedFactor spikes)
    // never trip it — only genuine state corruption does.
    //
    // We deliberately DO NOT trigger on smooth.dist being merely "out of
    // range" — that's an invariant violation worth flagging in tests, but
    // the production lerp clamps it back into range within a few frames
    // on its own. Reacting too aggressively here was causing visible
    // 1 Hz flicker on healthy scenes, which is worse than the bug it's
    // supposed to fix.
    // Counters live on a single object so __viewerForceReset (test
    // hook) can clear them in one spot. lastResetMs in particular needs
    // to be re-zeroable so the harness can re-arm the guard between
    // named cases without waiting out the full 5 s cooldown.
    const guard = { streak: 0, count: 0, lastResetMs: 0 }
    const FLY_AWAY_DEBOUNCE = 30          // ~500 ms at 60 fps; ~3 s at 10 fps
    const FLY_AWAY_COOLDOWN_MS = 5000

    // Cesium render order each frame:
    //   preUpdate → update (entity CallbackProperty.getValue here)
    //             → postUpdate → preRender → render
    //
    // The aircraft entity's position/orientation CallbackProperties
    // read aircraftPosRef.current and aircraftHdg/Pitch/RollRef.current
    // during the update phase. So those refs MUST already hold this
    // frame's value when update runs — otherwise the entity is rendered
    // with last frame's pose while camera.lookAtTransform (set later in
    // preRender) anchors to this frame's pose. Result: a one-frame
    // desync visible as the aircraft snapping backward on screen by
    // exactly one per-frame motion delta whenever the actual delta is
    // big enough to clear the model's pixel size — i.e., "every few
    // frames the craft moved back on the flight path and immediately
    // resumes in the right place."
    //
    // Fix: run pose updates in PRE-UPDATE so the refs are fresh before
    // the update phase. preRender keeps the rest of the per-frame work
    // (camera lookAt, fly-away guard, path primitive rebuild, gauge
    // cluster drives) and reads the SAME fresh refs that the entity
    // already used — keeping camera and entity perfectly co-located.
    // Run pose update every preUpdate. Position is deterministic from
    // fracIdx so it's safe to recompute on every render — and crucially
    // it MUST be recomputed each render so the entity's CallbackProperty
    // sees a fresh pos. (An earlier attempt to gate the whole updateAircraftPose
    // on vt change caused a stale-position glitch every ~10 frames where
    // the aircraft visibly snapped backward for one frame, then forward
    // — root cause was an extra Cesium-internal render firing without an
    // actual vt advance, the gate skipped the position recompute, and
    // the entity rendered last-vt's position.) The EMA step inside
    // updateAircraftPose has its own internal gate on lastEmaVt to
    // avoid over-converging heading / pitch / roll smoothing.
    viewer.scene.preUpdate.addEventListener(() => {
      updateTubeIdx()
      updateAircraftPose()
    })

    viewer.scene.preRender.addEventListener(() => {
      const vt = virtualTimeRef?.current ?? rows[0]._tSec
      const r  = interpRows(rows, vt)
      if (!r || r._lat == null) return
      // Smooth the altitude in place on the (locally-owned) row object
      // so both the aircraft entity (via curRowRef) and the camera
      // target (via the local r) see the same value. 0.20 damping ⇒
      // ~5-frame convergence = 165 ms at 30 fps; visible lag is well
      // under a metre at typical playback speeds and the bob disappears.
      const rawAlt = r['Alt(m)']
      if (Number.isFinite(rawAlt)) {
        if (smoothAltRef.current == null) smoothAltRef.current = rawAlt
        else smoothAltRef.current += (rawAlt - smoothAltRef.current) * 0.20
        r['Alt(m)'] = smoothAltRef.current
      }
      curRowRef.current = r

      // Pose refs already updated in preUpdate this frame — the
      // entity's CallbackProperty has already read them, and the
      // camera lookAt below uses the same ref values, so they stay
      // co-located. Path primitive rebuild is purely visual; safe to
      // do here.
      updatePathPrimitive()

      // ── Fly-away detection + auto-recovery ───────────────────────────────
      // Defensive net for the rare cases where camera state goes wild —
      // NaN propagating through smooth.pos / smooth.dist, or a runaway
      // lerp pushing the camera into orbit. When state has been bad for
      // N consecutive frames, force a clean reset back to auto mode.
      // Both modes are watched, with looser thresholds in manual since
      // a user might intentionally zoom out far.
      {
        const nowMs = performance.now()
        const inCooldown = (nowMs - guard.lastResetMs) < FLY_AWAY_COOLDOWN_MS
        if (smooth.pos != null && !inCooldown) {
          const acPos = aircraftEntity?.position?.getValue?.(viewer.clock.currentTime) ?? null
          const camPos = viewer.camera.positionWC
          const camToAc = acPos ? Cesium.Cartesian3.distance(camPos, acPos) : null

          // Catastrophic-only checks. We trigger ONLY on:
          //   - genuinely non-finite numbers (NaN / Infinity), which never
          //     show up in a healthy scene; and
          //   - camera-to-aircraft distance well past anything the auto
          //     follow can produce: max smooth.dist (5 km) + scrub
          //     transient (~few km) is comfortably under 30 km / 200 km.
          const distBad = !Number.isFinite(smooth.dist)
          const hdgBad  = !Number.isFinite(smooth.hdg)
          const posBad  = !Number.isFinite(smooth.pos.x) || !Number.isFinite(smooth.pos.y) || !Number.isFinite(smooth.pos.z)
          const camBad  = !Number.isFinite(camPos.x) || !Number.isFinite(camPos.y) || !Number.isFinite(camPos.z)
          const farLimit = autoRef.current ? 30000 : 200000
          const camTooFar = camToAc != null && Number.isFinite(camToAc) && camToAc > farLimit

          if (distBad || hdgBad || posBad || camBad || camTooFar) {
            guard.streak++
            if (guard.streak >= FLY_AWAY_DEBOUNCE) {
              guard.streak = 0
              guard.count++
              guard.lastResetMs = nowMs
              if (typeof window !== 'undefined') window.__flyAwayCount = guard.count
              console.warn('[GlobeView] fly-away detected — resetting to auto', {
                smoothDist: smooth.dist, hdg: smooth.hdg, camToAc,
                distBad, hdgBad, posBad, camBad, camTooFar,
              })
              // Clear smooth state — pos=null forces re-init from the
              // aircraft target on the next frame, dist/hdg back to safe
              // defaults, override flag cleared so auto-distance lerp
              // re-engages.
              smooth.pos = null
              smooth.hdg = 0
              smooth.dist = DEFAULT_CHASE_M
              smooth.userDistOverride = false
              smooth.lastReal = null
              smooth.lastVt = null
              // Force auto mode if the user was in manual — fly-aways
              // typically happen when manual orbit gets confused, and
              // forcing back to auto is the only way to re-anchor. The
              // lookAtTransform(IDENTITY) call ONLY runs when we're
              // actually leaving manual; calling it in auto would clobber
              // the per-frame lookAt and produce a one-frame visual jump.
              if (!autoRef.current) {
                autoRef.current = true
                setAutoMode(true)
                try {
                  viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY)
                } catch (_) {}
              }
            }
          } else {
            guard.streak = 0
          }
        }
      }

      // GPS index
      let gi = 0
      for (let i = 0; i < gpsRows.length - 1; i++) { if (gpsRows[i]._tSec <= vt) gi = i; else break }

      // Smoothed compass bearing from wide GPS window
      const g1 = gpsRows[Math.max(0, gi - 3)], g2 = gpsRows[Math.min(gpsRows.length - 1, gi + 5)]
      if (g1 !== g2) {
        const newHdg = gpsBearing(g1._lat, g1._lon, g2._lat, g2._lon)
        const diff = ((newHdg - trajHdgRef.current + 540) % 360) - 180
        trajHdgRef.current = (trajHdgRef.current + diff * 0.03 + 360) % 360
      }

      // Smoothed trajectory pitch from altitude change over horizontal distance
      const gp1 = gpsRows[Math.max(0, gi - 3)], gp2 = gpsRows[Math.min(gpsRows.length - 1, gi + 5)]
      if (gp1 !== gp2 && gp1['Alt(m)'] != null && gp2['Alt(m)'] != null) {
        const φ1 = gp1._lat * D2R, φ2 = gp2._lat * D2R
        const dφ = φ2 - φ1, dλ = (gp2._lon - gp1._lon) * D2R
        const a = Math.sin(dφ/2)**2 + Math.cos(φ1)*Math.cos(φ2)*Math.sin(dλ/2)**2
        const hd = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
        if (hd > 1) {
          const newPitch = Math.atan2((gp2['Alt(m)'] ?? 0) - (gp1['Alt(m)'] ?? 0), hd) / D2R
          trajPitchRef.current += (newPitch - trajPitchRef.current) * 0.05
        }
      }

      // Smoothed telemetry pitch — used for the model's actual attitude.
      // 0.05 damping (matching trajPitchRef) was the value the user
      // confirmed felt smooth pre-pitch-change. Stronger damping like
      // 0.20 made the model visibly snap toward each new telemetry
      // sample, reading as stutter even though the numerical motion
      // was continuous.
      if (Number.isFinite(r?._pitchDeg)) {
        attitudePitchRef.current += (r._pitchDeg - attitudePitchRef.current) * 0.05
      }
      if (Number.isFinite(r?._rollDeg)) {
        attitudeRollRef.current += (r._rollDeg - attitudeRollRef.current) * 0.05
      }

      // Drive the telemetry bar (readouts + pilot inputs) from this same
      // callback. Single rAF for the whole UI; the row `r` we just
      // interpolated above is already what the bar needs. Calling
      // update(r) is a handful of textContent/attribute mutations —
      // cheap compared to the camera math we're about to do, so the
      // order here doesn't matter much.
      telemetryBarRef?.current?.update(r)

      if (!autoRef.current) {
        // Manual mode — keep the orbit anchored to the aircraft. Approach:
        // re-apply the SAME transform (ENU at the aircraft) every frame,
        // letting nav-button camera methods (zoomIn/zoomOut/rotate*/tilt*)
        // and screenSpaceCameraController orbit-input modify the camera's
        // local position in this frame. The aircraft's position changes,
        // but the LOCAL-frame ENU axes at the aircraft are a continuous
        // function of position, so updating the transform each frame gives
        // smooth tracking AS LONG AS the camera's local position stays
        // bounded. We hard-clamp the local-offset magnitude here as a
        // safety net — once it exceeds ~12 km the lookAtTransform re-project
        // amplifies wildly (every subsequent frame's _setTransform pre-
        // serves world position then we OVERRIDE with a now-stale-frame
        // local offset, which is the root cause of the 1+ million-metre
        // runaway the fuzz first surfaced).
        //
        // CRITICAL: target MUST be aircraftPosRef.current (the smoothed
        // path-derived pose used to render the model), NOT the raw
        // telemetry GPS in `r`. The two differ by 1–3 m of Catmull-Rom
        // smoothing, and at typical follow distance that translates to a
        // few pixels of screen-space drift on the aircraft model every
        // frame — visible as "model jitter while camera is held still."
        // Using aircraftPosRef keeps the camera transform and the
        // CallbackProperty model position perfectly co-located.
        const tgtManual = aircraftPosRef.current
          ? Cesium.Cartesian3.clone(aircraftPosRef.current, manualTargetScratch)
          : Cesium.Cartesian3.fromDegrees(
              r._lon, r._lat, absAlt(r),
              manualTargetScratch,
            )
        const localOffset = Cesium.Cartesian3.clone(viewer.camera.position, manualOffsetScratch)
        const offMag = Math.hypot(localOffset.x, localOffset.y, localOffset.z)
        const MAX_MANUAL_OFFSET = 5000  // 5 km — generous orbit, well within INV-2 (10km)
        if (offMag > MAX_MANUAL_OFFSET || !Number.isFinite(offMag)) {
          // Reset to a sane offset — this is the runtime "I detected a
          // fly-away in manual mode, snap me back to a viewable orbit"
          // that the test harness verifies via INV-2 / G-cases.
          const k = (Number.isFinite(offMag) && offMag > 0) ? MAX_MANUAL_OFFSET / offMag : 1
          localOffset.x = (Number.isFinite(localOffset.x) ? localOffset.x : 0) * k
          localOffset.y = (Number.isFinite(localOffset.y) ? localOffset.y : -500) * k
          localOffset.z = (Number.isFinite(localOffset.z) ? localOffset.z : 200) * k
        }
        if (typeof window !== 'undefined' && window.__camTrace) {
          const cw = viewer.camera.positionWC
          window.__camTrace.push({
            t: performance.now().toFixed(0),
            mode: 'manual',
            offMag: offMag.toFixed(1),
            localX: localOffset.x.toFixed(1),
            localY: localOffset.y.toFixed(1),
            localZ: localOffset.z.toFixed(1),
            wcX: cw.x.toFixed(0),
            wcY: cw.y.toFixed(0),
            wcZ: cw.z.toFixed(0),
          })
          if (window.__camTrace.length > 200) window.__camTrace.shift()
        }
        if (Number.isFinite(localOffset.x) && Number.isFinite(localOffset.y) && Number.isFinite(localOffset.z)) {
          const tform = Cesium.Transforms.eastNorthUpToFixedFrame(tgtManual, undefined, manualTransformScratch)
          viewer.camera.lookAtTransform(tform, localOffset)
        }
        return
      }

      const alt    = absAlt(r)
      const spdMs  = (r['GSpd(kmh)'] || 0) / 3.6
      // Camera tracks the path-following aircraft position, NOT the raw
      // telemetry-derived position. This locks the camera to the model
      // visually — there's no relative motion that could read as bob/
      // jitter, because both sides come from the same smoothed curve.
      const target = aircraftPosRef.current
        ? Cesium.Cartesian3.clone(aircraftPosRef.current, new Cesium.Cartesian3())
        : Cesium.Cartesian3.fromDegrees(r._lon, r._lat, alt)
      const targetHdg  = aircraftHdgRef.current
      // Fixed chase distance. The dynamic `spdMs * 5 + alt * 1.5 + 150`
      // formula was the original chase-cam, and even with the 0.05 EMA
      // smoothing it produced enough sub-frame noise (combined with the
      // model's minimumPixelSize-driven scale changes) to read as
      // visible flicker. A constant default gives a deterministic,
      // jitter-free chase camera. Speed/altitude tracking is now
      // eliminated as a flicker source. Trade-off: at very low altitude
      // the camera doesn't pull back, at very high altitude it doesn't
      // drift further away. Acceptable while we settle the camera-
      // director Phase A vocabulary; a future view (CLOSE / WIDE) can
      // re-introduce dynamic distance per-view. The constant lives in
      // src/utils/cameraViews.js so other views can scale relative to
      // it (TAIL/ORBIT/TOPDOWN multiply their base by smoothDistM /
      // DEFAULT_CHASE_M to track the user's wheel-zoom intent).
      const rawTargetDist = DEFAULT_CHASE_M
      if (smoothTargetDistRef.current == null) smoothTargetDistRef.current = rawTargetDist
      const targetDist = smoothTargetDistRef.current

      // Detect playback speed by measuring how much virtual time
      // advanced per real second since the last frame. The damping
      // factors below get scaled by this so the camera stays glued to
      // the craft regardless of speed: at 1× the catch-up is the
      // tuned-for-feel 5%/frame; at 10× it becomes 50%/frame so the
      // craft stops streaking out of view.
      const realNow = performance.now()
      let speedFactor = 1
      // Wall-clock seconds since the last painted frame. Captured here
      // because `smooth.lastReal` is overwritten just below, and the
      // cinematic trailing-azimuth ease further down needs this frame's
      // real delta for its frame-rate-independent smoothing.
      const camDtReal =
        smooth.lastReal != null ? (realNow - smooth.lastReal) / 1000 : 0
      if (smooth.lastReal != null && smooth.lastVt != null) {
        const dReal = camDtReal
        const dVt = vt - smooth.lastVt
        if (dReal > 0) speedFactor = Math.max(1, Math.abs(dVt) / dReal)
      }
      smooth.lastReal = realNow
      smooth.lastVt = vt

      if (!smooth.pos) {
        // Init branch — smooth.pos got reset (fly-to complete,
        // toggleAuto-back-to-auto, or fly-away guard). Set smooth.dist
        // straight to targetDist so we don't get a one-frame anomaly:
        // the previous code read distance(camera, aircraft) and clamped
        // 150-600. If the camera happened to be < 150 m from the
        // aircraft (e.g., user had scroll-zoomed close in manual
        // before toggling back to auto), smooth.dist clamped to 150,
        // and the very next frame's normal branch overwrote it with
        // targetDist (often 400-600), producing the camera-collapse
        // flicker the user kept reporting (450 m jump in one frame
        // confirmed via console diagnostic on user's session).
        smooth.pos = target.clone()
        smooth.hdg = targetHdg
        if (!smooth.userDistOverride) {
          smooth.dist = targetDist
        }
        // Re-init (fly-to complete / toggle back to auto): drop any
        // in-flight view blend and re-seed the cinematic azimuth so the
        // camera settles cleanly rather than easing from a stale pose.
        smooth.trans = null
        smooth.cineHdg = null
      } else if (speedFactor > 200) {
        // Big jump (scrub or initial seek) — teleport rather than chase.
        // Threshold raised from 50 → 200 so normal high-speed playback
        // (the speed picker maxes at 60×) doesn't trip this every frame.
        // Genuine scrubs from the timeline produce speedFactors in the
        // thousands, so they still teleport correctly.
        smooth.pos = target.clone()
        smooth.hdg = targetHdg
        // Distance: respect a manual scroll even on a teleport.
        // Otherwise scrolling at 60× playback or right after a scrub
        // would have its zoom level wiped on the next frame.
        if (!smooth.userDistOverride) {
          smooth.dist = targetDist
        }
        // A scrub is a hard cut — cancel any view-transition blend and
        // re-seed the cinematic azimuth so the camera lands crisply.
        smooth.trans = null
        smooth.cineHdg = null
      } else {
        // Camera locks 1:1 to the aircraft pose every frame — no lerping
        // of position, heading, or distance. The historical smoothing was
        // there to absorb telemetry-pitch noise on the aircraft target,
        // but PR #22 moved the target onto the path-following pose which
        // is already smooth, so the lerps are now solving a problem that
        // doesn't exist and introducing a new one: per-frame `smooth.dist`
        // and `smooth.hdg` lerps cause the camera to translate even when
        // the aircraft barely moves, and `speedFactor`-scaled damping
        // amplifies that into a 14 m camera lurch on every frame where
        // the rAF cadence is uneven (your `flicker_not_fixed.mp4`).
        // The probe's per-frame residual (cam_step − ac_step) collapses
        // from a max of 14.76 m to ~0 with these three direct assigns.
        Cesium.Cartesian3.clone(target, smooth.pos)
        smooth.hdg = ((targetHdg % 360) + 360) % 360
        // Respect the user's manual scroll-zoom — `userDistOverride` is
        // set when the wheel handler bumps `smooth.dist` directly. Auto
        // distance is the constant `targetDist` (DEFAULT_CHASE_M), applied
        // each frame.
        if (!smooth.userDistOverride) {
          smooth.dist = targetDist
        }
      }

      // Active view picks heading / pitch / range; the lookAt target
      // is always the smoothed aircraft position so all views stay
      // co-located with the model entity. CHASE reads the smooth.*
      // state machine (heading deadband + dynamic distance) — every
      // other view ignores it and reads the live aircraft state, so
      // they react instantly to turns / dive-and-climb / scrubs.
      const curView = cameraViewRef.current
      const view = CAMERA_VIEWS[curView] || CAMERA_VIEWS.chase
      const camParams = view.compute({
        aircraftHdgDeg: aircraftHdgRef.current,
        altM: alt,
        spdMs,
        vtSec: vt,
        realMs: realNow, // wall-clock — ORBIT revolves on this, even when paused
        smoothHdgDeg: smooth.hdg,
        smoothDistM: smooth.dist,
      })

      // ── Cinematic trailing azimuth ────────────────────────────────────
      // The CINEMATIC view returns the IDEAL heading (straight behind the
      // live nose). Rather than snap the camera azimuth there each frame,
      // ease it with a frame-rate-independent exponential filter so the
      // camera swings in behind on turns with a gentle lag. Only the
      // AZIMUTH trails: the lookAt target is still `smooth.pos` (locked 1:1
      // to the aircraft) and pitch/range are view constants, so a pure
      // angular ease around a rock-solid target can't reproduce the old
      // translation lurch. `dtReal` is wall-clock seconds this frame.
      let wantHeading = camParams.headingRad
      if (camParams.trailing) {
        if (smooth.cineHdg == null) {
          smooth.cineHdg = wantHeading // seed on first cinematic frame
        } else {
          const alpha = camDtReal > 0 ? 1 - Math.exp(-camDtReal / CINE_TAU_S) : 1
          smooth.cineHdg = angLerp(smooth.cineHdg, wantHeading, alpha)
        }
        wantHeading = smooth.cineHdg
      } else {
        smooth.cineHdg = null // reset so a later cinematic entry re-seeds
      }

      // ── Eased camera-view transitions ─────────────────────────────────
      // When the user switches views (CHASE → TOPDOWN, etc.) blend the
      // heading / pitch / range from whatever we last displayed to the new
      // view's pose over CAM_TRANSITION_MS instead of hard-snapping. This
      // eases only the one-off switch — in steady state `disp` equals the
      // view's own params exactly, so no per-frame lag is introduced into
      // CHASE/ORBIT/etc. and the flicker fix is untouched.
      const want = { h: wantHeading, p: camParams.pitchRad, r: camParams.rangeM }
      if (
        smooth.lastView != null &&
        smooth.lastView !== curView &&
        smooth.lastDisplayed
      ) {
        smooth.trans = { from: { ...smooth.lastDisplayed }, startMs: realNow }
      }
      smooth.lastView = curView

      let disp = want
      if (smooth.trans) {
        const t = Math.min(1, (realNow - smooth.trans.startMs) / CAM_TRANSITION_MS)
        const e = easeInOutCubic(t)
        disp = {
          h: angLerp(smooth.trans.from.h, want.h, e),
          p: smooth.trans.from.p + (want.p - smooth.trans.from.p) * e,
          r: smooth.trans.from.r + (want.r - smooth.trans.from.r) * e,
        }
        if (t >= 1) smooth.trans = null
      }
      smooth.lastDisplayed = { h: disp.h, p: disp.p, r: disp.r }

      viewer.camera.lookAt(
        smooth.pos,
        new Cesium.HeadingPitchRange(disp.h, disp.p, disp.r)
      )
    })

    // Initial fly-to
    // extent(), not Math.min(...lons): spreading every GPS row as a function
    // argument overflowed the call stack on long logs and crashed the globe
    // (Sentry RC-LOG-VIEWER-Z, "Maximum call stack size exceeded").
    const [lonMin, lonMax] = extent(gpsRows.map(r => r._lon))
    const [latMin, latMax] = extent(gpsRows.map(r => r._lat))
    const pad = 0.008
    viewer.camera.flyTo({
      destination: Cesium.Rectangle.fromDegrees(
        lonMin - pad, latMin - pad,
        lonMax + pad, latMax + pad,
      ),
      orientation: { heading: 0, pitch: Cesium.Math.toRadians(-50), roll: 0 },
      duration: 2,
      complete: () => {
        const r0 = gpsRows[0]
        const anchor = Cesium.Cartesian3.fromDegrees(r0._lon, r0._lat, Math.max(0, r0['Alt(m)'] || 0))
        smooth.dist = Math.min(DEFAULT_CHASE_M * 1.5, Cesium.Cartesian3.distance(viewer.camera.position, anchor))
        smooth.pos = null
      },
    })

    // Mouse drag → manual mode. Camera still follows the aircraft, but
    // the user orbits / zooms freely via Cesium's ScreenSpaceCameraController.
    // We DELIBERATELY DO NOT use viewer.trackedEntity any more — Cesium
    // derives a default camera offset from the entity's bounding sphere,
    // and our `minimumPixelSize: 48` model inflates that sphere wildly
    // when zoomed out, sometimes snapping the camera hundreds of km away
    // on first manual entry (root cause of the reported intermittent
    // fly-aways). Instead, lookAtTransform centred on the aircraft's
    // current position seeds the orbit, and the manual-mode branch in
    // preRender keeps the transform synced to the moving aircraft.
    const releaseAuto = () => {
      if (typeof window !== 'undefined') {
        window.__releaseAutoCalls = (window.__releaseAutoCalls || 0) + 1
      }
      if (!autoRef.current) return
      autoRef.current = false
      setAutoMode(false)
      // CRITICAL: don't call viewer.camera.lookAtTransform(...) here.
      // releaseAuto runs synchronously inside the mousedown event;
      // Cesium's ScreenSpaceCameraController has already captured the
      // start of a drag and is waiting for mouse-move deltas. Mutating
      // the camera transform mid-event corrupts SSCC's drag math, so
      // the very first mouse-drag after entering manual via mouse does
      // nothing — but a subsequent mouse-drag works because the early-
      // return above skips this handler.
      //
      // The auto-mode lookAt that just ran on the previous preRender
      // frame already left the camera in an ENU-aligned local frame at
      // smooth.pos, which is close enough to the aircraft that the
      // manual-mode preRender block's per-frame lookAtTransform reads
      // a sensible local offset on its first run and the camera stays
      // anchored. No explicit handover needed.
      viewer.camera.constrainedAxis = undefined
    }
    const el = containerRef.current
    // Register on BOTH mousedown and pointerdown, AND use capture phase.
    // Cesium's ScreenSpaceEventHandler attaches pointer-event listeners
    // on the canvas and stops propagation in the bubble phase, so a
    // bubble-phase mousedown listener on the parent container never
    // hears real puppeteer/desktop drag gestures (only DOM-synthesized
    // ones). Capture-phase + pointerdown wins both: it fires before
    // Cesium can swallow the event, and on every input mode (mouse,
    // pen, touch) including modern Chrome's pointer-only path.
    el.addEventListener('pointerdown', releaseAuto, true)
    el.addEventListener('mousedown', releaseAuto, true)

    // Wheel in auto mode does NOT release auto — it just adjusts the
    // follow distance. The previous behaviour (wheel → manual mode)
    // caused a hard jump-zoom on first scroll: Cesium's `trackedEntity`
    // snaps to a default offset based on the aircraft's bounding sphere
    // (tiny model = very close camera), and the scroll event then
    // applied on top of that already-snapped position. Now scroll just
    // tweaks `smooth.dist`; the auto-follow camera-distance lerp keeps
    // it from feeling abrupt. Drag (mousedown above) remains the gesture
    // that actually means "I want to control this myself".
    const onWheelAuto = e => {
      if (!autoRef.current) return
      e.preventDefault()
      // ~15 % zoom per notch; slightly less when zoomed close so the
      // last few notches don't shoot past the aircraft.
      const factor = e.deltaY > 0 ? 1.15 : 0.87
      const next = smooth.dist * factor
      smooth.dist = Math.max(50, Math.min(5000, next))
      // Once the user has expressed a zoom preference, hold it for the
      // rest of the session. Earlier this was a 2.5 s timer that lapsed
      // and let the speed/altitude-driven auto-distance pull the camera
      // back, which read as "scroll doesn't work — it just snaps back".
      // The auto-toggle button (or a fresh log) re-engages auto distance.
      smooth.userDistOverride = true
    }
    el.addEventListener('wheel', onWheelAuto, { passive: false })

    stateRef.current = { viewer, smooth, getAircraftEntity: () => aircraftEntity }

    // Test hook: exposes a snapshot reader on window so the headless test
    // harness (see tests/harness/) can inspect camera + smooth state and
    // assert invariants after every simulated action. No production user
    // ever queries this; the property is named with a __ prefix as an
    // explicit "internal / dev" marker. Reading it has zero side effects.
    if (typeof window !== 'undefined') {
      // Reusable scratch for the tail-position computation in __viewerState.
      const _tailLocalOffset = new Cesium.Cartesian3(-3, 0, 0) // ~3 m behind the model origin in Cesium model frame
      const _tailRotMatrix = new Cesium.Matrix3()
      const _tailDelta = new Cesium.Cartesian3()
      const _tailWorld = new Cesium.Cartesian3()
      window.__viewerState = () => {
        const s = stateRef.current
        if (!s) return null
        const ac = s.getAircraftEntity?.()
        const acPos = ac?.position?.getValue?.(s.viewer.clock.currentTime) ?? null
        const acOri = ac?.orientation?.getValue?.(s.viewer.clock.currentTime) ?? null
        const camPos = s.viewer.camera.positionWC
        let tailPos = null
        if (acPos && acOri) {
          // Rotate the local tail offset by the aircraft's world
          // orientation, then add to the aircraft's world position.
          Cesium.Matrix3.fromQuaternion(acOri, _tailRotMatrix)
          Cesium.Matrix3.multiplyByVector(_tailRotMatrix, _tailLocalOffset, _tailDelta)
          Cesium.Cartesian3.add(acPos, _tailDelta, _tailWorld)
          tailPos = { x: _tailWorld.x, y: _tailWorld.y, z: _tailWorld.z }
        }
        return {
          autoMode: autoRef.current,
          smooth: {
            dist: s.smooth.dist,
            hdg: s.smooth.hdg,
            posX: s.smooth.pos?.x,
            posY: s.smooth.pos?.y,
            posZ: s.smooth.pos?.z,
            userDistOverride: !!s.smooth.userDistOverride,
          },
          camera: {
            x: camPos.x, y: camPos.y, z: camPos.z,
            // Cesium-tracked heading + pitch (radians). Tests use these
            // to verify that drag/rotate actually moves the camera, which
            // smooth.hdg can't catch in manual mode (smooth.hdg only
            // updates from the auto-follow block).
            heading: s.viewer.camera.heading,
            pitch: s.viewer.camera.pitch,
            // Whether the camera has an active orbit transform (non-IDENTITY).
            // SSCC needs this to be true for mouse-drag to rotate around
            // the target instead of around the globe centre.
            hasOrbitTransform: !Cesium.Matrix4.equals(
              s.viewer.camera.transform, Cesium.Matrix4.IDENTITY,
            ),
          },
          aircraft: acPos ? { x: acPos.x, y: acPos.y, z: acPos.z } : null,
          tail: tailPos,
          camToAircraftMeters: acPos
            ? Cesium.Cartesian3.distance(camPos, acPos)
            : null,
          camToTailMeters: tailPos
            ? Cesium.Cartesian3.distance(camPos, _tailWorld)
            : null,
          trackedEntity: !!s.viewer.trackedEntity,
          flyAwayCount: window.__flyAwayCount ?? 0,
          // Virtual time at this exact sample. Probes that need to
          // measure the dt-cap fix (probe-flicker-regression.js) read
          // this as the controlled variable — Δvt across consecutive
          // samples is what the cap directly bounds.
          vt: virtualTimeRef?.current,
        }
      }
      // Test-only hook: lets the harness deliberately corrupt camera state
      // so the fly-away guard's recovery path can be exercised end-to-end.
      // No production user ever calls this (the __ prefix marks it as
      // internal), and reading it has no effect — only invocation does.
      window.__viewerCorrupt = (kind = 'dist') => {
        const s = stateRef.current
        if (!s) return false
        if (kind === 'dist') s.smooth.dist = 99999
        else if (kind === 'distNaN') s.smooth.dist = NaN
        else if (kind === 'hdgNaN') s.smooth.hdg = NaN
        else if (kind === 'posNaN' && s.smooth.pos) {
          s.smooth.pos.x = NaN; s.smooth.pos.y = NaN; s.smooth.pos.z = NaN
        }
        return true
      }
      // Test-only hook: hard-reset the smooth/auto state. The harness
      // calls this between named cases so corruption from one test
      // never bleeds into the next. Production code never calls this —
      // toggle the .globe-auto-btn for the user-visible reset path.
      window.__viewerForceReset = () => {
        const s = stateRef.current
        if (!s) return false
        s.smooth.pos = null
        s.smooth.hdg = 0
        s.smooth.dist = DEFAULT_CHASE_M
        s.smooth.userDistOverride = false
        s.smooth.lastReal = null
        s.smooth.lastVt = null
        // Trajectory refs feed targetHdg/targetPitch in preRender. If a
        // prior corruption (G2 distNaN) propagated NaN into them, the
        // next auto-frame computes NaN heading and lookAt poisons the
        // camera again. Reset them too.
        if (!Number.isFinite(trajHdgRef.current))   trajHdgRef.current = 0
        if (!Number.isFinite(trajPitchRef.current)) trajPitchRef.current = 0
        if (!autoRef.current) {
          autoRef.current = true
          setAutoMode(true)
        }
        // If a previous test corrupted the camera (G2 sets
        // smooth.dist=NaN which propagates through camera.lookAt's
        // internal math, leaving camera.position/heading as NaN),
        // restore a finite state via setView. setView with destination
        // + orientation explicitly resets the camera and is the
        // documented way to do this in Cesium without disturbing
        // SSCC's orbit-mode flag (which lookAt() does corrupt).
        try {
          s.viewer.trackedEntity = undefined
          const cp = s.viewer.camera.position
          const broken = !Number.isFinite(cp.x) || !Number.isFinite(cp.y) || !Number.isFinite(cp.z) ||
                         !Number.isFinite(s.viewer.camera.heading)
          if (broken) {
            const r = curRowRef.current
            if (r && r._lat != null) {
              const alt = absAlt(r)
              s.viewer.camera.setView({
                destination: Cesium.Cartesian3.fromDegrees(r._lon, r._lat, alt + 500),
                orientation: { heading: 0, pitch: -Math.PI / 4, roll: 0 },
              })
            }
          }
        } catch (_) {}
        // Re-arm the fly-away guard immediately. Otherwise the inter-
        // case gap (~2 s) is shorter than the cooldown (5 s) and
        // back-to-back G-cases share their cooldowns: G1 recovers,
        // then G2/G3/G4 get blocked because guard.lastResetMs is still
        // recent.
        guard.streak = 0
        guard.count = 0
        guard.lastResetMs = 0
        window.__flyAwayCount = 0
        return true
      }
    }
    curRowRef.current = gpsRows[0]

    // Force Cesium to recompute its canvas backing buffer when the wrap
    // changes size — most importantly when entering or exiting fullscreen.
    // Cesium's internal observer doesn't always fire fast enough on exit,
    // which leaves the canvas at fullscreen pixel dimensions even though
    // the wrap CSS has shrunk back. Calling viewer.resize() forces it.
    const wrap = el.closest('.globe-wrap')
    const onFsChange = () => {
      requestAnimationFrame(() => {
        try { viewer.resize() } catch (_) {}
        // A second tick once the layout has settled.
        setTimeout(() => { try { viewer.resize() } catch (_) {} }, 120)
      })
    }
    document.addEventListener('fullscreenchange', onFsChange)

    let resizeObserver = null
    if (wrap && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        try { viewer.resize() } catch (_) {}
      })
      resizeObserver.observe(wrap)
    }

    // ── vt watcher: steady ~60 fps renders during play ───────────────────
    // `requestRenderMode = true` (set at init) paints only on demand, so a
    // PAUSED scene idles the GPU to ~zero. During PLAY we must paint smoothly.
    // Two traps we avoid:
    //   (1) Requesting a render only when a vt-CHANGE is detected is phase-
    //       sensitive against the Dashboard playback rAF (a frame's vt-advance
    //       can be seen a frame late), which stutters.
    //   (2) Letting Cesium paint every display frame (requestRenderMode=false)
    //       runs the per-frame pose/path callbacks at the monitor's refresh —
    //       120/144 Hz on high-refresh displays — which pegs the main thread
    //       and freezes the tab (confirmed in testing).
    // So: keep requestRenderMode ON and drive renders ourselves on a TIMER at
    // ~60 fps while vt is advancing (or a camera-view blend is animating). This
    // is steady and phase-independent, and capped so it never overloads.
    const MIN_FRAME_MS = 15 // ~66 fps ceiling → locks to 60 on a 60 Hz panel
    let vtWatchRaf = 0
    let lastVtSeen = null
    let lastRenderMs = 0
    const vtWatch = () => {
      const vt = virtualTimeRef?.current
      const now = performance.now()
      const playing = vt !== lastVtSeen
      if (playing) lastVtSeen = vt
      // ORBIT revolves on wall-clock time, so it must keep painting even when
      // playback is paused (otherwise the camera sits frozen between vt-ticks).
      const animating = playing || now < camAnimUntilRef.current ||
        cameraViewRef.current === 'orbit'
      if (animating && now - lastRenderMs >= MIN_FRAME_MS) {
        viewer.scene.requestRender()
        lastRenderMs = now
      }
      vtWatchRaf = requestAnimationFrame(vtWatch)
    }
    vtWatchRaf = requestAnimationFrame(vtWatch)

    // ── FPS overlay (debug, ?fps=1) ──────────────────────────────────────────
    // Counts actual rendered frames over a 1-second sliding window. With
    // requestRenderMode=true this is a true measure of GPU work — the
    // counter will read at the monitor refresh rate during play and ~0
    // during pause. Sets state on the component via setFps so the overlay
    // div re-renders. Removed before merging.
    let fpsCount = 0
    let fpsLastMs = performance.now()
    const fpsListener = () => {
      if (!fpsEnabledRef.current) return
      fpsCount++
      const now = performance.now()
      const elapsed = now - fpsLastMs
      if (elapsed >= 1000) {
        setFps(Math.round((fpsCount * 1000) / elapsed))
        fpsCount = 0
        fpsLastMs = now
      }
    }
    viewer.scene.postRender.addEventListener(fpsListener)

    return () => {
      cancelled = true
      cancelAnimationFrame(vtWatchRaf)
      try { viewer.scene.postRender.removeEventListener(fpsListener) } catch (_) {}
      el.removeEventListener('pointerdown', releaseAuto, true)
      el.removeEventListener('mousedown', releaseAuto, true)
      el.removeEventListener('wheel', onWheelAuto)
      document.removeEventListener('fullscreenchange', onFsChange)
      resizeObserver?.disconnect()
      stateRef.current = null
      if (typeof window !== 'undefined') {
        delete window.__viewerState
        delete window.__viewerCorrupt
        delete window.__viewerForceReset
        delete window.__flyAwayCount
        delete window.__toggleStrobes
        delete window.__toggleAircraft
        delete window.__setCamera
        delete window.__listCameras
      }
      if (glbUrlRef.current) { URL.revokeObjectURL(glbUrlRef.current); glbUrlRef.current = null }
      try { viewer.destroy() } catch (_) {}
    }
  }, [gpsRows])

  const toggleAuto = () => {
    const next = !autoMode
    setAutoMode(next)
    autoRef.current = next
    track('camera_mode_toggled', { mode: next ? 'auto' : 'manual' })
    const s = stateRef.current
    if (!s) return
    if (!next) {
      // Going manual — handover via lookAtTransform (no trackedEntity, see
      // releaseAuto comment for why).
      const r = curRowRef.current
      if (r && r._lat != null) {
        const alt = absAlt(r)
        const tgt = Cesium.Cartesian3.fromDegrees(r._lon, r._lat, alt)
        const tform = Cesium.Transforms.eastNorthUpToFixedFrame(tgt)
        s.viewer.camera.lookAtTransform(
          tform,
          new Cesium.HeadingPitchRange(
            Cesium.Math.toRadians(s.smooth.hdg + 180),
            Cesium.Math.toRadians(-18),
            Math.max(50, Math.min(5000, s.smooth.dist || DEFAULT_CHASE_M)),
          ),
        )
      }
      s.viewer.camera.constrainedAxis = undefined
    } else {
      // Back to auto — release the orbit transform and clear the
      // userDistOverride flag so the speed/altitude-driven auto distance
      // lerp re-engages. The smooth.pos=null forces a fresh re-init from
      // the aircraft target on the next preRender frame.
      s.viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY)
      s.smooth.pos = null
      s.smooth.userDistOverride = false
    }
  }

  // ── Nav widget: ensure manual mode then step-drive the camera ───────────────
  const ensureManual = () => {
    const s = stateRef.current
    if (!s) return null
    if (autoRef.current) {
      autoRef.current = false
      setAutoMode(false)
      // Same lookAtTransform handover as the mousedown path — see the
      // comment on releaseAuto above for why we avoid viewer.trackedEntity.
      const r = curRowRef.current
      if (r && r._lat != null) {
        const alt = absAlt(r)
        const tgt = Cesium.Cartesian3.fromDegrees(r._lon, r._lat, alt)
        const tform = Cesium.Transforms.eastNorthUpToFixedFrame(tgt)
        s.viewer.camera.lookAtTransform(
          tform,
          new Cesium.HeadingPitchRange(
            Cesium.Math.toRadians(s.smooth.hdg + 180),
            Cesium.Math.toRadians(-18),
            Math.max(50, Math.min(5000, s.smooth.dist || DEFAULT_CHASE_M)),
          ),
        )
      }
      s.viewer.camera.constrainedAxis = undefined
    }
    return s.viewer
  }
  // Shared rAF handle for press-and-hold nav buttons. Lives on a ref so it
  // survives the re-render that happens when ensureManual() calls
  // setAutoMode(false). Earlier this was a closure local to navHeld(),
  // which meant a re-render between mouse-down and mouse-up replaced the
  // onUp handler with a fresh closure whose `raf` was null — the original
  // rAF chain kept running indefinitely (catastrophic when the action is
  // zoomOut: camera drifts off into space at 8 m/frame for the rest of
  // the session). Using a ref makes cancellation visible across renders.
  const navRafRef = useRef(null)
  const navHeld = (fn) => {
    const tick = () => {
      const v = ensureManual()
      if (v) fn(v.camera)
      navRafRef.current = requestAnimationFrame(tick)
    }
    const stop = () => {
      if (navRafRef.current != null) {
        cancelAnimationFrame(navRafRef.current)
        navRafRef.current = null
      }
    }
    const onDown = (e) => {
      e.preventDefault()
      stop() // belt-and-braces: cancel any stale chain before starting a new one
      tick()
    }
    return {
      onMouseDown: onDown,
      onMouseUp: stop,
      onMouseLeave: stop,
      onTouchStart: onDown,
      onTouchEnd: stop,
    }
  }

  // Camera actions — small per-frame increments so hold-to-spin feels smooth
  const ROT = 0.02  // rad per frame for rotate/tilt
  const ZOOM = 8    // meters per frame for zoom
  const PITCH_MIN = -Math.PI / 2 + 0.08  // avoid straight-down lock
  const PITCH_MAX =  Math.PI / 2 - 0.08  // avoid straight-up lock
  const rotLeft  = (c) => c.rotateLeft(ROT)
  const rotRight = (c) => c.rotateRight(ROT)
  // rotateUp(+) tilts camera up relative to surface → pitch increases toward 0/above horizon.
  // Guard so repeated hold doesn't pin us at the pole.
  const tiltUp   = (c) => { if (c.pitch < PITCH_MAX) c.rotateUp(ROT) }
  const tiltDown = (c) => { if (c.pitch > PITCH_MIN) c.rotateDown(ROT) }
  const zoomIn   = (c) => c.zoomIn(ZOOM)
  const zoomOut  = (c) => c.zoomOut(ZOOM)

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
      {fpsEnabled && (
        <div className="globe-fps-overlay" aria-hidden="true">
          {fps} fps
        </div>
      )}
      <button
        className={`globe-auto-btn${autoMode ? ' active' : ''}`}
        onClick={toggleAuto}
        title={autoMode ? 'Click to take manual control' : 'Click to re-enable auto follow'}
      >
        {autoMode ? '⊙ AUTO' : '✥ MANUAL'}
      </button>

      {/* Camera-view picker — Phase A of the camera-director feature.
          Switches the AUTO-mode camera between CHASE / TAIL / ORBIT /
          TOPDOWN. Disabled when MANUAL is active (the user's free-orbit
          state would be clobbered by a view click). */}
      <div
        className="globe-camera-views"
        onMouseDown={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
        aria-label="Camera view picker"
      >
        {Object.entries(CAMERA_VIEWS).map(([key, view]) => (
          <button
            key={key}
            className={`cam-btn${cameraView === key ? ' active' : ''}`}
            onClick={() => {
              setCameraView(key)
              // Keep Cesium painting through the eased transition even if
              // playback is paused (see camAnimUntilRef / vtWatch).
              camAnimUntilRef.current = performance.now() + CAM_TRANSITION_MS + 120
              // If user is in MANUAL, route through toggleAuto so the
              // lookAtTransform is properly released and smooth state
              // re-inits — picking a view implies "give me the auto
              // camera again."
              if (!autoMode) toggleAuto()
            }}
            title={view.description}
          >
            {view.name}
          </button>
        ))}
      </div>

      {/* Google Earth-style nav widget: compass + tilt + zoom */}
      <div className="globe-nav" onMouseDown={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
        <div className="nav-compass" title="Rotate heading">
          <button className="nav-btn nav-rot-l" {...navHeld(rotLeft)}  title="Rotate left">↺</button>
          <div className="nav-compass-mark">N</div>
          <button className="nav-btn nav-rot-r" {...navHeld(rotRight)} title="Rotate right">↻</button>
        </div>
        <div className="nav-tilt" title="Tilt camera">
          <button className="nav-btn" {...navHeld(tiltUp)}   title="Tilt up">▲</button>
          <button className="nav-btn" {...navHeld(tiltDown)} title="Tilt down">▼</button>
        </div>
        <div className="nav-zoom" title="Zoom">
          <button className="nav-btn" {...navHeld(zoomIn)}  title="Zoom in">+</button>
          <button className="nav-btn" {...navHeld(zoomOut)} title="Zoom out">−</button>
        </div>
      </div>
    </div>
  )
}
