import { describe, expect, it } from 'vitest';
import { reportingBuild } from '../../sentryBuild';
import { allowedHost, previewFilter } from './reporting';

const head = 'b'.repeat(40);
const prod = 'https://' + 'a'.repeat(32) + '@o4511331888005120.ingest.us.sentry.io/4511332010229760';
const env = { VITE_SENTRY_DSN: prod, VITE_BUILD_TARGET: 'web', SENTRY_AUTH_TOKEN: 'mock', SENTRY_ORG: 'narenanacom', SENTRY_PROJECT: 'rc-log-viewer' };
const branch = 'codex/test';
const preview = 'change-3.edgetx-log-parser.pages.dev';

describe('isolated Sentry builds', () => {
  it('pins the preview project and release even when production settings exist', () => {
    const target = reportingBuild('build', 'production', head, branch, env);
    expect(new URL(target.dsn).pathname).toBe('/4512686100643840');
    expect(new URL(target.dsn).hostname).toBe('o4511331888005120.ingest.us.sentry.io');
    expect(target.release).toBe('rc-log-viewer-staging@' + head.slice(0, 12));
    expect(target.stage).toBe('staging');
    expect(target.upload).toBe(false);
    expect(reportingBuild('build', 'production', head, 'master', { ...env, VITE_SENTRY_DSN: target.dsn }).dsn).toBe('');
  });

  it('rejects unknown builds and never upgrades the wrong commit to production', () => {
    expect(reportingBuild('serve', 'production', head, branch, env).dsn).toBe('');
    expect(reportingBuild('build', 'test', head, branch, env).dsn).toBe('');
    expect(reportingBuild('build', 'production', head, 'HEAD', env).dsn).toBe('');
    expect(reportingBuild('build', 'production', head, 'master', { ...env, VITE_SENTRY_DSN: '' }).dsn).toBe('');
    const pages = { ...env, CF_PAGES: '1', CF_PAGES_COMMIT_SHA: head, CF_PAGES_BRANCH: 'master' };
    expect(reportingBuild('build', 'production', head, 'HEAD', pages).dsn).toBe(prod);
    expect(reportingBuild('build', 'production', head, branch, pages).dsn).toBe('');
    expect(reportingBuild('build', 'production', head, 'HEAD', { ...pages, CF_PAGES_COMMIT_SHA: 'a'.repeat(40) }).dsn).toBe('');
    const feature = reportingBuild('build', 'production', head, 'HEAD', { ...pages, CF_PAGES_BRANCH: branch });
    expect(feature.stage).toBe('staging');
    expect(feature.upload).toBe(false);
    expect(reportingBuild('build', 'production', head, 'HEAD', pages).upload).toBe(true);
    expect(reportingBuild('build', 'production', head, 'HEAD', { ...pages, SENTRY_PROJECT: 'preview-staging' }).upload).toBe(false);
    expect(reportingBuild('build', 'production', head, branch, { ...env, VITE_BUILD_TARGET: 'desktop' }).dsn).toBe('');
  });
});

describe('Sentry runtime isolation', () => {
  it('matches only the intended secure deployments', () => {
    const live = new URL('https://www.narenana.com/log-viewer/');
    expect(allowedHost('production', live)).toBe(true);
    expect(allowedHost('staging', live)).toBe(false);
    expect(allowedHost('production', new URL('https://edgetx-log-parser.pages.dev/'))).toBe(true);
    expect(allowedHost('staging', new URL('https://' + preview))).toBe(true);
    expect(allowedHost('production', new URL('https://' + preview))).toBe(false);
    for (const url of ['https://localhost', 'http://' + preview, 'https://' + preview + ':444', 'https://a.' + preview,
      'https://' + preview + '.example.org', 'https://-edgetx-log-parser.edgetx-log-parser.pages.dev', 'https://other.pages.dev']) {
      expect(allowedHost('staging', new URL(url))).toBe(false);
      expect(allowedHost('production', new URL(url))).toBe(false);
    }
    for (const proxy of ['latest.narenana.com', 'narenana-website.narenana.workers.dev', 'change-4-narenana-website.narenana.workers.dev']) {
      expect(allowedHost('staging', new URL('https://' + proxy + '/log-viewer/'))).toBe(true);
      expect(allowedHost('staging', new URL('https://' + proxy + '/log-viewer-bad/'))).toBe(false);
      expect(allowedHost('production', new URL('https://' + proxy + '/log-viewer/'))).toBe(false);
    }
    expect(allowedHost('production', new URL('https://www.narenana.com/'))).toBe(false);
    expect(allowedHost('staging', new URL('https://other.narenana.workers.dev/log-viewer/'))).toBe(false);
  });

  it('sends only fixed diagnostics and caps duplicate reports', () => {
    const send = previewFilter(preview, 'test-release');
    const privateText = 'pilot@example.org 49.4322,-71.2844 /flight.BBL?share=my-secret';
    const event = {
      user: { id: privateText }, tags: { caller: privateText }, request: { url: privateText },
      breadcrumbs: [{ message: privateText }], extra: { data: privateText }, message: privateText,
      exception: { values: [{ type: 'TypeError', value: privateText,
        stacktrace: { frames: [{ filename: privateText, lineno: 9, colno: 7 }] } }] },
    };
    const clean = send(event);
    expect(clean?.environment).toBe('staging');
    expect(clean?.tags).toMatchObject({ app: 'rc-log-viewer', preview });
    expect(clean?.fingerprint?.[0]).toBe('rc-log-viewer');
    expect(clean?.release).toBe('test-release');
    expect(JSON.stringify(clean)).not.toContain(privateText);
    expect(send(event)).toBeNull();
    const outputs = Array.from({ length: 10 }, (_, lineno) =>
      send({ exception: { values: [{ stacktrace: { frames: [{ lineno }] } }] } }));
    expect(outputs.filter(Boolean)).toHaveLength(4);
  });
});
