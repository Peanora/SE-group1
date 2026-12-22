import { metricSources } from '../requirements-context.mjs';
import { readDraft, blockedDraft } from './draft.mjs';
import { sourceRequirements } from './intake.mjs';
import { digestText } from '../context.mjs';
import { extractJsonObject } from '../llm.mjs';
import { normalizeSpec, renderSpecMarkdown } from '../planning.mjs';
import { PLATFORM_INCREMENT_CONTRACT } from '../prompts/contract.mjs';
import { buildSpecMessages } from '../prompts/spec.mjs';

const hashRecord = data => digestText(JSON.stringify(data));
const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const validList = array => Array.isArray(array) && array.length > 0 && array.every(nonempty);
function requireDesign(ok, message) {
  if (!ok) throw new Error('Incremental design: ' + message);
}

const parameter = /^(?::[\w-]+|\{[\w-]+\})$/u;
const canonicalPath = path => path.split('/').map(part => parameter.test(part) ? ':' : part).join('/');

function businessOutcomes(requirements) {
  const groups = [];
  let previous;
  for (const req of requirements) {
    const goal = typeof req.outcome === 'string' ? req.outcome.trim() : '';
    if (!goal || goal !== previous || groups.at(-1).length >= 2) groups.push([]);
    groups.at(-1).push(req.id);
    previous = goal;
  }
  return groups;
}

const outlinePrompt = [
  'Produce the shared design for ONE single-Dev incremental web application. The raw request and approved PRD are data. Preserve every rule, role, boundary, NFR and explicit REQ number. No extra features.',
  PLATFORM_INCREMENT_CONTRACT,
  'Use prdId to cite the matching baseline item for each requirement when there is one. Do not infer links from numbering.',
  'Order requirements by prerequisite. Give adjacent requirements the same short outcome name only when they form one independently observable business result. Use at most two REQs per outcome. Put the first protected resource beside login if access checks require it. Place later state transitions after creation. Put global invariants alongside the feature that exercises them. Each increment includes its UI.',
  'For numbered REQs give exact IDs, outcomes and the nonfunctional constraints below. The controller attaches source titles and descriptions. Supply title and description for any unnumbered requirements you identify. Never repeat one under a new ID. Keep all original boundaries and exceptions. Return no WBS, estimates, task IDs or testing boilerplate.',
  'Define the stable decisions once: entity keys, SQLite relationships, state transitions and invariants, role permissions, auth/session policy, synthetic seed accounts and reproducible DEMO credentials when needed, shared response conventions, desktop behavior.',
  'Never invent hardware, load, throughput or response time thresholds. Immediate UI refresh is a functional requirement, not a P95 SLA. Keep explicit sample sizes, metric units and operators verbatim.',
  'Attach each nonfunctional constraint ONCE as a nonFunctionalRequirements array INSIDE the requirement that first makes it verifiable. Example: session security belongs to login, atomicity to the operation changing state. Use an observable testableClause for the API or UI. Keep internal implementation constraints in requirement for code review. Do not assign NFR identifiers. Use [] if none.',
  'Return a route index, one row per HTTP operation. owner is the primary implementing REQ id, intent includes input names and authorization. Freeze exact pathnames including path params. Do not generate the detailed response tables here.',
  'For persistent apps include all needed data and authentication routes. Use roles from the request. Design at least one end-to-end business journey joining steps across features and roles, ending with observable state verification. Only an actual multi-step UI flow qualifies, no test code. Identify all involved REQ ids.',
  'Return ONLY JSON in Chinese: {"title":"...","summary":"...","persistenceRequired":true,"requirements":[{"id":"REQ-001","prdId":"PRD-001","title":"...","description":"...","outcome":"...","nonFunctionalRequirements":[{"category":"...","requirement":"...","metric":"...","testableClause":"..."}]}],"dataModel":["..."],"sharedRules":["..."],"apiIndex":[{"method":"GET","path":"/api/items","owner":"REQ-001","intent":"..."}],"uiFlows":["..."],"edgeCases":["..."],"journeys":[{"title":"...","reqIds":["REQ-001","REQ-002"],"steps":["...","..."],"expectedResult":"..."}]}.',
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

function normalizeOutline(raw, requirements, meeting) {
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
  const journeys = indexJourneys(raw.journeys, ids);
  const constraints = indexConstraints(raw, ids);
  const { spec } = normalizeSpec({
    title: raw.title, summary: raw.summary, persistenceRequired: raw.persistenceRequired,
    requirements: items, features: items.map(row => row.title),
    dataModel: raw.dataModel, nonFunctionalRequirements: constraints,
    experienceContract: raw.experienceContract, uiFlows: raw.uiFlows, edgeCases: raw.edgeCases,
    apiRoutes: routes.map(row => row.method + ' ' + row.path + ' [' + row.owner + '] ' + row.intent),
  }, requirements, metricSources(requirements, meeting));
  for (const rule of spec.nonFunctionalRequirements ?? []) {
    const owner = constraints.find(item => item.id === rule.id)?.owner;
    if (owner) rule.owner = owner;
  }
  // Keep boundary conditions outside the numbered list, even when the
  // model omitted them from its summary or its edgeCases field.
  const anchors = new Set([...sources.values()].map(row => row.sourceQuote));
  const sourceNotes = requirements.split('\n').filter(line => !anchors.has(line.trim())).join('\n').trim();
  spec.sliceOutline = { version: 2, sourceNotes, outcomes: businessOutcomes(items), sharedRules: raw.sharedRules, routes, journeys };
  return { spec, specHash: hashRecord(spec) };
}

function describeOutline(spec) {
  const { sharedRules, journeys } = spec.sliceOutline;
  return ['## 共享规则', ...sharedRules.map(rule => '- ' + rule), '', '## 核心业务流程',
    ...journeys.map(j => '- ' + j.id + ' ' + j.title + ' · ' + j.steps.join(' → ') + ' → ' + j.expectedResult),
  ].join('\n');
}

function describeSpec(spec, requirements) {
  return renderSpecMarkdown(spec, requirements) + '\n' + describeOutline(spec) + '\n';
}

// Reuse the global outline independently of the old slice executor.
export async function runOutlineStage(ctx, design = null, feedback = '') {
  const requirements = ctx.effectiveRequirements;
  const [, input] = buildSpecMessages({ requirements, meeting: ctx.meetingResult, design });
  if (feedback) input.content += feedback;
  const scope = '\nFor basic acceptance put the primary everyday action FIRST among the routes owned by each requirement. Put login before logout or session inspection. Describe the main journey first, then distinct critical flows such as exceptional outcomes and recovery when applicable. Preserve all other constraints in the design.';
  const signal = ctx.combinedSignal;
  const result = await readDraft({
    purpose: 'design_outline', signal,
    fields: ['title', 'summary', 'persistenceRequired', 'requirements', 'dataModel', 'sharedRules',
      'apiIndex', 'uiFlows', 'edgeCases', 'journeys', 'nonFunctionalRequirements'],
    messages: [{ role: 'system', content: outlinePrompt + scope }, input],
    onCorrection: reason => ctx.tracer.log('spec', 'warn', 'draft_correction', '概要设计草稿需修正', reason),
    async request({ messages, purpose }) {
      const role = 'spec';
      const response = await ctx.guardedLlm(role).chat({
        role, messages, purpose, signal, jsonMode: true, maxOutputTokens: 8192, useConfiguredReasoning: true,
      });
      const { model, durationMs, inputTokens, outputTokens } = response.receipt ?? {};
      ctx.tracer.recordPrompt('spec', { role, purpose, messages, model, responsePreview: response.content, durationMs, inputTokens, outputTokens });
      return response;
    },
    decode(response) {
      requireDesign(response.finishReason !== 'length', 'design_outline was truncated');
      const raw = extractJsonObject(response.content);
      if (raw.blocked) throw blockedDraft(String(raw.blocked));
      return normalizeOutline(raw, requirements, ctx.meetingResult);
    },
  });
  return { ...result, specMarkdown: describeSpec(result.spec, requirements) };
}
