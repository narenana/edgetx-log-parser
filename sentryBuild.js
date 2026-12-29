// Build-only. Never select a Sentry project from Vite's mode or the runtime URL alone.
// This is the public browser key for preview-staging, never an upload credential.
const previewDsn = 'https://a4f75893c2cfa15b1ff403f85b8b1316@o4511331888005120.ingest.us.sentry.io/4512686100643840';
const production = /^https:\/\/[a-f0-9]{32}@o4511331888005120\.ingest\.us\.sentry\.io\/4511332010229760$/;
const off = { stage: '', dsn: '', release: '', upload: false };

export function reportingBuild(command, mode, head, branch, env) {
  if (command !== 'build' || mode !== 'production' || !/^[a-f0-9]{40}$/.test(head) || env.VITE_BUILD_TARGET !== 'web') return off;
  const pages = env.CF_PAGES === '1';
  // Pages checks out a detached commit. Require its declared SHA to agree with Git.
  if (pages) {
    if (!env.CF_PAGES_BRANCH || env.CF_PAGES_COMMIT_SHA !== head) return off;
    if (branch !== 'HEAD' && branch !== env.CF_PAGES_BRANCH) return off;
    branch = env.CF_PAGES_BRANCH;
  } else if (env.CF_PAGES_BRANCH || env.CF_PAGES_COMMIT_SHA) return off;
  if (!branch || branch === 'HEAD') return off;
  if (branch !== 'master') {
    return { stage: 'staging', dsn: previewDsn, release: 'rc-log-viewer-staging@' + head.slice(0, 12), upload: false };
  }
  const dsn = env.VITE_SENTRY_DSN;
  if (!dsn || !production.test(dsn)) return off;
  return {
    stage: 'production', dsn, release: env.VITE_RELEASE || head,
    upload: pages && !!env.SENTRY_AUTH_TOKEN && env.SENTRY_ORG === 'narenanacom' && env.SENTRY_PROJECT === 'rc-log-viewer',
  };
}
