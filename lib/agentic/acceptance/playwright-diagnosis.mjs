import { safeTrace } from '../diagnostics.mjs';

// These are observations, not verdicts. A disabled control may be required,
// and a timeout alone does not distinguish a selector from an application bug.
const signals = [
  ['browser_error', /Error: Unexpected browser errors\b/u],
  ['overflow', /Error: Horizontal overflow\b/u],
  ['ambiguous_locator', /strict mode violation|resolved to \d+ elements/iu],
  ['disabled', /Received:\s*(?:<[^>]+>)?disabled|element is not enabled/iu],
  ['missing_target', /element\(s\) not found|resolved to 0 elements/iu],
  ['assertion', /Expected[^\n]*[\s\S]*Received/iu],
  ['timeout', /Timeout(?:Error|\s)/iu],
];

function clean(text) {
  return safeTrace(text)
    .replace(/((?:https?:\/\/|<app>\/|\/)[^?\s"']*)\?[^\s"']*/gu, '$1')
    .replace(/((?:fill|type|pressSequentially)\()[^\n)]*/gu, '$1[redacted]')
    .replace(/(password|passcode|secret|token)\s*[:=]\s*["']?[^\s"']+/giu, '$1=[redacted]');
}

// Parse only the method, same-app path and response status from the official
// network list. Never request details (bodies, cookies, headers or credentials).
export function networkSummary(list) {
  const rows = [];
  for (const line of String(list ?? '').split('\n')) {
    const item = /^\s*\d+\.\s+\[([A-Z]+)\]\s+<app>(\/[^?#\s]*)(?:[?#]\S*)?(?:\s+=>\s+\[(\d{3}|FAILED)\])?/u.exec(line);
    if (!item) continue;
    const route = item[2].split('/').map((s, index, path) =>
      /^[a-z][a-z_-]{0,35}$/iu.test(s) && !/^(?:token|password|reset|invite|secret|session)$/iu.test(path[index - 1]) ? s : ':id');
    rows.push(item[1] + ' /' + route.slice(1).join('/') + ' ' + (item[3] || 'pending'));
  }
  return rows.slice(-10);
}

export function failedCheck(failure) {
  const text = failure.completed?.test_run || failure.applicationError || failure.snapshot || '';
  const rows = text.split('\n').map(l => l.trim()).filter(l =>
    /Error:|\bExpected|\bReceived|waiting for|not enabled|^>\s*\d+/iu.test(l));
  const heading = rows.map(l => l.replace(/^(>\s*\d+\s*\|).*/u, '$1')).join(' | ');
  return clean(heading || text).slice(0, 520);
}

export function describeFailure(failure, code) {
  const native = failure.completed?.test_run ?? failure.applicationError ?? '';
  const signal = signals.find(([, match]) => match.test(native))?.[0] ?? 'unknown';
  const line = Number(/^\s*>\s*(\d+)\s*\|/mu.exec(native)?.[1]);
  const lines = code.split('\n');
  const detail = { signal, observed: failedCheck(failure) };
  if (line > 0 && line <= lines.length) {
    detail.line = line;
    for (let i = line - 2; i >= 0; i--) {
      if (/^\s*test\s*\(/u.test(lines[i])) break;
      const action = /^\s*await\s+[^;]*?\.(reload|goto|click|fill|selectOption|press|check|uncheck|dragTo)\s*\(/u.exec(lines[i]);
      if (action) {
        detail.previous = { action: action[1], line: i + 1 };
        break;
      }
    }
  }
  if (failure.network?.length) detail.debugRequests = failure.network;
  if (failure.detached) detail.debuggerDetached = true;
  return detail;
}
