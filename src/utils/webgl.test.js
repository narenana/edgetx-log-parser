import { describe, it, expect, afterEach } from 'vitest'
import { webglAvailable, isWebGLUnavailableError, _resetWebglProbe } from './webgl'

describe('isWebGLUnavailableError', () => {
  it("recognises Cesium's and three.js's no-WebGL errors", () => {
    // Sentry RC-LOG-VIEWER-11 (Cesium)
    expect(isWebGLUnavailableError(new Error('The browser supports WebGL, but initialization failed.'))).toBe(true)
    expect(isWebGLUnavailableError(new Error('The browser does not support WebGL.'))).toBe(true)
    // three.js WebGLRenderer
    expect(isWebGLUnavailableError(new Error('Error creating WebGL context.'))).toBe(true)
  })

  it('leaves real bugs alone', () => {
    expect(isWebGLUnavailableError(new RangeError('Maximum call stack size exceeded'))).toBe(false)
    expect(isWebGLUnavailableError(null)).toBe(false)
  })
})

describe('webglAvailable', () => {
  afterEach(() => {
    delete globalThis.document
    _resetWebglProbe()
  })

  const fakeDocument = getContext => ({
    createElement: () => ({ getContext }),
  })

  it('is false when no context can be created', () => {
    globalThis.document = fakeDocument(() => null)
    expect(webglAvailable()).toBe(false)
  })

  it('is true when WebGL 1 works, and releases the probe context', () => {
    let lost = false
    const gl = { getExtension: name => (name === 'WEBGL_lose_context' ? { loseContext: () => { lost = true } } : null) }
    globalThis.document = fakeDocument(kind => (kind === 'webgl' ? gl : null))
    expect(webglAvailable()).toBe(true)
    expect(lost).toBe(true)
  })

  it('is false (not a crash) when probing throws', () => {
    globalThis.document = fakeDocument(() => { throw new Error('boom') })
    expect(webglAvailable()).toBe(false)
  })

  it('caches the first answer', () => {
    globalThis.document = fakeDocument(() => null)
    expect(webglAvailable()).toBe(false)
    globalThis.document = fakeDocument(() => ({}))
    expect(webglAvailable()).toBe(false)
  })
})
