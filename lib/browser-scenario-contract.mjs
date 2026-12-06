import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const fail = detail => {
  const suffix = typeof detail === 'string' && detail.trim() ? `：${detail.trim()}` : '。';
  throw Object.assign(new Error(`浏览器声明式清单结构、路径或预算无效${suffix}`), { code: 'invalid_browser_scenario' });
};
const need = (value, detail = '') => { if (!value) fail(detail); };
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const reserved = new Set(['__proto__', 'prototype', 'constructor']);
const identifier = (value, label = '标识') => {
  need(typeof value === 'string' && ID.test(value) && !reserved.has(value),
    `${label} "${String(value)}" 无效，必须匹配 ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ 且不能含点号、空格或保留字。`);
  return value;
};
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
export const BROWSER_SCENARIO_MAX_GROUPS = 4;
export const BROWSER_SCENARIO_MAX_STEPS = 60;

/** No accessors, inherited capabilities, toJSON, sparse arrays or mutable caller data. */
export function copyBrowserScenarioData(raw, maxBytes = 256 * 1024, limits = {}) {
  need(limits && Object.getPrototypeOf(limits) === Object.prototype && Reflect.ownKeys(limits).every(key => key === 'maxNodes'));
  const limit = Object.getOwnPropertyDescriptor(limits, 'maxNodes');
  need(!limit || limit.enumerable && Object.hasOwn(limit, 'value'));
  const maxNodes = limit ? limit.value : 25000;
  need(Number.isSafeInteger(maxNodes) && maxNodes >= 25000 && maxNodes <= 250000);
  let nodes = 0, bytes = 0; const ancestors = new Set();
  const walk = (value, depth) => {
    need(++nodes <= maxNodes && depth <= 24);
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') { bytes += Buffer.byteLength(value); need(value.isWellFormed() && bytes <= maxBytes); return value; }
    if (typeof value === 'number') { need(Number.isFinite(value)); return value; }
    const array = Array.isArray(value);
    need(value && typeof value === 'object' && Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype) && !ancestors.has(value));
    const descriptors = Object.getOwnPropertyDescriptors(value), keys = Reflect.ownKeys(value);
    need(keys.length <= 25000 && keys.every(key => typeof key === 'string' && (array && key === 'length' || !reserved.has(key) && descriptors[key].enumerable && Object.hasOwn(descriptors[key], 'value'))));
    if (array) need(value.length <= 2000 && keys.length === value.length + 1 && keys.every(key => key === 'length' || /^(?:0|[1-9][0-9]*)$/u.test(key) && +key < value.length));
    ancestors.add(value); const result = array ? [] : {};
    for (const key of keys) { if (array && key === 'length') continue; bytes += Buffer.byteLength(key); need(bytes <= maxBytes); result[key] = walk(descriptors[key].value, depth + 1); }
    ancestors.delete(value); return result;
  };
  const value = walk(raw, 0); need(Buffer.byteLength(JSON.stringify(value)) <= maxBytes); return value;
}
function fields(value, required, optional = [], label = '对象') {
  need(value && typeof value === 'object' && !Array.isArray(value), `${label}必须是纯 JSON 对象。`);
  const missing = required.filter(key => !Object.hasOwn(value, key));
  need(missing.length === 0, `${label}缺少必需字段：${missing.join(', ')}。`);
  const allowed = new Set([...required, ...optional]);
  const extra = Object.keys(value).filter(key => !allowed.has(key));
  need(extra.length === 0, `${label}包含不支持的字段：${extra.join(', ')}。`);
}
function applicationPath(value, label = 'path') {
  need(typeof value === 'string' && value.length >= 1 && value.length <= 2048 && value.startsWith('/') && !value.startsWith('//'),
    `${label} "${String(value)}" 必须是以单个 / 开头的应用相对路径。`);
  const queryAt = value.indexOf('?');
  const pathname = queryAt < 0 ? value : value.slice(0, queryAt);
  const query = queryAt < 0 ? '' : value.slice(queryAt + 1);
  need(!/[\\%:#\s\x00-\x1f\x7f]/u.test(pathname) && !pathname.split('/').some(part => part === '.' || part === '..'),
    `${label} "${value}" 的路径部分包含非法字符或相对段。`);
  need(!/[\\#\s\x00-\x1f\x7f]/u.test(query) && !query.split(/[&=]/u).some(part => part === '.' || part === '..'),
    `${label} "${value}" 的查询参数包含非法字符或相对段。`);
  const url = new URL(value, 'http://browser.invalid');
  need(url.origin === 'http://browser.invalid' && url.pathname + url.search === value, `${label} "${value}" 不是规范同源相对路径。`);
}
function itemLabel(value, label = '卡片文本') {
  need(typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim()
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value), `${label}必须为 1..512 字符、无首尾空白与控制字符的非空文本。`);
}
export function browserScenarioGroups(definition) {
  if (!definition.groups) return [{ id: null, sessions: definition.sessions, steps: definition.steps }];
  return definition.groups.map(group => ({
    ...group,
    steps: definition.steps.filter(step => group.sessions.includes(step.session)),
  }));
}
export function browserScenarioGuardId(view, group) {
  return group.id === null ? `BROWSER-${view}-GUARD` : `BROWSER-${view}-${group.id}-GUARD`;
}
export function browserScenarioExpectedProcesses(definition) {
  return {
    runtime: 2 * (browserScenarioGroups(definition).length + definition.steps.filter(step => step.op === 'createWithDelayedLoad').length),
    browser: 1 + 2 * definition.steps.filter(step => step.op === 'relaunchBrowser').length,
  };
}
export function normalizeBrowserScenario(raw, requirements) {
  const body = copyBrowserScenarioData(raw), known = copyBrowserScenarioData(requirements, 16384);
  need(Array.isArray(known) && known.length >= 1 && known.length <= 100 && new Set(known).size === known.length, '已知需求编号列表无效。');
  known.forEach(item => identifier(item, '需求编号'));
  fields(body, ['version', 'sessions', 'steps'], ['limits', 'groups'], '浏览器清单根对象');
  need(body.version === 1, 'version 必须为 1。');
  const grouped = Object.hasOwn(body, 'groups');
  need(Array.isArray(body.sessions) && body.sessions.length >= 1 && body.sessions.length <= (grouped ? 16 : 4) && new Set(body.sessions).size === body.sessions.length,
    `sessions 必须为 1..${grouped ? 16 : 4} 个不重复会话标识。`);
  body.sessions.forEach(session => identifier(session, 'session'));
  need(Array.isArray(body.steps) && body.steps.length >= 1 &&
    body.steps.length <= BROWSER_SCENARIO_MAX_STEPS * (grouped ? BROWSER_SCENARIO_MAX_GROUPS : 1),
    `steps 数量必须在 1..${BROWSER_SCENARIO_MAX_STEPS * (grouped ? BROWSER_SCENARIO_MAX_GROUPS : 1)} 之间。`);
  const groupBySession = new Map();
  const guardNames = new Set(['GUARD']);
  if (grouped) {
    need(Array.isArray(body.groups) && body.groups.length >= 1 && body.groups.length <= BROWSER_SCENARIO_MAX_GROUPS,
      `groups 数量必须在 1..${BROWSER_SCENARIO_MAX_GROUPS} 之间。`);
    for (const group of body.groups) {
      fields(group, ['id', 'sessions'], [], 'group');
      const guardName = identifier(group.id, 'group.id') + '-GUARD';
      need(!guardNames.has(guardName), `group.id "${group.id}" 重复或与 GUARD 冲突。`); guardNames.add(guardName);
      need(Array.isArray(group.sessions) && group.sessions.length >= 1 && group.sessions.length <= 4, `group "${group.id}" 的 sessions 必须在 1..4 之间。`);
      for (const session of group.sessions) {
        need(body.sessions.includes(session) && !groupBySession.has(session), `group "${group.id}" 中的 session "${session}" 未声明或重复分配。`);
        groupBySession.set(session, group);
      }
    }
    need(groupBySession.size === body.sessions.length, '所有声明的 session 必须归属到一个 group。');
  } else {
    const group = { id: null, sessions: body.sessions };
    for (const session of body.sessions) groupBySession.set(session, group);
  }
  const ids = new Set(), started = new Set(), used = new Set(), asserted = new Set(), restartResults = new Map(), stepCounts = new Map();
  const stepErrors = [];
  for (let index = 0; index < body.steps.length; index += 1) {
    const step = body.steps[index];
    const stepLabel = `步骤 #${index + 1}${step?.id ? ` (${step.id})` : ''}`;
    try {
    need(step && ['goto', 'fill', 'click', 'select', 'drag', 'visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport', 'createWithDelayedLoad', 'relaunchBrowser'].includes(step.op),
      `${stepLabel} 的 op "${String(step?.op)}" 不受支持。`);
    const race = step.op === 'createWithDelayedLoad';
    const navigation = step.op === 'goto' || step.op === 'relaunchBrowser';
    const required = ['id', 'session', 'requirementIds', 'op', ...(race ? ['path', 'loadPath', 'inputTestId', 'submitTestId', 'listTestId', 'countTestId', 'value', 'expectedCount']
      : [...(navigation ? ['path'] : ['testId']), ...(step.op === 'drag' ? ['targetTestId'] : []),
        ...(['containsItem', 'itemOrder'].includes(step.op) ? ['itemTestId'] : []),
        ...(navigation || ['click', 'drag', 'fitsViewport'].includes(step.op) ? [] : [step.op === 'itemOrder' ? 'values' : 'value'])])];
    const optional = navigation ? ['expectedPath'] : step.op === 'drag' ? ['sourceText', 'expect'] : step.op === 'click' ? ['itemTestId', 'sourceText'] : [];
    fields(step, required, optional, stepLabel);
    identifier(step.id, `${stepLabel} 的 id`);
    need(!guardNames.has(step.id) && !ids.has(step.id), `${stepLabel} 的 id 重复或与 GUARD 冲突。`); ids.add(step.id);
    const group = groupBySession.get(step.session); need(group, `${stepLabel} 引用了未声明的 session "${String(step.session)}"。`);
    const count = (stepCounts.get(group.id) ?? 0) + 1;
    need(count <= BROWSER_SCENARIO_MAX_STEPS, `${stepLabel} 超出单组最大步数限制 ${BROWSER_SCENARIO_MAX_STEPS}。`);
    stepCounts.set(group.id, count);
    used.add(step.session);
    if (!race && !started.has(step.session)) {
      need(step.op === 'goto', `${stepLabel} 是会话 "${step.session}" 的首步，op 必须为 goto。`);
      started.add(step.session);
    }
    if (step.op === 'relaunchBrowser') {
      need(!restartResults.has(group.id), `${stepLabel} 所在分组重复使用 relaunchBrowser。`);
      restartResults.set(group.id, { session: step.session, observed: false });
      for (const session of group.sessions) if (session !== step.session) started.delete(session);
    }
    need(Array.isArray(step.requirementIds) && step.requirementIds.length >= 1 && step.requirementIds.length <= 100 && new Set(step.requirementIds).size === step.requirementIds.length && step.requirementIds.every(value => known.includes(value)),
      `${stepLabel} 的 requirementIds 必须为非空、不重复且全部属于已知需求编号。`);
    if (navigation || race) applicationPath(step.path, `${stepLabel}.path`); else identifier(step.testId, `${stepLabel}.testId`);
    if (navigation && Object.hasOwn(step, 'expectedPath')) applicationPath(step.expectedPath, `${stepLabel}.expectedPath`);
    if (step.op === 'drag') {
      need(identifier(step.targetTestId, `${stepLabel}.targetTestId`) !== step.testId, `${stepLabel} 的 targetTestId 不能与 testId 相同。`);
      if (Object.hasOwn(step, 'sourceText')) itemLabel(step.sourceText, `${stepLabel}.sourceText`);
      if (Object.hasOwn(step, 'expect')) {
        need(step.expect === 'stay' && typeof step.sourceText === 'string' && step.sourceText.replace(/[\u200b\u00ad]/gu, '').trim(),
          `${stepLabel} 使用 expect 时必须为 "stay" 且提供非空 sourceText。`);
        asserted.add(group.id);
      }
    }
    if (step.op === 'click') {
      const scoped = Object.hasOwn(step, 'itemTestId');
      need(scoped === Object.hasOwn(step, 'sourceText'), `${stepLabel} 的 itemTestId 与 sourceText 必须成对提供或同时省略。`);
      if (scoped) {
        need(identifier(step.itemTestId, `${stepLabel}.itemTestId`) !== step.testId, `${stepLabel} 的 itemTestId 不能与 testId 相同。`);
        itemLabel(step.sourceText, `${stepLabel}.sourceText`);
        need(step.sourceText.replace(/[\u200b\u00ad]/gu, '').trim(), `${stepLabel}.sourceText 不能为空白。`);
      }
    }
    if (step.op === 'containsItem') {
      need(identifier(step.itemTestId, `${stepLabel}.itemTestId`) !== step.testId, `${stepLabel} 的 itemTestId 不能与 testId 相同。`);
      itemLabel(step.value, `${stepLabel}.value`);
    }
    if (step.op === 'itemOrder') {
      need(identifier(step.itemTestId, `${stepLabel}.itemTestId`) !== step.testId, `${stepLabel} 的 itemTestId 不能与 testId 相同。`);
      need(Array.isArray(step.values) && step.values.length >= 2 && step.values.length <= 20, `${stepLabel}.values 必须包含 2..20 项。`);
      step.values.forEach(item => itemLabel(item, `${stepLabel}.values`));
      const normalized = step.values.map(label => label.replace(/[\u200b\u00ad]/gu, '').trim().replace(/\s+/gu, ' '));
      need(normalized.every(Boolean) && new Set(normalized).size === normalized.length, `${stepLabel}.values 中的卡片文本不能重复或为空白。`);
    }
    if (race) {
      applicationPath(step.loadPath, `${stepLabel}.loadPath`);
      const selectors = ['inputTestId', 'submitTestId', 'listTestId', 'countTestId'].map(key => identifier(step[key], `${stepLabel}.${key}`));
      need(new Set(selectors).size === selectors.length, `${stepLabel} 的四个 testId 必须互不相同。`);
      need(typeof step.value === 'string' && step.value.length > 0 && step.value.length <= 4096 && step.value === step.value.trim() && !/[\x00-\x1f\x7f]/u.test(step.value),
        `${stepLabel}.value 必须为非空且无首尾空白的文本。`);
      need(Number.isSafeInteger(step.expectedCount) && step.expectedCount >= 1 && step.expectedCount <= 1000, `${stepLabel}.expectedCount 必须为 1..1000 的整数。`);
      asserted.add(group.id);
    }
    if (step.op === 'visible') need(typeof step.value === 'boolean', `${stepLabel}.value 在 visible 下必须为布尔值。`);
    if (step.op === 'count') need(Number.isSafeInteger(step.value) && step.value >= 0 && step.value <= 1000, `${stepLabel}.value 在 count 下必须为 0..1000 的整数。`);
    if (['fill', 'select', 'text', 'value'].includes(step.op)) {
      need(typeof step.value === 'string' && step.value.length <= 4096 && (step.op !== 'text' || !!step.value.trim()) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(step.value),
        `${stepLabel}.value 在 ${step.op} 下必须为有效字符串${step.op === 'text' ? '且不能为空白' : ''}。`);
    }
    if (['visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport'].includes(step.op)) {
      asserted.add(group.id);
      const restart = restartResults.get(group.id);
      if (restart?.session === step.session && step.op !== 'fitsViewport') restart.observed = true;
    }
    } catch (error) {
      if (error?.code !== 'invalid_browser_scenario') throw error;
      const detail = error.message.replace(/^浏览器声明式清单结构、路径或预算无效[：。]?/u, '').trim();
      stepErrors.push(detail || stepLabel);
      if (stepErrors.length >= 8) break;
    }
  }
  if (stepErrors.length) fail(stepErrors.join(' '));
  need(asserted.size === (grouped ? body.groups.length : 1), '每个浏览器分组至少需要一个断言步骤。');
  need(used.size === body.sessions.length, '所有在 sessions 中声明的会话都必须被步骤使用。');
  need([...restartResults.values()].every(restart => restart.observed), 'relaunchBrowser 之后同一会话至少需要一个非 fitsViewport 的结果断言。');
  const limits = body.limits === undefined ? {} : body.limits;
  fields(limits, [], ['timeoutMs', 'actionTimeoutMs'], 'limits');
  body.limits = { timeoutMs: limits.timeoutMs === undefined ? 60000 : limits.timeoutMs, actionTimeoutMs: limits.actionTimeoutMs === undefined ? 5000 : limits.actionTimeoutMs };
  need(Number.isSafeInteger(body.limits.timeoutMs) && body.limits.timeoutMs >= 1 && body.limits.timeoutMs <= 120000, 'limits.timeoutMs 必须为 1..120000 的整数。');
  need(Number.isSafeInteger(body.limits.actionTimeoutMs) && body.limits.actionTimeoutMs >= 1 && body.limits.actionTimeoutMs <= 10000, 'limits.actionTimeoutMs 必须为 1..10000 的整数。');
  return freeze(body);
}
export const scopedClickEvidence = step => ({ control: step.testId, item: step.itemTestId, label: step.sourceText });
export const dragEvidence = step => ({ source: step.testId, target: step.targetTestId,
  ...(step.sourceText === undefined ? {} : { sourceText: step.sourceText }), ...(step.expect === undefined ? {} : { expect: step.expect }) });
export function expectedBrowserOutcome(step) {
  if (step.op === 'createWithDelayedLoad') return { count: step.expectedCount, listIncludes: step.value, delayedGet: step.loadPath };
  if (step.op === 'goto') return step.expectedPath ?? step.path;
  if (step.op === 'relaunchBrowser') return { path: step.expectedPath ?? step.path, processRestarted: true, sameOrigin: true };
  if (step.op === 'click') return step.itemTestId === undefined ? '唯一可见控件可点击' : scopedClickEvidence(step);
  if (step.op === 'drag') return dragEvidence(step);
  if (step.op === 'containsItem') return { container: step.testId, item: step.itemTestId, label: step.value };
  if (step.op === 'itemOrder') return { container: step.testId, item: step.itemTestId, values: step.values };
  if (step.op === 'fitsViewport') return true;
  return step.value;
}
export function browserScenarioChecks(definition) {
  const body = copyBrowserScenarioData(definition), requirements = [...new Set(body.steps?.flatMap(step => step.requirementIds ?? []) ?? [])];
  const checked = normalizeBrowserScenario(body, requirements);
  return freeze([
    { id: 'BROWSER-SNAPSHOT', name: '独立源码快照与批准版本', expected: 'sourceHash与当前批准版本一致' },
    { id: 'BROWSER-ENGINE', name: '独立Edge引擎', expected: '新浏览器连接且版本可核对' },
    ...['DESKTOP', 'MOBILE'].flatMap(view => browserScenarioGroups(checked).flatMap(group => [
      ...group.steps.map(step => ({ id: `BROWSER-${view}-${step.id}`, name: `${view} / ${step.session} / ${step.op} / ${step.testId ?? step.path}`, expected: expectedBrowserOutcome(step) })),
      { id: browserScenarioGuardId(view, group), name: `${view} / ${group.id === null ? '' : group.id + ' / '}网络、控制台与视口`, expected: '精确同源、无弹窗下载与错误、无横向溢出' },
    ])),
    { id: 'BROWSER-FINAL', name: '源码、批准与全部进程停止', expected: '同版本、正常退出、源码未改、全部停止已确认' },
  ]);
}
export const browserScenarioPolicyHash = createHash('sha256').update(Buffer.concat([readFileSync(new URL(import.meta.url)), readFileSync(new URL('./browser-scenarios.mjs', import.meta.url)), readFileSync(new URL('./browser-create-race.mjs', import.meta.url)), readFileSync(new URL('./browser-network-diagnostics.mjs', import.meta.url))])).digest('hex');
