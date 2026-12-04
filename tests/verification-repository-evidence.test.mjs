import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedRepositoryObligations } from '../lib/verification-repository-evidence.mjs';
import { approvedVerificationObligations } from '../lib/verification-obligations.mjs';
import { normalizeVerificationArtifact } from '../lib/verification-artifacts.mjs';

const calculator = '帮我写一个简单的四则运算计算器';
const requirement = (id, title, description, acceptance, extras = {}) => ({ id, title, description, acceptance,
  sourceQuote: calculator, kind: 'functional', ...extras });
const layout = requirement('R-002', '交付完整的项目目录与模块布局', '运算逻辑与界面独立成模块。', [
  '项目包含前端页面文件、后端服务文件与运算逻辑模块，各自位于明确的目录或文件。',
]);
const tests = requirement('R-003', '提供必要测试并实际运行验证', '为核心运算编写必要测试，并实际执行测试。', [
  '存在覆盖加、减、乘、除的测试用例。', '可执行测试命令并全部通过。',
]);
const readme = requirement('R-004', '提供 README 使用文档', '编写 README，说明项目用途、目录结构、安装与启动方式。', [
  'README 说明如何安装依赖并启动项目。',
]);
const engineering = (routes = [], views = []) => ({ proposal: { routes, views, tasks: [
  { writePaths: ['src/app.mjs', 'src/calculate.mjs', 'public/index.html', 'public/calculator.js'] },
  { writePaths: ['README.md', 'tests/calc.test.mjs', 'src/calculate.mjs', 'tests/fixtures/example.mjs', 'docs/notes.md'] },
] } });

test('standalone approved repository requirements produce sorted runnable artifacts for the calculator', () => {
  const spec = { requirements: [layout, tests, readme] };
  const current = engineering();
  const result = approvedRepositoryObligations(spec, current);
  assert.deepEqual(result, { drag: [], artifacts: [
    { id: 'source-proof-1', type: 'artifact', requirementIds: [layout.id], dependsOn: [],
      artifact: { kind: 'layout', readme: 'README.md', paths: ['public/calculator.js', 'public/index.html', 'src/app.mjs', 'src/calculate.mjs'] } },
    { id: 'source-proof-2', type: 'artifact', requirementIds: [tests.id], dependsOn: [],
      artifact: { kind: 'node-tests', paths: ['tests/calc.test.mjs'] } },
    { id: 'source-proof-3', type: 'artifact', requirementIds: [readme.id], dependsOn: [],
      artifact: { kind: 'readme', path: 'README.md' } },
  ] });
  for (const step of result.artifacts) assert.deepEqual(normalizeVerificationArtifact(step.artifact), step.artifact);
  const preplanning = approvedRepositoryObligations(spec, { proposal: { routes: [], views: [], tasks: [] } });
  assert.deepEqual(preplanning.artifacts.map(step => [step.requirementIds[0], step.artifact.kind]),
    [['R-002', 'layout'], ['R-003', 'node-tests'], ['R-004', 'readme']]);
});

test('a layout needs a fixed source of README evidence, and legacy evidence and drag IDs are preserved', () => {
  const drag = requirement('drag', '拖拽换列', '跨列移动任务。', ['任务卡片出现在新列。']);
  const originalReadme = requirement('original-readme', '交付约定', '提供使用说明。', ['核对约定。'],
    { kind: 'constraint', sourceQuote: '提供 README，说明项目结构、技术选型和启动方式。' });
  const project = engineering([], [{ requirementIds: [drag.id] }]);
  assert.deepEqual(approvedRepositoryObligations({ requirements: [layout] }, project), { artifacts: [], drag: [] });
  const explicit = { ...layout, acceptance: ['在 README 中列出实际目录和模块。'] };
  assert.equal(approvedRepositoryObligations({ requirements: [explicit] }, project).artifacts[0].artifact.kind, 'layout');
  const spec = { requirements: [layout, originalReadme, drag] };
  const legacy = approvedVerificationObligations(spec, project);
  const result = approvedRepositoryObligations(spec, project);
  assert.deepEqual(result.artifacts[0], legacy.artifacts[0]);
  assert.equal(result.artifacts[1].id, 'source-proof-2');
  assert.deepEqual(result.artifacts[1].requirementIds, [layout.id]);
  assert.deepEqual(result.drag, [drag.id]);
});

test('runtime operations, mapped requirements, optional docs and test references stay outside artifact proof', () => {
  const spec = { requirements: [
    tests, readme, layout,
    requirement('run-tests-ui', '提供必要测试并实际运行验证', '用户可以通过管理页面运行测试。', ['点击运行按钮后可查看测试结果。']),
    requirement('preview', '提供 README 使用文档预览', '根据目录和启动说明生成可预览文档。', ['预览展示启动说明。']),
    requirement('test-reference', '计算时显示测试参考值', '运算界面显示项目的测试命令。', ['可执行测试命令并全部通过。']),
    requirement('optional-docs', '提供 README 使用文档', 'README 为可选，后续补充启动说明。', ['保留启动命令占位。']),
    requirement('suggestion', '提供必要测试', '项目可包含测试示例。', ['列出建议的测试文件。']),
  ] };
  const actual = approvedRepositoryObligations(spec, engineering([{ requirementIds: [tests.id] }], [{ requirementIds: [readme.id, layout.id] }]));
  assert.deepEqual(actual, { artifacts: [], drag: [] });
});

test('source-split directory and module constraints keep their ordered proof IDs', () => {
  const constraint = (id, sourceQuote) => requirement(id, '交付约定', '保留原文承诺。', ['和原文核对。'], { kind: 'constraint', sourceQuote });
  const directory = constraint('directory', '保持清晰的项目目录结构');
  const boundaries = constraint('boundaries', '合理划分模块，避免代码过度耦合。');
  const originalReadme = constraint('readme', '提供 README，说明项目结构、技术选型和启动方式。');
  const standaloneTest = constraint('tests', '编写必要的测试，实际运行项目并检查功能是否正常。');
  const spec = { requirements: [directory, boundaries, standaloneTest, originalReadme,
    constraint('interface', '保持清晰的项目目录结构页面，允许用户查看项目文件。'),
    constraint('runtime', '实际启动应用并检查项目功能。'),
  ] };
  const articulate = ({ artifacts }) => artifacts.map(({ id, requirementIds, artifact }) => [id, requirementIds[0], artifact.kind]);
  assert.deepEqual(articulate(approvedRepositoryObligations(spec, engineering())), [
    ['source-proof-1', 'directory', 'layout'], ['source-proof-2', 'boundaries', 'layout'],
    ['source-proof-3', 'tests', 'node-tests'], ['source-proof-4', 'readme', 'readme'],
  ]);
  assert.deepEqual(articulate(approvedRepositoryObligations({ requirements: [directory, boundaries] }, engineering())), []);
  assert.deepEqual(articulate(approvedRepositoryObligations(spec, engineering([], [{ requirementIds: [directory.id] }]))), [
    ['source-proof-1', 'boundaries', 'layout'], ['source-proof-2', 'tests', 'node-tests'], ['source-proof-3', 'readme', 'readme'],
  ]);
});
