import { readDraft, blockedDraft } from './draft.mjs';
import { businessOutcomes } from './plan.mjs';
import { sourceRequirements } from './intake.mjs';
import { canonicalPath } from '../api-contract.mjs';
import { digestText } from '../context.mjs';
import { extractJsonObject } from '../llm.mjs';
import { normalizeSpec, renderSpecMarkdown } from '../planning.mjs';
import { PLATFORM_INCREMENT_CONTRACT } from '../prompts/contract.mjs';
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
  PLATFORM_INCREMENT_CONTRACT,
  'Order requirements by prerequisite. Give adjacent requirements the same short outcome name only when they form one independently observable business result. Use at most two REQs per outcome. Put the first protected resource beside login if access checks require it. Place later state transitions after creation. Put global invariants alongside the feature that exercises them. Each increment includes its UI.',
  'For numbered REQs give exact IDs, outcomes and the nonfunctional constraints below. The controller attaches source titles and descriptions. Supply title and description for any unnumbered requirements you identify. Never repeat one under a new ID. Keep all original boundaries and exceptions. Return no WBS, estimates, task IDs or testing boilerplate.',
  'Define the stable decisions once: entity keys, SQLite relationships, state transitions and invariants, role permissions, auth/session policy, synthetic seed accounts and reproducible DEMO credentials when needed, shared response conventions, desktop and mobile behavior.',
  'Attach each nonfunctional constraint ONCE as a nonFunctionalRequirements array INSIDE the requirement that first makes it verifiable. Example: session security belongs to login, atomicity to the operation changing state. Use an observable testableClause for the API or UI. Keep internal implementation constraints in requirement for code review. Do not assign NFR identifiers. Use [] if none.',
  'Return a route index, one row per HTTP operation. owner is the primary implementing REQ id, intent includes input names and authorization. Freeze exact pathnames including path params. Do not generate the detailed response tables here. A separate reviewed contract for each operation will be frozen immediately before that slice codes.',
  'For persistent apps include all needed data and authentication routes. Use roles from the request. Design at least one end-to-end business journey joining steps across features and roles, ending with observable state verification. Only an actual multi-step UI flow qualifies, no test code. Identify all involved REQ ids.',
  'Return ONLY JSON in Chinese: {"title":"...","summary":"...","persistenceRequired":true,"requirements":[{"id":"REQ-001","title":"...","description":"...","outcome":"...","nonFunctionalRequirements":[{"category":"...","requirement":"...","metric":"...","testableClause":"..."}]}],"dataModel":["..."],"sharedRules":["..."],"apiIndex":[{"method":"GET","path":"/api/items","owner":"REQ-001","intent":"..."}],"uiFlows":["..."],"edgeCases":["..."],"journeys":[{"title":"...","reqIds":["REQ-001","REQ-002"],"steps":["...","..."],"expectedResult":"..."}]}.',
].join('\n');

function indexRoutes(index, ids, persistent) {
  requireDesign(Array.isArray(index) && (!persistent || index.length), 'missing API index');
  const seen = new Set();
  return index.map(({ method, path, owner, intent }, i) => {
    method = String(method || '').toUpperCase().trim();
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

// A constraint lives under its implementing requirement. The controller
// supplies both identifiers. Older outlines may also contain global clauses.
function indexConstraints(raw, ids) {
  const nested = raw.requirements.flatMap(req => {
    const rules = req.nonFunctionalRequirements ?? [];
    requireDesign(Array.isArray(rules), 'invalid constraints for ' + req.id);
    return rules.map(rule => ({ ...rule, owner: req.id }));
  });
  const global = raw.nonFunctionalRequirements ?? [];
  requireDesign(Array.isArray(global), 'invalid shared constraints');
  return [...nested, ...global].map((rule, index) => {
    requireDesign(nonempty(rule?.requirement) && nonempty(rule.testableClause || rule.metric),
      'missing nonfunctional rule or measurable result ' + (index + 1));
    requireDesign(!rule.owner || ids.has(rule.owner), 'unknown constraint owner ' + rule.owner);
    return { ...rule, id: 'NFR-' + String(index + 1).padStart(3, '0') };
  });
}

export function normalizeOutline(raw, requirements, acceptanceScope = 'full') {
  requireDesign(['basic', 'full'].includes(acceptanceScope), 'invalid acceptance scope');
  requireDesign(Array.isArray(raw.requirements) && raw.requirements.length && nonempty(raw.title)
    && typeof raw.persistenceRequired === 'boolean' && validList(raw.sharedRules) && validList(raw.uiFlows)
    && (!raw.persistenceRequired || validList(raw.dataModel)), 'incomplete global requirements, UI or data model');
  const sources = sourceRequirements(requirements);
  const ids = new Set();
  const items = raw.requirements.map(item => {
    const source = sources.get(item.id);
    const row = source ? { ...item, sourceQuote: source.sourceQuote, title: source.title || item.title,
      description: source.description || item.description } : item;
    requireDesign(/^REQ-\d+$/u.test(row.id) && !ids.has(row.id) && nonempty(row.title)
      && nonempty(row.description), 'missing or duplicate requirement ' + row.id);
    ids.add(row.id);
    return row;
  });
  for (const id of sources.keys()) requireDesign(ids.has(id), 'omitted original ' + id);
  const routes = indexRoutes(raw.apiIndex, ids, raw.persistenceRequired);
  const basic = acceptanceScope === 'basic';
  const journeys = indexJourneys(basic && Array.isArray(raw.journeys) ? raw.journeys.slice(0, 1) : raw.journeys, ids);
  const { spec } = normalizeSpec({
    title: raw.title, summary: raw.summary, persistenceRequired: raw.persistenceRequired,
    requirements: items, features: items.map(row => row.title),
    dataModel: raw.dataModel, nonFunctionalRequirements: indexConstraints(raw, ids),
    uiFlows: raw.uiFlows, edgeCases: raw.edgeCases,
    apiRoutes: routes.map(row => row.method + ' ' + row.path + ' [' + row.owner + '] ' + row.intent),
  }, requirements);
  // Keep boundary conditions outside the numbered list, even when the
  // model omitted them from its summary or its edgeCases field.
  const anchors = new Set([...sources.values()].map(row => row.sourceQuote));
  const sourceNotes = requirements.split('\n').filter(line => !anchors.has(line.trim())).join('\n').trim();
  spec.sliceOutline = { version: 2, ...(basic && { acceptanceScope }), sourceNotes, outcomes: businessOutcomes(items), sharedRules: raw.sharedRules, routes, journeys };
  return { spec, specHash: hashRecord(spec) };
}

export async function designCall(ctx, { role, nodeId, purpose, messages, signal, taskId, fields, form, validate = data => data }) {
  signal?.throwIfAborted();
  const prior = ctx.receiptBinding;
  ctx.receiptBinding = { phase: nodeId, ...(taskId && { taskId }) };
  try {
    const llm = ctx.guardedLlm(role);
    return await readDraft({
      messages, purpose, signal, fields, strict: ctx.stopOnFirstFailure || role === 'repair', reviewer: role === 'review' ? role : undefined,
      onCorrection: reason => ctx.tracer.log(nodeId, 'warn', 'draft_correction', purpose + ' 草稿需局部修正', reason),
      async request(input) {
        const client = input.role === 'repair' ? ctx.guardedLlm('repair') : llm;
        const response = await client.chat({ role, jsonMode: !form, ...input, signal, maxOutputTokens: 8192 });
        const { model, durationMs, inputTokens, outputTokens } = response.receipt ?? {};
        ctx.tracer.recordPrompt(nodeId, { role, ...input, model, responsePreview: response.content, durationMs, inputTokens, outputTokens });
        return response;
      },
      decode(response) {
        requireDesign(response.finishReason !== 'length', purpose + ' was truncated');
        const data = form ? form(response.content) : extractJsonObject(response.content);
        if (data.blocked) throw blockedDraft(String(data.blocked));
        return validate(data);
      },
    });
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
  const { acceptanceScope = 'basic' } = ctx;
  const scope = acceptanceScope === 'basic'
    ? '\nFor basic acceptance put the primary everyday action FIRST among the routes owned by each requirement. Put login before logout or session inspection. Provide just ONE short core UI journey from user action to an observable business result. Keep all other features and constraints in the design.'
    : '';
  const result = await designCall(ctx, {
    role: 'spec', nodeId: 'spec', purpose: 'design_outline', signal: ctx.combinedSignal,
    fields: ['title', 'summary', 'persistenceRequired', 'requirements', 'dataModel', 'sharedRules',
      'apiIndex', 'uiFlows', 'edgeCases', 'journeys', 'nonFunctionalRequirements'],
    messages: [{ role: 'system', content: outlinePrompt + scope }, input],
    validate: raw => normalizeOutline(raw, ctx.effectiveRequirements, acceptanceScope),
  });
  const specMarkdown = describeSpec(result.spec, ctx.effectiveRequirements);
  for (const [name, content, kind] of [['spec.md', specMarkdown, 'markdown'], ['spec.json', JSON.stringify(result.spec, null, 2), 'json']]) {
    ctx.tracer.registerArtifact({ nodeId: 'spec', name, title: '全局概要设计', stageId: 'spec', content, kind });
  }
  return { ...result, specMarkdown };
}
