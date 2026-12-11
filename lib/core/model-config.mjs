import { createHash } from 'node:crypto';

const currencies = new Set(Intl.supportedValuesOf('currency'));
const validRate = value => typeof value === 'number' && value >= 0 && value <= 1_000_000;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

export function contentRevision(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function getModelConfig() {
  const baseUrl = (process.env.LLM_BASE_URL || '').trim().replace(/\/+$/u, '');
  const model = (process.env.LLM_MODEL || '').trim();
  const hasKey = Boolean(process.env.LLM_API_KEY?.trim());
  let local = false;
  try { local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname); } catch { /* not configured */ }
  return { configured: Boolean(baseUrl && model && (hasKey || local)), model, baseUrl };
}

function readControlField(fields, environment, name, variable) {
  const field = fields[name];
  if (field && !Object.hasOwn(field, 'value')) throw new Error(`模型控制配置无效：${variable}。`);
  const explicit = Boolean(field);
  let value = explicit ? field.value : environment[variable];
  if (!explicit && typeof value === 'string') value = value.trim() || undefined;
  return { explicit, value };
}

function parseEnumControl(entry, allowed, message) {
  if (entry.value === undefined) return undefined;
  if (!allowed.includes(entry.value)) throw new Error(message);
  return entry.value;
}

function parseJsonModeControl({ explicit, value }) {
  if (value === undefined) return undefined;
  if (value === false || value === 0 || (!explicit && value === '0')) return false;
  if (value === true || value === 1 || (!explicit && value === '1')) return true;
  throw new Error('LLM_JSON_MODE只能设置为0、1或留空；jsonMode须为布尔值或0/1。');
}

/** Snapshot only trusted request controls; never copy an environment. */
export function snapshotModelControls(config = {}, environment = process.env) {
  const fields = Object.getOwnPropertyDescriptors(config);
  const controls = {};
  const thinking = parseEnumControl(
    readControlField(fields, environment, 'thinking', 'LLM_THINKING'),
    ['enabled', 'disabled'],
    'LLM_THINKING只能设置为enabled、disabled或留空。',
  );
  if (thinking !== undefined) controls.thinking = thinking;
  const jsonMode = parseJsonModeControl(readControlField(fields, environment, 'jsonMode', 'LLM_JSON_MODE'));
  if (jsonMode !== undefined) controls.jsonMode = jsonMode;
  const reasoningEffort = parseEnumControl(
    readControlField(fields, environment, 'reasoningEffort', 'LLM_REASONING_EFFORT'),
    ['none', 'minimal', 'low', 'medium', 'high'],
    'LLM_REASONING_EFFORT只能设置为none、minimal、low、medium、high或留空。',
  );
  if (reasoningEffort !== undefined) controls.reasoningEffort = reasoningEffort;
  return Object.freeze(controls);
}

export function normalizeModelPricing(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))
    || Object.getOwnPropertySymbols(raw).length) throw new TypeError('模型单价格式无效。');
  const fields = Object.getOwnPropertyDescriptors(raw);
  if (Object.keys(fields).length !== 3 || !['currency', 'inputPerMillion', 'outputPerMillion'].every(key => fields[key]?.enumerable && Object.hasOwn(fields[key], 'value'))) {
    throw new TypeError('模型单价需要货币代码、每百万输入及输出 token 的价格。');
  }
  const { currency, inputPerMillion, outputPerMillion } = raw;
  if (!currencies.has(currency) || !validRate(inputPerMillion) || !validRate(outputPerMillion)) {
    throw new TypeError('请使用有效的三位货币代码，输入和输出单价均须为 0 至 1000000。');
  }
  return Object.freeze({ currency, inputPerMillion, outputPerMillion });
}

function indexTaskNodes(tasks) {
  if (!Array.isArray(tasks) || !tasks.length) throw new Error('任务图不能为空。');
  const byId = new Map();
  for (const task of tasks) {
    if (!task || typeof task.id !== 'string' || !task.id.trim()) throw new Error('任务缺少有效 ID。');
    if (byId.has(task.id)) throw new Error(`任务 ID 重复：${task.id}`);
    if (!Array.isArray(task.dependsOn)) throw new Error(`任务 ${task.id} 的依赖必须是数组。`);
    byId.set(task.id, task);
  }
  return byId;
}

function buildTaskEdges(tasks, byId) {
  const degrees = new Map();
  const children = new Map(tasks.map(task => [task.id, []]));
  for (const task of tasks) {
    const dependencies = [...new Set(task.dependsOn.filter(Boolean))];
    degrees.set(task.id, dependencies.length);
    for (const dependency of dependencies) {
      if (!byId.has(dependency)) throw new Error(`任务 ${task.id} 引用了未知依赖 ${dependency}`);
      if (dependency === task.id) throw new Error(`任务 ${task.id} 存在自环依赖。`);
      children.get(dependency).push(task.id);
    }
  }
  return { degrees, children };
}

export function validateTaskGraph(tasks) {
  const byId = indexTaskNodes(tasks);
  const { degrees, children } = buildTaskEdges(tasks, byId);
  const queue = tasks.filter(task => degrees.get(task.id) === 0).map(task => task.id);
  let visited = 0;
  for (let index = 0; index < queue.length; index += 1) {
    const id = queue[index];
    visited += 1;
    for (const child of children.get(id)) {
      degrees.set(child, degrees.get(child) - 1);
      if (degrees.get(child) === 0) queue.push(child);
    }
  }
  if (visited !== tasks.length) throw new Error('任务图存在循环依赖，无法编排执行。');
}
