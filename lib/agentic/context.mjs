import { safeTrace, safeDiagnostics } from './diagnostics.mjs';
import { createHash } from 'node:crypto';
import { makeEvidenceScope, recordNodeEvidence } from './workflow/node-evidence.mjs';

const MAX_PROMPT_SNIPPET = 12_000;
const MAX_LOG_DETAIL = 4000;
const MAX_HEAD_LOGS = 20;
const MAX_TAIL_LOGS = 100;
const MAX_LOGS_PER_NODE = MAX_HEAD_LOGS + MAX_TAIL_LOGS;
const MAX_PROMPTS_PER_NODE = 20;

export const PIPELINE_NODES = Object.freeze([
  { id: 'intake', title: '需求录入', agentRole: '用户输入基线', mode: 'platform_gate' },
  { id: 'meeting', title: '多角色需求会议', agentRole: '产品 / 架构 / 测试三席 + 主持人', mode: 'multi_agent_parallel' },
  { id: 'spec', title: '设计规格生成', agentRole: '需求规格 Agent', mode: 'single_agent' },
  { id: 'planning', title: 'PM 任务编排', agentRole: 'PM / 架构师 Agent', mode: 'single_agent' },
  { id: 'design_review', title: '前置设计评审', agentRole: '设计评审 / 测试计划 / 风险管理 Agent', mode: 'single_agent' },
  { id: 'coding', title: '编码与单元自测', agentRole: '受控工具循环 Coding Agent', mode: 'single_agent' },
  { id: 'api_test', title: '自动化接口测试', agentRole: '独立测试 Agent + 平台沙盒', mode: 'single_agent' },
  { id: 'e2e_test', title: '端到端集成验收', agentRole: '真实 Edge 桌面 E2E 引擎', mode: 'platform_gate' },
  { id: 'review', title: '独立代码审查', agentRole: '代码与验收审查 Agent', mode: 'single_agent' },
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

function describeExchanges(messages) {
  const names = new Map();
  const rows = [];
  for (const m of messages ?? []) {
    if (m.role === 'tool') {
      const raw = safeTrace(m.content);
      rows.push({ role: m.role, name: names.get(m.tool_call_id) || m.name, chars: raw.length, preview: clipText(raw, 440) });
    } else if (m.role === 'assistant') {
      const tools = (m.tool_calls || []).map(c => {
        names.set(c.id, c.function?.name);
        return c.function?.name;
      });
      const text = safeTrace([tools.join(', '), m.content].filter(Boolean).join(' '));
      if (text) rows.push({ role: m.role, chars: text.length, preview: clipText(text, 260) });
    }
  }
  return { brief: rows.slice(-8), clipped: rows.length > 8 || rows.some(row => row.chars > row.preview.length) };
}

function promptClipped(sys, user, exchanges, response) {
  return sys.length > MAX_PROMPT_SNIPPET || user.length > MAX_PROMPT_SNIPPET || exchanges.clipped || response?.length > 4000;
}

function buildPromptTraceEntry(callIndex, opts, archive) {
  const { role, purpose, model, messages, responsePreview = '', durationMs = null, inputTokens = null, outputTokens = null, error = null } = opts;
  const sysMsg = Array.isArray(messages) ? messages.find(m => m.role === 'system')?.content ?? '' : '';
  const userMsg = Array.isArray(messages)
    ? messages.filter(m => m.role === 'user').map(m => m.content).join('\n\n---\n\n')
    : '';
  const exchanges = describeExchanges(messages);
  const entry = {
    callIndex,
    messageCount: messages?.length ?? 0,
    totalChars: JSON.stringify(messages ?? []).length,
    exchanges: exchanges.brief,
    truncated: promptClipped(sysMsg, userMsg, exchanges, responsePreview),
    time: new Date().toISOString(),
    role,
    purpose,
    model: model || null,
    systemPrompt: clipText(safeTrace(sysMsg), MAX_PROMPT_SNIPPET),
    userPrompt: clipText(safeTrace(userMsg), MAX_PROMPT_SNIPPET),
    responsePreview: clipText(safeTrace(responsePreview), 4000),
    durationMs,
    inputTokens,
    outputTokens,
    error: error ? safeTrace(error) : null,
  };
  archive({ ...entry, systemPrompt: safeTrace(sysMsg), userPrompt: safeTrace(userMsg), fullPrompt: true });
  return entry;
}

// The full local archive is loaded by call index. Keep recent requests rich
// for live inspection without copying 20 full contexts into every update.
function compactPreviousPreview(node) {
  const prior = node.promptsSent.at(-3);
  if (!prior || !node.promptIndex?.some(ref => ref.callIndex === prior.callIndex)) return;
  node.promptsSent[node.promptsSent.length - 3] = {
    ...prior,
    systemPrompt: clipText(prior.systemPrompt, 320),
    userPrompt: clipText(prior.userPrompt, 700),
    responsePreview: clipText(prior.responsePreview, 400),
    exchanges: [], truncated: true,
  };
}

const SUMMARY_ARTIFACTS = new Set(['DELIVERY-SUMMARY.md']);
const APPENDIX_ARTIFACTS = new Set([
  'appendix-requirements-design.md',
  'appendix-verification-rtm.md',
  'appendix-review-metrics.md',
]);

export function classifyArtifactTier(name) {
  const key = String(name || '').trim();
  if (SUMMARY_ARTIFACTS.has(key)) return 'summary';
  if (APPENDIX_ARTIFACTS.has(key)) return 'appendix';
  return 'evidence';
}

function resolveFinishLogLevel(status) {
  if (status === 'passed') return 'success';
  if (status === 'awaiting_approval') return 'warn';
  if (status === 'skipped' || status === 'pending') return 'info';
  return 'error';
}

// A re-run can reuse the attempt number, or stop before producing results.
function retainPreviousTestRun(node) {
  if (!node.testSuite) return;
  if (node.testSuiteCurrent !== false) node.testSuiteAttempt ??= node.attempt;
  node.testSuiteCurrent = false;
}

function resetAttemptFacts(node, scope) {
  retainPreviousTestRun(node);
  for (const key of ['testCommitSha', 'testCommand', 'releasedCommitSha', 'warnings', 'evidence']) delete node[key];
  if (scope) {
    node.inputContext = null;
    node.reviewSeats = null;
    node.meetingAudit = null;
  }
}

function recordVersionFacts(node, details) {
  for (const key of ['testCommitSha', 'testCommand', 'releasedCommitSha', 'warnings']) {
    if (details[key] !== undefined) node[key] = safeDiagnostics(details[key]);
  }
}

/**
 * Mutable per-run white-box tracer shared across all pipeline stages.
 * Emits clean snapshots so UI and persistence always stay in sync.
 */
export function createPipelineTracer({
  onUpdate = () => {},
  savePrompt = null,
  saveLog = null,
  initialNodeTraces = null,
  initialArtifacts = null,
  evidenceScope = null,
} = {}) {
  const scope = makeEvidenceScope(evidenceScope, PIPELINE_NODES);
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
    registerArtifact({ nodeId, name, title, stageId, kind = 'markdown', tier = null, content }) {
      const text = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
      const sha256 = digestText(text);
      const resolvedTier = tier || classifyArtifactTier(name);
      const artifact = {
        name, title, stageId: stageId || nodeId, nodeId, kind, tier: resolvedTier, sha256,
        bytes: Buffer.byteLength(text, 'utf8'), content: text,
      };
      const node = ensureNode(nodeId);
      const previous = artifactsByName.get(name);
      if (previous && previous.sha256 !== sha256) {
        const dot = name.lastIndexOf('.');
        const stem = dot > 0 ? name.slice(0, dot) : name;
        const ext = dot > 0 ? name.slice(dot) : '';
        let revision = 1;
        while (artifactsByName.has(stem + '.v' + revision + ext)) revision++;
        const priorName = stem + '.v' + revision + ext;
        const prior = { ...previous, name: priorName, title: previous.title + ' · 历史版本 ' + revision,
          versionOf: name, revision };
        artifactsByName.set(priorName, prior);
        ensureNode(previous.nodeId).artifacts.push({
          name: priorName, title: prior.title, kind: prior.kind, sha256: prior.sha256, bytes: prior.bytes, versionOf: name, revision,
        });
      }
      artifactsByName.set(name, artifact);
      scope?.attemptFiles.get(nodeId)?.add(name);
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
      resetAttemptFacts(node, scope);
      scope?.attemptFiles.set(nodeId, new Set());
      node.status = 'running';
      node.attempt = attempt ?? (node.attempt + 1);
      node.startedAt = now;
      node.finishedAt = null;
      node.durationMs = null;
      if (summary) node.summary = safeTrace(summary);
      if (inputContext) node.inputContext = safeDiagnostics(inputContext);
      if (nodeId === 'review' && inputContext?.reviewMode) {
        node.mode = inputContext.reviewMode;
        node.title = '独立代码审查';
        node.agentRole = node.mode === 'multi_agent_parallel' ? '多席并行审查' : '代码与验收审查 Agent';
      }
      this.log(nodeId, 'info', 'lifecycle', summary || `节点「${node.title}」开始执行（第 ${node.attempt} 轮）。`);
      return node;
    },
    finishNode(nodeId, details = {}) {
      const { status = 'passed', summary = '', handoffToNext, testSuite, reviewSeats, meetingAudit, proof } = details;
      const node = ensureNode(nodeId);
      const now = new Date().toISOString();
      node.status = status;
      node.finishedAt = now;
      node.durationMs = node.startedAt ? Math.max(0, Date.parse(now) - Date.parse(node.startedAt)) : 0;
      if (summary) node.summary = safeTrace(summary);
      if (handoffToNext) node.handoffToNext = safeDiagnostics(handoffToNext);
      if (testSuite) {
        node.testSuite = safeDiagnostics(testSuite);
        node.testSuiteAttempt = node.attempt;
        node.testSuiteCurrent = true;
      }
      if (reviewSeats) node.reviewSeats = safeDiagnostics(reviewSeats);
      if (meetingAudit) node.meetingAudit = meetingAudit;
      recordVersionFacts(node, details);
      if (scope) node.evidence = recordNodeEvidence(scope, node, artifactsByName, proof);
      this.log(nodeId, resolveFinishLogLevel(status), 'lifecycle', summary || `节点「${node.title}」结束（状态：${status}）。`);
      return node;
    },
    log(nodeId, level, category, message, detail = null) {
      const node = ensureNode(nodeId);
      const entry = {
        seq: (node.logCount ?? node.logs.length) + 1,
        time: new Date().toISOString(),
        level: level || 'info',
        category: category || 'general',
        message: safeTrace(message),
        ...(detail ? { detail: clipText(safeTrace(detail), MAX_LOG_DETAIL) } : {}),
      };
      node.logCount = entry.seq;
      if (saveLog) {
        try { saveLog(nodeId, entry); } catch { /* Best-effort JSONL mirror; in-memory trace continues. */ }
      }
      if (node.logs.length >= MAX_LOGS_PER_NODE) {
        node.logs.splice(MAX_HEAD_LOGS, 1);
        node.droppedLogs = (node.droppedLogs ?? 0) + 1;
      }
      node.logs.push(entry);
      emit(nodeId);
    },
    recordPrompt(nodeId, opts) {
      const node = ensureNode(nodeId);
      const callIndex = (node.promptCount ?? node.promptsSent.at(-1)?.callIndex ?? node.promptsSent.length) + 1;
      const entry = buildPromptTraceEntry(callIndex, opts, record => {
        if (!savePrompt) return;
        const ref = savePrompt(nodeId, record);
        (node.promptIndex ??= []).push(ref);
      });
      if (node.promptsSent.length >= MAX_PROMPTS_PER_NODE) node.promptsSent.shift();
      node.promptCount = entry.callIndex;
      node.promptsSent.push(entry);
      if (savePrompt) compactPreviousPreview(node);
      emit(nodeId);
    },
  };
}
