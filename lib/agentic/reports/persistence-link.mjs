import { createHash } from 'node:crypto';
import { browserModule } from '../acceptance/playwright-source.mjs';
import { isCasePassing, normalizeExpectedChannel } from './matrix-verification.mjs';

const reload = /重新加载(?:页面|工作台)|(?:页面|工作台)(?:重新加载|刷新)|刷新页面|\breload\b/iu;
const restart = /重启|\brestart\b/iu;
const action = node => node.type === 'ExpressionStatement' && node.expression?.type === 'AwaitExpression'
  ? node.expression.argument?.callee : undefined;

function verifiedScript(code) {
  try { return browserModule(code).statements; } catch { return []; }
}

function executedSteps(item, code) {
  // Pair observations with the exact, straight-line test body. A comment,
  // helper definition, dead branch or unrelated test cannot supply a reload.
  const block = verifiedScript(code).find(n => n.type === 'BlockStatement'
    && n.loc.start.line <= item.line && item.line <= n.loc.end.line);
  const call = block?.body.find(n => n.expression?.callee?.name === 'test'
    && n.loc.start.line === item.line && n.expression.arguments[0]?.value === item.title);
  const body = call?.expression.arguments.at(-1)?.body?.body;
  if (!Array.isArray(body)) return false;
  const steps = body.map(action);
  const page = steps.findIndex(c => c?.object?.name === 'page' && c.property?.name === 'reload');
  const service = steps.findIndex(c => c?.name === 'restartApp');
  const assertion = c => c?.object?.callee?.name === 'expect';
  return page >= 0 && service > page && body.every(n => n.type !== 'ReturnStatement')
    && steps.slice(page + 1, service).some(assertion) && steps.slice(service + 1).some(assertion);
}

function pairedRequirements(matrix, nfr, cases) {
  const ids = new Set(matrix.map(r => r.id));
  const shared = new Set();
  for (const c of cases) {
    if (!isCasePassing(c) || !(c.observations?.restartReads > 0)) continue;
    if (!c._ids.nfrIds.includes(nfr.id) || !c._ids.matrixIds.some(id => ids.has(id))) continue;
    for (const id of c._ids.reqIds) shared.add(id);
  }
  return shared;
}

function observedBrowserCase(item, row) {
  return item.project === 'desktop' && item.pageChecked && item.assertions >= 2 && isCasePassing(item)
    && item.observations?.restartReads > 0 && item._ids.matrixIds.includes(row.id);
}

function boundScriptHash(evidence, code) {
  if (typeof code !== 'string' || !code || !evidence.activeCommit || !evidence.activeHash) return;
  if (evidence.browserStale || evidence.httpStale || evidence.httpSkipped || evidence.browserSkipped) return;
  const actual = createHash('sha256').update(code).digest('hex');
  if (actual === evidence.attempt?.browser?.scriptHash) return actual;
}

// Cross-reference only an already planned desktop persistence check for the
// same functional requirement. Keep the HTTP row and its own evidence intact.
export function persistenceCompanion(nfr, matrix, allRows, evidence, code) {
  const clause = [nfr.requirement, nfr.testableClause].join(' ');
  if (nfr.category !== 'reliability' || !reload.test(clause) || !restart.test(clause)) return;
  if (/点击|样式|布局|视觉|响应式|按钮|渲染|窄屏|手机|移动端|触屏|小屏|\b(?:style|layout|render|mobile|button)\b/iu.test(clause)) return;
  const actual = boundScriptHash(evidence, code);
  if (!actual) return;
  const linked = pairedRequirements(matrix, nfr, evidence.httpCases);
  for (const row of allRows) {
    if (row.inputType !== 'persistence' || normalizeExpectedChannel(row.viewport) !== 'browser') continue;
    if (!linked.has(row.reqId) || !reload.test([row.scenario, row.dimension, row.expectedResult].join(' '))) continue;
    const matches = evidence.browserCases.filter(item => observedBrowserCase(item, row));
    if (matches.length === 1 && executedSteps(matches[0], code)) return {
      id: row.id, reqId: row.reqId, caseId: matches[0].caseId, title: matches[0].title, scriptHash: actual,
    };
  }
}
