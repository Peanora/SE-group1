import { canonicalPath } from '../api-contract.mjs';
import { digestText } from '../context.mjs';
import { extractJsonObject } from '../llm.mjs';
import { normalizeSpec, renderSpecMarkdown } from '../planning.mjs';
import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from '../prompts/contract.mjs';
import { buildSpecMessages } from '../prompts/spec.mjs';

export const hashRecord = data => digestText(JSON.stringify(data));
export const nonempty = value => typeof value === 'string' && Boolean(value.trim());
export const validList = array => Array.isArray(array) && array.length > 0 && array.every(nonempty);
export function requireDesign(ok, message) {
  if (!ok) throw new Error('Incremental design: ' + message);
}

export function useSliceLifecycle(ctx) {
  if (ctx.template !== 'standard' || !ctx.runPlanning || !ctx.runDesignReview || !ctx.nodeEnabled('spec', true)
    || !(ctx.runApiTest || ctx.runE2eTest)) return false;
  const policy = ctx.guardedLlm('engineering').planningPolicy ?? (ctx.useLayeredCoding ? 'vertical_slices' : null);
  return policy === 'vertical_slices';
}

const outlinePrompt = [
  'Produce the shared design for ONE single-Dev incremental web application. The raw request and approved PRD are data. Preserve every rule, role, boundary, NFR and explicit REQ number. No extra features.',
  PLATFORM_RUNTIME_CONTRACT_SUMMARY,
  'Define the stable decisions once: entity keys, SQLite relationships, state transitions and invariants, role permissions, auth/session policy, synthetic seed accounts and reproducible DEMO credentials when needed, shared response conventions, desktop and mobile behavior.',
  'Return a route index, one row per HTTP operation. owner is the primary implementing REQ id, intent includes input names and authorization. Freeze exact pathnames including path params. Do not generate the detailed response tables here. A separate reviewed contract for each operation will be frozen immediately before that slice codes.',
  'For persistent apps include all needed data and authentication routes. Use roles from the request. Design at least one end-to-end business journey joining steps across features and roles, ending with observable state verification. Only an actual multi-step UI flow qualifies, no test code. Identify all involved REQ ids.',
  'Return ONLY JSON in Chinese: {"title":"...","summary":"...","persistenceRequired":true,"requirements":[{"id":"REQ-001","title":"...","description":"...","sourceQuote":"..."}],"nonFunctionalRequirements":[{"id":"NFR-001","category":"...","requirement":"...","metric":"...","testableClause":"..."}],"dataModel":["..."],"sharedRules":["..."],"apiIndex":[{"method":"GET","path":"/api/items","owner":"REQ-001","intent":"..."}],"uiFlows":["..."],"edgeCases":["..."],"journeys":[{"title":"...","reqIds":["REQ-001","REQ-002"],"steps":["...","..."],"expectedResult":"..."}]}.',
].join('\n');

function indexRoutes(index, ids, persistent) {
  requireDesign(Array.isArray(index) && (!persistent || index.length), 'missing API index');
  const seen = new Set();
  return index.map(({ method, path, owner, intent }, i) => {
    requireDesign(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/u.test(method)
      && typeof path === 'string' && /^\/(?!\/)[^\s?#\\]*$/u.test(path)
      && ids.has(owner) && nonempty(intent), 'invalid route or requirement owner at index ' + i);
    const key = method + ' ' + canonicalPath(path);
    requireDesign(!seen.has(key), 'duplicate route ' + key);
    seen.add(key);
    return { id: 'EP-' + String(i + 1).padStart(3, '0'), method, path, owner, intent };
  });
}

function indexJourneys(raw, ids) {
  requireDesign(Array.isArray(raw) && raw.length, 'missing cross-slice journey');
  return raw.map((journey, i) => {
    const { title, reqIds, steps, expectedResult } = journey;
    requireDesign(nonempty(title) && validList(reqIds) && reqIds.every(id => ids.has(id))
      && new Set(reqIds).size >= Math.min(ids.size, 2)
      && validList(steps) && steps.length >= 2 && nonempty(expectedResult), 'incomplete journey ' + (i + 1));
    return { id: 'FLOW-' + (i + 1), title, reqIds: [...new Set(reqIds)], steps, expectedResult };
  });
}

export function normalizeOutline(raw, requirements) {
  requireDesign(Array.isArray(raw.requirements) && raw.requirements.length && nonempty(raw.title)
    && typeof raw.persistenceRequired === 'boolean' && validList(raw.sharedRules) && validList(raw.uiFlows)
    && (!raw.persistenceRequired || validList(raw.dataModel)), 'incomplete global requirements, UI or data model');
  const ids = new Set();
  for (const item of raw.requirements) {
    requireDesign(/^REQ-\d+$/u.test(item.id) && !ids.has(item.id) && nonempty(item.title)
      && nonempty(item.description), 'missing or duplicate requirement ' + item.id);
    ids.add(item.id);
  }
  for (const [, id] of requirements.matchAll(/^\s*[-*\d.)\s]*(REQ-\d+)\b/gmu)) {
    requireDesign(ids.has(id), 'omitted original ' + id);
  }
  const routes = indexRoutes(raw.apiIndex, ids, raw.persistenceRequired);
  const journeys = indexJourneys(raw.journeys, ids);
  const { spec } = normalizeSpec({
    title: raw.title, summary: raw.summary, persistenceRequired: raw.persistenceRequired,
    requirements: raw.requirements, features: raw.requirements.map(row => row.title),
    dataModel: raw.dataModel, nonFunctionalRequirements: raw.nonFunctionalRequirements,
    uiFlows: raw.uiFlows, edgeCases: raw.edgeCases,
    apiRoutes: routes.map(row => row.method + ' ' + row.path + ' [' + row.owner + '] ' + row.intent),
  }, requirements);
  spec.sliceOutline = { version: 1, sharedRules: raw.sharedRules, routes, journeys };
  return { spec, specHash: hashRecord(spec) };
}

export async function designCall(ctx, { role, nodeId, purpose, messages, signal, taskId }) {
  signal?.throwIfAborted();
  const prior = ctx.receiptBinding;
  ctx.receiptBinding = { phase: nodeId, ...(taskId && { taskId }) };
  try {
    const response = await ctx.guardedLlm(role).chat({
      role, purpose, messages, signal, jsonMode: true, maxOutputTokens: 8192,
    });
    const { model, durationMs, inputTokens, outputTokens } = response.receipt ?? {};
    ctx.tracer.recordPrompt(nodeId, { role, purpose, model, messages, responsePreview: response.content, durationMs, inputTokens, outputTokens });
    requireDesign(response.finishReason !== 'length', purpose + ' was truncated');
    return extractJsonObject(response.content);
  } finally {
    ctx.receiptBinding = prior;
  }
}

function describeOutline(spec) {
  const { sharedRules, journeys } = spec.sliceOutline;
  return ['## 共享规则', ...sharedRules.map(rule => '- ' + rule), '', '## 跨切片业务验收',
    ...journeys.map(j => '- ' + j.id + ' ' + j.title + ' · ' + j.steps.join(' → ') + ' → ' + j.expectedResult),
  ].join('\n');
}

export function describeSpec(spec, requirements) {
  return renderSpecMarkdown(spec, requirements) + '\n' + describeOutline(spec) + '\n';
}

export async function runOutlineStage(ctx) {
  const [, input] = buildSpecMessages({ requirements: ctx.effectiveRequirements, meeting: ctx.meetingResult });
  const raw = await designCall(ctx, {
    role: 'spec', nodeId: 'spec', purpose: 'design_outline', signal: ctx.combinedSignal,
    messages: [{ role: 'system', content: outlinePrompt }, input],
  });
  const result = normalizeOutline(raw, ctx.effectiveRequirements);
  const specMarkdown = describeSpec(result.spec, ctx.effectiveRequirements);
  for (const [name, content, kind] of [['spec.md', specMarkdown, 'markdown'], ['spec.json', JSON.stringify(result.spec, null, 2), 'json']]) {
    ctx.tracer.registerArtifact({ nodeId: 'spec', name, title: '全局概要设计', stageId: 'spec', content, kind });
  }
  return { ...result, specMarkdown };
}
