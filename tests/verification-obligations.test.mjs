import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedVerificationObligations } from '../lib/verification-obligations.mjs';
import { normalizeVerificationArtifact } from '../lib/verification-artifacts.mjs';

const layoutSource = '保持清晰的项目目录结构，合理划分模块，避免代码过度耦合。';
const testSource = '编写必要的测试，实际运行项目并检查功能是否正常。';
const readmeSource = '提供 README，说明项目结构、技术选型和启动方式。';
const deliverySource = '请自主完成从需求分析、架构设计、代码编写到测试验收的完整开发流程，而非仅提供代码片段或开发建议。';
const requirement = (id, sourceQuote, kind = 'constraint') => ({ id, kind, sourceQuote, title: `交付约定 ${id}`,
  description: '保留原文承诺。', acceptance: ['与同条原文核对。'] });
const engineering = (routes = [], views = []) => ({ proposal: { routes, views, tasks: [
  { writePaths: ['src/app.mjs', 'public/index.html', 'migrations/001.sql'] },
  { writePaths: ['public/index.html', 'README.md', 'tests/board.test.mjs', 'docs/release.md'] },
] } });

test('separate original promises bind layout, runtime tests, README and complete delivery to their own proof', () => {
  const spec = { requirements: [requirement('layout', layoutSource), requirement('tests', testSource),
    requirement('readme', readmeSource), requirement('delivery', deliverySource)] };
  const result = approvedVerificationObligations(spec, engineering());
  assert.deepEqual(result.artifacts.map(({ id, type, requirementIds, dependsOn, artifact }) => ({
    id, type, requirementIds, dependsOn, artifact: normalizeVerificationArtifact(artifact),
  })), [
    { id: 'source-proof-1', type: 'artifact', requirementIds: ['layout'], dependsOn: [],
      artifact: { kind: 'layout', paths: ['migrations/001.sql', 'public/index.html', 'src/app.mjs'], readme: 'README.md' } },
    { id: 'source-proof-2', type: 'artifact', requirementIds: ['tests'], dependsOn: [],
      artifact: { kind: 'node-tests', paths: ['tests/board.test.mjs'] } },
    { id: 'source-proof-3', type: 'artifact', requirementIds: ['readme'], dependsOn: [], artifact: { kind: 'readme', path: 'README.md' } },
    { id: 'source-proof-4', type: 'artifact', requirementIds: ['delivery'], dependsOn: [],
      artifact: { kind: 'delivery', paths: ['README.md', 'docs/release.md', 'migrations/001.sql', 'public/index.html', 'src/app.mjs', 'tests/board.test.mjs'] } },
  ]);
});

test('nearby advice, incomplete artifact descriptions and browser or HTTP requirements remain outside repository proof', () => {
  const spec = { requirements: [
    requirement('layout', layoutSource),
    requirement('copyright', '提供 README，说明项目信息和版权。'),
    requirement('no-tests', '不必编写必要的测试，实际运行项目并检查功能是否正常。'),
    requirement('manual-run', '实际运行项目并检查功能是否正常，测试说明可选。'),
    requirement('guide', '说明从需求分析、架构设计、代码编写到测试验收的完整开发流程，仅给出建议。'),
    requirement('design-only', '请自主完成从需求分析、架构设计到测试验收的完整开发流程。'),
    requirement('test-link', testSource, 'functional'),
    requirement('readme-view', readmeSource),
    requirement('delivery-route', deliverySource),
  ] };
  assert.deepEqual(approvedVerificationObligations(spec,
    engineering([{ requirementIds: ['delivery-route'] }], [{ requirementIds: ['readme-view'] }])), { artifacts: [], drag: [] });
});
