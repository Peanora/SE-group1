// Apply only to displayed diagnostics and captured failures. Source artifacts,
// test programs, immutable checksums and executable model tool calls stay intact.
export function safeTrace(value) {
  return String(value ?? '')
    .replace(/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_\\-]{20,}/gu, '[redacted]')
    .replace(/\b(Bearer|Basic)\s+[^\s,"'\\]+/giu, '$1 [redacted]')
    .replace(/((?:\b(?:x-)?api[_-]?key|\baccess[_-]?token|\bauthorization|\b(?:set-)?cookie)\s*["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic)\s+)?[^\s,"'\\]+/giu, '$1[redacted]')
    .replace(/(\b(?:tf_[\w-]+_)?(?:app_session|session(?:id)?|sid)\s*=\s*)[^;"',\s\\]+/giu, '$1[redacted]');
}

export function safeDiagnostics(value) {
  if (typeof value === 'string') return safeTrace(value);
  if (Array.isArray(value)) return value.map(safeDiagnostics);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, /^(api[_-]?key|authorization|access[_-]?token|cookie|set-cookie)$/iu.test(key) ? '[redacted]' : safeDiagnostics(item)]));
  }
  return value;
}
