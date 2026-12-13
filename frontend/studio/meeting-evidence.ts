import type {
  ConsensusVote,
  EvidenceAuditItemResult,
  EvidenceCheckReason,
  EvidenceReasonKind,
  EvidenceStatus,
  MeetingAuditInfo,
  MeetingPrdItem,
} from './types';

export type EvidenceBucket =
  | 'conflicted'
  | 'unsupported'
  | 'needs_review'
  | 'unverified'
  | 'verified'
  | 'legacy_id_only'
  | 'legacy_unrecorded';

export type EvidenceTone = 'conflict' | 'unsupported' | 'review' | 'matched' | 'legacy';

export interface ResolvedEvidenceReason {
  kind: EvidenceReasonKind;
  kindLabel: string;
  isConflict: boolean;
  message: string;
  claimClause: string | null;
  sourceClause: string | null;
}

export interface ResolvedCitedSegment {
  id: string;
  text: string | null;
}

export interface ResolvedItemEvidence {
  bucket: EvidenceBucket;
  rawStatus: EvidenceStatus | null;
  label: string;
  tone: EvidenceTone;
  isIssue: boolean;
  isConflict: boolean;
  isLegacy: boolean;
  isHumanConfirmed: false;
  basis: string | null;
  basisLabel: string | null;
  priorityRank: number;
  reasons: ResolvedEvidenceReason[];
  citedSegments: ResolvedCitedSegment[];
  modelExplanation: string | null;
  legacyNote: string | null;
}

export interface EvidenceAuditSummary {
  total: number;
  conflicted: number;
  unsupported: number;
  needsReview: number;
  unverified: number;
  issueTotal: number;
  matched: number;
  legacyIdOnly: number;
  legacyUnrecorded: number;
  legacyTotal: number;
  hasAuditData: boolean;
  invalidCitationsRemoved: number;
}

export interface RankedScopeEntry {
  item: MeetingPrdItem;
  evidence: ResolvedItemEvidence;
  vote?: ConsensusVote;
  originalIndex: number;
}

export interface SourceSegmentUsage {
  id: string;
  text: string;
  items: { item: MeetingPrdItem; evidence: ResolvedItemEvidence }[];
  hasConflict: boolean;
  hasIssue: boolean;
}

const CONFLICT_KINDS = new Set<string>([
  'polarity_conflict',
  'permission_conflict',
  'actor_conflict',
  'quantity_conflict',
  'scope_conflict',
  'order_conflict',
]);

const REASON_LABELS: Record<string, string> = {
  polarity_conflict: '极性冲突',
  permission_conflict: '权限越界',
  actor_conflict: '角色冲突',
  quantity_conflict: '数值/边界冲突',
  scope_conflict: '数据范围冲突',
  order_conflict: '处理顺序冲突',
  extraneous_addition: '原文未提能力',
  unsupported_intent: '缺少原文支持',
  partial_support: '部分对应待核对',
  missing_citation: '缺少原文编号',
};

const BASIS_LABELS: Record<string, string> = {
  source: '引用原文',
  revision: '修订意见',
  source_and_revision: '引用原文与修订意见',
};

function cleanString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function reasonPriority(kind: string): number {
  if (CONFLICT_KINDS.has(kind)) return 0;
  if (kind === 'extraneous_addition' || kind === 'unsupported_intent') return 1;
  if (kind === 'partial_support') return 2;
  if (kind === 'missing_citation') return 3;
  return 4;
}

export function reasonKindLabel(kind: string): string {
  return REASON_LABELS[kind] || '待核对';
}

function normalizeReasons(rawReasons?: EvidenceCheckReason[] | null): ResolvedEvidenceReason[] {
  if (!Array.isArray(rawReasons)) return [];
  return rawReasons
    .filter(r => r && typeof r === 'object')
    .map(r => {
      const kind = cleanString(r.kind) || 'needs_review';
      const message = cleanString(r.message) || reasonKindLabel(kind);
      return {
        kind,
        kindLabel: reasonKindLabel(kind),
        isConflict: CONFLICT_KINDS.has(kind),
        message,
        claimClause: cleanString(r.claimClause),
        sourceClause: cleanString(r.sourceClause),
      };
    })
    .sort((a, b) => reasonPriority(a.kind) - reasonPriority(b.kind));
}

function findAuditItemResult(item: MeetingPrdItem, audit?: MeetingAuditInfo | null): EvidenceAuditItemResult | null {
  const list = audit?.evidenceAudit?.itemResults;
  if (!Array.isArray(list)) return null;
  return list.find(entry => entry && entry.prdId === item.id) ?? null;
}

function deriveBucketFromStatus(
  rawStatus: EvidenceStatus | null,
  reasons: ResolvedEvidenceReason[],
  evidenceVerified: boolean | undefined,
  hasSemanticCheck: boolean,
): EvidenceBucket {
  if (reasons.some(r => r.isConflict) || rawStatus === 'conflicted') return 'conflicted';
  if (
    reasons.some(r => r.kind === 'extraneous_addition' || r.kind === 'unsupported_intent')
    || rawStatus === 'unsupported'
  ) {
    return 'unsupported';
  }
  if (rawStatus === 'needs_review' || rawStatus === 'inferred' || reasons.some(r => r.kind === 'partial_support')) {
    return 'needs_review';
  }
  if (rawStatus === 'unverified' || reasons.some(r => r.kind === 'missing_citation')) return 'unverified';
  if (rawStatus === 'verified') return 'verified';
  if (evidenceVerified === false) return 'unverified';
  if (evidenceVerified === true) return hasSemanticCheck ? 'verified' : 'legacy_id_only';
  return 'legacy_unrecorded';
}

function bucketDisplay(bucket: EvidenceBucket, rawStatus: EvidenceStatus | null, isSourceMode: boolean): {
  label: string;
  tone: EvidenceTone;
  priorityRank: number;
  legacyNote: string | null;
} {
  switch (bucket) {
    case 'conflicted':
      return { label: '原文冲突', tone: 'conflict', priorityRank: 0, legacyNote: null };
    case 'unsupported':
      return { label: '原文未支持', tone: 'unsupported', priorityRank: 1, legacyNote: null };
    case 'needs_review':
      return {
        label: rawStatus === 'inferred' ? '待核对（推断）' : '待人工核对',
        tone: 'review',
        priorityRank: 2,
        legacyNote: null,
      };
    case 'unverified':
      return { label: '缺少原文依据', tone: 'review', priorityRank: 3, legacyNote: null };
    case 'verified':
      return {
        label: isSourceMode ? '原文已登记' : '算法匹配原文',
        tone: 'matched',
        priorityRank: 5,
        legacyNote: null,
      };
    case 'legacy_id_only':
      return {
        label: isSourceMode ? '原文已登记' : '旧版仅核编号',
        tone: 'legacy',
        priorityRank: 4,
        legacyNote: isSourceMode
          ? null
          : '该历史记录仅核验过引用编号是否存在，未执行语义冲突与支持检查，也不表示人工已确认。',
      };
    default:
      return {
        label: '历史未核验',
        tone: 'legacy',
        priorityRank: 4,
        legacyNote: '该历史记录未保存证据核验字段，未自动核验，也不表示人工已确认。',
      };
  }
}

function resolveCitedSegments(
  item: MeetingPrdItem,
  itemResult: EvidenceAuditItemResult | null,
  audit?: MeetingAuditInfo | null,
): ResolvedCitedSegment[] {
  const rawIds = item.sourceIds?.length
    ? item.sourceIds
    : item.evidenceCheck?.citedSourceIds?.length
      ? item.evidenceCheck.citedSourceIds
      : itemResult?.citedSourceIds ?? [];
  const uniqueIds = [...new Set(rawIds.map(id => String(id || '').trim()).filter(Boolean))];
  const segMap = new Map((audit?.sourceSegments ?? []).map(seg => [seg.id, seg.text]));
  return uniqueIds.map(id => ({ id, text: segMap.has(id) ? (segMap.get(id) ?? null) : null }));
}

function resolveModelExplanation(
  item: MeetingPrdItem,
  citedSegments: ResolvedCitedSegment[],
  isSourceMode: boolean,
): string | null {
  const explanation = cleanString(item.sourceBasis);
  if (!explanation) return null;
  if (!isSourceMode) return explanation;
  const reqText = cleanString(item.requirement);
  if (explanation === reqText) return null;
  if (citedSegments.length === 1 && explanation === cleanString(citedSegments[0].text)) return null;
  return explanation;
}

export function resolveItemEvidence(item: MeetingPrdItem, audit?: MeetingAuditInfo | null): ResolvedItemEvidence {
  const isSourceMode = audit?.mode === 'source';
  const itemResult = findAuditItemResult(item, audit);
  const rawStatus = cleanString(item.evidenceStatus)
    ?? cleanString(item.evidenceCheck?.status)
    ?? cleanString(itemResult?.status);
  const hasSemanticCheck = Boolean(item.evidenceCheck || item.evidenceStatus || itemResult);
  let reasons = normalizeReasons(item.evidenceCheck?.reasons);
  const bucket = deriveBucketFromStatus(rawStatus, reasons, item.evidenceVerified, hasSemanticCheck);

  if (!reasons.length && bucket === 'unverified') {
    reasons = [{
      kind: 'missing_citation',
      kindLabel: reasonKindLabel('missing_citation'),
      isConflict: false,
      message: '未通过原文引用核验或缺少有效的原文 SRC 编号，请对照原文复核。',
      claimClause: null,
      sourceClause: null,
    }];
  } else if (!reasons.length && itemResult?.reasonKinds?.length && bucket !== 'verified') {
    reasons = itemResult.reasonKinds
      .map(kind => ({
        kind,
        kindLabel: reasonKindLabel(kind),
        isConflict: CONFLICT_KINDS.has(kind),
        message: `${reasonKindLabel(kind)}，请对照引用原文核对。`,
        claimClause: null,
        sourceClause: null,
      }))
      .sort((a, b) => reasonPriority(a.kind) - reasonPriority(b.kind));
  }

  const display = bucketDisplay(bucket, rawStatus, isSourceMode);
  const basis = cleanString(item.evidenceCheck?.basis) ?? cleanString(itemResult?.basis);
  const citedSegments = resolveCitedSegments(item, itemResult, audit);
  const modelExplanation = resolveModelExplanation(item, citedSegments, isSourceMode);

  return {
    bucket,
    rawStatus,
    label: display.label,
    tone: display.tone,
    isIssue: bucket === 'conflicted' || bucket === 'unsupported' || bucket === 'needs_review' || bucket === 'unverified',
    isConflict: bucket === 'conflicted',
    isLegacy: bucket === 'legacy_id_only' || bucket === 'legacy_unrecorded',
    isHumanConfirmed: false,
    basis,
    basisLabel: basis ? (BASIS_LABELS[basis] ?? null) : null,
    priorityRank: display.priorityRank,
    reasons,
    citedSegments,
    modelExplanation,
    legacyNote: display.legacyNote,
  };
}

export function sortScopeForReview(
  items: MeetingPrdItem[],
  audit?: MeetingAuditInfo | null,
  consensusVotes: ConsensusVote[] = [],
): RankedScopeEntry[] {
  const voteById = new Map(consensusVotes.map(v => [v.prdId, v]));
  return items
    .map((item, originalIndex) => {
      const evidence = resolveItemEvidence(item, audit);
      const vote = voteById.get(item.id);
      return { item, evidence, vote, originalIndex };
    })
    .sort((a, b) => {
      const rankA = a.evidence.isIssue ? a.evidence.priorityRank : a.vote?.hasOpposition ? 4 : a.evidence.priorityRank + 1;
      const rankB = b.evidence.isIssue ? b.evidence.priorityRank : b.vote?.hasOpposition ? 4 : b.evidence.priorityRank + 1;
      if (rankA !== rankB) return rankA - rankB;
      return a.originalIndex - b.originalIndex;
    });
}

export function summarizeEvidenceAudit(
  items: MeetingPrdItem[],
  audit?: MeetingAuditInfo | null,
): EvidenceAuditSummary {
  let conflicted = 0;
  let unsupported = 0;
  let needsReview = 0;
  let unverified = 0;
  let matched = 0;
  let legacyIdOnly = 0;
  let legacyUnrecorded = 0;

  for (const item of items) {
    const ev = resolveItemEvidence(item, audit);
    if (ev.bucket === 'conflicted') conflicted += 1;
    else if (ev.bucket === 'unsupported') unsupported += 1;
    else if (ev.bucket === 'needs_review') needsReview += 1;
    else if (ev.bucket === 'unverified') unverified += 1;
    else if (ev.bucket === 'verified') matched += 1;
    else if (ev.bucket === 'legacy_id_only') legacyIdOnly += 1;
    else legacyUnrecorded += 1;
  }

  const issueTotal = conflicted + unsupported + needsReview + unverified;
  const legacyTotal = legacyIdOnly + legacyUnrecorded;
  const hasAuditData = Boolean(
    audit?.evidenceAudit
    || items.some(item => Boolean(item.evidenceStatus || item.evidenceCheck)),
  );

  return {
    total: items.length,
    conflicted,
    unsupported,
    needsReview,
    unverified,
    issueTotal,
    matched,
    legacyIdOnly,
    legacyUnrecorded,
    legacyTotal,
    hasAuditData,
    invalidCitationsRemoved: audit?.evidenceAudit?.invalidCitationsRemoved ?? 0,
  };
}

export function formatEvidenceSummaryParts(summary: EvidenceAuditSummary): string[] {
  const parts: string[] = [];
  if (summary.conflicted > 0) parts.push(`原文冲突 ${summary.conflicted}`);
  if (summary.unsupported > 0) parts.push(`原文未支持 ${summary.unsupported}`);
  if (summary.needsReview > 0) parts.push(`待人工核对 ${summary.needsReview}`);
  if (summary.unverified > 0) parts.push(`缺少原文依据 ${summary.unverified}`);
  if (summary.matched > 0) parts.push(`算法匹配 ${summary.matched}`);
  if (summary.legacyUnrecorded > 0) parts.push(`历史未核验 ${summary.legacyUnrecorded}`);
  if (summary.legacyIdOnly > 0) parts.push(`旧版仅核编号 ${summary.legacyIdOnly}`);
  return parts;
}

export function buildDecisionDraftSnippet(
  mode: 'revise' | 'adjudicate',
  item: MeetingPrdItem,
  evidence: ResolvedItemEvidence,
): string {
  const citeText = evidence.citedSegments.length
    ? evidence.citedSegments.map(s => s.id).join('/')
    : '原始需求原文';
  const topReason = evidence.reasons[0];
  const reasonHint = topReason ? topReason.message : evidence.label;
  if (mode === 'revise') {
    return `【修订 ${item.id}】${item.title}（${evidence.label}）：请对照 ${citeText} 修正——${reasonHint}`;
  }
  return `【人工裁决 ${item.id}】${item.title}（${evidence.label}）：已对照 ${citeText}，决定：`;
}

export function appendDraftLine(current: string, line: string): string {
  const trimmedLine = line.trim();
  if (!trimmedLine) return current;
  const trimmedCurrent = current.trim();
  if (!trimmedCurrent) return trimmedLine;
  if (trimmedCurrent.includes(trimmedLine)) return current;
  return `${trimmedCurrent}\n${trimmedLine}`;
}

export function mapSegmentsToPrdItems(audit?: MeetingAuditInfo | null): SourceSegmentUsage[] {
  const segments = audit?.sourceSegments ?? [];
  const items = audit?.prd?.inScope ?? [];
  const ranked = sortScopeForReview(items, audit, audit?.consensusVotes ?? []);
  return segments.map(seg => {
    const linked = ranked
      .filter(entry => entry.evidence.citedSegments.some(s => s.id === seg.id))
      .map(({ item, evidence }) => ({ item, evidence }));
    return {
      id: seg.id,
      text: seg.text,
      items: linked,
      hasConflict: linked.some(entry => entry.evidence.isConflict),
      hasIssue: linked.some(entry => entry.evidence.isIssue),
    };
  });
}
