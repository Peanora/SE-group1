import { parse } from 'acorn';
import { currentConcern } from '../review/concerns.mjs';
import { issueSuite } from '../review/decision.mjs';
import { droppedChecks, testInventory } from '../test-inventory.mjs';
import { checkScriptPart, mergeScriptParts } from './batches.mjs';
import { plannedCases } from './playwright-source.mjs';

function confirmed(issue) {
  const [first, last] = issue.confirmations ?? [];
  return first && last && first.commit !== last.commit && first.source !== last.source;
}

function httpCases(http, issues) {
  if (http.ok) return [];
  const failures = http.failures ?? [];
  if (http.notRun || http.skipped || !failures.length || failures.length !== http.failed) return null;
  const targets = [];
  for (const { name } of failures) {
    const matches = http.cases.filter(c => c.name === name);
    const issue = issues.find(i => i.caseName === name && confirmed(i) && issueSuite(i) === 'http');
    if (!issue || matches.length !== 1 || matches[0].skipped || matches[0].passed) return null;
    targets.push(issue);
  }
  return targets;
}

function suggestedLine(issue) {
  const location = /\.test\.mjs:(\d+(?:-\d+)?(?:[、,]\s*\d+(?:-\d+)?)*)/u.exec(issue.target);
  if (!location) return;
  const ranges = location[1].split(/[、,]/u).map(pair => pair.split('-').map(Number));
  const hint = /第\s*(\d+)\s*行|\bline\s+(\d+)\b/iu.exec(issue.detail);
  const line = Number(hint?.[1] ?? hint?.[2]);
  return ranges.some(([lo, hi = lo]) => line >= lo && line <= hi) ? line : ranges[0][0];
}

function browserCases(browser, scripts, issues) {
  if (!browser?.ok || browser.skipped || browser.notRun || !browser.cases?.length) return [];
  const plan = plannedCases(scripts.browserTestCode, scripts.browserTitles) ?? [];
  return issues.flatMap(issue => {
    if (issueSuite(issue) !== 'browser') return [];
    const line = suggestedLine(issue);
    const target = plan.find(item => item.from <= line && line <= item.to);
    return target && browser.cases.some(c => c.caseId === target.caseId && c.passed)
      ? [{ ...issue, caseId: target.caseId, caseTitle: target.title }] : [];
  });
}

function boundIssues(scripts) {
  return scripts.reviewGaps.filter(i => currentConcern(scripts, i) && i.severity === 'blocking'
    && i.category === 'verification_gap' && i.confirmations?.length);
}

function replayIsComplete(execution) {
  return execution.sourceUnchanged && execution.terminationConfirmed &&
    execution.browserSuite?.ok === true && !execution.browserSuite?.applicationFailures?.length;
}

// Replaying the sealed suite always comes first. A new failure must go to
// Review with the original suite. Two earlier, complete mixed reviews can
// only nominate a specific assertion or strengthen passing browser cases.
export function planReviewRepair(scripts, execution) {
  if (!scripts?.reviewGaps?.length || !replayIsComplete(execution)) return;
  const valid = boundIssues(scripts);
  const http = httpCases(execution.http, valid);
  if (!http) return;
  const browser = browserCases(execution.browserSuite, scripts, valid);
  if (!http.length && !browser.some(confirmed)) return;
  if (http.length && !canEditParts(scripts, http)) return;
  return { issues: [...http, ...browser], httpFailures: execution.http.failures ?? [], browserFailures: [],
    replay: { httpHash: scripts.httpHash, browserHash: scripts.browserHash } };
}

function topLevelTests(code) {
  const tree = parse(code, { sourceType: 'module', ecmaVersion: 'latest' });
  return tree.body.filter(n => n.type === 'ExpressionStatement' && n.expression.type === 'CallExpression'
    && n.expression.callee.name === 'test' && typeof n.expression.arguments[0]?.value === 'string');
}

function canEditParts(scripts, http) {
  const parts = scripts.parts?.filter(p => p.batch.kind === 'http');
  if (!parts?.length || mergeScriptParts(parts.map(p => p.code)) !== scripts.httpTestCode) return false;
  const names = parts.flatMap(p => topLevelTests(p.code).map(n => n.expression.arguments[0].value));
  return http.every(i => names.filter(name => name === i.caseName).length === 1);
}

function spliceCase(part, old, replacement) {
  const source = part.code.slice(old.start, old.end);
  const code = part.code.slice(0, old.start) + replacement + part.code.slice(old.end);
  const added = topLevelTests(replacement);
  if (added.length !== 1 || added[0].start !== 0 || added[0].end !== replacement.length) {
    throw Error('Return exactly one test(...) statement. Leave all helpers and other tests to the controller.');
  }
  const next = testInventory(replacement);
  const reason = droppedChecks(testInventory(source), next);
  if (reason || !next.assertCount || source === replacement) {
    throw Error(reason || 'The corrected case must include its own assertions and address the reported gap.');
  }
  checkScriptPart(code, part.batch);
  return { batch: part.batch, code };
}

export async function reviseDisputedCases(part, input, chat, messagesFor) {
  const targets = topLevelTests(part.code).reverse();
  for (const old of targets) {
    const name = old.expression.arguments[0].value;
    const issue = input.feedback.issues.find(i => i.caseName === name);
    if (!issue) continue;
    const messages = messagesFor(part, issue);
    for (let attempt = 0; ; attempt++) {
      input.signal?.throwIfAborted();
      const answer = await chat({ messages, jsonMode: false, maxOutputTokens: 8192,
        useConfiguredReasoning: true, purpose: 'revise_disputed_http_case' });
      const replacement = answer.content.trim().replace(/^\x60{3}(?:javascript|js|mjs)?\s*\n([\s\S]*?)\n\x60{3}$/iu, '$1').trim();
      try {
        part = spliceCase(part, old, replacement);
        break;
      } catch (error) {
        if (attempt) throw error;
        messages.push({ role: 'assistant', content: replacement }, { role: 'user', content: error.message });
      }
    }
  }
  return part;
}
