// A paragraph can be split into several requirements. Link an unnumbered
// paragraph only when exact, unambiguous source spans cover it end to end.
// Do not infer any link from a generated number, a fuzzy title or proximity.
function quoteRange(text, quote) {
  if (!quote) return;
  const start = text.indexOf(quote);
  if (start < 0 || text.lastIndexOf(quote) !== start) return;
  return { start, end: start + quote.length };
}

function complete(text, ranges) {
  let end = 0;
  for (const span of ranges.sort((a, b) => a.start - b.start)) {
    if (span.start > end && text.slice(end, span.start).trim()) return false;
    end = Math.max(end, span.end);
  }
  return end > 0 && !text.slice(end).trim();
}

export function sourceLinks(items, requirements) {
  const groups = new Map(), links = new Map();
  for (const req of requirements) {
    const quote = typeof req.sourceQuote === 'string' ? req.sourceQuote.trim() : '';
    if (!quote) continue;
    const hit = items.filter(p => typeof p.requirement === 'string' && p.requirement.includes(quote));
    if (hit.length !== 1 || hit[0].originalReqId) continue;
    const [item] = hit;
    if (req.prdId && req.prdId !== item.id) continue;
    const span = quoteRange(item.requirement, quote);
    if (!span) continue;
    if (!groups.has(item)) groups.set(item, []);
    groups.get(item).push({ ...span, reqId: req.id });
  }
  for (const [item, ranges] of groups) {
    if (!complete(item.requirement, ranges)) continue;
    for (const span of ranges) links.set(span.reqId, item.id);
  }
  return links;
}
