import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell } from '../../runtime/web-delivery.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { matchesApiPath } from '../api-contract.mjs';
import { runAcceptanceBatches } from './batches.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const failure = msg => { throw new Error('Scenario contract conflict: ' + msg); };
const fields = new Set(['path', 'method', 'body', 'status', 'as', 'login', 'equals', 'cookie', 'saveId', 'idField', 'restart', 'mediaType', 'contains', 'concurrent', 'text']);

function checkParameters(step) {
  if (!step || Object.keys(step).some(key => !fields.has(key))) failure('unsupported operation');
  if (typeof step.path !== 'string' || !/^\/(?!\/)/u.test(step.path) || /[\\\s#]/u.test(step.path)) failure('invalid local path');
  if (!Number.isInteger(step.status) || step.status < 100 || step.status > 599) failure('expected status required');
  if (step.restart != null && typeof step.restart !== 'boolean') failure('invalid restart flag');
  checkExpectations(step);
}

function checkExpectations(step) {
  for (const key of ['as', 'login', 'saveId']) {
    if (step[key] !== undefined && (typeof step[key] !== 'string' || !/^[a-zA-Z][\w-]*$/u.test(step[key]))) failure('invalid ' + key);
  }
  if (step.text !== undefined && typeof step.text !== 'string') failure('invalid text');
  if (step.idField !== undefined && (!step.saveId || typeof step.idField !== 'string' || !/^[a-zA-Z][\w.-]*$/u.test(step.idField))) {
    failure('invalid idField');
  }
  if (step.contains !== undefined) checkRows(step.contains);
  if (step.equals !== undefined) checkFields(step.equals);
  if (step.cookie) checkCookie(step.cookie);
}

function checkRows(contains) {
  if (!contains || typeof contains !== 'object' || Array.isArray(contains) || !Object.keys(contains).length) failure('invalid row expectations');
  for (const row of Object.values(contains)) {
    if (!row || !Object.keys(row).length) failure('empty row expectation');
    checkFields(row);
  }
}

function checkFields(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) failure('invalid equals');
  for (const [key, value] of Object.entries(fields)) {
    if (!key || (value !== null && !['number', 'string', 'boolean'].includes(typeof value))) failure('expected scalar fields');
  }
}

function checkCookie(cookie) {
  if (!/^[\w-]+$/u.test(cookie.name ?? '') || Object.keys(cookie).some(key => !['name','httpOnly','path'].includes(key))) failure('invalid cookie');
}

function freezeStep(raw, contract, roles, ids) {
  checkParameters(raw);
  const step = structuredClone(raw);
  step.method ??= 'GET';
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(step.method)) failure('invalid HTTP method');
  checkIdentity(step, roles);
  for (const [, key] of step.path.matchAll(/\{([a-zA-Z][\w-]*)\}/gu)) {
    if (!ids.has(key)) failure('uninitialized fixture identifier');
  }
  checkBindings([step.body, step.equals, step.contains], ids);
  if (step.saveId) ids.add(step.saveId);
  const route = step.path.split('?')[0];
  const endpoint = contract?.endpoints?.find(e => e.method === step.method && matchesApiPath(e.path, route));
  if (step.concurrent !== undefined) bindConcurrent(step, endpoint, route);
  return endpoint ? bindContract(step, endpoint, route) : step;
}

function checkIdentity(step, roles) {
  if (step.as && step.as !== 'guest' && !roles.has(step.as)) failure('uninitialized fixture role');
  if (step.login === 'guest' || (roles.size && !step.as && !step.login)) failure('explicit fixture identity required');
  if (step.login && (step.status < 200 || step.status >= 300 || step.as)) failure('invalid login fixture');
  if (step.login) roles.add(step.login);
}

function checkBindings(value, ids) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) checkBindings(item, ids);
  } else if (typeof value === 'string') {
    const key = value.match(/^\{([a-zA-Z][\w-]*)\}$/u)?.[1];
    if (key && !ids.has(key)) failure('uninitialized fixture identifier ' + key);
  }
}

function bindConcurrent(step, endpoint, route) {
  const second = step.concurrent;
  if (step.login || step.saveId || !second || Object.keys(second).some(key => key !== 'status')
    || !Number.isInteger(second.status) || second.status < 100 || second.status > 599) failure('invalid concurrent expectation');
  if (endpoint) bindContract(second, endpoint, route);
}

function bindContract(step, endpoint, route) {
  const responses = endpoint.responses.filter(r => r.status === step.status);
  if (!responses.length) failure(step.method + ' ' + route + ' contradicts frozen status');
  if (responses.length === 1) {
    const type = responses[0].mediaType?.split(';')[0];
    if (type && step.mediaType && step.mediaType !== type) failure('inconsistent media type');
    if (type) step.mediaType = type;
    if (responses[0].body) step.envelope = structuredClone(responses[0].body);
  }
  return step;
}

export function freezeScenarios(cases = [], contract) {
  return cases.filter(tc => tc.checks !== undefined).map(tc => {
    if (tc.layer !== 'api' || !Array.isArray(tc.checks) || !tc.checks.length) failure('nonempty API checks required');
    const roles = new Set();
    const ids = new Set();
    const checks = tc.checks.map(step => freezeStep(step, contract, roles, ids));
    const scenario = { id: tc.id, reqIds: [...tc.reqIds], checks };
    return { ...scenario, hash: hash(scenario) };
  });
}

// Run a growing prefix on each slice, including previously passed prerequisites.
// Unknown ownership and cross-slice requirements stay pending until fully implemented.
export function readyScenarios(plan, tasks, completed) {
  const done = new Set(completed);
  return plan.filter(tc => tc.reqIds.length && tc.reqIds.every(id => {
    const owners = tasks.filter(t => t.requirementIds?.includes(id));
    return owners.length && owners.every(t => done.has(t.id));
  }));
}

export function compileChecks(plan) {
  const lines = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { executeScenario } from "./harness.mjs";',
  ];
  for (const { id, reqIds, checks, hash: digest } of plan) {
    if (hash({ id, reqIds, checks }) !== digest) failure('scenario digest changed');
    const statuses = checks.flatMap(step => step.concurrent ? [step.status, step.concurrent.status].sort((a, b) => a - b) : [step.status]);
    const title = [id, ...reqIds].map(tag => '[' + tag + ']').join(' ') + ' frozen ' + digest.slice(0, 12);
    const literal = JSON.stringify(JSON.stringify(checks));
    lines.push('test(' + JSON.stringify(title) + ', async () => {',
      '  const observed = await executeScenario(JSON.parse(' + literal + '));',
      '  assert.deepEqual(observed, ' + JSON.stringify(statuses) + ');',
      '});');
  }
  return lines.join('\n');
}

export async function runIsolatedChecks(ctx, files, scripts, batches) {
  const workspace = await mkdtemp(path.join(ctx.rootDir, 'tf-check-'));
  const profile = ctx.projectProfile;
  try {
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files, profile });
    return await runAcceptanceBatches({
      workspace, profile, startRuntime: ctx.startRuntime, executable: ctx.executable, signal: ctx.combinedSignal,
      launchBrowser: ctx.launchBrowser, stopOnFirstFailure: ctx.stopOnFirstFailure, requireViewports: true,
      runApiTest: Boolean(scripts.httpTestCode), runBrowser: Boolean(scripts.browserTestCode), ...scripts,
    }, batches);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function runFrozenChecks(ctx, plan, files, stage) {
  const sourceHash = computeSourceHash(files, { profile: ctx.projectProfile });
  const httpTestCode = compileChecks(plan);
  const batches = plan.map(item => ({ taskId: item.id, api: [item], browser: [] }));
  const run = await runIsolatedChecks(ctx, files, { httpTestCode }, batches);
  const ok = run.ok && run.sourceHash === sourceHash && run.http.passed === plan.length;
  const result = {
    stage, sourceHash, ok, candidateCommit: stage === 'final' ? ctx.lastCoding?.candidateCommit : undefined,
    scriptHash: createHash('sha256').update(httpTestCode).digest('hex'),
    sourceUnchanged: run.sourceUnchanged, terminationConfirmed: run.terminationConfirmed, processes: run.processes,
    cases: plan.map(({ id, hash }) => ({ id, hash })),
    results: run.http.cases, failure: run.http.failures[0] ?? null,
  };
  ctx.tracer?.registerArtifact({
    nodeId: stage === 'final' ? 'api_test' : 'coding', stageId: 'export', kind: 'json',
    name: 'scenario-' + encodeURIComponent(stage) + '-' + sourceHash.slice(0, 12) + '.json', title: '独立场景检查 · ' + stage,
    content: JSON.stringify(result),
  });
  if (!ok) throw Object.assign(new Error('Frozen scenario failed: ' +
    (result.failure?.name ?? stage) + ' ' + (result.failure?.message ?? 'integrity or coverage mismatch')), { result });
  return result;
}
