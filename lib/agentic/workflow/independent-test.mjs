import { createHash } from 'node:crypto';
import { includeSource } from '../../runtime/git-snapshot.mjs';
import { probeRevision } from '../../runtime/behavior-probe.mjs';
import { extractJsonObject } from '../llm.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const checkKeys = ['file', 'name', 'argsJson', 'expectedJson', 'error'];
const outputSchema = {
  type: 'object', additionalProperties: false, required: ['cases'], properties: {
    cases: { type: 'array', items: { type: 'object', additionalProperties: false, required: checkKeys,
      properties: Object.fromEntries(checkKeys.map(key => [key, { type: 'string' }])) } },
  },
};

export function requiresIndependentTest(plan) {
  return plan?.independentTest === true || plan?.nodes?.api_test?.executor === 'native';
}

export function parseBehaviorCases(text) {
  const { cases } = extractJsonObject(text);
  if (!Array.isArray(cases) || !cases.length || cases.length > 64 || text.length > 65536) {
    throw Error('独立测试须提供 1 至 64 个有效的 Node 导出函数用例。');
  }
  return cases.map(item => {
    if (!item || !checkKeys.every(key => typeof item[key] === 'string') || Object.keys(item).length !== checkKeys.length
      || !includeSource(item.file) || !/\.[cm]?js$/iu.test(item.file) || !/^[a-zA-Z_$][\w$]*$/u.test(item.name)
      || ['__proto__', 'constructor', 'prototype'].includes(item.name)
      || (item.error && !/^[A-Za-z]{0,50}Error$/u.test(item.error))) throw Error('独立用例只能调用项目内的 JS 导出函数。');
    const args = JSON.parse(item.argsJson);
    if (!Array.isArray(args)) throw Error('测试参数必须是 JSON 数组。');
    return { file: item.file, name: item.name, args,
      ...(item.error ? { error: item.error } : { expected: JSON.parse(item.expectedJson) }) };
  });
}

async function generatePlan(ctx, key) {
  const response = await ctx.resolveLlm('verification').chat({
    signal: ctx.ac.signal, role: 'verification', purpose: 'independent_behavior_cases',
    jsonMode: true, outputSchema, maxOutputTokens: 4096,
    messages: [
      { role: 'system', content: [
        'Design independent behavioral checks for a dependency-free Node library based on the requirements.',
        'Use the required public functions. Include normal, boundary and error cases if specified. Do not copy implementation results.',
        'Return JSON only: {"cases":[{"file":"math.mjs","name":"add","argsJson":"[1,2]","expectedJson":"3","error":""}]}.',
        'All five fields are required strings. File is relative to repo root without ./, name is a named export.',
        'For expected strings use JSON.stringify(value) as expectedJson. For throws use error class name and expectedJson "null".',
        'No commands, code or test edits. If unsupported return {"cases":[]}.',
      ].join('\n') },
      { role: 'user', content: JSON.stringify({ requirements: ctx.requirements, files: ctx.state.brownfield.diff.changedFiles }) },
    ],
  });
  if (response.receipt) ctx.receipts.push(response.receipt);
  const cases = parseBehaviorCases(response.content);
  if (!cases.some(c => !c.error)) throw Error('独立测试至少需要一个正常返回值断言。');
  return { key, cases, digest: hash(cases) };
}

export async function runIndependentTest(ctx, probe = probeRevision) {
  const { state, run, tracer, ac } = ctx;
  const bf = state.brownfield;
  const base = bf.baseCommitSha;
  const head = bf.headCommitSha;
  const key = hash([run.projectId, run.id, base, ctx.requirements, state.spec?.requirements]);
  bf.independentTestRequired = true;
  bf.independentTest = null;
  if (state.behaviorPlan?.key !== key) {
    state.behaviorPlan = await generatePlan(ctx, key);
    await ctx.saveTestPlan?.();
  }
  const { cases, digest } = state.behaviorPlan;
  if (hash(cases) !== digest) throw Error('冻结的独立测试已变化，拒绝复用。');
  const options = { repoPath: bf.worktreePath, cases, signal: ac.signal };
  const baseline = await probe({ ...options, commit: base });
  const candidate = await probe({ ...options, commit: head });
  const reproduced = baseline.filter(r => !r.passed).length;
  const passed = candidate.filter(r => r.passed).length;
  const ok = reproduced > 0 && passed === cases.length;
  const evidence = { base, head, digest, baseline, candidate, reproduced, passed, total: cases.length, ok };
  bf.independentTest = evidence;
  tracer.registerArtifact({ nodeId: 'api_test', name: 'independent-behavior.json', title: '独立用例与基线对照',
    stageId: 'export', kind: 'json', content: JSON.stringify({ ...evidence, cases }, null, 2) });
  if (!reproduced) throw Error('独立测试未能在基线复现缺陷，无法证明功能发生变化。');
  if (!ok) throw Error('候选版本独立测试仅通过 ' + passed + '/' + cases.length + ' 项，请从编码节点返工。');
  return evidence;
}

export function independentTestMatches(state) {
  const { brownfield: bf, behaviorPlan: plan } = state;
  const result = bf.independentTest;
  if (!result?.ok || !plan?.cases?.length) return false;
  return Boolean(result.head === bf.headCommitSha && result.base === bf.baseCommitSha
    && result.digest === plan.digest && plan.digest === hash(plan.cases)
    && result.baseline?.length === plan.cases.length && result.baseline.some(item => !item.passed)
    && result.candidate?.length === plan.cases.length && result.candidate.every(item => item.passed));
}
