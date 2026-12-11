import { createHash } from 'node:crypto';

const MAX_PROMPT_SNIPPET = 12_000;
const MAX_LOG_DETAIL = 4000;
const MAX_LOGS_PER_NODE = 80;
const MAX_PROMPTS_PER_NODE = 20;

export const PIPELINE_NODES = Object.freeze([
  { id: 'intake', title: '需求录入', agentRole: '用户输入基线', mode: 'platform_gate' },
  { id: 'meeting', title: '多角色需求会议', agentRole: '产品 / 架构 / 测试三席 + 主持人', mode: 'multi_agent_parallel' },
  { id: 'spec', title: '设计规格生成', agentRole: '需求规格 Agent', mode: 'single_agent' },
  { id: 'planning', title: 'PM 任务编排', agentRole: 'PM / 架构师 Agent', mode: 'single_agent' },
  { id: 'design_review', title: '前置设计评审', agentRole: '设计评审 / 测试计划 / 风险管理 Agent', mode: 'single_agent' },
  { id: 'coding', title: '编码与单元自测', agentRole: '受控工具循环 Coding Agent', mode: 'single_agent' },
  { id: 'api_test', title: '自动化接口测试', agentRole: '独立测试 Agent + 平台沙盒', mode: 'single_agent' },
  { id: 'e2e_test', title: '端到端集成验收', agentRole: '真实 Edge 双视口 E2E 引擎', mode: 'platform_gate' },
  { id: 'review', title: '三席并行审查', agentRole: '业务 / 安全架构 / 测试UX 三席并审', mode: 'multi_agent_parallel' },
  { id: 'release', title: 'ZIP 封存与冷启复验', agentRole: '平台受控交付门禁', mode: 'platform_gate' },
]);

export function digestText(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

export function clipText(value, maxChars = MAX_PROMPT_SNIPPET) {
  const str = typeof value === 'string' ? value : JSON.stringify(value ?? '', null, 2);
  if (str.length <= maxChars) return str;
  return `${str.slice(0, maxChars)}\n... [已截断，原始长度 ${str.length} 字符]`;
}

export function createInitialNodeTraces(now = new Date().toISOString()) {
  const traces = {};
  for (const def of PIPELINE_NODES) {
    traces[def.id] = {
      nodeId: def.id,
      title: def.title,
      agentRole: def.agentRole,
      mode: def.mode,
      status: def.id === 'intake' ? 'passed' : 'pending',
      attempt: def.id === 'intake' ? 1 : 0,
      startedAt: def.id === 'intake' ? now : null,
      finishedAt: def.id === 'intake' ? now : null,
      durationMs: def.id === 'intake' ? 0 : null,
      summary: def.id === 'intake' ? '已锁定原始需求快照与 SHA-256 哈希。' : '',
      inputContext: null,
      promptsSent: [],
      handoffToNext: null,
      logs: [],
      artifacts: [],
      testSuite: null,
      reviewSeats: null,
      meetingAudit: null,
    };
  }
  return traces;
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
const reportHeading = /^[ ]{0,3}#{1,6}(?:[\t ]|$)/mu;

function stripReportContent(value) {
  if (typeof value === 'string') return reportHeading.test(value) ? undefined : value;
  if (Array.isArray(value)) return value.map(stripReportContent).filter(item => item !== undefined);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if (/markdown$|^markdown[A-Z_]/iu.test(key)) return [];
    const clean = stripReportContent(item);
    return clean === undefined ? [] : [[key, clean]];
  }));
}

function fitString(value, maxBytes) {
  const characters = [...value];
  let low = 0;
  let high = Math.min(characters.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(characters.slice(0, mid).join('')) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return characters.slice(0, low).join('');
}

function fitJsonValue(value, maxBytes) {
  if (jsonBytes(value) <= maxBytes) return value;
  if (maxBytes < 2) return undefined;
  if (typeof value === 'string') return fitString(value, maxBytes);
  if (!value || typeof value !== 'object') return undefined;
  const array = Array.isArray(value);
  const entries = [];
  let remaining = maxBytes - 2;
  for (const [key, item] of Object.entries(value)) {
    const overhead = Number(entries.length > 0) + (array ? 0 : jsonBytes(key) + 1);
    const fitted = fitJsonValue(item, remaining - overhead);
    if (fitted === undefined) break;
    entries.push([key, fitted]);
    remaining -= overhead + jsonBytes(fitted);
    if (remaining <= 0) break;
  }
  return array ? entries.map(([, item]) => item) : Object.fromEntries(entries);
}

/** Build a JSON-serializable envelope for a structured stage handoff. */
export function buildMachineHandoff({ fromNode, toNode, payload, maxBytes = 8192 }) {
  const minimum = { truncated: true };
  if (!Number.isSafeInteger(maxBytes) || maxBytes < jsonBytes(minimum)) {
    throw new RangeError(`maxBytes must be an integer of at least ${jsonBytes(minimum)} bytes.`);
  }
  const clean = stripReportContent(JSON.parse(JSON.stringify(payload ?? {}))) ?? {};
  const result = { fromNode, toNode, payload: clean };
  if (jsonBytes(result) <= maxBytes) return result;
  const envelope = { ...result, payload: null, ...minimum };
  const fitted = fitJsonValue(clean, maxBytes - jsonBytes(envelope) + jsonBytes(null));
  return fitted === undefined ? minimum : { ...envelope, payload: fitted };
}

/**
 * Structured Context Engineering helper:
 * Formats an explicit, hash-bound handoff block passed from one stage to the next,
 * preventing prompt bloat and ensuring strict upstream traceability.
 */
export function buildHandoffContract({
  fromNode,
  toNode,
  summary,
  artifactHashes = {},
  keyDecisions = [],
  constraints = [],
  nextPromptPreview = '',
  payload = undefined,
}) {
  return {
    fromNode,
    toNode,
    createdAt: new Date().toISOString(),
    summary: String(summary || ''),
    artifactHashes,
    keyDecisions: keyDecisions.slice(0, 20),
    constraints: constraints.slice(0, 20),
    nextPromptPreview: clipText(nextPromptPreview, 6000),
    ...(payload === undefined ? {} : { machinePayload: buildMachineHandoff({ fromNode, toNode, payload }) }),
  };
}

function createEmptyNodeTrace(nodeId, def = null) {
  return {
    nodeId,
    title: def?.title ?? nodeId,
    agentRole: def?.agentRole ?? 'Agent',
    mode: def?.mode ?? 'single_agent',
    status: 'pending',
    attempt: 0,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    summary: '',
    inputContext: null,
    promptsSent: [],
    handoffToNext: null,
    logs: [],
    artifacts: [],
    testSuite: null,
    reviewSeats: null,
    meetingAudit: null,
  };
}

function buildPromptTraceEntry(callIndex, opts) {
  const { role, purpose, model, messages, responsePreview = '', durationMs = null, inputTokens = null, outputTokens = null, error = null } = opts;
  const sysMsg = Array.isArray(messages) ? messages.find(m => m.role === 'system')?.content ?? '' : '';
  const userMsg = Array.isArray(messages)
    ? messages.filter(m => m.role === 'user').map(m => m.content).join('\n\n---\n\n')
    : '';
  return {
    callIndex,
    time: new Date().toISOString(),
    role,
    purpose,
    model: model || null,
    systemPrompt: clipText(sysMsg, MAX_PROMPT_SNIPPET),
    userPrompt: clipText(userMsg, MAX_PROMPT_SNIPPET),
    responsePreview: clipText(responsePreview, 4000),
    durationMs,
    inputTokens,
    outputTokens,
    error,
  };
}

function resolveFinishLogLevel(status) {
  if (status === 'passed') return 'success';
  if (status === 'awaiting_approval') return 'warn';
  if (status === 'skipped') return 'info';
  return 'error';
}

function updateFinishedNodeEvidence(node, evidence, nodeMetrics) {
  if (!nodeMetrics) {
    Object.assign(node, Object.fromEntries(Object.entries(evidence).filter(([, value]) => Boolean(value))));
    return;
  }
  Object.assign(node, evidence, { nodeMetrics, durationMs: nodeMetrics.durationMs });
  if (node.status === 'skipped') {
    node.startedAt = null;
    node.inputContext = null;
  }
}

/**
 * Mutable per-run white-box tracer shared across all pipeline stages.
 * Emits clean snapshots so UI and persistence always stay in sync.
 */
export function createPipelineTracer({
  onUpdate = _event => {},
  initialNodeTraces = null,
  initialArtifacts = null,
} = {}) {
  const traces = initialNodeTraces && typeof initialNodeTraces === 'object'
    ? { ...createInitialNodeTraces(), ...structuredClone(initialNodeTraces) }
    : createInitialNodeTraces();
  const artifactsByName = new Map();
  if (Array.isArray(initialArtifacts)) {
    for (const art of initialArtifacts) {
      if (art && typeof art.name === 'string') artifactsByName.set(art.name, structuredClone(art));
    }
  }

  const snapshot = () => structuredClone(traces);
  const ensureNode = nodeId => {
    if (!traces[nodeId]) traces[nodeId] = createEmptyNodeTrace(nodeId);
    return traces[nodeId];
  };
  const emit = nodeId => {
    onUpdate({
      nodeId,
      node: structuredClone(ensureNode(nodeId)),
      nodeTraces: snapshot(),
      artifacts: [...artifactsByName.values()],
    });
  };

  return {
    snapshot,
    listArtifacts() {
      return [...artifactsByName.values()];
    },
    invalidateNodeArtifacts(nodeId) {
      const node = ensureNode(nodeId);
      for (const [name, artifact] of artifactsByName) {
        if (artifact.nodeId === nodeId) artifactsByName.delete(name);
      }
      node.artifacts = [];
      node.handoffToNext = null;
      emit(nodeId);
    },
    registerArtifact({ nodeId, name, title, stageId, kind = 'markdown', content }) {
      const text = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
      const imageBytes = kind === 'image' ? Buffer.from(text, 'base64') : null;
      const sha256 = imageBytes ? createHash('sha256').update(imageBytes).digest('hex') : digestText(text);
      const artifact = {
        name, title, stageId: stageId || nodeId, nodeId, kind, sha256,
        bytes: imageBytes ? imageBytes.length : Buffer.byteLength(text, 'utf8'), content: text,
      };
      artifactsByName.set(name, artifact);
      const node = ensureNode(nodeId);
      const ref = { name, title, kind, sha256, bytes: artifact.bytes };
      const idx = node.artifacts.findIndex(item => item.name === name);
      if (idx >= 0) node.artifacts[idx] = ref;
      else node.artifacts.push(ref);
      emit(nodeId);
      return artifact;
    },
    startNode(nodeId, { attempt = null, summary = '', inputContext = null } = {}) {
      const node = ensureNode(nodeId);
      const now = new Date().toISOString();
      node.status = 'running';
      node.attempt = attempt ?? (node.attempt + 1);
      node.startedAt = now;
      node.finishedAt = null;
      node.durationMs = null;
      if (node.nodeMetrics) {
        delete node.nodeMetrics;
        node.handoffToNext = null;
        node.testSuite = null;
        node.reviewSeats = null;
      }
      if (summary) node.summary = summary;
      if (inputContext) node.inputContext = inputContext;
      this.log(nodeId, 'info', 'lifecycle', summary || `节点「${node.title}」开始执行（第 ${node.attempt} 轮）。`);
      return node;
    },
    finishNode(nodeId, {
      status = 'passed', summary = '', handoffToNext = null, testSuite = null, reviewSeats = null,
      meetingAudit = null, nodeMetrics = null, attempt = null,
    } = {}) {
      const node = ensureNode(nodeId);
      const now = new Date().toISOString();
      node.status = status;
      if (attempt !== null) node.attempt = attempt;
      node.finishedAt = now;
      node.durationMs = node.startedAt ? Math.max(0, Date.parse(now) - Date.parse(node.startedAt)) : 0;
      if (summary) node.summary = summary;
      updateFinishedNodeEvidence(node, { handoffToNext, testSuite, reviewSeats, meetingAudit }, nodeMetrics);
      this.log(nodeId, resolveFinishLogLevel(status), 'lifecycle', summary || `节点「${node.title}」结束（状态：${status}）。`);
      return node;
    },
    log(nodeId, level, category, message, detail = null) {
      const node = ensureNode(nodeId);
      if (node.logs.length >= MAX_LOGS_PER_NODE) node.logs.shift();
      node.logs.push({
        time: new Date().toISOString(),
        level: level || 'info',
        category: category || 'general',
        message: String(message || ''),
        ...(detail ? { detail: clipText(detail, MAX_LOG_DETAIL) } : {}),
      });
      emit(nodeId);
    },
    recordPrompt(nodeId, opts) {
      const node = ensureNode(nodeId);
      const entry = buildPromptTraceEntry(node.promptsSent.length + 1, opts);
      if (node.promptsSent.length >= MAX_PROMPTS_PER_NODE) node.promptsSent.shift();
      node.promptsSent.push(entry);
      emit(nodeId);
    },
  };
}
