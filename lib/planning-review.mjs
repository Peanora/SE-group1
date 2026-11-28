import { createHash } from 'node:crypto';
import { assertSpecificationMeeting, currentMeeting } from './specification-meeting.mjs';
import { latestClarificationSources } from './clarification-sources.mjs';
import { HttpError } from './documents.mjs';
import { validateTaskGraph, normalizeSourceQuote } from './planner.mjs';
import { moduleIdentity, normalizeWorkflowModule } from './workflow-module.mjs';

export const MAX_PLANNING_VERSIONS = 20;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

export function contentRevision(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

const invalid = message => { throw new HttpError(400, message); };
export const invalidSpecification = (message, reason = 'malformed_spec_fields', extra = {}) => {
  throw Object.assign(new HttpError(400, message), { isSpecValidation: true, reason, publicDetail: message, ...extra });
};
const text = (value, label, allowEmpty = false) => {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) invalid(`${label}必须是${allowEmpty ? '' : '非空'}文本。`);
  return value.trim();
};
const strings = (value, label, nonempty = false) => {
  if (!Array.isArray(value) || (nonempty && !value.length)) invalid(`${label}必须是${nonempty ? '非空' : ''}文本数组。`);
  return value.map(item => text(item, label));
};

// Supplementary answers are data; the original source snapshot stays immutable.
export function planningSourceText(run, fallback) {
  const original = (run.sourceSnapshot ?? fallback).content;
  return (run.clarificationHistory ?? []).length ? `${original}\n\n【用户补充答复（需求数据）】\n${run.clarificationHistory.map(item => item.answers.map(q => `${q.id} ${q.question}\n答复：${q.answer}`).join('\n\n')).join('\n\n')}` : original;
}

export function planningQuoteSources(run, fallback) {
  return [(run.sourceSnapshot ?? fallback).content, ...(run.clarificationHistory ?? []).flatMap(round => round.answers.map(q => q.answer)), ...latestClarificationSources(run).filter(record => record.decision === 'confirmed').flatMap(record => record.quotes)];
}

export function validatePlanningSpec(raw, sourceText, quoteSources = [sourceText]) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalidSpecification('设计规格必须是对象。');
  const spec = structuredClone(raw);
  spec.title = text(spec.title, '规格标题');
  spec.summary = text(spec.summary, '规格摘要', true);
  for (const key of ['goals', 'roles', 'acceptanceScenarios', 'constraints', 'assumptions', 'questions']) spec[key] = strings(spec[key], `规格 ${key}`);
  if (!Array.isArray(spec.requirements)) invalidSpecification('规格缺少需求列表。', 'missing_requirements');
  if (!spec.requirements.length && !(spec.clarificationRequired === true && spec.questions.length)) invalidSpecification('规格必须包含 1 至 80 条需求。', 'missing_requirements');
  if (spec.requirements.length > 80) invalidSpecification('规格必须包含 1 至 80 条需求。', 'too_many_requirements');
  if (spec.requirements.length) delete spec.clarificationRequired;
  const ids = new Set();
  spec.requirements = spec.requirements.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) invalidSpecification(`第 ${index + 1} 条需求格式不正确。`, 'malformed_requirement', { requirementIndex: index + 1 });
    const requirement = { ...item };
    for (const key of ['id', 'title', 'description']) requirement[key] = text(requirement[key], `需求 ${key}`);
    if (ids.has(requirement.id)) invalidSpecification(`需求 ID 重复：${requirement.id}`, 'duplicate_requirement_id', { requirementIndex: index + 1 });
    ids.add(requirement.id);
    requirement.acceptance = strings(requirement.acceptance, `需求 ${requirement.id} 验收条件`, true);
    if (Object.hasOwn(requirement, 'formatAcceptance')) {
      requirement.formatAcceptance = strings(requirement.formatAcceptance, `需求 ${requirement.id} 格式验收`, true);
      if (requirement.formatAcceptance.length > 20 || requirement.formatAcceptance.some(value => !value.isWellFormed() || value.length > 1200)) {
        invalidSpecification(`需求 ${requirement.id} 的格式验收最多 20 条，每条不超过 1200 字。`, 'malformed_requirement');
      }
    }
    const quote = normalizeSourceQuote(requirement.sourceQuote, sourceText, quoteSources);
    if (!quote) invalidSpecification(`需求 ${requirement.id} 的原文引用必须逐字存在于原文或已保存的回答中。`, 'requirement_quote_not_found', { requirementIndex: index + 1, requirementTitle: requirement.title });
    requirement.sourceQuote = quote;
    return requirement;
  });
  if (spec.requirements.some(item => Object.hasOwn(item, 'dependsOn'))) {
    const graph = spec.requirements.map(item => {
      if (!Object.hasOwn(item, 'dependsOn')) return { id: item.id, dependsOn: [] };
      const { dependsOn } = item;
      if (!Array.isArray(dependsOn) || new Set(dependsOn).size !== dependsOn.length || dependsOn.some(id => typeof id !== 'string' || !ids.has(id))) {
        invalidSpecification(`需求 ${item.id} 的直接依赖须为不同且已确认的需求编号。`, 'malformed_requirement');
      }
      return { id: item.id, dependsOn };
    });
    try { validateTaskGraph(graph); } catch (error) { invalidSpecification(error.message, 'malformed_requirement'); }
  }
  if (!spec.stack || typeof spec.stack !== 'object' || Array.isArray(spec.stack)) invalidSpecification('规格缺少完整技术边界。', 'missing_platform_stack');
  for (const key of ['frontend', 'backend', 'storage']) spec.stack[key] = text(spec.stack[key], `技术边界 ${key}`);
  return spec;
}

export function preparePlanningSpec(raw, sourceText, previousQuestions = [], answers = {}, quoteSources = [sourceText]) {
  const spec = validatePlanningSpec(raw, sourceText, quoteSources);
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) invalid('问题答复必须是问题编号到文本的对象。');
  if (new Set(spec.questions).size !== spec.questions.length) invalid('待确认问题不能重复。');
  for (const previous of previousQuestions) {
    if (previous.blocking && !String(previous.answer || '').trim() && !spec.questions.includes(previous.question)) {
      invalid('不能删除或替换尚未答复的阻塞问题，请先答复并保存处理依据。');
    }
  }
  let nextId = Math.max(0, ...previousQuestions.map(item => Number(item.id.replace(/^Q-/, '')) || 0));
  const questions = spec.questions.map(question => {
    const previous = previousQuestions.find(item => item.question === question);
    return { id: previous?.id ?? `Q-${String(++nextId).padStart(3, '0')}`, question, answer: previous?.answer ?? '', blocking: true };
  });
  for (const [id, answer] of Object.entries(answers)) {
    const question = questions.find(item => item.id === id);
    if (!question) invalid(`未知问题编号：${id}`);
    question.answer = text(answer, `问题 ${id} 答复`, true);
    if (question.answer.length > 5000) invalid('每条问题答复不能超过 5000 字符。');
  }
  // Client-supplied clarifications never grant approval or override persisted answers.
  spec.clarifications = structuredClone(questions);
  return { spec, specQuestions: questions, specRevision: contentRevision(spec) };
}

export function validatePlanningTasks(spec, raw, { previous = [] } = {}) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 1000) invalid('计划必须包含 1 至 1000 项任务。');
  const tasks = structuredClone(raw);
  const known = new Set(spec.requirements.map(item => item.id));
  const covered = new Set(), modules = new Set();
  const existingModules = new Map(previous.filter(task => task.workflowModule).map(task => [task.id, task.workflowModule]));
  for (const task of tasks) {
    if (!task || typeof task !== 'object' || Array.isArray(task)) invalid('任务格式不正确。');
    for (const key of ['id', 'title', 'description']) task[key] = text(task[key], `任务 ${key}`);
    task.dependsOn = strings(task.dependsOn, `任务 ${task.id} 依赖`);
    task.requirementIds = strings(task.requirementIds, `任务 ${task.id} 需求映射`);
    task.acceptance = strings(task.acceptance, `任务 ${task.id} 验收条件`, true);
    task.suggestedFiles = strings(task.suggestedFiles, `任务 ${task.id} 建议文件`);
    if (!Object.hasOwn(task, 'workflowModule') && existingModules.has(task.id)) task.workflowModule = existingModules.get(task.id);
    if (Object.hasOwn(task, 'workflowModule')) {
      try { task.workflowModule = normalizeWorkflowModule(task.workflowModule); }
      catch (error) { invalid(`任务 ${task.id}：${error.message}`); }
      const identity = moduleIdentity(task.workflowModule);
      if (modules.has(identity)) invalid(`任务 ${task.id} 的板块与功能模块名称重复。`);
      modules.add(identity);
    }
    for (const id of task.requirementIds) {
      if (!known.has(id)) invalid(`任务 ${task.id} 引用了未知需求 ${id}。`);
      covered.add(id);
    }
  }
  try { validateTaskGraph(tasks); } catch (error) { invalid(error.message); }
  for (const id of known) if (!covered.has(id)) invalid(`需求 ${id} 未关联开发任务。`);
  return tasks;
}

export function planningRevision(run, tasks = run.tasks, engineeringPlan = run.engineeringPlan) {
  const architecture = run.artifacts.find(item => item.name === 'architecture.md')?.content;
  if (typeof architecture !== 'string' || !architecture.trim()) throw new HttpError(409, '架构产物尚未就绪。');
  return contentRevision({
    specRevision: run.specRevision, architecture, tasks,
    ...(engineeringPlan ? { engineeringPlan } : {}),
    ...(run.dependencyExecution === true ? { dependencyExecution: true } : {}),
    ...(run.executionPreference ? { executionPreference: run.executionPreference } : {}),
  });
}

export function planningFeedback(value, required = false) {
  if (value === undefined && !required) return '';
  const result = text(value, '审阅意见', !required);
  if (result.length > 5000) invalid('审阅意见不能超过 5000 字符。');
  return result;
}

export function assertCurrentRevision(actual, expected) {
  if (typeof expected !== 'string' || !actual || expected !== actual) throw new HttpError(409, '版本已变化，请刷新并核对当前版本后重新操作。');
}

export function assertSpecApproval(run) {
  if (run.specReview?.required) {
    assertSpecificationMeeting(run);
    const round = currentMeeting(run);
    if (!round.confirmation || run.approvals?.spec?.meetingRevision !== round.bundleRevision
      || round.confirmation.bundleRevision !== round.bundleRevision || round.confirmation.specRevision !== run.specRevision) throw new HttpError(409, '当前规格与阶段清单尚未联合确认。');
  }
  if (run.spec?.clarificationRequired) throw new HttpError(409, '需求仍待澄清，请回答问题并重新整理规格后再确认。');
  assertCurrentRevision(contentRevision(run.spec), run.specRevision);
  if (!run.approvals?.spec || run.approvals.spec.revision !== run.specRevision) throw new HttpError(409, '当前规格尚未确认，不能推进计划。');
  if ((run.specQuestions ?? []).some(item => item.blocking && !item.answer.trim())) throw new HttpError(409, '仍有阻塞问题未答复，请先修订规格。');
}
