import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { applyProjectFiles } from '../../runtime/project-files.mjs';
import { installWebShell } from '../../runtime/web-delivery.mjs';
import { computeSourceHash } from '../coder/workspace.mjs';
import { matchesApiPath } from '../api-contract.mjs';
import { runAcceptanceSuiteOnWorkspace } from './runner.mjs';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const failure = msg => { throw new Error('Scenario contract conflict: ' + msg); };
const fields = new Set(['path', 'method', 'body', 'status', 'as', 'login', 'equals', 'cookie', 'saveId', 'idField', 'restart', 'mediaType']);

function checkParameters(step) {
  if (!step || Object.keys(step).some(key => !fields.has(key))) failure('unsupported operation');
  if (typeof step.path !== 'string' || !/^\/(?!\/)/u.test(step.path) || /[\\\s#]/u.test(step.path)) failure('invalid local path');
  if (!Number.isInteger(step.status) || step.status < 100 || step.status > 599) failure('expected status required');
  if (step.restart != null && typeof step.restart !== 'boolean') failure('invalid restart flag');
  checkExpectations(step);
}

function checkExpectations(step) {
  for (const key of ['as', 'login', 'saveId', 'idField']) {
    if (step[key] != null && !/^[a-zA-Z][\w-]*$/u.test(step[key])) failure('invalid ' + key);
  }
  if (step.equals !== undefined && (!step.equals || typeof step.equals !== 'object' || Array.isArray(step.equals))) failure('invalid equals');
  for (const [key, value] of Object.entries(step.equals ?? {})) {
    if (!key || (value !== null && !['number', 'string', 'boolean'].includes(typeof value))) failure('expected scalar fields');
  }
  if (step.cookie) checkCookie(step.cookie);
}

function checkCookie(cookie) {
  if (!/^[\w-]+$/u.test(cookie.name ?? '') || Object.keys(cookie).some(key => !['name','httpOnly','path'].includes(key))) failure('invalid cookie');
}

function freezeStep(raw, contract, roles, ids) {
  checkParameters(raw);
  const step = structuredClone(raw);
  step.method ??= 'GET';
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(step.method)) failure('invalid HTTP method');
  if (step.as && !roles.has(step.as)) failure('uninitialized fixture role');
  if (step.login) roles.add(step.login);
  for (const [, key] of step.path.matchAll(/\{([a-zA-Z][\w-]*)\}/gu)) {
    if (!ids.has(key)) failure('uninitialized fixture identifier');
  }
  if (step.saveId) ids.add(step.saveId);
  const route = step.path.split('?')[0];
  const endpoint = contract?.endpoints?.find(e => e.method === step.method && matchesApiPath(e.path, route));
  if (endpoint) {
    return bindContract(step, endpoint, route);
  }
  return step;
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
    const title = [id, ...reqIds].map(tag => '[' + tag + ']').join(' ') + ' frozen ' + digest.slice(0, 12);
    const literal = JSON.stringify(JSON.stringify(checks));
    lines.push('test(' + JSON.stringify(title) + ', async () => {',
      '  const observed = await executeScenario(JSON.parse(' + literal + '));',
      '  assert.deepEqual(observed, ' + JSON.stringify(checks.map(step => step.status)) + ');',
      '});');
  }
  return lines.join('\n');
}

export async function runFrozenChecks(ctx, plan, files, stage) {
  const workspace = await mkdtemp(path.join(ctx.rootDir, 'tf-check-'));
  const profile = ctx.projectProfile;
  const sourceHash = computeSourceHash(files, { profile });
  try {
    await installWebShell({ workspace });
    await applyProjectFiles({ workspace, files, profile });
    const httpTestCode = compileChecks(plan);
    const run = await runAcceptanceSuiteOnWorkspace({
      workspace, profile, startRuntime: ctx.startRuntime, executable: ctx.executable, signal: ctx.combinedSignal,
      httpTestCode, runBrowser: false, runApiTest: true,
    });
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
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 });
  }
}
