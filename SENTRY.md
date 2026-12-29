# Error reporting — what we collect, when, and why

This viewer uses [Sentry](https://sentry.io/) to capture crashes anonymously
so they can be debugged. This page is the human-readable summary of exactly
what gets sent. The implementation is in
[`src/utils/sentry.js`](src/utils/sentry.js).

## Preview builds

Feature branches use the shared `preview-staging` project. Staging builds only
report from HTTPS branch previews on Cloudflare Pages and the website's
staging hosts under `/log-viewer/`. The browser reports up to five distinct
failures per page using the app, preview host, revision, fixed error category
and numeric source position. Reports exclude messages, URLs, flight logs,
user identity, breadcrumbs and replay, even after consent.

Desktop, local, automated and unverified builds stay silent. A production
bundle on a preview host and a preview bundle on a production host also stay
silent.

## Production loading model

Sentry boots on every page load (when `VITE_SENTRY_DSN` is set) in
**always-anonymous mode** — no PII, no IP address, URL query strings
stripped, no user-action breadcrumbs. The "consent banner" you see on first
visit is **not** asking permission to run Sentry; it asks permission to
attach breadcrumbs (which buttons you clicked) to future error reports.

| | Before consent (default) | After Accept | After Decline |
|---|---|---|---|
| Crash reports | ✓ anonymous | ✓ anonymous | ✓ anonymous |
| IP address | scrubbed | scrubbed | scrubbed |
| URL query strings | scrubbed | scrubbed | scrubbed |
| Breadcrumbs (click / console) | not collected | collected | not collected |
| `_ga` analytics cookie | not set | set | not set |
| GA4 cookieless pings | sent | upgraded to full | continue cookieless |

To disable production reporting, leave `VITE_SENTRY_DSN` empty in the
production build environment.

## What gets sent on a crash

A crash report contains, at most:
- The error message and JavaScript stack trace
- The browser/OS user-agent string (Sentry's default; we don't add to it)
- The HTTP referrer + URL **with query string removed**
- The build's release tag (commit SHA — `VITE_RELEASE`)
- Click/console breadcrumbs only **if you accepted consent** before the crash

When the crash is a flight-log parse failure (both Rust and C parsers
rejected your file), the report ALSO carries:
- File size in bytes
- File extension
- Firmware revision string from the log header (e.g. `INAV 9.0.1`)
- Frame schema field names (the column list, e.g. `["loopIteration","time","axisP[0]"]`)
- The parser error message

This metadata is what's needed to reproduce a parser bug — we can hand it to
the firmware-side maintainers (iNAV, Betaflight, blackbox-log) without
touching your actual flight data.

## What never gets sent

- The bytes of any flight log
- GPS coordinates from your log
- Your IP address (scrubbed in `beforeSend`)
- Email, name, or any account identifier (the viewer has no auth)
- URL query strings (might contain shared-log identifiers)

## Code references

- `src/utils/sentry.js` — init, beforeSend scrubbing, captureParseError
- `src/utils/parseBlackbox.js` — calls captureParseError when both parsers fail
- `src/components/ConsentBanner.jsx` — the UI prompt
- `src/utils/analytics.js` — calls upgradeSentryConsent on Accept

## Turning it off

In a production build environment, leave `VITE_SENTRY_DSN` empty.

In a running browser session, opening DevTools and clearing
`localStorage.analytics-consent-v1` brings the banner back; clicking
Decline keeps Sentry running but in the most-anonymous configuration
(no breadcrumbs ever attached).

## Source maps

Only a verified Cloudflare Pages build of `master` can upload source maps.
It requires `SENTRY_AUTH_TOKEN`, `SENTRY_ORG=narenanacom` and
`SENTRY_PROJECT=rc-log-viewer`. The maps are deleted from `dist/`
after upload, so users never download them. This lets stack traces in
the Sentry UI resolve to readable React component names instead of
minified `(c5)→(b3)` symbols.
