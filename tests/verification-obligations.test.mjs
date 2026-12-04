import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedVerificationObligations, verifiedDragResultId } from '../lib/verification-obligations.mjs';
import { normalizeBrowserScenario } from '../lib/browser-scenario-contract.mjs';
import { describeBrowserDragTargetGaps, repairBrowserDragTargetProof } from '../lib/browser-scenario-repair.mjs';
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

test('a source split across directory structure and module separation retains both repository proofs', () => {
  const directory = requirement('directory', '保持清晰的项目目录结构');
  const boundaries = requirement('boundaries', '合理划分模块，避免代码过度耦合。');
  const spec = { requirements: [directory, boundaries, requirement('readme', readmeSource),
    requirement('interface', '保持清晰的项目目录结构页面，允许用户查看项目文件。'),
    requirement('runtime', '实际启动应用并检查项目功能。'),
  ] };
  const artifacts = approvedVerificationObligations(spec, engineering()).artifacts;
  assert.deepEqual(artifacts.map(({ requirementIds, artifact }) => [requirementIds[0], artifact.kind]), [
    ['directory', 'layout'], ['boundaries', 'layout'], ['readme', 'readme'],
  ]);
  assert.deepEqual(approvedVerificationObligations({ requirements: [directory, boundaries] }, engineering()).artifacts, []);
});

test('a capped browser draft with a proven source names the missing exact drag readbacks without granting proof', () => {
  const requirementIds = ['R-003'];
  const step = (id, op, fields) => ({ id, op, session: 'owner', requirementIds, ...fields });
  const load = step('load-board', 'goto', { path: '/board' });
  const start = step('original-card', 'containsItem', { testId: 'column-todo', itemTestId: 'card', value: 'Beta 设计' });
  const move = step('move-card', 'drag', { testId: 'card', targetTestId: 'drop-in-progress', sourceText: 'Beta 设计' });
  const result = step('moved-card', 'containsItem', { testId: move.targetTestId, itemTestId: move.testId, value: move.sourceText });
  const normalize = steps => normalizeBrowserScenario({ version: 1, sessions: ['owner'], steps }, requirementIds);
  const mapping = { views: [{ path: '/board', requirementIds, selectors: [
    { testId: 'column-todo', role: 'list' }, { testId: 'card', role: 'listitem' }, { testId: 'drop-in-progress', role: 'region' },
  ] }] };
  const stepLimit = 60;
  const prefix = [load, ...Array.from({ length: stepLimit - 3 }, (_, index) => step(`ready-${index}`, 'visible', { testId: 'column-todo', value: true })), start];
  const capped = normalize([...prefix, move]);
  const requirements = [{ id: requirementIds[0], text: '拖拽切换任务状态\n刷新页面后，任务仍处于切换后的状态。' }];
  const [hint] = describeBrowserDragTargetGaps(capped, mapping, requirementIds, { requirements, stepLimit });
  assert.match(hint, /owner.*\/board.*original-card.*move-card.*R-003/u);
  assert.match(hint, /预留 4 步.*containsItem \{testId:"drop-in-progress",itemTestId:"card",value:"Beta 设计"\}.*goto \/board.*60\/60.*至少 3 步/u);
  assert.equal(verifiedDragResultId(capped, requirementIds[0]), null);
  assert.equal(repairBrowserDragTargetProof(capped, mapping, requirementIds, stepLimit), capped);
  const short = normalize([load, start, move]);
  assert.equal(repairBrowserDragTargetProof(short, mapping, requirementIds, stepLimit), short);
  const [withoutPersistence] = describeBrowserDragTargetGaps(short, mapping, requirementIds, { stepLimit });
  assert.match(withoutPersistence, /预留 2 步/u);
  assert.doesNotMatch(withoutPersistence, /goto|腾出/u);
  const [resetRequired] = describeBrowserDragTargetGaps(short, mapping, requirementIds,
    { stepLimit, requirements: [{ id: requirementIds[0], text: '刷新后不再保留拖拽状态。' }] });
  assert.match(resetRequired, /预留 2 步/u);

  const approvedResult = normalize([load, start, move, result]);
  assert.equal(verifiedDragResultId(approvedResult, requirementIds[0]), result.id);
  const edit = step('edit-card', 'click', { testId: 'edit', itemTestId: move.testId, sourceText: move.sourceText });
  for (const draft of [approvedResult, normalize([load, start, { ...move, expect: 'stay' }]),
    normalize([load, { ...start, value: 'Different card' }, move]), normalize([load, start, { ...move, targetTestId: 'unapproved' }]),
    normalize([load, start, edit, move])]) {
    assert.deepEqual(describeBrowserDragTargetGaps(draft, mapping, requirementIds, { requirements, stepLimit }), []);
  }
});
