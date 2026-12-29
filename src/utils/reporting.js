const app = 'rc-log-viewer';
const pagesPreview = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.edgetx-log-parser\.pages\.dev$/;

export function allowedHost(stage, location) {
  const { protocol, hostname, port } = location;
  if (protocol !== 'https:' || port) return false;
  if (stage === 'production' && hostname === 'edgetx-log-parser.pages.dev') return true;
  if (stage === 'staging' && pagesPreview.test(hostname)) return true;
  // The website reverse proxy serves other apps on the same origin.
  if (!location.pathname.startsWith('/log-viewer/')) return false;
  if (stage === 'production') return hostname === 'narenana.com' || hostname === 'www.narenana.com';
  return stage === 'staging' && (hostname === 'latest.narenana.com' ||
    /^(?:[a-z0-9][a-z0-9-]{0,44}-)?narenana-website\.narenana\.workers\.dev$/.test(hostname));
}

// Send a new event built from fixed codes and numeric source positions, never
// arbitrary messages, URLs, request data, logs, breadcrumbs or user context.
export function previewFilter(preview, release) {
  const seen = new Set();
  return (event) => {
    if (seen.size >= 5) return null;
    const exceptions = event.exception?.values;
    const exception = exceptions?.[exceptions.length - 1];
    const type = exception?.type;
    const kind = typeof type === 'string' && /^(Type|Syntax|Reference|Range|URI|Eval)Error$/.test(type) ? type : 'Error';
    const frames = exception?.stacktrace?.frames;
    const frame = frames?.[frames.length - 1];
    const line = Number.isSafeInteger(frame?.lineno) ? frame?.lineno : 0;
    const column = Number.isSafeInteger(frame?.colno) ? frame?.colno : 0;
    const area = event.tags?.kind === 'parse_failure' ? 'parser' : event.tags?.kind === 'chunk_persistent' ? 'chunk'
      : event.tags?.boundary === 'view' ? 'view' : event.tags?.detector ? 'debrief' : 'runtime';
    const fingerprint = [app, area, kind, String(line), String(column)];
    const signature = fingerprint.join(':');
    if (seen.has(signature)) return null;
    seen.add(signature);
    return {
      event_id: /^[0-9a-f]{32}$/.test(event.event_id || '') ? event.event_id : undefined,
      platform: 'javascript', environment: 'staging', release,
      level: event.level === 'warning' ? 'warning' : 'error',
      message: signature, fingerprint, tags: { app, preview, area },
    };
  };
}
