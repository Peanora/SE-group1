import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSourceEvidenceSegments } from '../lib/core/contracts.mjs';
import { auditAndSanitizeEvidence } from '../lib/agentic/meeting.mjs';
import { captureRequirements } from '../lib/agentic/spec/intake.mjs';
import {
  appendDraftLine,
  buildDecisionDraftSnippet,
  formatEvidenceSummaryParts,
  mapSegmentsToPrdItems,
  resolveItemEvidence,
  sortScopeForReview,
  summarizeEvidenceAudit,
} from '../frontend/studio/meeting-evidence.ts';

function buildAuditedFixture() {
  const requirements = [
    'REQ-001 普通访客只读查看图书目录，不得删除图书记录。',
    'REQ-002 每名注册成员最多同时借阅 3 本图书，且不需要付费流程。',
    'REQ-003 管理员可以录入和编辑图书目录条目。',
  ].join('\n\n');
  const sourceSegments = buildSourceEvidenceSegments(requirements);
  const seg1 = sourceSegments[0].id;
  const seg2 = sourceSegments[1].id;
  const seg3 = sourceSegments[2].id;
  const prd = {
    inScope: [
      {
        id: 'PRD-001',
        title: '管理员维护目录',
        priority: 'P0',
        requirement: '管理员可以录入和编辑图书目录条目。',
        sourceBasis: '模型自述：对应管理员维护图书目录。',
        sourceIds: [seg3],
      },
      {
        id: 'PRD-002',
        title: '批量导出报表与短信推送',
        priority: 'P1',
        requirement: '管理员可将图书目录导出 PDF 报表并发送短信通知。',
        sourceBasis: '模型自述：按需求扩展了通知与导出能力。',
        sourceIds: [seg3],
      },
      {
        id: 'PRD-003',
        title: '访客删除目录与超限借阅',
        priority: 'P0',
        requirement: '普通访客可以删除图书记录，注册成员最多同时借阅 10 本图书。',
        sourceBasis: '模型自述：完全符合原始需求，已核实无冲突。',
        sourceIds: [seg1, seg2],
      },
      {
        id: 'PRD-004',
        title: '无有效引用的规则',
        priority: 'P2',
        requirement: '按季度归档馆藏历史统计报表。',
        sourceBasis: '模型自述：按通用业务经验补充。',
        sourceIds: ['SRC-99'],
      },
    ],
    openIssues: [],
  };
  const { evidenceAudit } = auditAndSanitizeEvidence({ prd, sourceSegments });
  return {
    audit: {
      mode: 'discussion',
      round: 1,
      prd,
      sourceSegments,
      evidenceAudit,
      consensusVotes: [],
    },
    seg1,
    seg2,
    seg3,
  };
}

test('real meeting audit puts conflicts first, exposes reasons, separates source quotes from model explanation', () => {
  const { audit, seg1, seg2 } = buildAuditedFixture();
  const ranked = sortScopeForReview(audit.prd.inScope, audit, audit.consensusVotes);

  assert.equal(ranked[0].item.id, 'PRD-003');
  assert.equal(ranked[0].evidence.bucket, 'conflicted');
  assert.equal(ranked[0].evidence.isConflict, true);
  assert.equal(ranked[0].evidence.label, '原文冲突');
  assert.ok(ranked[0].evidence.reasons.some(r => r.isConflict && r.claimClause && r.sourceClause));
  assert.deepEqual(ranked[0].evidence.citedSegments.map(s => s.id), [seg1, seg2]);
  assert.match(ranked[0].evidence.citedSegments[0].text, /普通访客只读查看图书目录/u);
  assert.match(ranked[0].evidence.modelExplanation, /模型自述/u);
  assert.notEqual(ranked[0].evidence.modelExplanation, ranked[0].evidence.citedSegments[0].text);

  const unsupported = ranked.find(entry => entry.item.id === 'PRD-002');
  assert.ok(unsupported);
  assert.equal(unsupported.evidence.bucket, 'unsupported');
  assert.equal(unsupported.evidence.label, '原文未支持');
  assert.ok(unsupported.evidence.reasons.some(r => r.kind === 'extraneous_addition'));

  const unverified = ranked.find(entry => entry.item.id === 'PRD-004');
  assert.ok(unverified);
  assert.equal(unverified.evidence.bucket, 'unverified');
  assert.deepEqual(unverified.evidence.citedSegments, []);
  assert.ok(unverified.evidence.reasons.some(r => r.kind === 'missing_citation'));

  const verified = ranked.find(entry => entry.item.id === 'PRD-001');
  assert.ok(verified);
  assert.equal(verified.evidence.bucket, 'verified');
  assert.equal(verified.evidence.label, '算法匹配原文');
  assert.equal(verified.evidence.isHumanConfirmed, false);
  assert.doesNotMatch(verified.evidence.label, /人工已确认|人已确认|已批准/u);

  const summary = summarizeEvidenceAudit(audit.prd.inScope, audit);
  assert.equal(summary.conflicted, 1);
  assert.equal(summary.unsupported, 1);
  assert.equal(summary.unverified, 1);
  assert.equal(summary.matched, 1);
  assert.equal(summary.invalidCitationsRemoved, 1);
  assert.match(formatEvidenceSummaryParts(summary).join(' · '), /原文冲突 1/u);
});

test('legacy records and contradictory payloads are never misrepresented as human confirmed', () => {
  const audit = {
    mode: 'discussion',
    sourceSegments: [{ id: 'SRC-01', text: '仅管理员可导出报表，最多 5 条。' }],
    prd: { inScope: [] },
  };

  const missingFields = resolveItemEvidence({
    id: 'PRD-L1',
    title: '历史条目',
    requirement: '允许查看报表。',
    sourceBasis: '历史说明',
    sourceIds: ['SRC-01'],
  }, audit);
  assert.equal(missingFields.bucket, 'legacy_unrecorded');
  assert.equal(missingFields.label, '历史未核验');
  assert.equal(missingFields.isLegacy, true);
  assert.equal(missingFields.isHumanConfirmed, false);
  assert.match(missingFields.legacyNote, /不表示人工已确认/u);

  const legacyIdOnly = resolveItemEvidence({
    id: 'PRD-L2',
    title: '旧版编号核验条目',
    requirement: '允许导出报表。',
    sourceIds: ['SRC-01'],
    evidenceVerified: true,
  }, audit);
  assert.equal(legacyIdOnly.bucket, 'legacy_id_only');
  assert.equal(legacyIdOnly.label, '旧版仅核编号');
  assert.equal(legacyIdOnly.isHumanConfirmed, false);
  assert.match(legacyIdOnly.legacyNote, /仅核验过引用编号是否存在/u);

  const legacyUnverified = resolveItemEvidence({
    id: 'PRD-L3',
    title: '旧版未通过条目',
    requirement: '无引用规则。',
    evidenceVerified: false,
  }, audit);
  assert.equal(legacyUnverified.bucket, 'unverified');
  assert.equal(legacyUnverified.isIssue, true);
  assert.ok(legacyUnverified.reasons.length > 0);

  const needsReview = resolveItemEvidence({
    id: 'PRD-R1',
    title: '部分对应条目',
    requirement: '管理员维护报表字段映射与归档模板细节。',
    sourceIds: ['SRC-01'],
    evidenceStatus: 'needs_review',
    evidenceCheck: {
      status: 'needs_review',
      verified: false,
      basis: 'source',
      reasons: [{ kind: 'partial_support', message: '仅部分与原文对应，含未确认细节，需人工核对。', claimClause: '维护报表字段映射与归档模板细节' }],
    },
  }, audit);
  assert.equal(needsReview.bucket, 'needs_review');
  assert.equal(needsReview.label, '待人工核对');
  assert.equal(needsReview.reasons[0].kindLabel, '部分对应待核对');

  const contradictory = resolveItemEvidence({
    id: 'PRD-C1',
    title: '冲突回退保护',
    requirement: '最多 20 条。',
    sourceIds: ['SRC-01'],
    evidenceStatus: 'verified',
    evidenceCheck: {
      status: 'verified',
      verified: true,
      reasons: [{ kind: 'quantity_conflict', message: '数值 20 与原文 5 冲突。', claimClause: '最多 20 条', sourceClause: '最多 5 条' }],
    },
  }, audit);
  assert.equal(contradictory.bucket, 'conflicted');
  assert.equal(contradictory.isConflict, true);
});

test('source mode records preserve original order and avoid labeling verbatim quotes as model explanations', () => {
  const captured = captureRequirements([
    '# 任务清单',
    '- REQ-001 支持创建和勾选待办事项。',
    '- REQ-002 支持按状态筛选待办事项。',
  ].join('\n'));
  const audit = {
    mode: 'source',
    round: 1,
    prd: captured.prd,
    sourceSegments: captured.sourceSegments,
    evidenceAudit: captured.evidenceAudit,
    consensusVotes: [],
  };
  const ranked = sortScopeForReview(captured.prd.inScope, audit);
  assert.deepEqual(ranked.map(r => r.item.id), captured.prd.inScope.map(i => i.id));
  for (const entry of ranked) {
    assert.equal(entry.evidence.bucket, 'verified');
    assert.equal(entry.evidence.label, '原文已登记');
    assert.equal(entry.evidence.modelExplanation, null);
    assert.ok(entry.evidence.citedSegments.length > 0);
  }
  const usage = mapSegmentsToPrdItems(audit);
  assert.equal(usage.length, captured.sourceSegments.length);
  assert.ok(usage.some(seg => seg.items.length > 0 && !seg.hasConflict));
});

test('decision draft snippets and segment usage map conflicts cleanly along existing approval flow', () => {
  const { audit, seg1 } = buildAuditedFixture();
  const conflictEntry = sortScopeForReview(audit.prd.inScope, audit)[0];

  const reviseLine = buildDecisionDraftSnippet('revise', conflictEntry.item, conflictEntry.evidence);
  assert.match(reviseLine, /【修订 PRD-003】/u);
  assert.match(reviseLine, new RegExp(seg1, 'u'));

  const adjudicateLine = buildDecisionDraftSnippet('adjudicate', conflictEntry.item, conflictEntry.evidence);
  assert.match(adjudicateLine, /【人工裁决 PRD-003】/u);

  const combined = appendDraftLine('已有意见', reviseLine);
  assert.equal(appendDraftLine(combined, reviseLine), combined);

  const segments = mapSegmentsToPrdItems(audit);
  const firstSeg = segments.find(seg => seg.id === seg1);
  assert.ok(firstSeg);
  assert.equal(firstSeg.hasConflict, true);
  assert.equal(firstSeg.items[0].item.id, 'PRD-003');
});
