import { buildKickoffMessages } from './prompts/meeting.mjs';
import { normalizeExperienceContract } from './spec/experience-contract.mjs';
import { nfrChannelFields } from './spec/nfr-channel.mjs';
import { separateLatencyProposals } from './latency-targets.mjs';
import { evaluateItemEvidenceSupport } from './evidence-grounding.mjs';
import { createHash } from 'node:crypto';
import {
  SOURCE_SEGMENT_ID_RE,
  buildSourceEvidenceSegments,
} from '../core/contracts.mjs';
import { extractJsonObject, summarizeReceipts } from './llm.mjs';
import {
  MEETING_SEATS,
  buildMeetingCritiqueMessages,
  buildMeetingModeratorMessages,
  buildMeetingSeatMessages,
  buildMeetingVoteMessages,
} from './prompts/meeting.mjs';

const hash = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');

const VALID_PRIORITIES = new Set(['P0', 'P1', 'P2']);
const VALID_NFR_CATEGORIES = new Set(['security', 'performance', 'usability', 'reliability', 'compatibility']);
const VALID_VOTES = new Set(['agree', 'reserve', 'oppose']);
const MISSING_LABEL = '⚠ 未提供';

const NFR_CATEGORY_LABELS = Object.freeze({
  security: '安全性（Security）',
  performance: '性能（Performance）',
  usability: '可用性（Usability）',
  reliability: '可靠性（Reliability）',
  compatibility: '兼容性（Compatibility）',
});

const NABCD_DIMENSIONS = Object.freeze([
  { key: 'need', label: 'N（Need 痛点与需求）' },
  { key: 'approach', label: 'A（Approach 解决方案）' },
  { key: 'benefit', label: 'B（Benefit 核心收益）' },
  { key: 'competitors', label: 'C（Competitors 竞争对比）' },
  { key: 'delivery', label: 'D（Delivery 交付方式）' },
]);

const VOTE_LABELS = Object.freeze({
  agree: '同意',
  reserve: '有保留',
  oppose: '反对',
  not_provided: '未投票',
});

const OUTCOME_LABELS = Object.freeze({
  agreed: '共识通过',
  reserved: '有保留通过',
  opposed: '存在反对（已入 Open Issues）',
  incomplete: '投票不完整',
});

function escapeCell(value) {
  return String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();
}

function cleanText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || null;
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map(item => String(item ?? '').trim()).filter(Boolean);
}

function normalizeSeatOutput(seat, parsed) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const proposals = (Array.isArray(raw.proposals) ? raw.proposals : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      topic: String(item.topic || '议题').trim(),
      detail: String(item.detail || '').trim(),
      sourceBasis: String(item.sourceBasis || '原始需求').trim(),
      sourceIds: normalizeStringList(item.sourceIds),
    }))
    .filter(item => item.detail);
  const risksAndQuestions = (Array.isArray(raw.risksAndQuestions) ? raw.risksAndQuestions : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      issue: String(item.issue || '').trim(),
      recommendation: String(item.recommendation || '').trim(),
      severity: ['high', 'medium', 'low'].includes(item.severity) ? item.severity : 'medium',
    }))
    .filter(item => item.issue);
  return {
    seatId: seat.id,
    title: seat.title,
    stanceSummary: cleanText(raw.stanceSummary) || MISSING_LABEL,
    proposals,
    risksAndQuestions,
    nonGoals: normalizeStringList(raw.nonGoals),
  };
}

function normalizeInScopeItems(rawInScope) {
  return (Array.isArray(rawInScope) ? rawInScope : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const rawPriority = String(item.priority || '').trim().toUpperCase();
      const id = typeof item.id === 'string' && /^PRD-\d+$/u.test(item.id.trim())
        ? item.id.trim()
        : `PRD-${String(idx + 1).padStart(3, '0')}`;
      return {
        id,
        title: String(item.title || `需求条目 ${idx + 1}`).trim(),
        priority: VALID_PRIORITIES.has(rawPriority) ? rawPriority : 'P0',
        personaIds: normalizeStringList(item.personaIds),
        requirement: String(item.requirement || item.title || '').trim(),
        sourceBasis: cleanText(item.sourceBasis) || MISSING_LABEL,
        sourceIds: normalizeStringList(item.sourceIds),
      };
    })
    .filter(item => item.requirement);
}

function normalizePersonas(rawPersonas, roles) {
  return (Array.isArray(rawPersonas) ? rawPersonas : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => ({
      id: typeof item.id === 'string' && /^PER-\d+$/u.test(item.id.trim())
        ? item.id.trim()
        : `PER-${String(idx + 1).padStart(3, '0')}`,
      name: cleanText(item.name) || MISSING_LABEL,
      role: cleanText(item.role) || roles[idx] || MISSING_LABEL,
      background: cleanText(item.background),
      painPoints: normalizeStringList(item.painPoints),
      goals: normalizeStringList(item.goals),
    }))
    .filter(item => item.name !== MISSING_LABEL || item.background || item.painPoints.length || item.goals.length);
}

function normalizeNabcdSection(rawNabcd) {
  const src = rawNabcd && typeof rawNabcd === 'object' ? rawNabcd : {};
  const nabcd = {};
  const nabcdStatus = {};
  const missingDims = [];
  for (const { key } of NABCD_DIMENSIONS) {
    const val = cleanText(src[key]);
    nabcd[key] = val;
    nabcdStatus[key] = val ? 'provided' : 'missing';
    if (!val) missingDims.push(key);
  }
  const status = missingDims.length === 0
    ? 'provided'
    : (missingDims.length === NABCD_DIMENSIONS.length ? 'missing' : 'partial');
  return { nabcd, nabcdStatus, missingDims, status };
}

function normalizeScenarios(rawScenarios, validPersonaIds, validPrdIds) {
  return (Array.isArray(rawScenarios) ? rawScenarios : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const pid = typeof item.personaId === 'string' && validPersonaIds.has(item.personaId.trim())
        ? item.personaId.trim()
        : null;
      const related = normalizeStringList(item.relatedPrdIds).filter(id => validPrdIds.has(id));
      return {
        id: typeof item.id === 'string' && /^SCN-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `SCN-${String(idx + 1).padStart(3, '0')}`,
        personaId: pid,
        title: cleanText(item.title) || MISSING_LABEL,
        context: cleanText(item.context),
        steps: normalizeStringList(item.steps),
        expectedOutcome: cleanText(item.expectedOutcome),
        relatedPrdIds: [...new Set(related)],
      };
    })
    .filter(item => item.title !== MISSING_LABEL || item.steps.length > 0 || item.expectedOutcome);
}

function appendMetricProposals(openIssues, proposed) {
  for (const item of proposed) {
    openIssues.push({ id: 'OI-' + String(openIssues.length + 1).padStart(3, '0'),
      source: 'unsourced_metric', field: item.id, title: '性能指标待确认',
      detail: item.testableClause + '。需求原文未给出此门槛，本轮只保留为提议。如需采用，请写入修订意见。' });
  }
}

function normalizeNfrItems(rawNfrs) {
  return (Array.isArray(rawNfrs) ? rawNfrs : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const cat = String(item.category || '').trim().toLowerCase();
      const requirement = cleanText(item.requirement || item.description);
      const metric = cleanText(item.metric);
      const testableClause = cleanText(item.testableClause) || metric || requirement;
      return {
        id: typeof item.id === 'string' && /^NFR-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `NFR-${String(idx + 1).padStart(3, '0')}`,
        category: VALID_NFR_CATEGORIES.has(cat) ? cat : 'usability',
        requirement: requirement || '',
        metric: metric || MISSING_LABEL,
        testableClause: testableClause || MISSING_LABEL,
        ...nfrChannelFields(item),
        relatedPrdIds: [...new Set(normalizeStringList(item.relatedPrdIds))],
      };
    })
    .filter(item => item.requirement);
}

function normalizeAcceptanceCriteria(rawAcceptance) {
  return (Array.isArray(rawAcceptance) ? rawAcceptance : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => ({
      id: typeof item.id === 'string' && /^AC-\d+$/u.test(item.id.trim())
        ? item.id.trim()
        : `AC-${String(idx + 1).padStart(3, '0')}`,
      given: cleanText(item.given) || MISSING_LABEL,
      when: cleanText(item.when) || MISSING_LABEL,
      then: cleanText(item.then) || MISSING_LABEL,
      relatedPrdIds: [...new Set(normalizeStringList(item.relatedPrdIds))],
    }))
    .filter(item => item.given !== MISSING_LABEL || item.when !== MISSING_LABEL || item.then !== MISSING_LABEL);
}

function normalizeDecisions(rawDecisions) {
  return (Array.isArray(rawDecisions) ? rawDecisions : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      topic: String(item.topic || '设计决策').trim(),
      resolution: String(item.resolution || '').trim(),
      rationale: String(item.rationale || '').trim(),
    }))
    .filter(item => item.resolution);
}

function collectMissingFieldOpenIssues({ nabcdInfo, personas, scenarios, inScope, nonFunctionalRequirements, acceptanceCriteria }) {
  const issues = [];
  const pushIssue = (field, title, detail) => {
    issues.push({
      id: `OI-${String(issues.length + 1).padStart(3, '0')}`,
      source: 'missing_field',
      field,
      title,
      detail,
    });
  };
  if (nabcdInfo.status === 'missing') {
    pushIssue('nabcd', 'NABCD 价值分析未提供', '模型未输出 nabcd（need / approach / benefit / competitors / delivery），已标为 missing。');
  } else if (nabcdInfo.status === 'partial') {
    pushIssue('nabcd', `NABCD 部分维度未提供（${nabcdInfo.missingDims.join(', ')}）`, `缺失维度：${nabcdInfo.missingDims.join('、')}，需在需求评审阶段补充。`);
  }
  if (!personas.length) {
    pushIssue('personas', '典型用户画像（Persona）未提供', '模型未输出 personas，已标为 missing。');
  }
  if (!scenarios.length) {
    pushIssue('scenarios', '典型使用场景（Scenario）未提供', '模型未输出 scenarios，已标为 missing。');
  }
  if (!inScope.length) {
    pushIssue('inScope', '功能需求列表（inScope）未提供', '模型未输出任何范围内功能需求条目，已标为 missing。');
  }
  if (!nonFunctionalRequirements.length) {
    pushIssue('nonFunctionalRequirements', '非功能需求（NFR）未提供', '模型未输出可测试的非功能需求条款，已标为 missing。');
  }
  if (!acceptanceCriteria.length) {
    pushIssue('acceptanceCriteria', '业务验收标准（AC）未提供', '模型未输出 Given/When/Then 验收标准，已标为 missing。');
  }
  return issues;
}

export function normalizeModeratorOutput(parsed, requirements = '') {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const projectTitle = cleanText(raw.projectTitle || raw.title) || MISSING_LABEL;
  const executiveSummary = cleanText(raw.executiveSummary || raw.summary) || MISSING_LABEL;
  const inScope = normalizeInScopeItems(raw.inScope);
  const validPrdIds = new Set(inScope.map(item => item.id));
  const roles = normalizeStringList(raw.roles);
  const personas = normalizePersonas(raw.personas, roles);
  const validPersonaIds = new Set(personas.map(p => p.id));

  for (const item of inScope) {
    item.personaIds = [...new Set(item.personaIds.filter(id => validPersonaIds.has(id)))];
  }

  const nabcdInfo = normalizeNabcdSection(raw.nabcd);
  const scenarios = normalizeScenarios(raw.scenarios, validPersonaIds, validPrdIds);
  const { accepted: nonFunctionalRequirements, proposed } = separateLatencyProposals(
    normalizeNfrItems(raw.nonFunctionalRequirements), requirements);
  const decisions = normalizeDecisions(raw.decisions);
  const acceptanceCriteria = normalizeAcceptanceCriteria(raw.acceptanceCriteria);
  const outOfScope = normalizeStringList(raw.outOfScope);
  const resolvedRoles = roles.length ? roles : [...new Set(personas.map(p => p.role).filter(r => r !== MISSING_LABEL))];

  const fieldStatus = {
    nabcd: nabcdInfo.status,
    personas: personas.length ? 'provided' : 'missing',
    scenarios: scenarios.length ? 'provided' : 'missing',
    inScope: inScope.length ? 'provided' : 'missing',
    nonFunctionalRequirements: nonFunctionalRequirements.length ? 'provided' : 'missing',
    acceptanceCriteria: acceptanceCriteria.length ? 'provided' : 'missing',
  };
  const openIssues = collectMissingFieldOpenIssues({
    nabcdInfo,
    personas,
    scenarios,
    inScope,
    nonFunctionalRequirements,
    acceptanceCriteria,
  });
  appendMetricProposals(openIssues, proposed);

  return {
    projectTitle,
    executiveSummary,
    roles: resolvedRoles,
    nabcd: nabcdInfo.nabcd,
    nabcdStatus: nabcdInfo.nabcdStatus,
    fieldStatus,
    personas,
    scenarios,
    inScope,
    nonFunctionalRequirements,
    outOfScope,
    decisions,
    acceptanceCriteria,
    consensusVotes: [],
    openIssues,
  };
}

export function extractSourceIdsFromText(text) {
  const matches = String(text ?? '').match(/\bSRC-\d{2,}\b/gu) || [];
  return [...new Set(matches)];
}

export function normalizeCritiqueOutput(seat, parsed, peerSeatIds) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const peers = new Set(peerSeatIds);
  const items = Array.isArray(raw.critiques) ? raw.critiques : [];
  return items
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const targetRole = String(item.targetRole || '').trim();
      const validTarget = peers.has(targetRole) ? targetRole : (peerSeatIds[0] || 'product_manager');
      const issue = String(item.issue || '').trim();
      const rawIds = [...normalizeStringList(item.sourceIds), ...extractSourceIdsFromText(issue)];
      return {
        fromRole: seat.id,
        targetRole: validTarget,
        severity: item.severity === 'blocking' ? 'blocking' : 'advisory',
        issue,
        sourceIds: [...new Set(rawIds)],
        resolution: String(item.suggestedResolution || item.resolution || '').trim(),
      };
    })
    .filter(item => item.issue);
}

function normalizeSingleVoteValue(rawVote) {
  const text = String(rawVote || '').trim().toLowerCase();
  if (VALID_VOTES.has(text)) return text;
  if (text === '同意') return 'agree';
  if (text === '有保留' || text === '保留') return 'reserve';
  if (text === '反对') return 'oppose';
  return 'not_provided';
}

export function normalizeSeatVoteOutput(seat, parsed, prdItems = []) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const validIds = new Set(prdItems.map(item => item.id));
  const voteMap = new Map();
  for (const entry of (Array.isArray(raw.votes) ? raw.votes : [])) {
    if (!entry || typeof entry !== 'object') continue;
    const prdId = String(entry.prdId || entry.id || '').trim();
    if (!validIds.has(prdId)) continue;
    voteMap.set(prdId, {
      vote: normalizeSingleVoteValue(entry.vote),
      reason: String(entry.reason || '').trim(),
    });
  }
  return { seatId: seat.id, title: seat.title, votes: voteMap };
}

function resolveVoteOutcome({ opposeCount, reserveCount, agreeCount, notProvidedCount }) {
  if (opposeCount > 0) return 'opposed';
  if (notProvidedCount > 0) return 'incomplete';
  if (reserveCount > 0) return 'reserved';
  return agreeCount > 0 ? 'agreed' : 'incomplete';
}

export function aggregateConsensusVotes(prdItems = [], seatVoteOutputs = []) {
  const seatById = new Map(seatVoteOutputs.map(s => [s.seatId, s]));
  return prdItems.map(item => {
    const votes = {};
    const reasons = {};
    let agreeCount = 0;
    let reserveCount = 0;
    let opposeCount = 0;
    let notProvidedCount = 0;
    const opposedSeats = [];

    for (const seat of MEETING_SEATS) {
      const record = seatById.get(seat.id)?.votes?.get(item.id);
      const val = record?.vote ?? 'not_provided';
      votes[seat.id] = val;
      if (record?.reason) reasons[seat.id] = record.reason;
      if (val === 'agree') agreeCount += 1;
      else if (val === 'reserve') reserveCount += 1;
      else if (val === 'oppose') {
        opposeCount += 1;
        opposedSeats.push(seat.title);
      } else {
        notProvidedCount += 1;
      }
    }

    return {
      prdId: item.id,
      title: item.title,
      votes,
      reasons,
      agreeCount,
      reserveCount,
      opposeCount,
      notProvidedCount,
      opposedSeats,
      hasOpposition: opposeCount > 0,
      outcome: resolveVoteOutcome({ opposeCount, reserveCount, agreeCount, notProvidedCount }),
    };
  });
}

export function applyConsensusVotesToPrd(prd, consensusVotes = []) {
  prd.consensusVotes = consensusVotes;
  if (!Array.isArray(prd.openIssues)) prd.openIssues = [];
  for (const row of consensusVotes) {
    if (!row.hasOpposition) continue;
    const reasonText = MEETING_SEATS
      .filter(s => row.votes[s.id] === 'oppose')
      .map(s => `${s.title}：${row.reasons[s.id] || '未说明理由'}`)
      .join('；');
    prd.openIssues.push({
      id: `OI-${String(prd.openIssues.length + 1).padStart(3, '0')}`,
      source: 'consensus_oppose',
      field: row.prdId,
      title: `${row.prdId}「${row.title}」存在反对票`,
      detail: `${row.opposedSeats.join('、')} 投反对票（${reasonText}），需在进入设计规格前解决。`,
    });
  }
  return prd;
}

function sanitizeCitationIds(rawIds, label, allowed, stats) {
  const kept = [];
  for (const raw of rawIds) {
    const id = String(raw || '').trim().toUpperCase();
    if (!id) continue;
    if (!SOURCE_SEGMENT_ID_RE.test(id) || !allowed.has(id)) {
      stats.invalidCitationsRemoved += 1;
      stats.warnings.push(`${label} 引用了不存在的证据编号「${raw}」，已被 Fail-Closed 校验拦截并移除。`);
      continue;
    }
    if (!kept.includes(id)) {
      kept.push(id);
      stats.validCitations += 1;
    }
  }
  return kept;
}

const EVIDENCE_ISSUE_META = Object.freeze({
  conflicted: { source: 'evidence_conflict', label: '语义冲突（conflicted）' },
  unsupported: { source: 'evidence_unsupported', label: '原文未支持/附加功能（unsupported）' },
  needs_review: { source: 'evidence_needs_review', label: '语义对应未确定（needs_review）' },
  unverified: { source: 'evidence_unverified', label: '缺少原文编号（unverified）' },
});

function formatEvidenceWarning(item, cleanIds, check) {
  const detail = check.reasons.map(r => r.message).filter(Boolean).join(' ');
  const citeLabel = cleanIds.length ? `引用了 ${cleanIds.join(', ')}` : '缺少有效的原文 SRC 编号';
  const meta = EVIDENCE_ISSUE_META[check.status] || EVIDENCE_ISSUE_META.unverified;
  return `PRD条目 ${item.id}（${item.title}）${citeLabel}，已标为${meta.label}待人工复核。${detail ? ` 原因：${detail}` : ''}`;
}

function appendEvidenceOpenIssue(prd, item, check) {
  if (check.verified) return;
  if (!Array.isArray(prd.openIssues)) prd.openIssues = [];
  const meta = EVIDENCE_ISSUE_META[check.status] || EVIDENCE_ISSUE_META.unverified;
  const exists = prd.openIssues.some(oi => oi?.source === meta.source && oi?.field === item.id);
  if (exists) return;
  const detail = check.reasons.map(r => r.message).filter(Boolean).join(' ')
    || '缺少核实的原文依据，请人工复核后写明处理决定或提交修订意见。';
  prd.openIssues.push({
    id: `OI-${String(prd.openIssues.length + 1).padStart(3, '0')}`,
    source: meta.source,
    field: item.id,
    title: `${item.id}「${item.title}」${meta.label}`,
    detail,
  });
}

function createEvidenceStats() {
  return {
    validCitations: 0,
    invalidCitationsRemoved: 0,
    unverifiedItems: 0,
    verifiedItems: 0,
    conflictedItems: 0,
    unsupportedItems: 0,
    needsReviewItems: 0,
    missingCitationItems: 0,
    itemResults: [],
    warnings: [],
  };
}

function recordItemAuditStats(stats, item, cleanIds, check) {
  stats.itemResults.push({
    prdId: item.id,
    status: check.status,
    verified: check.verified,
    basis: check.basis,
    citedSourceIds: cleanIds,
    reasonKinds: check.reasons.map(r => r.kind),
  });
  if (check.verified) {
    stats.verifiedItems += 1;
    return;
  }
  stats.unverifiedItems += 1;
  if (check.status === 'conflicted') stats.conflictedItems += 1;
  else if (check.status === 'unsupported') stats.unsupportedItems += 1;
  else if (check.status === 'needs_review') stats.needsReviewItems += 1;
  else stats.missingCitationItems += 1;
}

/**
 * Fail-closed evidence citation auditor (Contract C.1):
 * Verifies every `SRC-xx` citation in PRD items and cross-seat critiques against
 * real segmented requirements, strips fabricated IDs, checks semantic grounding
 * strictly against cited source segments and explicit revision feedback (never `sourceBasis`),
 * and records explicit warnings and Open Issues for human review.
 */
export function auditAndSanitizeEvidence({ prd, critiques = [], sourceSegments = [], revisionFeedback = null }) {
  const allowed = new Set(sourceSegments.map(s => s.id));
  const segmentById = new Map(sourceSegments.map(s => [s.id, s]));
  const stats = createEvidenceStats();

  for (const item of prd.inScope || []) {
    const combined = [
      ...(Array.isArray(item.sourceIds) ? item.sourceIds : []),
      ...extractSourceIdsFromText(item.sourceBasis),
    ];
    const clean = sanitizeCitationIds(combined, `PRD条目 ${item.id}`, allowed, stats);
    item.sourceIds = clean;
    const citedSegments = clean.map(id => segmentById.get(id)).filter(Boolean);
    const check = clean.length
      ? evaluateItemEvidenceSupport({ item, citedSegments, revisionFeedback })
      : {
        status: 'unverified',
        verified: false,
        basis: 'none',
        citedSourceIds: [],
        usedSourceBasisForVerification: false,
        reasons: [{ kind: 'missing_citation', message: '缺少有效的原文 SRC 编号，禁止静默回填默认段落。' }],
        clauses: [],
      };
    item.evidenceVerified = check.verified;
    item.evidenceStatus = check.status;
    item.evidenceCheck = check;
    recordItemAuditStats(stats, item, clean, check);
    if (!check.verified) {
      stats.warnings.push(formatEvidenceWarning(item, clean, check));
      appendEvidenceOpenIssue(prd, item, check);
    }
  }

  const cleanCritiques = (critiques || []).map((c, idx) => {
    const clean = sanitizeCitationIds(c.sourceIds || [], `交叉质疑 #${idx + 1} (${c.fromRole}→${c.targetRole})`, allowed, stats);
    return { ...c, sourceIds: clean };
  });

  return {
    critiques: cleanCritiques,
    evidenceAudit: {
      totalSegments: sourceSegments.length,
      validCitations: stats.validCitations,
      invalidCitationsRemoved: stats.invalidCitationsRemoved,
      unverifiedItems: stats.unverifiedItems,
      verifiedItems: stats.verifiedItems,
      conflictedItems: stats.conflictedItems,
      unsupportedItems: stats.unsupportedItems,
      needsReviewItems: stats.needsReviewItems,
      missingCitationItems: stats.missingCitationItems,
      itemResults: stats.itemResults,
      warnings: stats.warnings,
    },
  };
}

function renderSeatProposalsSection(seatOutputs) {
  const lines = ['## 一、三席独立提案与风险质疑', ''];
  for (const seat of seatOutputs) {
    lines.push(`### ${seat.title}`, '', seat.stanceSummary, '');
    if (seat.proposals.length) {
      lines.push('**核心提案：**');
      for (const p of seat.proposals) {
        const refTag = p.sourceIds?.length ? ` [${p.sourceIds.join(', ')}]` : '';
        lines.push(`- **${p.topic}**：${p.detail}（依据：${p.sourceBasis}${refTag}）`);
      }
      lines.push('');
    }
    if (seat.risksAndQuestions.length) {
      lines.push('**风险与边界质疑：**');
      for (const r of seat.risksAndQuestions) {
        lines.push(`- [${r.severity.toUpperCase()}] ${r.issue} → 建议：${r.recommendation}`);
      }
      lines.push('');
    }
  }
  return lines;
}

function renderCritiquesSection(critiques, seatTitles) {
  const lines = ['## 二、第 2 轮跨角色交叉质疑（Cross-Seat Critique）', ''];
  if (!critiques.length) {
    lines.push('- 各席位互评后无跨角色冲突或阻塞项。', '');
    return lines;
  }
  lines.push(
    '| 发起席位 | 被质疑席位 | 级别 | 质疑问题 | 证据编号 | 裁决/处理意见 |',
    '| --- | --- | --- | --- | --- | --- |',
  );
  for (const c of critiques) {
    lines.push(
      `| ${escapeCell(seatTitles[c.fromRole] || c.fromRole)} | ${escapeCell(seatTitles[c.targetRole] || c.targetRole)} | **${c.severity.toUpperCase()}** | ${escapeCell(c.issue)} | ${escapeCell((c.sourceIds || []).join(', ') || '—')} | ${escapeCell(c.resolution || '由主持人并入会议裁决')} |`,
    );
  }
  lines.push('');
  return lines;
}

function renderConsensusVotesSection(consensusVotes) {
  const lines = ['## 三、逐条共识投票表（Consensus Vote）', ''];
  if (!consensusVotes?.length) {
    lines.push('- ⚠ 未提供逐条投票结果。', '');
    return lines;
  }
  lines.push(
    '| 需求编号 | 功能标题 | 产品经理 | 系统架构师 | 测试负责人 | 共识结果 | 保留/反对意见 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const row of consensusVotes) {
    const pm = VOTE_LABELS[row.votes?.product_manager] || VOTE_LABELS.not_provided;
    const arch = VOTE_LABELS[row.votes?.architect] || VOTE_LABELS.not_provided;
    const qa = VOTE_LABELS[row.votes?.qa_engineer] || VOTE_LABELS.not_provided;
    const notes = MEETING_SEATS
      .filter(s => row.reasons?.[s.id])
      .map(s => `${s.title.split('（')[0]}：${row.reasons[s.id]}`)
      .join('；') || '—';
    lines.push(
      `| ${escapeCell(row.prdId)} | ${escapeCell(row.title)} | ${pm} | ${arch} | ${qa} | ${OUTCOME_LABELS[row.outcome] || row.outcome} | ${escapeCell(notes)} |`,
    );
  }
  lines.push('');
  return lines;
}

function renderOpenIssuesList(openIssues, heading) {
  const lines = [heading, ''];
  if (!openIssues?.length) {
    lines.push('- 无未决问题。', '');
    return lines;
  }
  for (const oi of openIssues) {
    lines.push(`- **${oi.id}** [${oi.source}] **${oi.title}**：${oi.detail}`);
  }
  lines.push('');
  return lines;
}

function buildMinutesHeader(seatOutputs, prd, { round, baseline, revisionFeedback }) {
  const lines = [
    `# 多角色需求评审会议纪要：${prd.projectTitle}${round > 1 ? `（第 ${round} 轮修订）` : ''}`,
    '',
    `> 参会角色：${seatOutputs.map(s => s.title).join(' / ')} ＋ 会议主持人（并发独立提案 → 跨席交叉质疑 → 收敛裁决 → 三席逐条共识投票）`,
    ...(baseline ? [`> 不可变基线：\`${baseline.baselineId}\` · SHA-256 \`${baseline.sha256.slice(0, 16)}\`${baseline.parentBaselineId ? ` · 父基线 \`${baseline.parentBaselineId}\`` : ''}`] : []),
    '',
  ];
  if (revisionFeedback) {
    lines.push('## 本轮 Product Owner 修订意见', '', `> ${String(revisionFeedback).trim().replace(/\r?\n/gu, '\n> ')}`, '');
  }
  return lines;
}

function formatEvidenceAuditSummaryLine(evidenceAudit) {
  const summarySuffix = typeof evidenceAudit.verifiedItems === 'number'
    ? ` 已核验 ${evidenceAudit.verifiedItems} 条，待人工复核 ${evidenceAudit.unverifiedItems ?? 0} 条（冲突 ${evidenceAudit.conflictedItems ?? 0} / 无支持 ${evidenceAudit.unsupportedItems ?? 0} / 未确定 ${evidenceAudit.needsReviewItems ?? 0} / 缺编号 ${evidenceAudit.missingCitationItems ?? 0}）。`
    : '';
  return `- **证据校验结果（Fail-Closed）**：原始需求共切分 ${evidenceAudit.totalSegments} 个证据段，有效引用 ${evidenceAudit.validCitations} 次，拦截伪造引用 ${evidenceAudit.invalidCitationsRemoved} 次。${summarySuffix}`;
}

function renderMinutesFooterSections(prd, evidenceAudit) {
  const lines = ['## 四、会议裁决与共识', ''];
  if (prd.decisions?.length) {
    for (const d of prd.decisions) {
      lines.push(`- **${d.topic}**：${d.resolution}${d.rationale ? `（理由：${d.rationale}）` : ''}`);
    }
  } else {
    lines.push('- ⚠ 未提供会议裁决记录。');
  }
  lines.push('', ...renderOpenIssuesList(prd.openIssues, '## 五、Open Issues（反对条目与缺失字段）'));
  lines.push('## 六、明确排除范围与防幻觉证据校验', '');
  if (evidenceAudit) {
    lines.push(formatEvidenceAuditSummaryLine(evidenceAudit));
    for (const w of evidenceAudit.warnings || []) lines.push(`  - ⚠️ ${w}`);
  }
  if (prd.outOfScope?.length) {
    for (const item of prd.outOfScope) lines.push(`- ${item}`);
  } else {
    lines.push('- ⚠ 未提供明确排除范围条目。');
  }
  lines.push('');
  return lines;
}

export function renderMeetingMinutesMarkdown(seatOutputs, prd, options = {}) {
  const round = options.round ?? 1;
  const revisionFeedback = options.revisionFeedback ?? null;
  const critiques = options.critiques ?? [];
  const votes = options.consensusVotes ?? prd?.consensusVotes ?? [];
  const evidenceAudit = options.evidenceAudit ?? null;
  const baseline = options.baseline ?? null;
  const seatTitles = Object.fromEntries(MEETING_SEATS.map(s => [s.id, s.title]));

  return [
    ...buildMinutesHeader(seatOutputs, prd, { round, baseline, revisionFeedback }),
    ...renderSeatProposalsSection(seatOutputs),
    ...renderCritiquesSection(critiques, seatTitles),
    ...renderConsensusVotesSection(votes),
    ...renderMinutesFooterSections(prd, evidenceAudit),
  ].join('\n');
}

function renderPrdNabcdSection(prd) {
  const lines = ['## 一、项目定位与 NABCD 价值分析', '', '| 维度 | 说明 |', '| --- | --- |'];
  for (const { key, label } of NABCD_DIMENSIONS) {
    const val = prd.nabcd?.[key];
    lines.push(`| **${label}** | ${escapeCell(val || MISSING_LABEL)} |`);
  }
  lines.push('');
  return lines;
}

function renderPrdPersonasSection(prd) {
  const lines = ['## 二、典型用户画像（Persona）', ''];
  if (!prd.personas?.length) {
    lines.push(`- ${MISSING_LABEL}（模型未输出用户画像，已计入 Open Issues）`, '');
    return lines;
  }
  for (const p of prd.personas) {
    lines.push(
      `### ${p.id} · ${p.name}（${p.role}）`,
      '',
      `- **用户背景**：${p.background || MISSING_LABEL}`,
      `- **核心痛点**：${p.painPoints?.length ? p.painPoints.join('；') : MISSING_LABEL}`,
      `- **核心目标**：${p.goals?.length ? p.goals.join('；') : MISSING_LABEL}`,
      '',
    );
  }
  return lines;
}

function renderPrdScenariosSection(prd) {
  const personaMap = new Map((prd.personas || []).map(p => [p.id, p]));
  const lines = ['## 三、典型使用场景（Scenario）', ''];
  if (!prd.scenarios?.length) {
    lines.push(`- ${MISSING_LABEL}（模型未输出典型使用场景，已计入 Open Issues）`, '');
    return lines;
  }
  lines.push(
    '| 场景编号 | 关联用户 | 场景名称 | 前置背景 | 关键步骤 | 预期结果 | 关联需求 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const s of prd.scenarios) {
    const persona = s.personaId ? personaMap.get(s.personaId) : null;
    const personaLabel = persona ? `${s.personaId} ${persona.name}` : (s.personaId || MISSING_LABEL);
    const stepsText = s.steps?.length ? s.steps.map((st, idx) => `${idx + 1}. ${st}`).join(' → ') : MISSING_LABEL;
    lines.push(
      `| ${escapeCell(s.id)} | ${escapeCell(personaLabel)} | ${escapeCell(s.title)} | ${escapeCell(s.context || MISSING_LABEL)} | ${escapeCell(stepsText)} | ${escapeCell(s.expectedOutcome || MISSING_LABEL)} | ${escapeCell((s.relatedPrdIds || []).join(', ') || '—')} |`,
    );
  }
  lines.push('');
  return lines;
}

function renderPrdInScopeSection(prd) {
  const lines = ['## 四、功能需求与优先级矩阵（已收敛）', ''];
  if (!prd.inScope?.length) {
    lines.push(`- ${MISSING_LABEL}（模型未输出功能需求条目，已计入 Open Issues）`, '');
    return lines;
  }
  lines.push(
    '| 需求编号 | 优先级 | 功能标题 | 目标用户 | 来源依据 |',
    '| --- | --- | --- | --- | --- |',
  );
  for (const item of prd.inScope) {
    lines.push(
      `| ${escapeCell(item.id)} | **${escapeCell(item.priority || 'P0')}** | ${escapeCell(item.title)} | ${escapeCell((item.personaIds || []).join(', ') || '—')} | ${escapeCell(item.sourceBasis)} |`,
    );
  }
  lines.push('');
  for (const item of prd.inScope) {
    lines.push(
      `### ${item.id} [${item.priority || 'P0'}] · ${item.title}`,
      '',
      item.requirement,
      '',
      `- **关联用户画像**：${(item.personaIds || []).join('、') || MISSING_LABEL}`,
      `- **来源依据**：${item.sourceBasis}`,
      '',
    );
  }
  return lines;
}

function renderPrdNfrAndAcSections(prd) {
  const lines = ['## 五、非功能需求（NFR）', ''];
  if (prd.nonFunctionalRequirements?.length) {
    lines.push('| 编号 | 类别 | 需求描述 | 可测验证条款 |', '| --- | --- | --- | --- |');
    for (const nfr of prd.nonFunctionalRequirements) {
      lines.push(
        `| ${escapeCell(nfr.id)} | ${escapeCell(NFR_CATEGORY_LABELS[nfr.category] || nfr.category)} | ${escapeCell(nfr.requirement)} | ${escapeCell(nfr.testableClause || nfr.metric)} |`,
      );
    }
    lines.push('');
  } else {
    lines.push(`- ${MISSING_LABEL}（模型未输出非功能需求，已计入 Open Issues）`, '');
  }

  lines.push('## 六、业务验收标准（Given / When / Then）', '');
  if (prd.acceptanceCriteria?.length) {
    for (const ac of prd.acceptanceCriteria) {
      lines.push(`- **${ac.id}**：Given ${ac.given}；When ${ac.when}；Then ${ac.then}`);
    }
    lines.push('');
  } else {
    lines.push(`- ${MISSING_LABEL}（模型未输出业务验收标准，已计入 Open Issues）`, '');
  }
  return lines;
}

export function renderPrdMarkdown(prd) {
  const lines = [
    `# 产品需求规格书（PRD）：${prd.projectTitle}`,
    '',
    prd.executiveSummary,
    '',
    ...renderPrdNabcdSection(prd),
    ...renderPrdPersonasSection(prd),
    ...renderPrdScenariosSection(prd),
    ...renderPrdInScopeSection(prd),
    ...renderPrdNfrAndAcSections(prd),
    '## 七、明确排除范围（防幻觉约束）',
    '',
  ];
  if (prd.outOfScope?.length) {
    lines.push(...prd.outOfScope.map(o => `- ${o}`), '');
  } else {
    lines.push(`- ${MISSING_LABEL}`, '');
  }
  lines.push(...renderOpenIssuesList(prd.openIssues, '## 八、Open Issues（待决问题与缺失字段）'));
  return lines.join('\n');
}

function parseJsonSafely(content) {
  try {
    return { ok: true, data: extractJsonObject(content) };
  } catch {
    return { ok: false, data: {} };
  }
}

async function runSeatProposalsRound({ llm, requirements, stackProfile, sourceSegments, revisionFeedback, previousPrd, round, tracer, signal, receipts }) {
  return await Promise.all(
    MEETING_SEATS.map(async seat => {
      const messages = buildMeetingSeatMessages({ seat, requirements, stackProfile, sourceSegments, revisionFeedback, previousPrd, round });
      const res = await llm.chat({ signal, role: 'spec', purpose: `meeting_seat_${seat.id}`, jsonMode: true, maxOutputTokens: 4096, messages });
      if (res.receipt) receipts.push(res.receipt);
      tracer?.recordPrompt('meeting', {
        role: 'spec',
        purpose: round > 1 ? `meeting_seat_${seat.id}_r${round}` : `meeting_seat_${seat.id}`,
        model: res.receipt?.model,
        messages,
        responsePreview: res.content,
        durationMs: res.receipt?.durationMs,
        inputTokens: res.receipt?.inputTokens,
        outputTokens: res.receipt?.outputTokens,
      });
      const parsed = parseJsonSafely(res.content);
      const normalized = { ...normalizeSeatOutput(seat, parsed.data), parseFailed: !parsed.ok };
      tracer?.log(
        'meeting',
        parsed.ok ? 'success' : 'warn',
        'seat_done',
        parsed.ok
          ? `${seat.title}完成提案：提出 ${normalized.proposals.length} 条提案、${normalized.risksAndQuestions.length} 项边界质疑。`
          : `${seat.title}提案 JSON 解析失败，已标记为缺席待核验。`,
        normalized.stanceSummary,
      );
      return normalized;
    }),
  );
}

async function runCritiqueRound({ llm, seatOutputs, sourceSegments, revisionFeedback, round, tracer, signal, receipts }) {
  tracer?.log('meeting', 'info', 'critique_start', '启动第 2 轮跨角色交叉质疑（Critique）：三席互审提案并核验需求证据引用…');
  const critiqueBatches = await Promise.all(
    MEETING_SEATS.map(async seat => {
      const ownOutput = seatOutputs.find(o => o.seatId === seat.id);
      const peerOutputs = seatOutputs.filter(o => o.seatId !== seat.id);
      const messages = buildMeetingCritiqueMessages({ seat, ownOutput, peerOutputs, sourceSegments, revisionFeedback, round });
      const res = await llm.chat({ signal, role: 'spec', purpose: `meeting_critique_${seat.id}`, jsonMode: true, maxOutputTokens: 3072, messages });
      if (res.receipt) receipts.push(res.receipt);
      tracer?.recordPrompt('meeting', {
        role: 'spec',
        purpose: round > 1 ? `meeting_critique_${seat.id}_r${round}` : `meeting_critique_${seat.id}`,
        model: res.receipt?.model,
        messages,
        responsePreview: res.content,
        durationMs: res.receipt?.durationMs,
        inputTokens: res.receipt?.inputTokens,
        outputTokens: res.receipt?.outputTokens,
      });
      return normalizeCritiqueOutput(seat, parseJsonSafely(res.content).data, peerOutputs.map(p => p.seatId));
    }),
  );
  const rawCritiques = critiqueBatches.flat();
  tracer?.log('meeting', 'success', 'critique_done', `跨角色交叉质疑完成：共收集 ${rawCritiques.length} 条质疑（阻塞 ${rawCritiques.filter(c => c.severity === 'blocking').length} 条）。`);
  return rawCritiques;
}

async function runConsensusVoteRound({ llm, prd, sourceSegments, revisionFeedback, round, tracer, signal, receipts }) {
  if (!prd.inScope?.length) return [];
  tracer?.log('meeting', 'info', 'vote_start', `启动第 3 轮三席共识投票：对 ${prd.inScope.length} 条范围内需求逐条表决（同意 / 有保留 / 反对）…`);
  const seatVotes = await Promise.all(
    MEETING_SEATS.map(async seat => {
      const messages = buildMeetingVoteMessages({ seat, prd, sourceSegments, revisionFeedback, round });
      const res = await llm.chat({ signal, role: 'spec', purpose: `meeting_vote_${seat.id}`, jsonMode: true, maxOutputTokens: 3072, messages });
      if (res.receipt) receipts.push(res.receipt);
      tracer?.recordPrompt('meeting', {
        role: 'spec',
        purpose: round > 1 ? `meeting_vote_${seat.id}_r${round}` : `meeting_vote_${seat.id}`,
        model: res.receipt?.model,
        messages,
        responsePreview: res.content,
        durationMs: res.receipt?.durationMs,
        inputTokens: res.receipt?.inputTokens,
        outputTokens: res.receipt?.outputTokens,
      });
      const parsed = parseJsonSafely(res.content);
      return { ...normalizeSeatVoteOutput(seat, parsed.data, prd.inScope), parseFailed: !parsed.ok };
    }),
  );
  const aggregated = aggregateConsensusVotes(prd.inScope, seatVotes);
  const opposedCount = aggregated.filter(v => v.hasOpposition).length;
  tracer?.log('meeting', opposedCount > 0 ? 'warn' : 'success', 'vote_done', `三席共识投票完成：共 ${aggregated.length} 条需求，存在反对票 ${opposedCount} 条（反对条目已写入 Open Issues）。`);
  return aggregated;
}

function mergeModeratorCritiqueResolutions(rawCritiques, modParsed) {
  const modResolutions = Array.isArray(modParsed.critiqueResolutions) ? modParsed.critiqueResolutions : [];
  for (const c of rawCritiques) {
    const matched = modResolutions.find(r => r && typeof r.issue === 'string' && c.issue.includes(r.issue.slice(0, 12)));
    if (matched?.resolution) c.resolution = String(matched.resolution).trim();
  }
}

async function runModeratorConvergeRound({ llm, requirements, stackProfile, sourceSegments, seatOutputs, rawCritiques, revisionFeedback, previousPrd, round, tracer, signal, receipts }) {
  tracer?.log('meeting', 'info', 'moderator', `主持人汇总三席提案与交叉质疑，收敛形成第 ${round} 轮会议纪要与标准 PRD 需求基线…`);
  const modMessages = buildMeetingModeratorMessages({ requirements, stackProfile, sourceSegments, seatOutputs, critiques: rawCritiques, revisionFeedback, previousPrd, round });
  const modRes = await llm.chat({ signal, role: 'spec', purpose: 'meeting_moderator_converge', jsonMode: true, maxOutputTokens: 24576, messages: modMessages });
  if (modRes.receipt) receipts.push(modRes.receipt);
  tracer?.recordPrompt('meeting', {
    role: 'spec',
    purpose: round > 1 ? `meeting_moderator_converge_r${round}` : 'meeting_moderator_converge',
    model: modRes.receipt?.model,
    messages: modMessages,
    responsePreview: modRes.content,
    durationMs: modRes.receipt?.durationMs,
    inputTokens: modRes.receipt?.inputTokens,
    outputTokens: modRes.receipt?.outputTokens,
  });
  const parsed = parseJsonSafely(modRes.content);
  if (modRes.finishReason === 'length' && !parsed.ok) {
    tracer?.log('meeting', 'warn', 'moderator_compact_retry', '主持人首轮输出超长，启动精简 JSON 收敛重试…');
    const compactMessages = [
      modMessages[0],
      {
        role: 'user',
        content: `${modMessages[1].content}\n\n[COMPACT_RETRY] 上一轮回复触发长度上限，请保持 JSON 结构完整，但每条 requirement/rationale/steps 控制在 1-2 句精炼表述内，总输出控制在 6000 字以内。`,
      },
    ];
    const retryRes = await llm.chat({ signal, role: 'spec', purpose: 'meeting_moderator_converge_compact', jsonMode: true, maxOutputTokens: 24576, messages: compactMessages });
    if (retryRes.receipt) receipts.push(retryRes.receipt);
    const retryParsed = parseJsonSafely(retryRes.content);
    if (retryRes.finishReason === 'length' && !retryParsed.ok) {
      throw new Error('需求会议未产生完整的 PRD，主持人回复超过本次输出长度。请从会议节点重试。');
    }
    if (retryParsed.ok) return retryParsed.data;
  }
  if (modRes.finishReason === 'length' && !parsed.ok) throw new Error('需求会议未产生完整的 PRD，主持人回复超过本次输出长度。请从会议节点重试。');
  if (!parsed.ok) throw new Error('需求会议未产生完整的 PRD，请从会议节点重试。');
  return parsed.data;
}

function logMeetingStart(tracer, { round, sourceSegments, revisionFeedback }) {
  const msg = round > 1
    ? `第 ${round} 轮修订讨论会启动：原始需求切分为 ${sourceSegments.length} 段证据（SRC-01..），并发召集 ${MEETING_SEATS.length} 席重新提案。`
    : `原始需求切分为 ${sourceSegments.length} 段可追溯证据，并发启动 ${MEETING_SEATS.length} 个独立需求评审角色（${MEETING_SEATS.map(s => s.title).join('、')}）。`;
  tracer?.log('meeting', 'info', 'parallel_start', msg, revisionFeedback ? `人工修订意见：${String(revisionFeedback).trim()}` : null);
}

function logEvidenceAudit(tracer, evidenceAudit) {
  const hasInvalid = evidenceAudit.invalidCitationsRemoved > 0;
  const hasUnverified = (evidenceAudit.unverifiedItems ?? 0) > 0;
  const hasIssues = hasInvalid || hasUnverified;
  const parts = [];
  if (hasInvalid) parts.push(`拦截伪造 SRC 编号 ${evidenceAudit.invalidCitationsRemoved} 处`);
  if (hasUnverified) {
    parts.push(`发现 ${evidenceAudit.unverifiedItems} 条需人工复核的需求（冲突 ${evidenceAudit.conflictedItems ?? 0} / 无支持 ${evidenceAudit.unsupportedItems ?? 0} / 未确定 ${evidenceAudit.needsReviewItems ?? 0} / 缺编号 ${evidenceAudit.missingCitationItems ?? 0}）`);
  }
  tracer?.log(
    'meeting',
    hasIssues ? 'warn' : 'success',
    'evidence_guard',
    hasIssues
      ? `Fail-Closed 证据校验告警：${parts.join('，')}。`
      : `Fail-Closed 证据校验通过：有效引用 ${evidenceAudit.validCitations} 处，已核验 ${evidenceAudit.verifiedItems ?? 0} 条，无伪造来源编号。`,
    evidenceAudit.warnings.join('\n') || null,
  );
}

function normalizeMeetingRunOptions(options = {}) {
  return {
    llm: options.llm,
    requirements: options.requirements,
    stackProfile: options.stackProfile ?? null,
    signal: options.signal,
    revisionFeedback: options.revisionFeedback ?? null,
    previousPrd: options.previousPrd ?? null,
    parentBaselineId: options.parentBaselineId ?? null,
    enableCritiqueRound: options.enableCritiqueRound ?? true,
    enableConsensusVote: options.enableConsensusVote ?? true,
    round: options.round ?? 1,
    tracer: options.tracer ?? null,
  };
}

function draftDigest(cfg, seatOutputs, rawCritiques) {
  return hash(JSON.stringify([
    'meeting-v2', cfg.requirements, cfg.stackProfile?.stackId ?? null, cfg.round, cfg.revisionFeedback, cfg.previousPrd, cfg.parentBaselineId,
    cfg.enableCritiqueRound, cfg.llm.model, cfg.llm.baseUrl, cfg.llm.reasoningEffort, seatOutputs, rawCritiques,
  ]));
}

export function buildMeetingDraft(options, seatOutputs, rawCritiques) {
  const cfg = normalizeMeetingRunOptions(options);
  const { round, revisionFeedback, previousPrd, parentBaselineId } = cfg;
  return structuredClone({
    digest: draftDigest(cfg, seatOutputs, rawCritiques), seatOutputs, rawCritiques,
    round, revisionFeedback, previousPrd, parentBaselineId,
  });
}

async function prepareModeratorInputs(cfg, options, sourceSegments, receipts) {
  const saved = options.meetingDraft;
  if (Array.isArray(saved?.seatOutputs) && Array.isArray(saved.rawCritiques)
    && saved.digest === draftDigest(cfg, saved.seatOutputs, saved.rawCritiques)) {
    cfg.tracer?.log('meeting', 'info', 'moderator_resume', '已恢复三席提案和评审记录，从主持人汇总继续。');
    // Moderator resolutions mutate critiques. Keep the saved copy intact on another failure.
    return structuredClone({ seatOutputs: saved.seatOutputs, rawCritiques: saved.rawCritiques });
  }
  logMeetingStart(cfg.tracer, { round: cfg.round, sourceSegments, revisionFeedback: cfg.revisionFeedback });
  const seatOutputs = await runSeatProposalsRound({ ...cfg, sourceSegments, receipts });
  const rawCritiques = cfg.enableCritiqueRound
    ? await runCritiqueRound({ ...cfg, seatOutputs, sourceSegments, receipts })
    : [];
  await options.saveMeetingDraft?.(buildMeetingDraft(cfg, seatOutputs, rawCritiques));
  return { seatOutputs, rawCritiques };
}

function kickoffMinutes(prd) {
  return [
    '# 单次综合决策会议（无独立席位、质疑或投票）',
    ...prd.decisions.map(d => '- ' + d.topic + ' ' + d.resolution + '（' + d.rationale + '）'),
    ...prd.outOfScope.map(s => '- 范围外 ' + s),
    ...(prd.experienceContract?.criteria || []).map(c => '- ' + c.id + ' ' + c.outcome),
  ].join('\n');
}

async function kickoff(cfg,sourceSegments,receipts,repositoryProfile) {
  const messages = buildKickoffMessages({...cfg,sourceSegments,repositoryProfile});
  const purpose = 'meeting_compact_kickoff';
  const result = await cfg.llm.chat({role:'spec',purpose,signal:cfg.signal,jsonMode:true,maxOutputTokens:4096,messages});
  if (result.receipt) receipts.push(result.receipt);
  cfg.tracer?.recordPrompt?.('meeting',{...result.receipt,role:'spec',purpose,messages,responsePreview:result.content});
  const parsed = extractJsonObject(result.content);
  if (!parsed.inScope?.length) throw Error('单次会议缺少需求基线');
  return parsed;
}

const BRIEF_PROMPT_MAX_CHARS = 240;

function promoteBriefPromptConsensusElaborations({
  prd,
  requirements,
  sourceSegments = [],
  consensusVotes = [],
  evidenceAudit,
  tracer = null,
}) {
  const raw = String(requirements || '').trim();
  if (!raw || raw.length > BRIEF_PROMPT_MAX_CHARS || sourceSegments.length !== 1) return;
  if (!Array.isArray(consensusVotes) || !consensusVotes.length) return;
  const voteByPrd = new Map(consensusVotes.map(row => [row.prdId, row]));
  const promoted = [];
  for (const item of prd?.inScope || []) {
    if (item.evidenceVerified !== false) continue;
    if (!['unsupported', 'needs_review'].includes(item.evidenceStatus)) continue;
    if (!Array.isArray(item.sourceIds) || !item.sourceIds.length) continue;
    const reasons = item.evidenceCheck?.reasons || [];
    const hasHardDefect = reasons.some(r => ['conflicted', 'extraneous_addition', 'missing_citation', 'polarity_conflict'].includes(r?.kind));
    if (hasHardDefect) continue;
    const vote = voteByPrd.get(item.id);
    if (!vote || vote.hasOpposition || vote.outcome === 'incomplete' || Number(vote.notProvidedCount) > 0) continue;
    item.evidenceStatus = 'elaborated';
    item.evidenceVerified = true;
    item.evidenceNote = '简短原始需求经三席全票共识细化（无原文冲突、无额外伪需求）。';
    promoted.push(item.id);
  }
  if (!promoted.length) return;
  if (evidenceAudit) {
    evidenceAudit.elaboratedItems = (evidenceAudit.elaboratedItems ?? 0) + promoted.length;
    evidenceAudit.unverifiedItems = Math.max(0, (evidenceAudit.unverifiedItems ?? 0) - promoted.length);
  }
  if (Array.isArray(prd?.openIssues)) {
    const promotedSet = new Set(promoted);
    prd.openIssues = prd.openIssues.filter(issue => !(issue?.source === 'evidence_audit' && promotedSet.has(issue?.prdId)));
  }
  tracer?.log(
    'meeting',
    'info',
    'brief_prompt_consensus',
    `简短需求（${raw.length} 字）经三席全票共识细化，放行 ${promoted.length} 条无冲突细化需求（${promoted.join('、')}）。`,
  );
}

/**
 * Multi-Agent Requirements Meeting:
 * 1. Product Manager, Architect, and QA Engineer run in parallel to produce independent proposals & risk challenges.
 * 2. Cross-seat critique round checks hallucinations and conflicts.
 * 3. Moderator converges into Meeting Minutes (`meeting-minutes.md`) & PRD Baseline (`prd.md`), with missing fields recorded in Open Issues.
 * 4. All 3 seats cast consensus votes (agree / reserve / oppose) on every inScope requirement; opposed items enter Open Issues.
 */
export async function runRequirementsMeeting(options = {}) {
  const cfg = normalizeMeetingRunOptions(options);
  const receipts = [];
  const sourceSegments = buildSourceEvidenceSegments(cfg.requirements);
  const compact = options.compactKickoff || options.mode === 'compact_kickoff';
  const { seatOutputs, rawCritiques } = compact ? {seatOutputs:[],rawCritiques:[]} : await prepareModeratorInputs(cfg, options, sourceSegments, receipts);
  const modParsed = compact ? await kickoff(cfg,sourceSegments,receipts,options.repositoryProfile) : await runModeratorConvergeRound({ ...cfg, sourceSegments, seatOutputs, rawCritiques, receipts });

  const prd = normalizeModeratorOutput(modParsed, [cfg.requirements, cfg.revisionFeedback].filter(Boolean).join('\n'));
  if (compact && modParsed.experienceContract) prd.experienceContract = normalizeExperienceContract(modParsed.experienceContract);
  mergeModeratorCritiqueResolutions(rawCritiques, modParsed);
  const { critiques, evidenceAudit } = auditAndSanitizeEvidence({
    prd,
    critiques: rawCritiques,
    sourceSegments,
    revisionFeedback: [options.iterationFeedback, cfg.revisionFeedback].filter(Boolean).join('\n') || null,
  });
  logEvidenceAudit(cfg.tracer, evidenceAudit);

  const consensusVotes = !compact && cfg.enableConsensusVote
    ? await runConsensusVoteRound({ ...cfg, prd, sourceSegments, receipts })
    : [];
  applyConsensusVotesToPrd(prd, consensusVotes);
  promoteBriefPromptConsensusElaborations({
    prd,
    requirements: cfg.requirements,
    sourceSegments,
    consensusVotes,
    evidenceAudit,
    tracer: cfg.tracer,
  });

  const prdHash = hash(JSON.stringify(prd));
  const baseline = {
    baselineId: `prd-base-${prdHash.slice(0, 12)}`,
    parentBaselineId: cfg.parentBaselineId,
    sha256: prdHash,
    createdAt: new Date().toISOString(),
  };
  return {
    round: cfg.round,
    sourceSegments,
    seatOutputs,
    critiques,
    consensusVotes,
    evidenceAudit,
    baseline,
    prd,
    prdHash,
    ...(compact ? {mode:'compact_kickoff'} : {}),
    minutesMarkdown: compact ? kickoffMinutes(prd) : renderMeetingMinutesMarkdown(seatOutputs, prd, { round: cfg.round, revisionFeedback: cfg.revisionFeedback, critiques, consensusVotes, evidenceAudit, baseline }),
    prdMarkdown: renderPrdMarkdown(prd),
    receipts,
    usage: summarizeReceipts(receipts),
  };
}
