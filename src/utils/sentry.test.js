import { afterEach, expect, it, vi } from 'vitest';
import { reportingBuild } from '../../sentryBuild';

const sdk = vi.hoisted(() => ({
  init: vi.fn(), replayIntegration: vi.fn(), globalHandlersIntegration: vi.fn(), dedupeIntegration: vi.fn(),
  breadcrumbsIntegration: vi.fn(), addIntegration: vi.fn(), linkedErrorsIntegration: vi.fn(),
  functionToStringIntegration: vi.fn(), inboundFiltersIntegration: vi.fn(), httpContextIntegration: vi.fn(),
  ErrorBoundary: vi.fn(),
}));
vi.mock('@sentry/react', () => sdk);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.resetModules();
});

async function init(url, automated = false, branch = 'feature') {
  const location = new URL(url);
  const navigator = { webdriver: automated };
  vi.stubGlobal('location', location);
  vi.stubGlobal('navigator', navigator);
  vi.stubGlobal('window', { navigator, location, addEventListener: vi.fn() });
  const config = reportingBuild('build', 'production', 'b'.repeat(40), branch, {
    VITE_BUILD_TARGET: 'web',
    VITE_SENTRY_DSN: 'https://' + 'a'.repeat(32) + '@o4511331888005120.ingest.us.sentry.io/4511332010229760',
  });
  vi.stubEnv('VITE_SENTRY_DSN', config.dsn);
  vi.stubEnv('VITE_SENTRY_STAGE', config.stage);
  vi.stubEnv('VITE_RELEASE', config.release);
  vi.stubEnv('VITE_BUILD_TARGET', 'web');
  const api = await import('./sentry');
  api.initSentry();
  api.initSentry();
  api.upgradeSentryConsent();
}

it('initializes the minimal staging SDK once with the isolated project', async () => {
  await init('https://feature.edgetx-log-parser.pages.dev/?email=hidden');
  expect(sdk.init).toHaveBeenCalledTimes(1);
  const options = sdk.init.mock.calls[0][0];
  expect(new URL(options.dsn).pathname).toBe('/4512686100643840');
  expect(options).toMatchObject({ environment: 'staging', defaultIntegrations: false, sendDefaultPii: false, sendClientReports: false });
  expect(sdk.replayIntegration).not.toHaveBeenCalled();
  expect(sdk.breadcrumbsIntegration).not.toHaveBeenCalled();
  const event = options.beforeSend({ message: 'hidden', extra: { name: 'hidden' } });
  expect(event.tags).toMatchObject({ app: 'rc-log-viewer', preview: 'feature.edgetx-log-parser.pages.dev' });
  expect(JSON.stringify(event)).not.toContain('hidden');
});

it('stays silent on the live host even with a valid preview build', async () => {
  await init('https://www.narenana.com/log-viewer/');
  expect(sdk.init).not.toHaveBeenCalled();
});

it('never starts production reporting from a preview host', async () => {
  await init('https://feature.edgetx-log-parser.pages.dev/', false, 'master');
  expect(sdk.init).not.toHaveBeenCalled();
});

it('retains the production SDK on its exact host', async () => {
  await init('https://www.narenana.com/log-viewer/', false, 'master');
  expect(sdk.init).toHaveBeenCalledTimes(1);
  const options = sdk.init.mock.calls[0][0];
  expect(new URL(options.dsn).pathname).toBe('/4511332010229760');
  expect(options).toMatchObject({ environment: 'production' });
  expect(sdk.breadcrumbsIntegration).toHaveBeenCalledTimes(1);
});

it('suppresses automated preview traffic', async () => {
  await init('https://feature.edgetx-log-parser.pages.dev/', true);
  expect(sdk.init).not.toHaveBeenCalled();
});
