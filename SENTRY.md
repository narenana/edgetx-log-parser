# Error reporting — what we collect, when, and why

This viewer uses [Sentry](https://sentry.io/) to capture crashes anonymously
so they can be debugged. This page is the human-readable summary of exactly
what gets sent. The implementation is in
[`src/utils/sentry.js`](src/utils/sentry.js).

## Preview builds

Search the shared Sentry project `preview-staging` (ID `4512686100643840`)
with `environment:staging app:rc-log-viewer`. Narrow by the `preview` tag
(browser hostname) and release `rc-log-viewer-staging@<first 12 Git SHA characters>`.
Production uses a separate project (ID `4511332010229760`).

[`sentryBuild.js`](sentryBuild.js) selects one project for a production-mode
web build. It checks the Git revision and branch against Cloudflare Pages
metadata when present. [`allowedHost`](src/utils/reporting.js) then checks
the browser's HTTPS host on the default port.

| Build | Allowed hosts |
| --- | --- |
| Feature branch | One label before `.edgetx-log-parser.pages.dev` |
| Feature branch behind the website | Only under `/log-viewer/` on `latest.narenana.com`, `narenana-website.narenana.workers.dev` and its branch-prefixed hosts |
| `master` | `edgetx-log-parser.pages.dev`, or `/log-viewer/` on `www.narenana.com` and `narenana.com` |

Desktop builds, localhost, WebDriver, unverified revisions and mismatched
builds and hosts stay silent. Sentry's origin filters are active too.
Copying a bundle or changing a proxy cannot switch projects. A staging
proxy serving the current production build gets no staging reports.
Older deployments and cached bundles keep their original code. Rebuild
the branch and check the release served by the proxy before testing.

Previews group errors by app, area, fixed error class and numeric source
position. Each page sends at most five distinct signatures. Reports exclude
raw messages, URLs, names, log data, GPS, breadcrumbs and replay even after
consent. Preview builds skip source maps and uploads.

### Verify or extend preview reporting

Run `npm test -- src/utils/reporting.test.js src/utils/sentry.test.js`
and `npm run build`. The tests use synthetic fixtures and a mocked SDK.
Add positive and negative host cases in those tests before changing
`allowedHost` and the Sentry origin filters. Keep both cross-project tests.
For a preview, inspect the built assets for only the staging project ID
and expected release. This check requires neither a flight log nor live traffic.

On 29 Dec 2026, the [feature preview](https://796addb5.edgetx-log-parser.pages.dev/)
at `f602595c2380` passed static asset checks. The staging change remains on
`codex/rc-log-viewer-sentry-staging`. Production and the website's proxy
selection were unchanged.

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
