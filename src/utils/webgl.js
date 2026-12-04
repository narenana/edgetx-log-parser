/**
 * WebGL availability, for the two views that need it (the Cesium 3D globe
 * and the three.js attitude view in Classic).
 *
 * Some machines expose WebGL but can't create a context: hardware
 * acceleration switched off, a blocklisted GPU or driver, a remote desktop.
 * Cesium then throws "The browser supports WebGL, but initialization
 * failed." (Sentry RC-LOG-VIEWER-11). Before this check that error reached
 * the app-level error boundary and replaced the whole viewer with a crash
 * panel, so the pilot's log looked broken. Probe once, up front, and let the
 * views show a plain message instead of mounting.
 */

let cached

export function webglAvailable() {
  if (cached !== undefined) return cached
  try {
    const canvas = document.createElement('canvas')
    const gl =
      canvas.getContext('webgl2') ||
      canvas.getContext('webgl') ||
      canvas.getContext('experimental-webgl')
    cached = !!gl
    // Hand the context back now; browsers cap live contexts (~16).
    gl?.getExtension?.('WEBGL_lose_context')?.loseContext()
  } catch {
    cached = false
  }
  return cached
}

// Errors that mean "no usable WebGL here" rather than a bug in our code:
// Cesium's RuntimeErrors and three.js's WebGLRenderer constructor failure.
const WEBGL_UNAVAILABLE =
  /browser supports WebGL, but initialization failed|browser does not support WebGL|Error creating WebGL context|WebGL context could not be created|WebGL is not supported/i

export function isWebGLUnavailableError(err) {
  return WEBGL_UNAVAILABLE.test(String((err && err.message) || err || ''))
}

// Test hook: forget the cached probe result.
export function _resetWebglProbe() {
  cached = undefined
}
