import { sourceLinks } from './source-links.mjs';
import { digestText } from '../context.mjs';
import { deriveDesign, specJson, toRequirementsSpec } from './requirements.mjs';

export function deriveBaseline(tracer, meeting) {
  if (!meeting?.prd) return null;
  const source = specJson(toRequirementsSpec(meeting));
  const artifact = tracer.listArtifacts().find(a => a.name === 'srs.json');
  if (artifact && artifact.content !== source) throw new Error('需求规格与当前会议基线不符，请先核对需求版本。');
  const design = deriveDesign(JSON.parse(artifact?.content ?? source));
  tracer.registerArtifact({
    nodeId: 'spec', name: 'design-base.json', kind: 'json', title: '程序生成的逻辑设计',
    content: specJson(design),
  });
  tracer.log('spec', 'info', 'derived_design', '根据需求规格生成 ' + design.modules.length +
    ' 个逻辑模块、' + design.interactions.length + ' 条交互流程、' + design.contracts.length + ' 条行为契约。');
  return design;
}

export function bindDesign(result, design) {
  if (!design) return;
  if (design.source.mode === 'source') {
    const anchored = new Map(design.modules.filter(m => m.originalReqId).map(m => [m.originalReqId, m.prdId]));
    const clauses = design.modules.map(m => ({ id: m.prdId, originalReqId: m.originalReqId, requirement: m.sourceBasis }));
    const exact = sourceLinks(clauses, result.spec.requirements);
    for (const req of result.spec.requirements) {
      if (anchored.has(req.id)) req.prdId = anchored.get(req.id);
      else if (exact.has(req.id)) req.prdId = exact.get(req.id);
    }
  }
  const links = design.modules.map(({ id, prdId }) => ({
    moduleId: id, prdId,
    requirementIds: result.spec.requirements.filter(req => req.prdId === prdId).map(req => req.id),
  }));
  result.spec.designBasis = { sha256: digestText(specJson(design)), links };
  result.specHash = digestText(JSON.stringify(result.spec));
  result.specMarkdown += '\n## 需求规格与设计条款对照\n\n' + links.map(row =>
    '- ' + row.prdId + ' → ' + row.moduleId + ' → ' + (row.requirementIds.join('、') || '待核对')
  ).join('\n') + '\n';
}
