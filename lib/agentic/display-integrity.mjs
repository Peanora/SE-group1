// A browser context function shared with the native fixture. Only inspect
// visible metric outputs, never free-form record values or the whole document.
export function invalidMetricOutputs() {
  const errors = [];
  for (const element of document.querySelectorAll('[data-testid],output,[role="meter"]')) {
    const id = element.getAttribute('data-testid') || element.tagName;
    if (!element.matches('output,[role="meter"]')
        && !/(?:^|[-_])(?:stats?|metrics?|totals?|counts?|counter|kpi|amount)(?:$|[-_])/iu.test(id)) continue;
    const value = element.textContent.trim();
    if (!/^(?:undefined|null|NaN|[+-]?Infinity)$/u.test(value)) continue;
    if (!element.getClientRects().length || getComputedStyle(element).visibility !== 'visible') continue;
    errors.push('Invalid metric ' + id.slice(0, 90) + ' = ' + value + '. Verify the response field and DOM binding.');
    if (errors.length === 4) break;
  }
  return errors;
}
