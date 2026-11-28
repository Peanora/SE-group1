import { confirmedSourceText } from './clarification-sources.mjs';

export const CLARIFICATION_LIMIT = '本需求已提交一轮澄清。仍缺少实现核心功能所需的依据，请在需求版本中补充明确规则。';

export const usesExplicitScope = run => run.mode === 'model' && run.specReview?.required === true;

export function hasUserClarification(run) {
  return (run.clarificationHistory ?? []).some(round => round.kind !== 'inherited'
    && round.answers?.some(item => typeof item.answer === 'string' && item.answer.trim()));
}

function committedSource(text) {
  const lines = [];
  let optionalLevel = 0;
  for (const line of text.split(/\r?\n/u)) {
    const heading = /^(#{1,6})\s+(.+)$/u.exec(line.trim());
    const optional = /^(?:待确认(?:事项|问题)?|可选(?:功能|事项)?|后续(?:规划|扩展)?|未来(?:规划|扩展)?|扩展建议)\s*[：:]?$/u
      .test(heading?.[2] ?? line.trim());
    if (heading && optionalLevel >= heading[1].length) optionalLevel = 0;
    if (optional) optionalLevel ||= heading?.[1].length ?? 6;
    if (!optionalLevel) lines.push(line);
  }
  return lines.join('\n');
}

function confirmsScope(run, quote) {
  return confirmedSourceText(run).some(text => text.includes(quote))
    || (run.clarificationHistory ?? []).some(round => round.answers?.some(item =>
      typeof item.answer === 'string' && !/^(?:否|不需要|不支持|不包含|首版不)/u.test(item.answer.trim()) && item.answer.includes(quote)));
}

export function citesDeferredScope(run, quote) {
  if (typeof quote !== 'string' || !quote.trim()) return false;
  const source = run.sourceSnapshot?.content ?? '';
  const normalizedQuote = quote.replaceAll('\r\n', '\n');
  return source.replaceAll('\r\n', '\n').includes(normalizedQuote)
    && !committedSource(source).includes(normalizedQuote) && !confirmsScope(run, quote);
}

export function hasCommittedScopeEvidence(run, quote, requirementIds) {
  if (typeof quote !== 'string' || !quote.trim() || !requirementIds?.length) return false;
  const related = run.spec.requirements.some(item => requirementIds.includes(item.id)
    && typeof item.sourceQuote === 'string' && (item.sourceQuote.includes(quote) || quote.includes(item.sourceQuote)));
  if (!related) return false;
  const source = committedSource(run.sourceSnapshot?.content ?? '');
  return source.includes(quote.replaceAll('\r\n', '\n')) || confirmsScope(run, quote);
}
