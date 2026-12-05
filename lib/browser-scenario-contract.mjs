import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const fail = () => { throw Object.assign(new Error('浏览器声明式清单结构、路径或预算无效。'), { code: 'invalid_browser_scenario' }); };
const need = value => { if (!value) fail(); };
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const reserved = new Set(['__proto__', 'prototype', 'constructor']);
const identifier = value => { need(typeof value === 'string' && ID.test(value) && !reserved.has(value)); return value; };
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
function fields(value, required, optional = []) {
  need(value && typeof value === 'object' && !Array.isArray(value));
  need(required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key)));
}
function applicationPath(value) {
  need(typeof value === 'string' && value.length >= 1 && value.length <= 2048 && value.startsWith('/') && !value.startsWith('//') && !/[\\%:#\s\x00-\x1f\x7f]/u.test(value));
  need(!value.split(/[/?&=]/u).some(part => part === '.' || part === '..'));
  const url = new URL(value, 'http://browser.invalid'); need(url.origin === 'http://browser.invalid' && url.pathname + url.search === value);
}
function itemLabel(value) {
  need(typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim()
    && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value));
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
  need(Array.isArray(known) && known.length >= 1 && known.length <= 100 && new Set(known).size === known.length); known.forEach(identifier);
  fields(body, ['version', 'sessions', 'steps'], ['limits', 'groups']); need(body.version === 1);
  const grouped = Object.hasOwn(body, 'groups');
  need(Array.isArray(body.sessions) && body.sessions.length >= 1 && body.sessions.length <= (grouped ? 16 : 4) && new Set(body.sessions).size === body.sessions.length);
  body.sessions.forEach(identifier);
  need(Array.isArray(body.steps) && body.steps.length >= 1 &&
    body.steps.length <= BROWSER_SCENARIO_MAX_STEPS * (grouped ? BROWSER_SCENARIO_MAX_GROUPS : 1));
  const groupBySession = new Map();
  const guardNames = new Set(['GUARD']);
  if (grouped) {
    need(Array.isArray(body.groups) && body.groups.length >= 1 && body.groups.length <= BROWSER_SCENARIO_MAX_GROUPS);
    for (const group of body.groups) {
      fields(group, ['id', 'sessions']);
      const guardName = identifier(group.id) + '-GUARD';
      need(!guardNames.has(guardName)); guardNames.add(guardName);
      need(Array.isArray(group.sessions) && group.sessions.length >= 1 && group.sessions.length <= 4);
      for (const session of group.sessions) {
        need(body.sessions.includes(session) && !groupBySession.has(session));
        groupBySession.set(session, group);
      }
    }
    need(groupBySession.size === body.sessions.length);
  } else {
    const group = { id: null, sessions: body.sessions };
    for (const session of body.sessions) groupBySession.set(session, group);
  }
  const ids = new Set(), started = new Set(), used = new Set(), asserted = new Set(), restartResults = new Map(), stepCounts = new Map();
  for (const step of body.steps) {
    need(step && ['goto', 'fill', 'click', 'select', 'drag', 'visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport', 'createWithDelayedLoad', 'relaunchBrowser'].includes(step.op));
    const race = step.op === 'createWithDelayedLoad';
    const navigation = step.op === 'goto' || step.op === 'relaunchBrowser';
    const required = ['id', 'session', 'requirementIds', 'op', ...(race ? ['path', 'loadPath', 'inputTestId', 'submitTestId', 'listTestId', 'countTestId', 'value', 'expectedCount']
      : [...(navigation ? ['path'] : ['testId']), ...(step.op === 'drag' ? ['targetTestId'] : []),
        ...(['containsItem', 'itemOrder'].includes(step.op) ? ['itemTestId'] : []),
        ...(navigation || ['click', 'drag', 'fitsViewport'].includes(step.op) ? [] : [step.op === 'itemOrder' ? 'values' : 'value'])])];
    const optional = navigation ? ['expectedPath'] : step.op === 'drag' ? ['sourceText', 'expect'] : step.op === 'click' ? ['itemTestId', 'sourceText', 'itemIndex', 'expectedItemCount'] : step.op === 'containsItem' ? ['expectedItemCount'] : [];
    fields(step, required, optional); identifier(step.id); need(!guardNames.has(step.id) && !ids.has(step.id)); ids.add(step.id);
    const group = groupBySession.get(step.session); need(group);
    const count = (stepCounts.get(group.id) ?? 0) + 1; need(count <= BROWSER_SCENARIO_MAX_STEPS); stepCounts.set(group.id, count);
    used.add(step.session); if (!race && !started.has(step.session)) { need(step.op === 'goto'); started.add(step.session); }
    if (step.op === 'relaunchBrowser') {
      need(!restartResults.has(group.id)); restartResults.set(group.id, { session: step.session, observed: false });
      for (const session of group.sessions) if (session !== step.session) started.delete(session);
    }
    need(Array.isArray(step.requirementIds) && step.requirementIds.length >= 1 && step.requirementIds.length <= 100 && new Set(step.requirementIds).size === step.requirementIds.length && step.requirementIds.every(value => known.includes(value)));
    if (navigation || race) applicationPath(step.path); else identifier(step.testId);
    if (navigation && Object.hasOwn(step, 'expectedPath')) applicationPath(step.expectedPath);
    if (step.op === 'drag') {
      need(identifier(step.targetTestId) !== step.testId);
      if (Object.hasOwn(step, 'sourceText')) itemLabel(step.sourceText);
      if (Object.hasOwn(step, 'expect')) {
        need(step.expect === 'stay' && typeof step.sourceText === 'string' && step.sourceText.replace(/[\u200b\u00ad]/gu, '').trim());
        asserted.add(group.id);
      }
    }
    if (step.op === 'click') {
      const scoped = Object.hasOwn(step, 'itemTestId');
      need(scoped === Object.hasOwn(step, 'sourceText'));
      const indexed = Object.hasOwn(step, 'itemIndex');
      need(indexed === Object.hasOwn(step, 'expectedItemCount'));
      if (indexed) need(scoped && Number.isSafeInteger(step.itemIndex) && step.itemIndex >= 0 && step.itemIndex < 100
        && Number.isSafeInteger(step.expectedItemCount) && step.expectedItemCount >= 1 && step.expectedItemCount <= 1000 && step.itemIndex < step.expectedItemCount);
      if (scoped) {
        need(identifier(step.itemTestId) !== step.testId);
        itemLabel(step.sourceText);
        need(step.sourceText.replace(/[\u200b\u00ad]/gu, '').trim());
      }
    }
    if (step.op === 'containsItem') {
      if (Object.hasOwn(step, 'expectedItemCount')) need(Number.isSafeInteger(step.expectedItemCount) && step.expectedItemCount >= 1 && step.expectedItemCount <= 1000);
      need(identifier(step.itemTestId) !== step.testId);
      itemLabel(step.value);
    }
    if (step.op === 'itemOrder') {
      need(identifier(step.itemTestId) !== step.testId);
      need(Array.isArray(step.values) && step.values.length >= 2 && step.values.length <= 20);
      step.values.forEach(itemLabel);
      const normalized = step.values.map(label => label.replace(/[\u200b\u00ad]/gu, '').trim().replace(/\s+/gu, ' '));
      need(normalized.every(Boolean) && new Set(normalized).size === normalized.length);
    }
    if (race) {
      applicationPath(step.loadPath); const selectors = ['inputTestId', 'submitTestId', 'listTestId', 'countTestId'].map(key => identifier(step[key])); need(new Set(selectors).size === selectors.length);
      need(typeof step.value === 'string' && step.value.length > 0 && step.value.length <= 4096 && step.value === step.value.trim() && !/[\x00-\x1f\x7f]/u.test(step.value));
      need(Number.isSafeInteger(step.expectedCount) && step.expectedCount >= 1 && step.expectedCount <= 1000); asserted.add(group.id);
    }
    if (step.op === 'visible') need(typeof step.value === 'boolean');
    if (step.op === 'count') need(Number.isSafeInteger(step.value) && step.value >= 0 && step.value <= 1000);
    if (['fill', 'select', 'text', 'value'].includes(step.op)) need(typeof step.value === 'string' && step.value.length <= 4096 && (step.op !== 'text' || step.value === '' || !!step.value.trim()) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(step.value));
    if (['visible', 'text', 'value', 'count', 'containsItem', 'itemOrder', 'fitsViewport'].includes(step.op)) {
      asserted.add(group.id);
      const restart = restartResults.get(group.id);
      if (restart?.session === step.session && step.op !== 'fitsViewport') restart.observed = true;
    }
  }
  need(asserted.size === (grouped ? body.groups.length : 1) && used.size === body.sessions.length &&
    [...restartResults.values()].every(restart => restart.observed));
  const limits = body.limits === undefined ? {} : body.limits; fields(limits, [], ['timeoutMs', 'actionTimeoutMs']);
  body.limits = { timeoutMs: limits.timeoutMs === undefined ? 60000 : limits.timeoutMs, actionTimeoutMs: limits.actionTimeoutMs === undefined ? 5000 : limits.actionTimeoutMs };
  need(Number.isSafeInteger(body.limits.timeoutMs) && body.limits.timeoutMs >= 1 && body.limits.timeoutMs <= 120000);
  need(Number.isSafeInteger(body.limits.actionTimeoutMs) && body.limits.actionTimeoutMs >= 1 && body.limits.actionTimeoutMs <= 10000);
  return freeze(body);
}
export const scopedClickEvidence = step => ({ control: step.testId, item: step.itemTestId, label: step.sourceText,
  ...(step.itemIndex === undefined ? {} : { itemIndex: step.itemIndex, expectedItemCount: step.expectedItemCount }) });
export const dragEvidence = step => ({ source: step.testId, target: step.targetTestId,
  ...(step.sourceText === undefined ? {} : { sourceText: step.sourceText }), ...(step.expect === undefined ? {} : { expect: step.expect }) });
export function expectedBrowserOutcome(step) {
  if (step.op === 'createWithDelayedLoad') return { count: step.expectedCount, listIncludes: step.value, delayedGet: step.loadPath };
  if (step.op === 'goto') return step.expectedPath ?? step.path;
  if (step.op === 'relaunchBrowser') return { path: step.expectedPath ?? step.path, processRestarted: true, sameOrigin: true };
  if (step.op === 'click') return step.itemTestId === undefined ? '唯一可见控件可点击' : scopedClickEvidence(step);
  if (step.op === 'drag') return dragEvidence(step);
  if (step.op === 'containsItem') return { container: step.testId, item: step.itemTestId, label: step.value, ...(step.expectedItemCount === undefined ? {} : { expectedItemCount: step.expectedItemCount }) };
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
