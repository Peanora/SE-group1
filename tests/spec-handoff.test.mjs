import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRequirementCoverage as check } from '../lib/agentic/requirement-coverage.mjs';

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { inferAppProfile } from '../lib/stacks/infer-profile.mjs';
import { specNode } from '../lib/agentic/nodes/spec.mjs';
import { checkSpecAttempt } from '../lib/agentic/spec/coverage-repair.mjs';
import { runCliVerificationEngine } from '../lib/agentic/acceptance/engines/cli-engine.mjs';

const handoff = '实现完成后更新进度，再实际运行测试，汇报测试数、失败项和交付路径，提供可下载的源码 ZIP。';

test('handoff has separate summary evidence and cannot clear a business gate', () => {
  const business = '订单完成后必须通知客户。';
  const result = check(business + handoff, { spec: { summary: business + handoff } });
  assert.equal(result.totalTrackableClauses, 1);
  assert.equal(result.uncoveredClauses[0].text, business);
  assert.equal(result.handoffClauses[0].status, 'covered');
  assert.equal(check(handoff, { prd: { decisions: [{ resolution: handoff }] } }).handoffClauses[0].status, 'covered');
  assert.equal(check('用户完成后可以下载源码 ZIP。').uncoveredClauses.length, 1);
  assert.equal(check('完成后汇报测试结果，系统必须保存数据。').uncoveredClauses.length, 1);
});

test('plain functionality, PRD requirement and edge case evidence', () => {
  const text = '字幕时间格式化。node src/cli.mjs 3661 输出 01:01:01。用户可以新增工单。';
  assert.equal(check(text).totalTrackableClauses, 3);
  const requirement = '订单完成后通知买家。';
  for (const item of [{ requirement }, { detail: requirement }]) {
    assert.equal(check(requirement, { prd: { inScope: [item] } }).coveredCount, 1);
  }
  const prd = { inScope: [{ id: 'PRD-001', requirement }] };
  const spec = { requirements: [{ title: '占位' }] };
  assert.equal(check(requirement, { prd, spec }).uncoveredCount, 1);
  const legacy = { inScope: [{ title: '消息通知', requirement }] };
  assert.equal(check(requirement, { prd: legacy, spec: { requirements: [{ title: '消息通知' }] } }).coveredCount, 1);
  spec.requirements[0].prdId = 'PRD-001';
  assert.equal(check(requirement, { prd, spec }).coveredCount, 1);
  assert.equal(check(requirement, { spec: { edgeCases: [requirement] } }).coveredCount, 1);
});

test('create profile inference distinguishes CLI, SDK, ETL, static and web defaults', () => {
  for (const [content, stackId, archetypeId] of [
    ['非 Web 项目。node src/cli.mjs 3661 输出 01:01:01。', 'node-ts-cli', 'cli-tool'],
    ['Python 命令行工具', 'python-cli', 'cli-tool'],
    ['TypeScript SDK', 'ts-npm-sdk', 'sdk-library'],
    ['Python ETL 命令行工具', 'python-cli', 'worker-etl'],
    ['静态网页 Vue', 'vue-vite-spa', 'frontend-spa'],
  ]) {
    const profile = inferAppProfile(content);
    assert.deepEqual([profile.stackId, profile.archetypeId], [stackId, archetypeId]);
  }
  assert.equal(inferAppProfile('全栈网站，调用 SDK，并用 CLI 验证'), null);
  assert.equal(inferAppProfile('项目名称'), null);
});

test('unchanged gap set stops a repeat even after reordering', () => {
  const attempts = new Set();
  const gaps = check('用户可以新增工单。系统必须发送短信。' + handoff);
  assert.doesNotMatch(checkSpecAttempt(attempts, gaps), /SRC-03/u);
  gaps.uncoveredClauses.reverse();
  assert.throws(() => checkSpecAttempt(attempts, gaps), /停止重复派工/u);
});

test('greenfield sends targeted feedback once, fails closed on a repeated gap', async () => {
  for (const repair of [false, true]) {
    const calls = [];
    const requirement = '必须限制访客删除订单。';
    const ctx = {
      template: 'fast', effectiveRequirements: requirement + handoff,
      tracer: { startNode() {}, log() {}, recordPrompt() {}, finishNode() {}, snapshot: () => ({}),
        listArtifacts: () => [], registerArtifact: () => ({ sha256: 'stub' }) },
      onProgress() {}, needsHumanGate: () => false,
      guardedLlm: () => ({ async chat({ messages }) {
        calls.push(messages);
        const title = repair && calls.length === 2 ? requirement : '首页';
        return { content: JSON.stringify({ requirements: [{ title }] }), receipt: { model: 'stub' } };
      } }),
    };
    if (repair) await specNode.run(ctx);
    else await assert.rejects(specNode.run(ctx), { code: 'missing_node_evidence' });
    assert.equal(calls.length, 2);
    assert.match(calls[1].at(-1).content, /SRC-01/u);
    assert.doesNotMatch(calls[1].at(-1).content, /SRC-02/u);
    assert.equal(ctx.requirementCoverage.uncoveredCount, repair ? 0 : 1);
  }
});

test('CLI checks repository docs separately from runtime outputs, including real README generators', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'tf-doc-case-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(path.join(workspace, 'src'));
  await writeFile(path.join(workspace, 'src/cli.mjs'),
    "import fs from 'node:fs';fs.writeFileSync(process.argv[2] || 'out.txt','created');");
  await writeFile(path.join(workspace, 'README.md'), 'example');
  const run = c => runCliVerificationEngine({ workspace, cases: [c] });
  const doc = { path: 'README.md', includes: ['example'] };
  assert.equal((await run({ expectedFiles: [doc, { path: 'out.txt', exact: 'created' }] })).ok, true);
  assert.equal((await run({ expectedProjectFiles: [{ path: 'missing.md' }] })).ok, false);
  assert.equal((await run({ expectedProjectFiles: [{ ...doc, exact: 'wrong' }] })).ok, false);
  assert.equal((await run({ expectedFiles: [{ ...doc, scope: 'runtime' }] })).ok, false);
  assert.equal((await run({ args: ['README.md'], expectedFiles: [{ path: 'README.md', exact: 'created' }] })).ok, true);
});
