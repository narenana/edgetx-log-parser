/**
 * Sentry error reporting — privacy-first, consent-aware.
 *
 * Boots on every page load (no-op if VITE_SENTRY_DSN is empty), runs in
 * always-anonymous mode (no PII, no IPs, query strings scrubbed), and
 * captures unhandled errors plus explicitly-reported parse failures.
 *
 * Consent model (Option B — "Consent Mode degraded"):
 *   - DEFAULT (page load, before consent decision):
 *       * sendDefaultPii: false
 *       * IP scrubbed in beforeSend
 *       * URL query strings stripped (might contain log filenames)
 *       * Default breadcrumbs DISABLED (no click/console capture) so we
 *         don't passively record what the user clicked before they
 *         consented to anything
 *       * Errors still caught and reported anonymously
 *   - AFTER `upgradeSentryConsent()`:
 *       * Breadcrumbs integration added — console + click + fetch breadcrumbs
 *         ride along with future errors, making them much easier to debug.
 *       * IP and URL still scrubbed (we never want those).
 *
 * Why we still scrub IP/URL on consent grant: the viewer doesn't have user
 * accounts, so there's nothing on the Sentry side that benefits from
 * knowing the user's IP. The information would only marginally help (rough
 * geo) and meaningfully hurt (PII storage). Keep it scrubbed.
 *
 * What we never collect:
 *   - The bytes of any flight log
 *   - GPS coordinates
 *   - User-identifiable info (no auth, no email, no UA fingerprint)
 *
 * What we DO collect on parse failure (via captureParseError):
 *   - File size in bytes
 *   - Firmware product/version string from the log header
 *   - Frame schema field names (the column list, e.g. "loopIteration,time,axisP")
 *   - The error message from the parser
 */

import * as Sentry from '@sentry/react'
import { allowedHost, previewFilter } from './reporting'

const DSN = import.meta.env.VITE_SENTRY_DSN
const STAGE = import.meta.env.VITE_SENTRY_STAGE
const RELEASE = import.meta.env.VITE_RELEASE || 'dev'
const IS_WEB = import.meta.env.VITE_BUILD_TARGET === 'web'

let initialized = false
let consentGranted = false

/**
 * Never report from local dev builds or automated/headless browsers.
 * A local production-mode build (e.g. a CI / Playwright run on
 * localhost) carries the real DSN and was flooding prod Sentry with
 * headless-WebGL failures and test noise (release=local, 0 users). Real
 * users are neither on a localhost host nor flagged navigator.webdriver,
 * so this keeps the prod project clean without losing any real signal.
 */
export function isSentryAvailable() {
  return IS_WEB && !!DSN && typeof location !== 'undefined' &&
    !globalThis.navigator?.webdriver && allowedHost(STAGE, location)
}

/**
 * Initialise Sentry. Safe to call multiple times — second call is a no-op.
 * Called from main.jsx before React renders.
 */
export function initSentry() {
  if (initialized) return
  if (!isSentryAvailable()) return

  initialized = true

  if (STAGE === 'staging') {
    Sentry.init({
      dsn: DSN, release: RELEASE, environment: STAGE,
      sendDefaultPii: false, sendClientReports: false, defaultIntegrations: false,
      integrations: [Sentry.globalHandlersIntegration(), Sentry.dedupeIntegration()],
      beforeSend: previewFilter(location.hostname, RELEASE),
    })
    return
  }

  Sentry.init({
    beforeBreadcrumb(crumb) {
      // Console lines can carry findings JSON or parser diagnostics —
      // drop anything JSON-shaped or long before it reaches Sentry.
      if (crumb.category === 'console') {
        const m = String(crumb.message || '')
        if (m.length > 200 || /[{[]"/.test(m)) return null
      }
      return crumb
    },
    dsn: DSN,
    release: RELEASE,
    environment: STAGE,
    sendDefaultPii: false,

    ignoreErrors: [
      // PWA service-worker lifecycle failures are transient / environmental
      // (a network blip, or sw.js swapping mid-deploy), not actionable bugs.
      /Failed to (update|register|unregister) a ServiceWorker/i,
      /ServiceWorker script .* encountered an error during (installation|activation)/i,
      // Stale client after a deploy: the app reloads itself once to recover
      // (see lazyWithReload). The benign first failure isn't worth a report; a
      // persistent one is reported distinctly via reportChunkLoadFailed().
      /error loading dynamically imported module/i,
      /Failed to fetch dynamically imported module/i,
      /Importing a module script failed/i,
      // A third-party map server (ArcGIS imagery/elevation, OpenStreetMap)
      // answered a Cesium tile or terrain request with an HTTP error, and
      // Cesium let the rejection go unhandled. It's a plain RequestErrorEvent
      // object — no stack, nothing of ours to fix; the tile just doesn't
      // draw (Sentry RC-LOG-VIEWER-Y, a 500).
      /Object captured as promise rejection with keys: response, responseHeaders, statusCode/,
    ],

    // Default integrations include Breadcrumbs which records console logs,
    // clicks, and fetch — useful for debugging but recorded passively. In
    // degraded mode (pre-consent) we strip the user-action ones; we re-add
    // them on consent grant via upgradeSentryConsent().
    defaultIntegrations: false,
    integrations: [
      Sentry.dedupeIntegration(),
      Sentry.functionToStringIntegration(),
      Sentry.inboundFiltersIntegration(),
      // GlobalHandlers catches window.onerror + unhandledrejection — that's
      // the whole point of having Sentry here, so always on.
      Sentry.globalHandlersIntegration({ onerror: true, onunhandledrejection: true }),
      Sentry.linkedErrorsIntegration(),
      Sentry.httpContextIntegration(),
    ],

    // No tracing / replay / profiling — those would be high-data features
    // requiring real consent.
    tracesSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,

    beforeSend(event) {
      // Always scrub IP — we never want it.
      if (event.user) {
        delete event.user.ip_address
        delete event.user.email
        delete event.user.id
      } else {
        event.user = { ip_address: null }
      }

      // Strip URL query string — log filenames or share params don't belong
      // in error reports.
      if (event.request?.url) {
        try {
          const u = new URL(event.request.url)
          event.request.url = u.origin + u.pathname
        } catch {
          // Malformed URL — drop it entirely rather than risk leaking.
          event.request.url = '[scrubbed]'
        }
      }

      return event
    },
  })
}

/**
 * Upgrade from degraded-anonymous to full-anonymous-with-breadcrumbs.
 * Called from analytics.js when the user clicks Accept on the consent
 * banner. We don't unscrub IP or URL — those stay anonymous always.
 * What changes: breadcrumbs (console / clicks / fetch) start riding along
 * with future error events so we can see what happened before a crash.
 */
export function upgradeSentryConsent() {
  if (consentGranted || STAGE !== 'production') return
  consentGranted = true
  if (!initialized) return

  Sentry.addIntegration(Sentry.breadcrumbsIntegration({
    console: true,
    dom: true,
    fetch: true,
    history: false,
    sentry: true,
    xhr: true,
  }))
}

/**
 * Capture a parser failure with privacy-safe context. Called from
 * parseBlackbox.js after both Rust and C parsers have rejected a file.
 *
 * @param {Error} err               The error thrown by the parser
 * @param {object} ctx              Privacy-safe context only
 * @param {number} ctx.fileSize     bytes
 * @param {string} ctx.filename     just the basename + extension, no path
 * @param {string} [ctx.firmware]   e.g. "Cleanflight", "iNAV 9.0.1"
 * @param {string[]} [ctx.fields]   frame schema field names (strings only)
 * @param {string} [ctx.parserChain] which parsers were tried (e.g. "rust→c")
 */
// Messages that mean "this file isn't a (supported) blackbox log" — user input,
// not a parser bug. They're already counted in usage logging (parse_failed), so
// Sentry should keep only UNEXPECTED failures: a real log the parser choked on
// (MalformedFrameDef…) or a stall. Keeps the error feed actionable.
const EXPECTED_PARSE_REJECTION = /header|truncated|unsupported firmware|MissingHeader|UnsupportedFirmwareVersion|InvalidFirmware|no main frames|no data|\bempty\b/i

export function captureParseError(err, ctx) {
  if (!initialized) return
  if (EXPECTED_PARSE_REJECTION.test(String((err && err.message) || err || ''))) return

  Sentry.captureException(err, {
    tags: {
      kind: 'parse_failure',
      parser_chain: ctx.parserChain || 'unknown',
    },
    extra: {
      file_size_bytes: ctx.fileSize,
      // Extension + size only — file names can carry the pilot's name
        // (the founding fixtures literally did), and identifiers don't
        // belong in crash reports. Design §3.6.
        file_ext: String(ctx.filename || '').split('.').pop().toLowerCase().slice(0, 8),
      firmware: ctx.firmware,
      schema_fields: ctx.fields,
    },
  })
}

/**
 * A dynamic import failed AGAIN after the one self-healing reload
 * (lazyWithReload) — not just a stale client, a persistent chunk problem
 * (deploy gap, broken cache). Reported with its own message so it bypasses the
 * dynamic-import `ignoreErrors` entries and stays visible as a real signal.
 */
export function reportChunkLoadFailed(key) {
  if (!isSentryAvailable() || !initialized) return
  Sentry.captureMessage('chunk failed to load after reload: ' + String(key).slice(0, 40), {
    level: 'error',
    tags: { kind: 'chunk_persistent' },
  })
}

// Re-export the React Error Boundary so main.jsx can wrap <App />.
export const SentryErrorBoundary = Sentry.ErrorBoundary

/**
 * A visualisation pane (3D globe, attitude view) crashed and was contained
 * by ViewErrorBoundary. Reported like the app-level boundary would, plus a
 * `view` tag; the rest of the viewer kept working.
 */
export function reportViewError(err, view, componentStack) {
  if (!isSentryAvailable() || !initialized) return
  Sentry.captureException(err, {
    tags: { view: String(view || 'unknown').slice(0, 20), boundary: 'view' },
    contexts: componentStack ? { react: { componentStack: String(componentStack).slice(0, 2000) } } : undefined,
  })
}

/**
 * Debrief detector failures — shape-only reporting ({id, error_name}),
 * never messages (which could interpolate log values). Design §3.6.
 */
export function reportDebriefErrors(errors) {
  if (!isSentryAvailable() || !Array.isArray(errors)) return
  for (const e of errors) {
    Sentry.captureMessage('debrief detector failed: ' + String(e.id).slice(0, 24), {
      level: 'warning',
      tags: { detector: String(e.id).slice(0, 24), error_name: String(e.error_name).slice(0, 40) },
    })
  }
}
