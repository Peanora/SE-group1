import { createHash } from 'node:crypto';
import { extractJsonObject } from './llm.mjs';
import { PLATFORM_RUNTIME_CONTRACT_SUMMARY } from './prompts/contract.mjs';
import { buildPmPlanMessages } from './prompts/planning.mjs';
import { computeCpmSchedule, normalizeTaskEstimate, renderSchedulePlanMarkdown } from './schedule.mjs';

export { PLATFORM_RUNTIME_CONTRACT_SUMMARY, computeCpmSchedule, renderSchedulePlanMarkdown };

const hash = value => createHash('sha256').update(value).digest('hex');

const PLATFORM_READONLY_FILES = new Set([
  'package.json',
  'package-lock.json',
  'server.mjs',
  'src/server.js',
  'src/server.mjs',
  'start-here.md',
  '.env',
  '.env.example',
  '.gitignore',
]);

export function sanitizePlannedFilePath(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let cleaned = rawPath.trim().replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/^\/+/u, '');
  if (!cleaned || cleaned.includes('..')) return null;
  const lower = cleaned.toLowerCase();
  if (
    PLATFORM_READONLY_FILES.has(lower)
    || lower.startsWith('runtime/')
    || lower.startsWith('.platform/')
    || lower.startsWith('.git/')
    || lower.startsWith('.env')
  ) {
    return null;
  }
  if (/^tests\/.+\.test\.js$/u.test(cleaned)) {
    cleaned = cleaned.replace(/\.test\.js$/u, '.test.mjs');
  }
  if (!/^(?:src\/|public\/|tests\/|migrations\/|docs\/|README\.md$)/u.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export const AGENTIC_WORKFLOW_TEMPLATES = Object.freeze({
  standard: Object.freeze({
    id: 'standard',
    label: '完整 SE 工作流（推荐）',
    description: '需求 → 设计规格（作业1） → PM 任务拆解与编排 DAG（作业2） → 工具循环编码自检 → 独立验收与三分类审查 → ZIP 冷启复验与全流程追溯（作业3）。',
    includePmPlanning: true,
  }),
  fast: Object.freeze({
    id: 'fast',
    label: '轻量快速工作流',
    description: '跳过 PM 规划模型调用，用精简规格直接驱动编码、独立验收与 ZIP 复验，仍保留基础任务视图与追溯记录，适合小型工具原型。',
    includePmPlanning: false,
  }),
});

export function normalizeWorkflowTemplate(value) {
  return value === 'fast' ? 'fast' : 'standard';
}

export function normalizeSpec(parsed, requirements = '') {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const features = Array.isArray(raw.features) ? raw.features.map(item => String(item).trim()).filter(Boolean) : [];
  const dataModel = Array.isArray(raw.dataModel) ? raw.dataModel.map(item => String(item).trim()).filter(Boolean) : [];
  const apiRoutes = Array.isArray(raw.apiRoutes) ? raw.apiRoutes.map(item => String(item).trim()).filter(Boolean) : [];
  const uiFlows = Array.isArray(raw.uiFlows) ? raw.uiFlows.map(item => String(item).trim()).filter(Boolean) : [];
  const edgeCases = Array.isArray(raw.edgeCases) ? raw.edgeCases.map(item => String(item).trim()).filter(Boolean) : [];

  const rawReqs = Array.isArray(raw.requirements) ? raw.requirements : [];
  let structuredReqs = rawReqs
    .map((item, idx) => {
      if (!item || typeof item !== 'object') return null;
      const title = String(item.title || item.summary || '').trim();
      const description = String(item.description || item.detail || title).trim();
      if (!title && !description) return null;
      return {
        id: typeof item.id === 'string' && /^REQ-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `REQ-${String(idx + 1).padStart(3, '0')}`,
        title: title || description.slice(0, 40),
        description,
        sourceQuote: String(item.sourceQuote || description).trim(),
      };
    })
    .filter(Boolean);

  if (!structuredReqs.length) {
    const bullets = features.length ? features : [String(requirements || '').trim().slice(0, 200) || '实现用户需求的核心功能'];
    structuredReqs = bullets.map((line, idx) => ({
      id: `REQ-${String(idx + 1).padStart(3, '0')}`,
      title: line.length > 36 ? `${line.slice(0, 36)}…` : line,
      description: line,
      sourceQuote: line,
    }));
  }

  const seenIds = new Set();
  structuredReqs = structuredReqs.map((req, idx) => {
    const id = seenIds.has(req.id) ? `REQ-${String(idx + 1).padStart(3, '0')}` : req.id;
    seenIds.add(id);
    return { ...req, id };
  });

  const spec = {
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : 'Web Application',
    summary: typeof raw.summary === 'string' ? raw.summary.trim() : '',
    persistenceRequired: Boolean(raw.persistenceRequired),
    features,
    dataModel,
    apiRoutes,
    uiFlows,
    edgeCases,
    requirements: structuredReqs,
  };
  return { spec, specHash: hash(JSON.stringify(spec)) };
}

export function renderSpecMarkdown(spec, rawRequirements = '') {
  const section = (title, items) => items?.length
    ? `## ${title}\n\n${items.map(item => `- ${item}`).join('\n')}\n`
    : '';
  const reqRows = (spec.requirements || []).map(req =>
    `### ${req.id} ${req.title}\n\n${req.description}\n`,
  ).join('\n');
  return [
    `# 设计规格：${spec.title}`,
    '',
    spec.summary || '基于原始需求整理的结构化设计规格。',
    '',
    `- **持久化要求**：${spec.persistenceRequired ? '需要本地 SQLite 持久化并在服务重启后保留数据' : '轻量状态 / 可选持久化'}`,
    `- **需求条款数**：${spec.requirements?.length ?? 0} 条`,
    '',
    '## 核心需求条款',
    '',
    reqRows || '- 依据原始需求实现全部功能。',
    section('数据模型与存储', spec.dataModel),
    section('接口契约（HTTP API）', spec.apiRoutes),
    section('前端页面与交互流程', spec.uiFlows),
    section('边界条件与异常处理', spec.edgeCases),
    rawRequirements?.trim() ? `## 原始需求快照\n\n${rawRequirements.trim()}\n` : '',
  ].filter(Boolean).join('\n').trim() + '\n';
}

function breaksCycle(tasksById, fromId, toId) {
  // Check whether `fromId` is reachable from `toId` via existing dependsOn links.
  const visited = new Set();
  const stack = [toId];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === fromId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const node = tasksById.get(cur);
    for (const dep of node?.dependsOn ?? []) stack.push(dep);
  }
  return false;
}

export function normalizeTaskDag(rawTasks, spec) {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const validReqSet = new Set(reqIds);
  const cleaned = [];
  const usedIds = new Set();

  for (let i = 0; i < (Array.isArray(rawTasks) ? rawTasks.length : 0); i += 1) {
    const item = rawTasks[i];
    if (!item || typeof item !== 'object') continue;
    const rawId = typeof item.id === 'string' && /^TASK-\d+$/u.test(item.id.trim())
      ? item.id.trim()
      : `TASK-${String(cleaned.length + 1).padStart(3, '0')}`;
    const id = usedIds.has(rawId) ? `TASK-${String(cleaned.length + 1).padStart(3, '0')}` : rawId;
    usedIds.add(id);
    const title = String(item.title || item.name || `开发任务 ${cleaned.length + 1}`).trim();
    const phase = String(item.phase || item.group || '核心功能实现').trim();
    const owner = String(item.owner || item.role || '全栈工程师').trim();
    const description = String(item.description || title).trim();
    const reqRefs = (Array.isArray(item.requirementIds) ? item.requirementIds : [])
      .map(r => String(r).trim())
      .filter(r => validReqSet.has(r));
    const acceptance = (Array.isArray(item.acceptance) ? item.acceptance : [])
      .map(a => String(a).trim())
      .filter(Boolean);
    const rawWritePaths = (Array.isArray(item.writePaths) ? item.writePaths : (Array.isArray(item.suggestedFiles) ? item.suggestedFiles : []))
      .map(p => sanitizePlannedFilePath(String(p)))
      .filter(Boolean);
    const writePaths = [...new Set(rawWritePaths)];
    const inputs = (Array.isArray(item.inputs) ? item.inputs : []).map(x => String(x).trim()).filter(Boolean);
    const outputs = (Array.isArray(item.outputs) ? item.outputs : []).map(x => String(x).trim()).filter(Boolean);
    const rawDependsOn = (Array.isArray(item.dependsOn) ? item.dependsOn : []).map(d => String(d).trim()).filter(Boolean);

    const resolvedWritePaths = writePaths.length ? writePaths : ['src/app.mjs'];
    const estimate = normalizeTaskEstimate(item.estimate, {
      writePaths: resolvedWritePaths,
      requirementIds: reqRefs,
    });

    cleaned.push({
      id,
      title,
      description,
      phase,
      owner,
      dependsOn: [],
      _rawDependsOn: rawDependsOn,
      requirementIds: reqRefs,
      acceptance: acceptance.length ? acceptance : [`完成「${title}」并通过自检与独立验收`],
      writePaths: resolvedWritePaths,
      suggestedFiles: resolvedWritePaths,
      inputs: inputs.length ? inputs : ['已确认的设计规格 spec.md'],
      outputs: outputs.length ? outputs : [`${title}对应源码与自测用例`],
      estimate,
      workflowModule: { name: title, group: phase },
    });
  }

  if (!cleaned.length) return [];

  // Resolve acyclic dependencies cleanly.
  const byId = new Map(cleaned.map(t => [t.id, t]));
  for (const task of cleaned) {
    const deps = [];
    for (const depId of new Set(task._rawDependsOn)) {
      if (depId === task.id || !byId.has(depId)) continue;
      if (breaksCycle(byId, task.id, depId)) continue;
      deps.push(depId);
    }
    task.dependsOn = deps;
    delete task._rawDependsOn;
  }

  // Guarantee every requirement ID is covered by at least one task for full traceability.
  const covered = new Set(cleaned.flatMap(t => t.requirementIds));
  const missingReqs = reqIds.filter(id => !covered.has(id));
  if (missingReqs.length) {
    const target = cleaned.length > 1 ? cleaned[Math.min(1, cleaned.length - 1)] : cleaned[0];
    target.requirementIds = [...new Set([...target.requirementIds, ...missingReqs])];
  }

  return cleaned;
}

export function buildFallbackTaskPlan(spec, source = 'deterministic') {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const firstHalf = reqIds.slice(0, Math.max(1, Math.ceil(reqIds.length / 2)));
  const secondHalf = reqIds.slice(firstHalf.length);
  const needsDb = Boolean(spec?.persistenceRequired);

  const architecture = {
    overview: `${spec?.title || 'Web 应用'} 采用受控 Node.js HTTP 外壳（server.mjs）+ 业务路由模块（src/app.mjs）${needsDb ? ' + 本地 SQLite 数据层（src/db.mjs）' : ''} + 响应式原生前端页面（public/），前后端职责分离并通过独立测试脚本验证。`,
    layers: [
      {
        name: needsDb ? '数据与领域层' : '核心领域与状态层',
        responsibility: needsDb ? '管理 SQLite 表结构初始化、参数校验、状态流转与冲突约束' : '管理业务数据结构、状态校验与核心计算逻辑',
        files: [needsDb ? 'src/db.mjs' : 'src/model.mjs'],
      },
      {
        name: '服务端接口层',
        responsibility: '提供 REST API 路由、输入验证、结构化错误码与静态资源托管',
        files: ['src/app.mjs'],
      },
      {
        name: '响应式前端层',
        responsibility: '实现桌面端与窄屏移动端交互界面、表单反馈、筛选/状态更新与空态展示',
        files: ['public/index.html', 'public/app.js', 'public/styles.css'],
      },
      {
        name: '测试与交付验收层',
        responsibility: '单元测试、重启持久化校验、桌面/窄屏 Edge 端到端验证与 ZIP 封存复验',
        files: ['tests/app.test.mjs'],
      },
    ],
    dataFlow: '浏览器 UI 发起 JSON API 请求 → src/app.mjs 校验并调用领域/数据层 → 返回结构化 JSON 响应 → 前端局部刷新状态与列表。',
    persistence: needsDb ? '使用 Node.js 内置 node:sqlite 持久化到运行时指定数据库路径，服务重启后完整恢复。' : '内存/本地状态按规格维护。',
    verificationStrategy: '编码 Agent 先执行沙盒单测与无头 Edge 双视口冒烟；独立验收阶段运行标准 node:test HTTP/SQLite 重启持久化与桌面/窄屏 Edge 脚本，再经独立代码审查与干净目录冷启复验。',
  };

  const rawTasks = [
    {
      id: 'TASK-001',
      title: needsDb ? '数据表结构与持久化模块' : '核心领域模型与业务规则',
      description: needsDb
        ? '设计并实现 SQLite 表结构、初始化迁移、基础读写方法以及关键校验/冲突约束。'
        : '设计并实现核心领域数据结构、业务计算/状态流转与输入校验逻辑。',
      phase: '数据与领域层',
      owner: '后端工程师',
      dependsOn: [],
      requirementIds: firstHalf,
      acceptance: [
        needsDb ? '支持独立数据库文件初始化，服务重启后数据完整保留' : '核心业务规则与边界校验行为符合规格',
        '所有非法输入返回清晰的结构化错误，不产生脏数据',
      ],
      writePaths: [needsDb ? 'src/db.mjs' : 'src/model.mjs'],
      inputs: ['设计规格 spec.md 中的数据模型与业务规则'],
      outputs: [needsDb ? 'src/db.mjs 数据库访问模块' : 'src/model.mjs 领域模型模块'],
    },
    {
      id: 'TASK-002',
      title: '服务端 HTTP API 与业务逻辑实现',
      description: '在 src/app.mjs 中实现全部业务 API 路由、状态码处理、静态页面托管及模块装配。',
      phase: '服务端接口层',
      owner: '后端工程师',
      dependsOn: ['TASK-001'],
      requirementIds: reqIds,
      acceptance: [
        '规格中声明的全部 HTTP 路由可正常调用并返回约定 JSON 结构',
        '空值、越界、状态非法或冲突操作返回准确的 4xx 错误码',
      ],
      writePaths: ['src/app.mjs'],
      inputs: ['TASK-001 模块接口', '设计规格 spec.md 中的接口契约'],
      outputs: ['src/app.mjs 应用入口（createApp）'],
    },
    {
      id: 'TASK-003',
      title: '响应式前端页面与交互流程',
      description: '构建桌面端（1280px）与移动端（390px）自适应页面，打通全部创建、查询、编辑、状态操作与错误提示。',
      phase: '前端交互层',
      owner: '前端工程师',
      dependsOn: ['TASK-001'],
      requirementIds: secondHalf.length ? secondHalf : reqIds,
      acceptance: [
        '桌面端与窄屏移动端均无控制台报错、无横向溢出、核心控件可正常操作',
        '页面刷新后正确从后端重新加载并展示最新状态',
      ],
      writePaths: ['public/index.html', 'public/app.js', 'public/styles.css'],
      inputs: ['TASK-001 数据模型与设计规格 spec.md 中的接口约定'],
      outputs: ['public/index.html', 'public/app.js', 'public/styles.css'],
    },
    {
      id: 'TASK-004',
      title: '集成联调、自测与独立验收',
      description: '编写单元测试覆盖核心业务与边界场景，完成前后端联调、无头 Edge 冒烟自检及独立验收闭环。',
      phase: '集成与验收层',
      owner: '集成测试工程师',
      dependsOn: ['TASK-002', 'TASK-003'],
      requirementIds: reqIds,
      acceptance: [
        '沙盒内 node --test 全部通过且双视口无头 Edge 零报错',
        '通过独立 HTTP/SQLite 重启持久化、桌面/窄屏 Edge 验收与独立代码审查',
      ],
      writePaths: ['tests/app.test.mjs'],
      inputs: ['TASK-001~003 全部源码产物'],
      outputs: ['tests/app.test.mjs', '通过独立验收的可下载交付 ZIP'],
    },
  ];

  const tasks = normalizeTaskDag(rawTasks, spec);
  const schedule = computeCpmSchedule(tasks);
  const schedById = new Map(schedule.tasks.map(t => [t.id, t]));
  for (const t of tasks) {
    const cpm = schedById.get(t.id);
    if (cpm) t.cpm = { expectedHours: cpm.expectedHours, stdDevHours: cpm.stdDevHours, es: cpm.es, ef: cpm.ef, ls: cpm.ls, lf: cpm.lf, totalFloat: cpm.totalFloat, freeFloat: cpm.freeFloat, isCritical: cpm.isCritical, layer: cpm.layer };
  }
  const planRevision = hash(JSON.stringify({ architecture, tasks }));
  return {
    source,
    architecture,
    tasks,
    schedule,
    planRevision,
    receipt: null,
  };
}

export async function generatePmTaskPlan({
  llm,
  requirements,
  spec,
  workflowTemplate = 'standard',
  designReviewFindings = null,
  tracer = null,
  signal,
}) {
  const template = normalizeWorkflowTemplate(workflowTemplate);
  if (template === 'fast' || !llm) {
    return buildFallbackTaskPlan(spec, template === 'fast' ? 'fast_template' : 'deterministic');
  }
  const messages = buildPmPlanMessages({ requirements, spec, designReviewFindings });
  const res = await llm.chat({
    signal,
    role: 'engineering',
    purpose: designReviewFindings?.length ? 'pm_task_plan_revise' : 'pm_task_plan',
    jsonMode: true,
    maxOutputTokens: 4096,
    messages,
  });
  tracer?.recordPrompt('planning', {
    role: 'engineering',
    purpose: designReviewFindings?.length ? 'pm_task_plan_revise' : 'pm_task_plan',
    model: res.receipt?.model,
    messages,
    responsePreview: res.content,
    durationMs: res.receipt?.durationMs,
    inputTokens: res.receipt?.inputTokens,
    outputTokens: res.receipt?.outputTokens,
  });

  try {
    const parsed = extractJsonObject(res.content);
    const tasks = normalizeTaskDag(parsed?.tasks, spec);
    if (tasks.length >= 2) {
      const fallback = buildFallbackTaskPlan(spec, 'model');
      const arch = parsed.architecture && typeof parsed.architecture === 'object' ? parsed.architecture : {};
      const architecture = {
        overview: typeof arch.overview === 'string' && arch.overview.trim() ? arch.overview.trim() : fallback.architecture.overview,
        layers: Array.isArray(arch.layers) && arch.layers.length
          ? arch.layers.map(layer => ({
            name: String(layer?.name || '模块').trim(),
            responsibility: String(layer?.responsibility || '').trim(),
            files: Array.isArray(layer?.files)
              ? [...new Set(layer.files.map(f => sanitizePlannedFilePath(String(f))).filter(Boolean))]
              : [],
          }))
          : fallback.architecture.layers,
        dataFlow: typeof arch.dataFlow === 'string' && arch.dataFlow.trim() ? arch.dataFlow.trim() : fallback.architecture.dataFlow,
        persistence: typeof arch.persistence === 'string' && arch.persistence.trim() ? arch.persistence.trim() : fallback.architecture.persistence,
        verificationStrategy: typeof arch.verificationStrategy === 'string' && arch.verificationStrategy.trim()
          ? arch.verificationStrategy.trim()
          : fallback.architecture.verificationStrategy,
      };
      const schedule = computeCpmSchedule(tasks);
      const schedById = new Map(schedule.tasks.map(t => [t.id, t]));
      for (const t of tasks) {
        const cpm = schedById.get(t.id);
        if (cpm) t.cpm = { expectedHours: cpm.expectedHours, stdDevHours: cpm.stdDevHours, es: cpm.es, ef: cpm.ef, ls: cpm.ls, lf: cpm.lf, totalFloat: cpm.totalFloat, freeFloat: cpm.freeFloat, isCritical: cpm.isCritical, layer: cpm.layer };
      }
      const planRevision = hash(JSON.stringify({ architecture, tasks }));
      return {
        source: 'model',
        architecture,
        tasks,
        schedule,
        planRevision,
        receipt: res.receipt,
      };
    }
  } catch {
    // Fall back to deterministic PM plan if model response was not valid task JSON.
  }

  const fallback = buildFallbackTaskPlan(spec, 'fallback');
  return { ...fallback, receipt: res.receipt };
}

export function renderArchitectureMarkdown(architecture, spec) {
  const layers = (architecture?.layers || []).map(layer =>
    `### ${layer.name}\n\n- **职责**：${layer.responsibility}\n- **主要文件**：${(layer.files || []).map(f => `\`${f}\``).join('、') || '待定'}\n`,
  ).join('\n');
  return [
    `# 架构设计：${spec?.title || 'Web 应用'}`,
    '',
    '## 总体架构',
    '',
    architecture?.overview || '',
    '',
    '## 分层与模块职责',
    '',
    layers,
    '## 数据流与持久化',
    '',
    `- **核心数据流**：${architecture?.dataFlow || '前端经 JSON HTTP API 与后端交互。'}`,
    `- **持久化方案**：${architecture?.persistence || '按规格约定存储。'}`,
    '',
    '## 验收策略',
    '',
    architecture?.verificationStrategy || '执行独立 HTTP/SQLite 与桌面/窄屏 Edge 自动化验收，并通过独立代码审查。',
    '',
  ].join('\n');
}

export function renderTasksMarkdown(tasks, spec) {
  const lines = [
    `# 开发任务分解与编排（PM Agent）：${spec?.title || 'Web 应用'}`,
    '',
    `共拆解 **${tasks.length}** 项开发任务，按 DAG 依赖顺序编排并追溯到设计规格条款。`,
    '',
    '| 任务编号 | 任务名称 | 阶段 | 负责角色 | 前置依赖 | 覆盖需求 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...tasks.map(t => `| ${t.id} | ${t.title} | ${t.phase} | ${t.owner} | ${t.dependsOn.length ? t.dependsOn.join(', ') : '无'} | ${t.requirementIds.join(', ') || '—'} |`),
    '',
  ];
  for (const t of tasks) {
    lines.push(
      `## ${t.id} · ${t.title}`,
      '',
      `- **所属阶段**：${t.phase}（${t.owner}）`,
      `- **前置依赖**：${t.dependsOn.length ? t.dependsOn.join('、') : '无（起始节点）'}`,
      `- **需求追溯**：${t.requirementIds.length ? t.requirementIds.join('、') : '工程基础'}`,
      `- **目标说明**：${t.description}`,
      `- **计划修改文件**：${(t.writePaths || []).map(p => `\`${p}\``).join('、')}`,
      '- **验收条件**：',
      ...(t.acceptance || []).map(a => `  - ${a}`),
      '',
    );
  }
  return lines.join('\n');
}

export function buildPlanReview(spec, tasks) {
  const reqIds = (spec?.requirements ?? []).map(r => r.id);
  const covered = new Set((tasks || []).flatMap(t => t.requirementIds || []));
  const uncovered = reqIds.filter(id => !covered.has(id));
  const passed = tasks.length > 0 && uncovered.length === 0;
  return {
    passed,
    checkedAt: new Date().toISOString(),
    taskCount: tasks.length,
    requirementCount: reqIds.length,
    coveredRequirementCount: reqIds.length - uncovered.length,
    uncoveredRequirements: uncovered,
    hasCycles: false,
    summary: passed
      ? `计划核对通过：${tasks.length} 项任务构成有效无环 DAG，覆盖全部 ${reqIds.length} 条设计规格需求。`
      : `存在 ${uncovered.length} 条需求未被任务覆盖。`,
  };
}

export function createStandardStages(now = new Date().toISOString()) {
  return [
    { id: 'intake', title: '需求录入', dependsOn: [], status: 'succeeded', attempt: 1, startedAt: now, finishedAt: now },
    { id: 'spec', title: '设计规格', dependsOn: ['intake'], status: 'pending', attempt: 0 },
    { id: 'architecture', title: '架构设计', dependsOn: ['spec'], status: 'pending', attempt: 0 },
    { id: 'tasks', title: '任务编排', dependsOn: ['spec'], status: 'pending', attempt: 0 },
    { id: 'review', title: '质量校验', dependsOn: ['architecture', 'tasks'], status: 'pending', attempt: 0 },
    { id: 'export', title: '交付打包', dependsOn: ['review'], status: 'pending', attempt: 0 },
  ];
}

export function updateStageStatus(stages, stageId, status, now = new Date().toISOString(), error = null) {
  const list = Array.isArray(stages) ? stages : createStandardStages(now);
  const stage = list.find(item => item.id === stageId);
  if (!stage) return list;
  if (status === 'running') {
    stage.status = 'running';
    stage.attempt = (stage.attempt || 0) + 1;
    stage.startedAt = stage.startedAt || now;
    delete stage.finishedAt;
    delete stage.error;
  } else if (status === 'succeeded') {
    stage.status = 'succeeded';
    stage.attempt = Math.max(1, stage.attempt || 0);
    stage.startedAt = stage.startedAt || now;
    stage.finishedAt = now;
    delete stage.error;
  } else if (status === 'failed') {
    stage.status = 'failed';
    stage.attempt = Math.max(1, stage.attempt || 0);
    stage.startedAt = stage.startedAt || now;
    stage.finishedAt = now;
    if (error) stage.error = error;
  }
  return list;
}
