import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { validateProjectFiles } from './project-files.mjs';
import { moduleIdentity, normalizeWorkflowModule } from './workflow-module.mjs';

export const ENGINEERING_LIMITS = Object.freeze({ contextBytes: 128 * 1024, proposalBytes: 256 * 1024,
  nodes: 20000, depth: 16, requirements: 80, roles: 50, entities: 40, fields: 64, routes: 100, views: 40, selectors: 80, tasks: 80, files: 60 });
export const ENGINEERING_PLATFORM = Object.freeze({ backend: 'Node.js >=22.21, built-in modules only', storage: 'SQLite',
  appModule: 'src/app.mjs', appExport: 'createApp', factoryInput: '{databasePath}', frontend: 'native HTML/CSS/JavaScript',
  publicRoot: 'public/', assets: 'same-origin external JS/CSS', stdout: 'platform protocol only', network: false, shell: false, installDependencies: false });
const forbidden = new Set(['__proto__', 'prototype', 'constructor']);
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u, fieldName = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const types = new Set(['string', 'integer', 'number', 'boolean', 'datetime']);
const ariaRoles = new Set(['button', 'textbox', 'combobox', 'list', 'listitem', 'table', 'row', 'cell', 'columnheader', 'rowheader', 'heading', 'form', 'navigation', 'link', 'dialog', 'status', 'alert', 'checkbox', 'radio', 'spinbutton', 'searchbox', 'tab', 'tablist', 'tabpanel', 'region', 'article', 'main', 'banner', 'contentinfo', 'group', 'progressbar', 'separator', 'img']);
const roleAliases = Object.freeze({ text: 'status', image: 'img', textarea: 'textbox', select: 'combobox', dropdown: 'combobox', anchor: 'link', listbox: 'list' });
const error = message => Object.assign(new Error(message), { code: 'invalid_engineering_plan' });
const need = (condition, message) => { if (!condition) throw error(message); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function ordered(value) { return Array.isArray(value) ? value.map(ordered) : plain(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value; }
const canonical = value => JSON.stringify(ordered(value));
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
function freeze(value) { if (value && typeof value === 'object') { for (const item of Object.values(value)) freeze(item); Object.freeze(value); } return value; }

function copyData(raw, maxBytes) {
  let nodes = 0; const ancestors = new Set();
  function walk(value, depth) {
    need(++nodes <= ENGINEERING_LIMITS.nodes && depth <= ENGINEERING_LIMITS.depth, '工程资料结构超限。');
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') { need(Number.isFinite(value), '工程资料数值必须有限。'); return value; }
    if (typeof value === 'string') { need(value.isWellFormed() && Buffer.byteLength(value) <= maxBytes, '工程资料文本无效或超限。'); return value; }
    need((Array.isArray(value) ? Object.getPrototypeOf(value) === Array.prototype : plain(value)) && !ancestors.has(value), '工程资料只允许无循环纯JSON。');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    need(Object.getOwnPropertySymbols(value).length === 0 && Object.values(descriptors).every(item => 'value' in item), '工程资料不能有访问器或符号。');
    ancestors.add(value); let result;
    if (Array.isArray(value)) {
      need(value.length <= 2000 && Object.keys(value).length === value.length && Object.keys(descriptors).every(key => key === 'length' || /^(?:0|[1-9][0-9]*)$/u.test(key) && Number(key) < value.length), '工程资料数组必须连续、有界且无附加属性。');
      result = Array.from({ length: value.length }, (_, index) => walk(descriptors[index].value, depth + 1));
    } else {
      need(Object.keys(descriptors).every(key => !forbidden.has(key) && key.isWellFormed() && key.length <= maxBytes && Buffer.byteLength(key) <= maxBytes && descriptors[key].enumerable), '工程资料字段无效。');
      result = Object.fromEntries(Object.keys(descriptors).map(key => [key, walk(descriptors[key].value, depth + 1)]));
    }
    ancestors.delete(value); return result;
  }
  const result = walk(raw, 0); need(Buffer.byteLength(JSON.stringify(result)) <= maxBytes, '工程资料总字节超限。'); return result;
}
function keys(value, allowed, required = allowed, location = '工程对象') {
  need(plain(value), `${location}必须为对象。`);
  const missing = required.filter(key => !Object.hasOwn(value, key));
  need(!missing.length, `${location}缺少必要字段：${missing.join('、')}。`);
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) {
    // Include short schema-like names only. Never echo arbitrary key text or values.
    const names = unknown.filter(key => /^[A-Za-z_][A-Za-z0-9_]{0,31}$/u.test(key)).sort().slice(0, 6);
    const visible = names.length ? `不支持的字段名：${names.join('、')}。` : '';
    throw error(`${location}包含${unknown.length}个未知字段；仅允许：${allowed.join('、')}。${visible}`);
  }
}
function text(value, label, max = 2000) { need(typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value), `${label}必须是有界非空文本。`); return value; }
function id(value) { need(typeof value === 'string' && identifier.test(value) && !forbidden.has(value), '工程编号无效。'); return value; }
function field(value) { need(typeof value === 'string' && fieldName.test(value) && !forbidden.has(value), '实体字段名无效。'); return value; }
function array(value, max, label, nonempty = true) {
  need(Array.isArray(value) && value.length <= max && (!nonempty || value.length > 0),
    `${label}数量无效（当前 ${Array.isArray(value) ? value.length : '非数组'}，允许 ${nonempty ? 1 : 0}..${max}）。`);
  return value;
}
function strings(value, max, label, nonempty = true) { array(value, max, label, nonempty).forEach(item => text(item, label)); need(new Set(value).size === value.length, `${label}不能重复。`); return value; }
function uniqueIds(items, label) { const result = new Map(); for (const item of items) { need(plain(item), `${label}项无效。`); id(item.id); need(!result.has(item.id), `${label}编号重复。`); result.set(item.id, item); } return result; }
function relativePath(value, label = '工程HTTP路径') {
  // Models commonly emit OpenAPI-style `{id}` parameters. They mean the same
  // route parameter as the platform's `:id` form, so normalize before checking.
  const normalized = typeof value === 'string' ? value.replace(/\{([A-Za-z][A-Za-z0-9_]{0,31})\}/gu, ':$1') : value;
  need(typeof normalized === 'string' && normalized.length <= 1024 && normalized.startsWith('/') && !normalized.startsWith('//'), `${label}必须为应用内相对路径。`);
  if (normalized === '/') return normalized;
  const segments = normalized.slice(1).split('/'), parameters = new Set();
  for (const segment of segments) {
    need(/^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*|:[A-Za-z][A-Za-z0-9_]{0,31})$/u.test(segment), `${label}包含空段、点段、编码或不安全字符。`);
    if (segment.startsWith(':')) { need(!parameters.has(segment), `${label}参数重复。`); parameters.add(segment); }
  }
  return normalized.replace(/:[A-Za-z][A-Za-z0-9_]*/gu, ':parameter');
}
function knownRequirements(ids, requirements) { strings(ids, ENGINEERING_LIMITS.requirements, '需求映射'); ids.forEach(value => need(requirements.has(value), '工程草案引用了未知需求。')); }
// Consume only bounded positive qualifiers. Unknown/conflicting prose cannot
// become supported merely because it contains HTML, Node or SQLite keywords.
function stackQualifiers(value, rule, maximum) {
  const remaining = value.trim(); if (!remaining) return true;
  const clauses = remaining.replace(/^[,，;；]\s*/u, '').split(/[,，;；]/u);
  return clauses.length <= maximum && clauses.every(clause => rule.test(clause.trim()));
}
function supportedStack(stack) {
  need(plain(stack), '规格缺少技术栈。');
  for (const value of [stack.frontend, stack.backend, stack.storage]) text(value, '规格技术栈', 200);
  const frontendText = stack.frontend.trim(), backendText = stack.backend.trim();
  const frontend = frontendText.match(/^(?:原生\s*|native\s*)?HTML(?:\s*[/+]\s*CSS)?(?:\s*[/+]\s*(?:JavaScript|JS))?/iu);
  const frontendQualifier = /^(?:同源\s*外置|same-origin\s+external)\s*(?:(?:JavaScript|JS)\s*[/+]\s*CSS|CSS\s*[/+]\s*(?:JavaScript|JS))$/iu;
  const backend = backendText.match(/^Node(?:\.js)?(?:(?:\s*(?:>=|≥)\s*|\s+v?)(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\s*(?:及以上|以上))?)?/iu);
  const backendQualifier = /^(?:原生\s*HTTP(?:服务(?:器)?)?|native\s+HTTP(?:\s+server)?|ES\s*Modules|ESM|(?:仅(?:使用)?\s*)?内置模块|built(?:-|\s+)in\s+modules\s+only)$/iu;
  const versionNumbers = match => match && match.slice(1).filter(value => value !== undefined).every(value => Number.isSafeInteger(Number(value)));
  const supportedNode = versionNumbers(backend) && (backend[1] === undefined || Number(backend[1]) > 22 || Number(backend[1]) === 22 && (backend[2] === undefined || Number(backend[2]) >= 21));
  const storage = stack.storage.trim().match(/^(?:(?:Node(?:\.js)?\s*)?(?:内置|built-in)\s*)?SQLite(?:\s+(\d+)(?:\.(\d+))?(?:\.(\d+))?)?$/iu);
  need(frontend && stackQualifiers(frontendText.slice(frontend[0].length), frontendQualifier, 1)
    && supportedNode && stackQualifiers(backendText.slice(backend[0].length), backendQualifier, 3)
    && versionNumbers(storage) && (storage[1] === undefined || Number(storage[1]) === 3), '本工程草案版本只支持原生HTML/CSS/JS、Node.js和SQLite，不能改写不兼容规格。');
}

export const engineeringPlanPolicy = Object.freeze({ version: 'engineering-plan-v1',
  hash: createHash('sha256').update(readFileSync(new URL(import.meta.url)))
    .update(readFileSync(new URL('./project-files.mjs', import.meta.url)))
    .update(readFileSync(new URL('./workflow-module.mjs', import.meta.url))).digest('hex') });
// Known policy fingerprints at f4a1e92 for the two checked-in source files,
// across line-ending layouts. Backward comparison still revalidates the draft.
const priorEngineeringPolicies = new Set([
  'e38f9c414db5e6f74f0789549f68aa4f3ee253a6b2ed70b92945b87ae315e597',
  'fc0b9a42052fb9a50d4b9523337f3527fb53687c600efb44b9328f3c5bf2f3c9',
  '9348718ea9aaeea95bd7c26d7c25e19fc66710ca5f559989627cc50f9b301340',
  '6617de6f64147c0eaf22a17cd194c5dfbd7eec572571cdb5f83660f2bd5ef2ca',
]);
// These exact deployed revisions already supported workflow modules. The
// intervening policy change only refined the diagnostic for unknown keys.
const priorModuleEngineeringPolicies = new Set([
  'd0bb8702f951811d46011422a12c8c57466c3a90cfacfc718d95636a9ca865ac',
  'c06326fb9e25f468f42ed9c88f61e591b77b6814c20a611d1e340345c62e973b',
]);
const draftWithHash = result => freeze({ ...result, hash: hash(result) });

function dependencyAncestors(nodes, label) {
  const visiting = new Set(), ancestors = new Map();
  function visit(id) {
    if (ancestors.has(id)) return ancestors.get(id);
    need(!visiting.has(id), `${label}依赖存在循环。`);
    need(nodes.has(id), `${label}引用未知依赖。`);
    visiting.add(id);
    const result = new Set();
    for (const dependency of nodes.get(id).dependsOn) {
      result.add(dependency);
      for (const ancestor of visit(dependency)) result.add(ancestor);
    }
    visiting.delete(id); ancestors.set(id, result);
    return result;
  }
  for (const id of nodes.keys()) visit(id);
  return ancestors;
}

export function reproduceEngineeringDraftPolicy(validated, savedPolicyHash) {
  if (validated.policyHash === savedPolicyHash) return validated;
  need(priorModuleEngineeringPolicies.has(savedPolicyHash)
    || priorEngineeringPolicies.has(savedPolicyHash) && validated.proposal.tasks.every(task => !task.workflowModule), '工程草案政策版本不受支持。');
  const { hash: validatedHash, ...result } = validated;
  return draftWithHash({ ...result, policyHash: savedPolicyHash });
}

/** Copies content and checks its revision, without asserting any approval. */
export function inspectEngineeringContext(input) {
  const data = copyData(input, ENGINEERING_LIMITS.contextBytes); keys(data, ['spec', 'binding']);
  const { spec, binding } = data; keys(binding, ['projectId', 'runId', 'specRevision']);
  for (const key of ['projectId', 'runId']) need(typeof binding[key] === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(binding[key]), '工程项目/运行编号无效。');
  need(typeof binding.specRevision === 'string' && /^[a-f0-9]{64}$/u.test(binding.specRevision), '工程规格版本必须为SHA256。');
  need(plain(spec), '工程输入必须为已确认规格资料。'); text(spec.title, '规格标题', 200);
  array(spec.requirements, ENGINEERING_LIMITS.requirements, '规格需求'); const reqIds = new Set();
  for (const requirement of spec.requirements) {
    need(plain(requirement), '规格需求无效。'); id(requirement.id); need(!reqIds.has(requirement.id), '规格需求编号重复。'); reqIds.add(requirement.id);
    text(requirement.title, '需求标题', 200); text(requirement.description, '需求说明', 12000); strings(requirement.acceptance, 30, '需求验收');
  }
  if (spec.requirements.some(requirement => Object.hasOwn(requirement, 'dependsOn'))) {
    const links = new Map(spec.requirements.map(requirement => [requirement.id, {
      dependsOn: Object.hasOwn(requirement, 'dependsOn')
        ? strings(requirement.dependsOn, ENGINEERING_LIMITS.requirements, '规格需求依赖', false).map(id) : [],
    }]));
    dependencyAncestors(links, '规格需求');
  }
  const roles = spec.roles ?? []; array(roles, ENGINEERING_LIMITS.roles, '规格角色', false); roles.forEach(value => text(value, '规格角色', 1000));
  if (spec.constraints !== undefined) strings(spec.constraints, 100, '规格约束', false);
  supportedStack(spec.stack);
  const specHash = hash(spec); need(binding.specRevision === specHash, '规格内容与固定specRevision不一致。');
  return freeze({ spec, binding, specHash, roleDefinitions: roles.map((value, index) => ({ id: `ROLE-${String(index + 1).padStart(3, '0')}`, text: value })), platform: { ...ENGINEERING_PLATFORM } });
}

/** Engineering data only. It neither approves nor runs tasks or commands. */
export function validateEngineeringPlan(input) {
  // Inspect the outer descriptors before reading even spec/binding/proposal.
  need(plain(input) && Object.getOwnPropertySymbols(input).length === 0, '工程校验输入无效。');
  const descriptors = Object.getOwnPropertyDescriptors(input);
  need(Object.keys(descriptors).length === 3 && ['proposal', 'spec', 'binding'].every(key => descriptors[key]?.enumerable && 'value' in descriptors[key]), '工程校验输入字段无效或包含访问器。');
  const context = inspectEngineeringContext({ spec: descriptors.spec.value, binding: descriptors.binding.value });
  const proposal = copyData(descriptors.proposal.value, ENGINEERING_LIMITS.proposalBytes);
  keys(proposal, ['version', 'title', 'summary', 'entities', 'routes', 'views', 'tasks'], undefined, '工程草案'); need(proposal.version === 1, '工程草案版本不支持。');
  text(proposal.title, '工程标题', 200); text(proposal.summary, '工程摘要', 5000);
  const entities = uniqueIds(array(proposal.entities, ENGINEERING_LIMITS.entities, '实体', false), '实体');
  const fields = new Map();
  for (const entity of entities.values()) {
    keys(entity, ['id', 'name', 'fields', 'constraints'], undefined, `实体 ${entity.id}`); text(entity.name, '实体名称', 200); strings(entity.constraints, 30, '实体约束', false);
    const names = new Map(); array(entity.fields, ENGINEERING_LIMITS.fields, '实体字段').forEach(item => {
      keys(item, ['name', 'type', 'required', 'unique', 'references'], ['name', 'type', 'required'], `实体 ${entity.id} 的第${names.size + 1}个字段`); field(item.name); need(!names.has(item.name), '实体字段名重复。'); names.set(item.name, item);
      need(types.has(item.type) && typeof item.required === 'boolean' && (item.unique === undefined || typeof item.unique === 'boolean'), '实体字段类型或约束无效。');
      if (item.references !== undefined) { keys(item.references, ['entityId', 'field'], undefined, `实体 ${entity.id} 字段 ${item.name} 的引用`); id(item.references.entityId); field(item.references.field); }
    }); fields.set(entity.id, names);
  }
  for (const names of fields.values()) for (const item of names.values()) if (item.references) {
    const target = fields.get(item.references.entityId)?.get(item.references.field);
    need(target && target.type === item.type && target.unique === true, '字段引用必须指向存在、同类型且unique的字段。');
  }
  const requirements = new Set(context.spec.requirements.map(item => item.id)), roles = new Set(context.roleDefinitions.map(item => item.id));
  const routePaths = new Set();
  for (const route of uniqueIds(array(proposal.routes, ENGINEERING_LIMITS.routes, '接口', false), '接口').values()) {
    keys(route, ['id', 'method', 'path', 'roles', 'request', 'response', 'errors', 'requirementIds'], undefined, `接口 ${route.id}`);
    need(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(route.method), '工程HTTP方法无效。');
    route.path = relativePath(route.path, `接口 ${route.id} 的路径`);
    const signature = `${route.method} ${route.path}`; need(!routePaths.has(signature), '工程接口路径重复。'); routePaths.add(signature);
    strings(route.roles, ENGINEERING_LIMITS.roles, '接口角色', false).forEach(role => need(roles.has(role), '接口角色必须引用原规格的ROLE编号。'));
    text(route.request, '接口请求'); text(route.response, '接口响应'); knownRequirements(route.requirementIds, requirements);
    const statuses = new Set(); array(route.errors, 20, '接口错误', false).forEach((item, index) => { keys(item, ['status', 'reason'], undefined, `接口 ${route.id} 的第${index + 1}个错误`); need(Number.isInteger(item.status) && item.status >= 400 && item.status <= 599 && !statuses.has(item.status), '接口错误状态必须为唯一400至599状态。'); statuses.add(item.status); text(item.reason, '接口错误原因'); });
  }
  const viewPaths = new Set(), testIds = new Set();
  for (const view of uniqueIds(array(proposal.views, ENGINEERING_LIMITS.views, '页面'), '页面').values()) {
    keys(view, ['id', 'path', 'title', 'requirementIds', 'selectors'], undefined, `页面 ${view.id}`); const signature = relativePath(view.path, `页面 ${view.id} 的路径`); need(!viewPaths.has(signature), '页面路径重复。'); viewPaths.add(signature);
    text(view.title, '页面标题', 200); knownRequirements(view.requirementIds, requirements);
    array(view.selectors, ENGINEERING_LIMITS.selectors, '页面选择器').forEach((selector, index) => {
      const location = `页面 ${view.id} 的第${index + 1}个选择器`;
      keys(selector, ['testId', 'role'], undefined, location); need(typeof selector.testId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(selector.testId) && !forbidden.has(selector.testId), `${location}的testId无效。`);
      need(!testIds.has(selector.testId), `${location}的testId ${selector.testId} 重复；跨页面复用的观察控件只需登记一次。`); testIds.add(selector.testId);
      selector.role = roleAliases[selector.role] ?? selector.role;
      need(ariaRoles.has(selector.role), `页面 ${view.id} 的选择器 ${selector.testId} 的可访问性角色无效。`);
    });
  }
  const tasks = uniqueIds(array(proposal.tasks, ENGINEERING_LIMITS.tasks, '开发任务'), '开发任务'), covered = new Set(), filesByFold = new Map(), writers = new Map(), modules = new Set();
  const requiredTaskFields = ['id', 'title', 'description', 'requirementIds', 'dependsOn', 'writePaths', 'inputs', 'outputs', 'acceptance'];
  for (const task of tasks.values()) {
    keys(task, [...requiredTaskFields, 'workflowModule'], requiredTaskFields, `任务 ${task.id}`);
    text(task.title, '任务标题', 200); text(task.description, '任务说明', 5000); knownRequirements(task.requirementIds, requirements); task.requirementIds.forEach(value => covered.add(value));
    strings(task.dependsOn, ENGINEERING_LIMITS.tasks, '任务依赖', false).forEach(id); strings(task.inputs, 30, '任务输入'); strings(task.outputs, 30, '任务输出'); strings(task.acceptance, 30, '任务验收');
    if (Object.hasOwn(task, 'workflowModule')) {
      try { task.workflowModule = normalizeWorkflowModule(task.workflowModule); }
      catch (cause) { throw error(`任务 ${task.id}：${cause.message}`); }
      const identity = moduleIdentity(task.workflowModule);
      need(!modules.has(identity), `任务 ${task.id} 的板块与功能模块名称重复。`);
      modules.add(identity);
    }
    array(task.writePaths, ENGINEERING_LIMITS.files, '任务可写文件', false);
    let normalized;
    try { normalized = validateProjectFiles(task.writePaths.map(path => ({ path, content: '' }))); } catch { throw error('任务可写文件必须是允许的精确相对文件，不能越界、重复或使用保留路径。'); }
    task.writePaths = normalized.map(item => item.path);
    for (const file of task.writePaths) {
      const folded = file.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
      need(!filesByFold.has(folded) || filesByFold.get(folded) === file, '全图可写文件不能大小写混淆。'); filesByFold.set(folded, file);
      if (!writers.has(file)) writers.set(file, []); writers.get(file).push(task.id);
    }
  }
  const missingRequirements = [...requirements].filter(id => !covered.has(id));
  need(!missingRequirements.length, `开发任务没有覆盖需求 ${missingRequirements.join('、')}。`);
  try { validateProjectFiles([...filesByFold.values()].map(path => ({ path, content: '' }))); } catch { throw error('全图可写文件超过上限或存在文件/父目录冲突。'); }
  const ancestors = dependencyAncestors(tasks, '开发任务');
  for (const [file, ids] of writers) for (let first = 0; first < ids.length; first++) for (let second = first + 1; second < ids.length; second++) need(ancestors.get(ids[first]).has(ids[second]) || ancestors.get(ids[second]).has(ids[first]), `共享文件 ${file} 的任务 ${ids[first]} 与 ${ids[second]} 必须处于同一串行依赖链，不能并行多写。`);
  const declared = new Map(context.spec.requirements.filter(requirement => requirement.dependsOn?.length)
    .map(requirement => [requirement.id, requirement.dependsOn]));
  if (declared.size) for (const task of tasks.values()) {
    const provided = new Set(task.requirementIds);
    for (const ancestor of ancestors.get(task.id)) {
      for (const requirement of tasks.get(ancestor).requirementIds) provided.add(requirement);
    }
    for (const requirement of task.requirementIds) for (const predecessor of declared.get(requirement) ?? []) {
      need(provided.has(predecessor), `任务 ${task.id} 的需求 ${requirement} 需要前置 ${predecessor}，请让同一模块或其前置模块提供该结果。`);
    }
  }
  const result = { version: 1, binding: context.binding, specHash: context.specHash, requirements: context.spec.requirements,
    roleDefinitions: context.roleDefinitions, platform: context.platform, proposal, policyHash: engineeringPlanPolicy.hash, coverage: 'structural_only' };
  return draftWithHash(result);
}
