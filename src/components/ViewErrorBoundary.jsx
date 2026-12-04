import { Component, useEffect } from 'react'
import { isWebGLUnavailableError } from '../utils/webgl'
import { reportViewError } from '../utils/sentry'
import { track } from '../utils/analytics'

/**
 * Keeps a crashing visualisation (the 3D globe, the Classic attitude view)
 * from taking the whole viewer down with it.
 *
 * GlobeView used to sit only inside <Suspense>, so any error it threw — no
 * WebGL on the machine (Sentry RC-LOG-VIEWER-11), a stack overflow on a long
 * log (RC-LOG-VIEWER-Z) — reached the app-level boundary in main.jsx, and
 * the pilot saw a full-page "Something broke" right after loading their log.
 * Now only the pane shows a message; charts, debrief and playback carry on.
 *
 * "No usable WebGL" is the visitor's setup, not a bug, so it isn't reported
 * to Sentry; anything else is, tagged with the view's name.
 */
export default class ViewErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    if (isWebGLUnavailableError(error)) return
    reportViewError(error, this.props.name, info?.componentStack)
  }

  render() {
    if (this.state.error) return this.props.fallback(this.state.error)
    return this.props.children
  }
}

const COPY = {
  globe: {
    title: '3D globe unavailable',
    webgl:
      "The 3D globe needs WebGL, and this browser couldn't start it. Hardware acceleration may be switched off, or the graphics driver may be blocked.",
    error: 'The 3D globe hit an error on this device.',
  },
  attitude: {
    title: 'Attitude view unavailable',
    webgl: "The attitude view needs WebGL, and this browser couldn't start it.",
    error: 'The attitude view hit an error on this device.',
  },
}

/**
 * The message a pane shows instead of its visualisation. `error` is the
 * caught error, or absent when the up-front WebGL probe already failed.
 */
export function ViewUnavailable({ view, error, onSwitchToClassic, className = '' }) {
  const webglIssue = !error || isWebGLUnavailableError(error)
  useEffect(() => {
    track('view_unavailable', { view, reason: webglIssue ? 'webgl' : 'error' })
  }, [view, webglIssue])
  const copy = COPY[view] || COPY.globe
  return (
    <div className={`view-unavailable ${className}`.trim()} role="status">
      <p className="view-unavailable-title">{copy.title}</p>
      <p>
        {webglIssue ? copy.webgl : copy.error}{' '}
        {onSwitchToClassic ? 'Your charts, debrief and the 2D map still work.' : ''}
      </p>
      {onSwitchToClassic && (
        <button type="button" className="view-unavailable-btn" onClick={onSwitchToClassic}>
          Switch to Classic view
        </button>
      )}
    </div>
  )
}
