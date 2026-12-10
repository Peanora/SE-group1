const XML_ENTITIES = { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' };

function escapeXml(value) {
  return String(value ?? '')
    .replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
    .replace(/[<>&"']/gu, character => XML_ENTITIES[character]);
}

function seconds(durationMs) {
  return ((Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0) / 1000).toFixed(3);
}

function resolveCases(cases, failures) {
  const unused = new Set(failures);
  const resolved = cases.map(item => {
    if (item.skipped || item.passed === true) return item;
    const failure = [...unused].find(entry => entry.name === item.name);
    unused.delete(failure);
    return { ...item, failure: failure ?? (item.passed === false ? { message: 'Test failed' } : null) };
  });
  for (const failure of unused) resolved.push({ name: failure.name, failure });
  return resolved;
}

function renderCase(item, suiteName) {
  const attributes = 'classname="' + escapeXml(suiteName) + '" name="' + escapeXml(item.name) + '" time="' + seconds(item.durationMs) + '"';
  if (item.skipped) return '  <testcase ' + attributes + '><skipped/></testcase>';
  if (!item.failure) return '  <testcase ' + attributes + '/>';
  const message = escapeXml(item.failure.message || 'Test failed');
  const detail = escapeXml(item.failure.stack || item.failure.message);
  return '  <testcase ' + attributes + '><failure message="' + message + '">' + detail + '</failure></testcase>';
}

export function renderJunitXml({ suiteName, cases = [], failures = [], durationMs }) {
  const resolved = resolveCases(cases, failures);
  const failed = resolved.filter(item => item.failure).length;
  const skipped = resolved.filter(item => item.skipped).length;
  const duration = durationMs ?? resolved.reduce((total, item) => total + (item.durationMs ?? 0), 0);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuite name="' + escapeXml(suiteName) + '" tests="' + resolved.length + '" failures="' + failed
      + '" errors="0" skipped="' + skipped + '" time="' + seconds(duration) + '">',
    ...resolved.map(item => renderCase(item, suiteName)),
    '</testsuite>',
    '',
  ].join('\n');
}

export function acceptanceSuiteJunit(kind, suite) {
  if (!suite || suite.skipped) return null;
  const { cases, durationMs } = suite;
  const failures = [...(suite.failures ?? [])];
  if (suite.ok === false && !failures.length && !cases?.some(item => item.passed === false && !item.skipped)) {
    failures.push({ name: 'suite execution', message: suite.stderr || 'Suite did not complete successfully.' });
  }
  return renderJunitXml({ suiteName: kind === 'api' ? 'HTTP/SQLite acceptance' : 'Browser E2E acceptance', cases, failures, durationMs });
}
