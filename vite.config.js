import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { defineConfig, loadEnv } from 'vite'
import { reportingBuild } from './sentryBuild'
import react from '@vitejs/plugin-react'
import cesium from 'vite-plugin-cesium'
import { VitePWA } from 'vite-plugin-pwa'
import wasm from 'vite-plugin-wasm'
import topLevelAwait from 'vite-plugin-top-level-await'
import { sentryVitePlugin } from '@sentry/vite-plugin'

// Dual-target build:
//   VITE_BUILD_TARGET=web      → hosted (Cloudflare Pages, mounted at /log-viewer/
//                                via a path-stripping Worker — see ../website/).
//                                Adds vite-plugin-pwa: manifest, service worker.
//   VITE_BUILD_TARGET=desktop  → packaged for Electron, file:// loads. PWA
//                                disabled — Electron has its own shell.
//
// `base: './'` makes index.html references relative to the page URL, so the
// same dist/ works for both targets:
//   - Electron: file:///.../dist/index.html → resolves ./assets/* locally
//   - Web:      mydomain.com/log-viewer/    → resolves to .../log-viewer/assets/*
//                                             (Worker strips → Pages serves dist/)
// If we later add path-based routing inside the SPA (e.g. /log-viewer/share/abc),
// switch to `base: '/log-viewer/'` and add a post-build step to flatten
// vite-plugin-cesium's nested output. For now, query-param sharing keeps things
// simple.
const pkg = createRequire(import.meta.url)('./package.json')

// Replaces %APP_VERSION% in index.html (JSON-LD softwareVersion) with the
// package.json version at build time, so structured data never drifts from
// the released version.
const htmlVersionToken = {
  name: 'html-version-token',
  transformIndexHtml(html) {
    return html.replace(/%APP_VERSION%/g, pkg.version)
  },
}

export default defineConfig(({ command, mode }) => {
  const isDesktop = process.env.VITE_BUILD_TARGET === 'desktop'

  const env = { ...loadEnv(mode, process.cwd(), 'VITE_'), ...process.env };
  let head = '', branch = '';
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch { /* No verified revision, no telemetry. */ }
  const target = reportingBuild(command, mode, head, branch, env);
  const sentryUploadEnabled = target.upload

  const pwa = VitePWA({
    // Re-enabled after the self-destroying flush deploy ran for ~2 weeks.
    // History: a Worker bug (Pages' 308 `Location: /` redirect leaked past
    // the `/log-viewer/` prefix) caused the SW to cache the landing page
    // HTML under the viewer's precache key. The Worker fix shipped in
    // narenana-website, then this config ran with `selfDestroying: true`
    // long enough that any user who'd loaded the viewer during the bug
    // window would have flushed the bad SW. PWA install + offline now
    // work again.
    selfDestroying: false,
    registerType: 'autoUpdate',
    injectRegister: 'auto',
    devOptions: { enabled: false },

    manifest: {
      name: 'RC Log Viewer',
      short_name: 'RC Logs',
      description:
        'Drop EdgeTX CSV or iNAV / Betaflight blackbox logs and replay the ' +
        'entire flight on a 3D globe with synced charts. Works in the ' +
        'browser — your logs never leave your machine.',
      theme_color: '#0e1117',
      background_color: '#0e1117',
      display: 'standalone',
      start_url: '.',
      scope: '.',
      orientation: 'any',
      // App mark: delta wing + cyan flight path on a dark tile (favicon.svg
      // is the source of truth; the PNGs are rendered from it at build-asset
      // time via scripts in scratchpad). iOS install picks up the
      // apple-touch-icon <link> in index.html.
      icons: [
        {
          src: 'icon-192.png',
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any',
        },
        {
          src: 'icon-512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any maskable',
        },
        {
          src: 'favicon.svg',
          sizes: 'any',
          type: 'image/svg+xml',
          purpose: 'any',
        },
      ],
    },

    workbox: {
      // Only Vite's fingerprinted bundles are immutable. Public family files
      // also live under assets/ but need content revisions on every release.
      dontCacheBustURLsMatching: /\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.(?:js|css)$/,
      // Versioned family imports resolve to the active precache revision offline.
      ignoreURLParametersMatching: [/^v$/, /^utm_/, /^fbclid$/],
      // App shell + sample log. CSV included so the demo button works offline.
      // `wasm` included so the blackbox parsers (Rust ~125 KB, C ~62 KB) are
      // in the precache on every load. Without it, the FIRST blackbox parse on
      // a fresh page load fetched the WASM cold from the network, racing the
      // service-worker install storm — which failed silently, so the parse
      // produced no output until a second attempt (WASM then in the HTTP
      // cache). The large Cesium WASM stays out via the `cesium/**/*` ignore
      // below, so this only adds the two small blackbox modules.
      // Exclude /cesium/* — Cesium.js alone is 5.84 MB and would force every
      // visitor to precache it before ever opening the globe. We lazy-cache
      // it via runtimeCaching below.
      globPatterns: ['**/*.{js,css,html,svg,png,ico,webmanifest,csv,woff2,wasm}'],
      // og-card.jpg is for link scrapers, not app users — keep it out of
      // every visitor's precache.
      globIgnores: ['cesium/**/*', 'og-card.jpg'],
      maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,

      // Cesium runtime gets CacheFirst — first globe open downloads, every
      // subsequent open serves from cache. 30-day expiration.
      runtimeCaching: [
        {
          urlPattern: ({ url }) => url.pathname.includes('/cesium/'),
          handler: 'CacheFirst',
          options: {
            cacheName: 'cesium-runtime',
            expiration: {
              maxEntries: 200,
              maxAgeSeconds: 30 * 24 * 60 * 60, // 30 days
            },
          },
        },
        // Satellite imagery + 3D-terrain tiles (ArcGIS). Tile URLs are
        // immutable per z/x/y, so CacheFirst is safe and makes repeat visits
        // to the same flying spot (which is most sessions — pilots replay
        // their home field) render from disk instead of the network. ArcGIS
        // serves CORS responses, so cached entries carry real sizes (no
        // opaque-response quota padding); statuses [0, 200] kept as a
        // belt-and-braces for any redirect edge.
        {
          urlPattern: ({ url }) =>
            url.hostname === 'services.arcgisonline.com' ||
            url.hostname === 'elevation3d.arcgis.com',
          handler: 'CacheFirst',
          options: {
            cacheName: 'map-tiles',
            expiration: {
              // Sized for SSE 1.5 (high-detail) terrain scenes: ~2x the tiles
              // of a default-detail view, plus preloadSiblings. Roughly
              // 100-250MB of disk at typical tile sizes; purgeOnQuotaError
              // keeps us polite on small disks.
              maxEntries: 3200,
              maxAgeSeconds: 30 * 24 * 60 * 60, // 30 days
              purgeOnQuotaError: true,
            },
            cacheableResponse: { statuses: [0, 200] },
          },
        },
      ],
    },
  })

  return {
    // A production DSN from .env.production must never leak into a preview.
    envPrefix: ['VITE_BUILD_TARGET', 'VITE_CESIUM_TOKEN', 'VITE_GA_ID', 'VITE_FEEDBACK_API', 'VITE_USAGE_API', 'VITE_DEBRIEF_API'],
    define: {
      'import.meta.env.VITE_SENTRY_DSN': JSON.stringify(target.dsn),
      'import.meta.env.VITE_SENTRY_STAGE': JSON.stringify(target.stage),
      'import.meta.env.VITE_RELEASE': JSON.stringify(target.release),
    },
    // wasm + topLevelAwait teach Vite/Rollup to handle the ESM-style WASM
    // import that `wasm-pack build --target bundler` emits — needed by
    // `@narenana/blackbox-parser`. Order matters: wasm before topLevelAwait.
    // sentryVitePlugin must come LAST so it sees the final emitted bundle
    // for source-map upload + release tagging.
    plugins: [
      htmlVersionToken,
      react(),
      wasm(),
      topLevelAwait(),
      cesium(),
      ...(isDesktop ? [] : [pwa]),
      ...(sentryUploadEnabled
        ? [
            sentryVitePlugin({
              authToken: env.SENTRY_AUTH_TOKEN,
              org: env.SENTRY_ORG,
              project: env.SENTRY_PROJECT,
              release: { name: target.release },
              telemetry: false,
              sourcemaps: { filesToDeleteAfterUpload: ['dist/**/*.map'] },
            }),
          ]
        : []),
    ],
    // Generate source maps so the Sentry plugin has something to upload.
    // Without this, stack traces in the Sentry UI stay minified.
    build: { outDir: 'dist', sourcemap: sentryUploadEnabled ? 'hidden' : false },
    // Vite worker contexts use a separate plugin pipeline. The blackbox
    // parser worker needs the same WASM glue, so re-register both
    // plugins here. Without this the worker build fails with the
    // "ESM integration proposal for Wasm" error.
    worker: {
      format: 'es',
      plugins: () => [wasm(), topLevelAwait()],
    },
    base: './',
    // Desktop builds need a stub for `virtual:pwa-register/react` since the
    // PWA plugin isn't active. PwaUpdate.jsx imports it statically; the stub
    // satisfies Vite's resolve without changing runtime behaviour (the
    // component is never mounted on desktop).
    resolve: isDesktop
      ? {
          alias: {
            'virtual:pwa-register/react': new URL(
              './src/utils/pwa-stub.js',
              import.meta.url,
            ).pathname,
          },
        }
      : {},
    server: { port: 5173, strictPort: true, hmr: { port: 5173 } },
  }
})
