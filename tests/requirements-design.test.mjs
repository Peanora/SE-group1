import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeBrownfieldNode } from '../lib/agentic/workflow/brownfield-nodes.mjs';
import assert from 'node:assert/strict';
import { toRequirementsSpec, deriveDesign, renderDerivedDesign, specJson } from '../lib/agentic/spec/requirements.mjs';
import { buildSpecMessages } from '../lib/agentic/prompts/spec.mjs';
import { registerMeetingArtifacts, buildMeetingHandoff } from '../lib/agentic/nodes/meeting-evidence.mjs';
import { createPipelineTracer, digestText } from '../lib/agentic/context.mjs';
import { normalizeModeratorOutput } from '../lib/agentic/meeting.mjs';

function meeting() {
  const prd = {
    projectTitle: '文稿协作', executiveSummary: '登记与校对文稿。', roles: ['作者', '校对员'],
    inScope: [
      { id: 'PRD-008', title: '提交文稿', requirement: '作者可提交初稿', sourceIds: ['SRC-09'], priority: 'P0' },
      { id: 'PRD-003', title: '校对', requirement: '校对员可批注', sourceIds: ['SRC-03'] },
    ],
    personas: [{ id: 'PER-01', name: '撰稿人', role: '作者' }],
    scenarios: [{ id: 'SCN-003', title: '发稿', personaId: 'PER-01', relatedPrdIds: ['PRD-008'], steps: ['填写标题', '保存'], expectedOutcome: '作者可查看稿件' }],
    nonFunctionalRequirements: [{ id: 'NFR-009', category: 'performance', requirement: '一次可展示 20 篇', metric: '20 篇' }],
    acceptanceCriteria: [{ id: 'AC-007', given: '文稿为空', when: '提交', then: '拒绝并提示' }],
    outOfScope: ['自动发布'], decisions: [], openIssues: [],
  };
  return { prd, prdHash: digestText(JSON.stringify(prd)), round: 2, prdMarkdown: '# 文稿协作' };
}

test('SRS alone generates the same logical design offline, linked by IDs and free of guessed interfaces', () => {
  const source = meeting();
  const srs = toRequirementsSpec(source);
  const design = deriveDesign(JSON.parse(JSON.stringify(srs)));
  assert.deepEqual(design, deriveDesign(srs));
  assert.deepEqual(design.modules.map(m => m.prdId), ['PRD-008', 'PRD-003']);
  assert.deepEqual(design.interactions[0].moduleIds, [design.modules[0].id]);
  assert.deepEqual(design.interactions[0].steps, ['填写标题', '保存']);
  assert.equal(design.contracts[0].postcondition, '拒绝并提示');
  assert.equal(design.constraints[0].metric, '20 篇');
  assert.deepEqual(design.exclusions, ['自动发布']);
  assert.doesNotMatch(JSON.stringify(design), /P95|\/api\/|REQ-008/u);
  assert.match(renderDerivedDesign(design), /校对员可批注/u);
  const changed = structuredClone(srs);
  changed.functional[0].requirement = '只读';
  assert.equal(deriveDesign(changed).modules[0].responsibility, '只读');
  assert.equal(source.prd.inScope[0].requirement, '作者可提交初稿');
});

test('invalid and ambiguous requirements do not silently become valid design links', () => {
  const srs = toRequirementsSpec(meeting());
  assert.throws(() => deriveDesign({}), /SRS|需求规格/u);
  assert.throws(() => deriveDesign({ ...srs, functional: [] }), /功能需求/u);
  assert.throws(() => deriveDesign({ ...srs, functional: [...srs.functional, srs.functional[0]] }), /重复/u);
  assert.throws(() => deriveDesign({ ...srs, acceptance: [{ id: 'AC-001', then: [] }] }), /AC-001/u);
  assert.throws(() => deriveDesign({ ...srs, scenarios: [{ ...srs.scenarios[0], title: {} }] }), /SCN-003/u);
  assert.throws(() => deriveDesign({ ...srs, decisions: [null] }), /decisions/u);
  srs.scenarios[0].relatedPrdIds = ['PRD-333'];
  const design = deriveDesign(srs);
  assert.deepEqual(design.interactions[0].moduleIds, []);
  assert.match(design.unresolved.join(' '), /PRD-333/u);
});

test('explicit SRS references generate service boundaries, shared modules and per-module checks', () => {
  const { prd } = meeting();
  prd.scenarios.push({ ...prd.scenarios[0], id: 'SCN-011', relatedPrdIds: ['PRD-008', 'PRD-003'] });
  prd.acceptanceCriteria[0].relatedPrdIds = ['PRD-008', 'PRD-404'];
  prd.nonFunctionalRequirements[0].relatedPrdIds = ['PRD-003'];
  const srs = toRequirementsSpec({ prd: normalizeModeratorOutput(prd, '一次可展示 20 篇') });
  const design = deriveDesign(srs);
  assert.equal(design.services.length, 2);
  assert.deepEqual(design.modules[0].serviceIds, ['SVC-SCN-003', 'SVC-SCN-011']);
  assert.deepEqual(design.modules[0].acceptanceIds, ['AC-007']);
  assert.deepEqual(design.modules[1].qualityIds, ['NFR-009']);
  assert.deepEqual(design.modules[1].acceptanceIds, []);
  assert.deepEqual(design.services[1].requires, ['MOD-PRD-008', 'MOD-PRD-003']);
  assert.deepEqual(design.services[1].entry, { personaId: 'PER-01', role: '作者', context: '' });
  assert.match(design.unresolved.join(' '), /PRD-404/u);
  const markdown = renderDerivedDesign(design);
  assert.match(markdown, /AC-007.*MOD-PRD-008/u);
  assert.match(markdown, /NFR-009.*MOD-PRD-003/u);
});

test('meeting handoff supplies the archived SRS as the source of design modules', () => {
  const m = meeting();
  const tracer = createPipelineTracer();
  registerMeetingArtifacts(tracer, m);
  const file = tracer.listArtifacts().find(a => a.name === 'srs.json');
  assert.ok(file);
  const handoff = buildMeetingHandoff({ effectiveRequirements: '原文' }, m, '交接');
  assert.equal(handoff.artifactHashes['srs.json'], digestText(file.content));
  const design = deriveDesign(JSON.parse(file.content));
  const input = buildSpecMessages({ meeting: m, requirements: '原文' })[1].content;
  assert.ok(input.includes(design.modules[0].id));
  assert.match(input, /PRD-008/u);
  assert.match(input, /原文/u);
  assert.equal(input.split('作者可提交初稿').length - 1, 1);
});

test('CLI converts an exported SRS in isolation to identical design files, including UTF-8 BOM input', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'taskflow-srs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/derive-design.mjs', import.meta.url));
  const srs = toRequirementsSpec(meeting());
  const design = deriveDesign(srs);
  await writeFile(join(dir, '需求 规格.json'), '\uFEFF' + specJson(srs));
  for (const [format, expected] of [['--json', specJson(design)], ['--markdown', renderDerivedDesign(design)]]) {
    const output = execFileSync(process.execPath, [script, '需求 规格.json', format], { cwd: dir, encoding: 'utf8' });
    assert.equal(output, expected);
  }
});

test('changing a scenario in the offline example updates shared service dependencies only', async () => {
  const file = new URL('../examples/periodical.srs.json', import.meta.url);
  const srs = JSON.parse(await readFile(file, 'utf8'));
  const before = deriveDesign(srs);
  srs.scenarios[1].relatedPrdIds.push('PRD-012');
  const after = deriveDesign(srs);
  assert.deepEqual(before.services[0], after.services[0]);
  assert.deepEqual(after.services[1].requires, [...before.services[1].requires, 'MOD-PRD-012']);
  assert.deepEqual(after.modules.find(m => m.prdId === 'PRD-012').serviceIds, ['SVC-SCN-001', 'SVC-SCN-002']);
  assert.deepEqual(before.contracts, after.contracts);
});

test('the repository workflow consumes the same versioned logical design before the detailed design call', async () => {
  const m = meeting();
  const tracer = createPipelineTracer();
  registerMeetingArtifacts(tracer, m);
  const files = () => new Map(tracer.listArtifacts().map(item => [item.name, item]));
  let calls = 0;
  const ctx = {
    state: { meeting: m }, run: {}, tracer, receipts: [], requirements: '作者可提交初稿', ac: new AbortController(),
    resolveLlm: () => ({ chat({ messages }) {
      calls++;
      assert.ok(files().has('design-base.json'));
      assert.match(messages[1].content, /MOD-PRD-008/u);
      const requirements = [{ id: 'REQ-001', prdId: 'PRD-008', title: '保存初稿', description: '作者可提交初稿' }];
      return { content: JSON.stringify({ title: '文稿协作', requirements }) };
    } }),
  };
  await executeBrownfieldNode('spec', {}, ctx);
  assert.equal(calls, 1);
  const data = JSON.parse(files().get('spec.json').content);
  assert.equal(data.designBasis.sha256, files().get('design-base.json').sha256);
  assert.deepEqual(data.designBasis.links[0].requirementIds, ['REQ-001']);
  assert.match(files().get('spec.md').content, /PRD-008 → MOD-PRD-008 → REQ-001/u);
  assert.equal(ctx.state.specHash, ctx.run.specRevision);
  ctx.state.meeting = { ...m, round: 3 };
  await assert.rejects(executeBrownfieldNode('spec', {}, ctx), /需求规格与当前会议基线不符/u);
  assert.equal(calls, 1, 'a changed baseline is detected before a model can be called');
});
