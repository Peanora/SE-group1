// Also embedded verbatim in the native Playwright fixture. Keep it standalone.
// A login failure or anonymous session check is legitimate. A protected fetch
// issued under the previous identity must not fail because logout overtook it.
export function observeSessionReads(page, origin, errors) {
  const reads = new WeakMap();
  let active = false;
  let generation = 0;
  let logins = 0;
  let switching = false;
  const auth = /\/(?:auth\/)?(login|logout)\/?$/iu;
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== origin) return;
    if (request.method() === 'POST' && auth.exec(url.pathname)?.[1]?.toLowerCase() === 'logout') switching = true;
    if (!active || request.method() !== 'GET' || !['fetch', 'xhr'].includes(request.resourceType())) return;
    if (!url.pathname.startsWith('/api/') || /\/(?:auth\/)?(?:me|session|current-user)\/?$/iu.test(url.pathname)) return;
    reads.set(request, generation);
  });
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin !== origin) return;
    const request = response.request();
    const action = request.method() === 'POST' && auth.exec(url.pathname)?.[1]?.toLowerCase();
    if (action) {
      switching = false;
      if (response.status() >= 200 && response.status() < 300) {
        generation++;
        active = action === 'login';
        if (active) logins++;
      }
    }
    if (response.status() === 401 && reads.has(request) && (switching || generation !== reads.get(request))) {
      errors.push('HTTP 401 GET ' + url.pathname + ' during account switch. Cancel or drain old reads before logout.');
    }
  });
  return () => ({ active, logins, generation });
}
