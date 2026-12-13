import { safeTrace } from '../diagnostics.mjs';

const browserBuiltins = new Set(['alert', 'confirm', 'prompt', 'open', 'close', 'print', 'focus', 'blur', 'getComputedStyle',
  'addEventListener', 'removeEventListener', 'postMessage', 'dispatchEvent', 'matchMedia', 'scrollTo', 'scrollBy',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'createImageBitmap']);

// Hints for the Dev only. A second browser script can intentionally expose a
// global. Never convert this heuristic into a pass or fail decision.
export async function missingBrowserCalls(files) {
  const { Linter } = await import('eslint');
  const linter = new Linter();
  const hints = new Set();
  for (const file of files.filter(f => /^public\/.+\.m?js$/u.test(f.path))) {
    const lines = file.content.split('\n');
    const messages = linter.verify(file.content, {
      linterOptions: { noInlineConfig: true }, rules: { 'no-undef': 'error' },
    });
    for (const item of messages) {
      if (item.ruleId !== 'no-undef') continue;
      const name = /^'([\w$]+)'/u.exec(item.message)?.[1];
      if (!name || name in globalThis || browserBuiltins.has(name)) continue;
      if (/^\s*\(/u.test(lines[item.line - 1]?.slice(item.column - 1 + name.length))) {
        hints.add(file.path + ':' + item.line + ' ' + name);
      }
    }
  }
  return [...hints].slice(0, 8);
}

export function observeProbeResponses(page, origin, report) {
  const responses = [];
  report.responses = responses;
  const track = response => {
    // A queued Playwright dispatch can arrive while the context is closing,
    // after a successful report has already dropped its diagnostic payload.
    if (report.responses !== responses) return;
    const url = new URL(response.url());
    const request = response.request();
    if (url.origin !== origin || !['xhr', 'fetch'].includes(request.resourceType())) return;
    responses.push(safeTrace(request.method() + ' ' + url.pathname.slice(0, 128) + ' ' + response.status()));
    if (responses.length > 10) responses.shift();
  };
  page.on('response', track);
  return () => {
    page.off('response', track);
    if (report.responses === responses) report.responses = [...responses];
  };
}

export async function addProbeDiagnostics(page, steps, report) {
  const input = steps.filter(s => s.action === 'fill').map(s => String(s.value ?? '')).filter(Boolean);
  const redact = value => safeTrace(input.reduce((out, v) => out.replaceAll(v, '[redacted]'), String(value)));
  const messages = await page.locator('[role=alert]:visible, [aria-live=assertive]:visible, .error:visible, [data-testid*="error"]:visible')
    .allInnerTexts().catch(() => []);
  report.alerts = [...new Set(messages.filter(Boolean).map(text => redact(text).trim().slice(0, 250)))].slice(0, 3);
  report.responses = report.responses.map(redact);
  report.error = [
    report.error, ...report.alerts, report.pageErrors[0], report.consoleErrors[0],
    report.responses.length ? 'Recent responses: ' + report.responses.join(', ') : 'No fetch/XHR response observed.',
  ].filter(Boolean).map(redact).join(' | ').slice(0, 1200);
}

// A text-only early increment can return 200 while bypassing the finished
// client. Only diagnose this on a required interactive journey.
export function entryRouteHint(files, smoke) {
  if (!smoke?.ok || smoke.interactiveControls !== 0 || smoke.visibleTestIds?.length || smoke.hiddenTestIds?.length) return '';
  const page = files.find(f => f.path === 'public/index.html');
  if (!page || !/<(?:button|input|select|textarea)\b/iu.test(page.content)) return '';
  return 'GET / rendered no controls even though public/index.html contains a form. Check the root handler and routing order in src/app.mjs. Serve the real entry page and its JS and CSS at the referenced paths before API dispatch. Remove temporary HTML responses from earlier tasks. Repeat the browser check.';
}
