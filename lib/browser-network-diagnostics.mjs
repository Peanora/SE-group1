const resourceError = /^Failed to load resource: the server responded with a status of (4\d\d)(?: \(([^)\r\n]+)\))?$/u;
const requestTypes = new Set(['Fetch', 'XHR']);
const maxBufferedEvents = 32;

function diagnosticUrl(raw, origin) {
  try {
    const url = new URL(raw);
    return url.origin === origin && !url.username && !url.password && !url.hash ? url : null;
  } catch { return null; }
}

/** Correlate only browser-generated network errors. The page console remains the error authority. */
export async function createBrowserNetworkDiagnostics({ context, page, origin, onDenied, onExpected }) {
  const cdp = await context.newCDPSession(page);
  let active = null;
  const requests = new Map();
  const consoleErrors = [];
  const acceptedLogs = [];
  const equalMessage = (left, right) => left.url === right.url && left.text === right.text;
  const match = () => {
    for (let index = consoleErrors.length - 1; index >= 0; index--) {
      const entry = consoleErrors[index];
      const logIndex = acceptedLogs.findIndex(log => equalMessage(log, entry));
      if (logIndex < 0) continue;
      const [{ witness }] = acceptedLogs.splice(logIndex, 1);
      consoleErrors.splice(index, 1);
      onExpected(witness);
    }
  };
  const buffer = (events, value) => {
    if (events.length >= maxBufferedEvents) { onDenied(); return; }
    events.push(value);
    match();
  };
  cdp.on('Network.requestWillBeSent', ({ requestId, request, type, redirectResponse }) => {
    if (redirectResponse) { requests.delete(requestId); return; }
    if (!active || !requestTypes.has(type) || requests.has(requestId)) return;
    const url = diagnosticUrl(request.url, origin);
    if (!url) return;
    const candidates = active.expected.filter(rule => rule.method === request.method && rule.path === url.pathname + url.search);
    if (!candidates.length) return;
    if (requests.size >= maxBufferedEvents) { onDenied(); return; }
    requests.set(requestId, { url: url.href, candidates, stepId: active.stepId });
  });
  cdp.on('Network.responseReceived', ({ requestId, type, response }) => {
    const request = requests.get(requestId);
    if (!request) return;
    const rule = requestTypes.has(type) && response.url === request.url && !response.fromDiskCache
      && !response.fromServiceWorker && !response.fromPrefetchCache
      && request.candidates.find(candidate => candidate.status === response.status);
    if (!rule) { requests.delete(requestId); return; }
    request.witness = { stepId: request.stepId, method: rule.method, path: rule.path, status: rule.status };
    request.statusText = response.statusText;
  });
  cdp.on('Network.loadingFailed', ({ requestId }) => { requests.delete(requestId); });
  cdp.on('Log.entryAdded', ({ entry }) => {
    if (entry.source !== 'network' || entry.level !== 'error') return;
    const request = requests.get(entry.networkRequestId);
    const display = resourceError.exec(entry.text);
    if (!request?.witness || entry.url !== request.url || !display || Number(display[1]) !== request.witness.status
      || (display[2] ?? '') !== (request.statusText ?? '')) { onDenied(); return; }
    requests.delete(entry.networkRequestId);
    buffer(acceptedLogs, { url: entry.url, text: entry.text, witness: request.witness });
  });
  try {
    await cdp.send('Network.enable');
    await cdp.send('Log.enable');
  } catch (cause) {
    await cdp.detach().catch(() => {});
    throw cause;
  }
  return {
    begin(stepId, expected) { active = { stepId, expected }; },
    async end() {
      try { await cdp.send('Runtime.getIsolateId'); }
      finally { active = null; }
    },
    consoleError(message) {
      const text = message.text(), location = message.location();
      if (!resourceError.test(text) || message.args().length !== 0 || location.lineNumber !== 0 || location.columnNumber !== 0
        || !diagnosticUrl(location.url, origin)) { onDenied(); return; }
      buffer(consoleErrors, { url: location.url, text });
    },
    async check() {
      if (!consoleErrors.length && !acceptedLogs.length) return;
      await cdp.send('Runtime.getIsolateId');
      match();
      while (consoleErrors.length) { consoleErrors.pop(); onDenied(); }
      while (acceptedLogs.length) { acceptedLogs.pop(); onDenied(); }
    },
    async close() {
      while (consoleErrors.length) { consoleErrors.pop(); onDenied(); }
      while (acceptedLogs.length) { acceptedLogs.pop(); onDenied(); }
      await cdp.detach();
    },
  };
}
