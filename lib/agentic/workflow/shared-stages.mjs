import { runRequirementsMeeting } from '../meeting.mjs';
import { runDesignReviewGate } from '../design-review.mjs';
import {
  computeCpmSchedule, generatePmTaskPlan, normalizeSpec, renderArchitectureMarkdown,
  renderSchedulePlanMarkdown, renderSpecMarkdown, renderTasksMarkdown,
} from '../planning.mjs';
import { extractJsonObject } from '../llm.mjs';
import { buildSpecMessages } from '../prompts/spec.mjs';
import { ApiContractValidationError, canonicalPath } from '../api-contract.mjs';

const jsonPretty = value => `${JSON.stringify(value, null, 2)}\n`;

function registerStageArtifacts(tracer, nodeId, artifacts) {
  for (const [name, title, stageId, content, kind = 'markdown'] of artifacts) {
    if (content) tracer?.registerArtifact({ nodeId, name, title, stageId, content, kind });
  }
}

export function buildMeetingAudit(meeting, enableCrossCritique) {
  return { enableCrossCritique, critiques: meeting.critiques || [],
    evidenceAudit: meeting.evidenceAudit || null, baseline: meeting.baseline || null };
}

export function registerMeetingArtifacts(tracer, meeting, incremental = false) {
  const stage = incremental ? 'spec' : 'meeting';
  registerStageArtifacts(tracer, 'meeting', [
    ['meeting-minutes.md', meeting.mode === 'source' ? '原始需求登记' : incremental ? '多角色需求会议纪要（含交叉质疑）' : '多角色需求讨论纪要', stage, meeting.minutesMarkdown],
    ['prd.md', incremental ? '收敛 PRD 基线' : '收敛产品需求基线（PRD）', stage, meeting.prdMarkdown],
  ]);
}

export async function runSharedMeetingStage(options, { incremental = false } = {}) {
  const meeting = await runRequirementsMeeting(options);
  registerMeetingArtifacts(options.tracer, meeting, incremental);
  return meeting;
}

function recordSpecPrompt(tracer, messages, res) {
  tracer?.recordPrompt('spec', {
    role: 'spec', purpose: 'design_spec', model: res.receipt?.model, messages,
    responsePreview: res.content, durationMs: res.receipt?.durationMs,
    inputTokens: res.receipt?.inputTokens, outputTokens: res.receipt?.outputTokens,
  });
}

function validateStageContract(spec, required) {
  const routes = spec.apiRoutes
    .flatMap(line => [...line.matchAll(/\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[\w/%{}.:-]*)/gu)]);
  const contract = spec.apiContract;
  if (!contract && required && (spec.persistenceRequired || spec.apiRoutes.length || routes.length)) {
    throw new ApiContractValidationError(['apiContract is required for this HTTP/persistence spec']);
  }
  if (!contract) return;
  const frozen = new Set(contract.endpoints.map(endpoint => endpoint.method + ' ' + canonicalPath(endpoint.path)));
  const missing = [...new Set(routes.map(([, method, path]) => method + ' ' + canonicalPath(path)))].filter(route => !frozen.has(route));
  if (missing.length) throw new ApiContractValidationError(['apiContract is missing routes: ' + missing.join(', ')]);
}

async function specWithRetry({ llm, messages, requirements, required, signal, tracer, incremental, onReceipt }) {
  const request = async (prompt, retry) => {
    const response = await llm.chat({
      signal, role: 'spec', purpose: retry ? 'design_spec_retry' : 'design_spec',
      jsonMode: true, maxOutputTokens: retry ? 12288 : 8192, messages: prompt,
    });
    if (response.receipt) onReceipt?.(response.receipt);
    return response;
  };
  const first = await request(messages, false);
  if (!incremental) recordSpecPrompt(tracer, messages, first);
  const normalize = (parsed, mustFreeze) => {
    const result = normalizeSpec(parsed, requirements);
    validateStageContract(result.spec, mustFreeze);
    return result;
  };
  try {
    return { ...normalize(extractJsonObject(first.content), required), receipt: first.receipt };
  } catch (error) {
    if (llm.stopOnFirstFailure) throw error;
    const contractError = error instanceof ApiContractValidationError;
    if (!contractError && incremental && !required) {
      tracer?.log('spec', 'warn', 'spec_json_parse', error.message);
      return { ...normalize({}, false), receipt: first.receipt };
    }
    tracer?.log('spec', 'warn', contractError ? 'spec_api_contract_retry' : 'spec_json_retry', error.message);
    const retryMessages = [...messages, { role: 'user', content: contractError
      ? 'Correct the frozen apiContract and return the complete spec JSON. Validation diagnostics: ' + error.message
      : 'Your previous response was truncated or invalid JSON. Return ONLY one concise, complete, valid JSON object matching the schema.' }];
    const retry = await request(retryMessages, true);
    recordSpecPrompt(tracer, retryMessages, retry);
    const parsed = extractJsonObject(retry.content);
    if (contractError && !Object.hasOwn(parsed, 'apiContract')) {
      throw new ApiContractValidationError(['apiContract is missing after contract validation retry']);
    }
    return { ...normalize(parsed, required), receipt: retry.receipt };
  }
}

export async function runSharedSpecStage({
  llm, requirements, meeting = null, tracer = null, signal, incremental = false,
  requireApiContract = llm.specApiContractVersion === 1, onReceipt = null,
}) {
  const messages = buildSpecMessages({ requirements, meeting });
  const { spec, specHash, receipt } = await specWithRetry({
    llm, messages, requirements, required: requireApiContract, signal, tracer, incremental, onReceipt,
  });
  const specMarkdown = renderSpecMarkdown(spec, requirements);
  registerStageArtifacts(tracer, 'spec', [
    ['spec.md', incremental ? '增量设计规格' : '设计规格说明书', 'spec', specMarkdown],
    ...(!incremental ? [['spec.json', '结构化设计规格（JSON）', 'spec', jsonPretty(spec), 'json']] : []),
  ]);
  return { spec, specHash, specMarkdown, receipt };
}

export function registerPlanningTaskArtifacts(tracer, taskPlan, tasksMarkdown, incremental = false) {
  registerStageArtifacts(tracer, 'planning', [
    [incremental ? 'tasks.md' : 'task.md', incremental ? '增量任务拆解' : 'PM 开发任务拆解与编排', 'tasks', tasksMarkdown],
    ...(!incremental ? [['tasks.json', '任务 DAG 结构数据', 'tasks', jsonPretty(taskPlan.tasks), 'json']] : []),
  ]);
}

export async function runSharedPlanningStage(options, { generatePlan = generatePmTaskPlan, incremental = false, artifactSpec = options.spec } = {}) {
  const { tracer } = options;
  const taskPlan = await generatePlan(options);
  const schedule = taskPlan.schedule ?? computeCpmSchedule(taskPlan.tasks);
  const architectureMarkdown = renderArchitectureMarkdown(taskPlan.architecture, artifactSpec);
  const tasksMarkdown = renderTasksMarkdown(taskPlan.tasks, artifactSpec, taskPlan);
  const scheduleMarkdown = renderSchedulePlanMarkdown(schedule, incremental ? undefined : artifactSpec);
  registerStageArtifacts(tracer, 'planning', [
    ['architecture.md', incremental ? '增量架构设计' : '系统架构设计', 'architecture', architectureMarkdown],
  ]);
  registerPlanningTaskArtifacts(tracer, taskPlan, tasksMarkdown, incremental);
  registerStageArtifacts(tracer, 'planning', [
    ['schedule-plan.md', incremental ? 'PERT/CPM 进度计划' : '项目估算（PERT）与关键路径计划（CPM）', 'tasks', scheduleMarkdown],
  ]);
  return { taskPlan, schedule, architectureMarkdown, tasksMarkdown, scheduleMarkdown };
}

export async function runSharedDesignReviewStage(options, { incremental = false } = {}) {
  const review = await runDesignReviewGate({ ...options, incremental });
  registerStageArtifacts(options.tracer, 'design_review', [
    ['design-review-report.md', incremental ? '前置设计评审报告' : '前置设计评审报告（Checklist）', 'review', review.designReviewMarkdown],
    ['test-plan.md', incremental ? '测试计划与矩阵' : '前置测试计划与测试矩阵（测试左移）', 'review', review.testPlanMarkdown],
    ...(!incremental ? [['test-cases.json', '前置测试用例清单', 'review', jsonPretty(review.testPlan.testCases), 'json']] : []),
    ['risk-register.md', incremental ? 'RMMM 风险登记册' : '主动风险登记册（RMMM）', 'review', review.riskRegisterMarkdown],
  ]);
  return review;
}
