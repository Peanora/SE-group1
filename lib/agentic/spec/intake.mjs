import { buildSourceEvidenceSegments } from '../../core/contracts.mjs';
import { auditAndSanitizeEvidence, normalizeModeratorOutput } from '../meeting.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { digestText } from '../context.mjs';

// Only index explicit line-leading anchors. References inside a sentence
// (e.g. "requires REQ-001") must not create or replace a requirement.
export function sourceRequirements(text) {
  const index = new Map();
  for (const segment of buildSourceEvidenceSegments(text)) {
    for (const line of segment.text.split('\n')) {
      const match = line.match(/^\s*[#>*\-\d.)\s]*(REQ-\d+)\b(.*)$/u);
      if (!match) continue;
      const [, id, rest] = match;
      const description = rest.replaceAll('**', '').replace(/^[\s:：—-]+/u, '').trim();
      const entry = index.get(id);
      if (entry) throw new Error('Duplicate requirement in source: ' + id);
      index.set(id, { id, title: description.split(/[：:]/u)[0].slice(0, 48), description, sourceQuote: line.trim(), sourceIds: [segment.id] });
    }
  }
  return index;
}

// An approved raw request is sufficient for a serial build. No simulated
// personas, votes or estimates. Human PRD gates retain the full meeting.
export function captureRequirements(text) {
  const sourceSegments = buildSourceEvidenceSegments(text);
  if (!sourceSegments.length) throw new Error('Empty requirement baseline');
  const rows = [...sourceRequirements(text).values()];
  const source = rows.length ? rows : sourceSegments.map(({ id, text }) => ({ sourceIds: [id], sourceQuote: text }));
  const title = text.split('\n').find(line => line.trim())?.replace(/^#+\s*/u, '').slice(0, 90);
  const prd = normalizeModeratorOutput({
    projectTitle: title, executiveSummary: '按原始需求建立基线，业务规则和边界以原文为准。',
    inScope: source.map(row => ({ sourceIds: row.sourceIds, sourceBasis: row.sourceQuote,
      title: row.title || row.sourceQuote.slice(0, 64), requirement: row.sourceQuote })),
  });
  // Keep only anchors extracted from the raw line. A generated PRD number
  // carries no information about the REQ number used in that line.
  const anchors = new Map(rows.map(row => [row.sourceQuote, row.id]));
  for (const item of prd.inScope) {
    const id = anchors.get(item.requirement);
    if (id) item.originalReqId = id;
  }
  const { evidenceAudit } = auditAndSanitizeEvidence({ prd, sourceSegments });
  const sourceHash = digestText(text);
  const prdHash = digestText(JSON.stringify(prd));
  const baseline = { baselineId: 'source-' + sourceHash.slice(0, 12), sha256: prdHash, sourceHash };
  const note = '增量流程直接登记原文及来源，未执行多角色会议或表决。';
  return {
    mode: 'source', round: 1, sourceSegments, prd, prdHash, baseline, evidenceAudit,
    seatOutputs: [], critiques: [], consensusVotes: [], receipts: [], usage: summarizeReceipts([]),
    minutesMarkdown: ['# 需求来源记录', note, '原文 SHA-256 ' + sourceHash].join('\n\n'),
    prdMarkdown: ['# 需求基线', note, text].join('\n\n'),
  };
}

// Keep the design selection rules from f427a7a local to the spec input.
// No profile, budget, coding strategy or acceptance flags are switched.
const ENTITY_SIGNAL = {
  maxScore: 20,
  patterns: [
    [12, /多(?:个)?(?:核心)?(?:关联)?实体|跨实体|关联表|外键|多表|[5-9]\s*\+\s*(?:\w+\s+)?entities\b|\d+\s*\+\s*(?:核心)?(?:关联)?实体|\b(?:multi[- ]entity|foreign keys?|relational schema|multiple tables)\b/iu],
    [4, /库存|耗材|订单|\b(?:inventory|orders?)\b/iu],
    [4, /预约|候补|设备|\b(?:reservations?|waitlists?|equipment)\b/iu],
    [4, /审批|工单|课程|成员|项目|\b(?:approvals?|tickets?|courses?|members?|projects?)\b/iu],
    [4, /审计|\baudit (?:logs?|tables?)\b/iu],
  ],
};
const AUTH_SIGNAL = {
  maxScore: 20,
  patterns: [
    [10, /\b(?:rbac|multi[- ]role|role[- ]based)\b|三角色|多角色|权限隔离/iu],
    [4, /管理员|审核员|\b(?:administrators?|reviewers?)\b/iu],
    [4, /登录|鉴权|认证|会话|\b(?:log[ -]?in|auth(?:entication|orization)|sessions?)\b/iu],
    [2, /\b(?:401|403)\b|审计日志|\baudit logs?\b/iu],
  ],
};
const STATE_SIGNAL = {
  maxScore: 18,
  patterns: [
    [6, /状态机|状态流转|状态跃迁|审批流|\b(?:state machines?|state transitions?|approval workflows?)\b/iu],
    [6, /冲突检测|时段冲突|时间区间重叠|并发|抢占|\b(?:conflict (?:checking|detection)|concurren(?:cy|t)|overlapping time slots)\b/iu],
    [6, /事务|候补|队列|乐观锁|\b(?:transactions?|waitlists?|queues?|(?:optimistic |pessimistic )?locking)\b/iu],
  ],
};
const MODULAR_PROFILE = /\bmedium-modular\b|\bsrc\/modules\//iu;
const MODULAR_ARCHITECTURE = /\bpublic\/components\/|多模块|子模块|组件拆分|模块拆分|\b(?:multi[- ]module|submodules?)\b/iu;

function weight(text, { maxScore, patterns }) {
  return Math.min(maxScore, patterns.reduce((n, [points, regex]) => n + (regex.test(text) ? points : 0), 0));
}

function needsSharedOutline(text) {
  const count = new Set(text.toUpperCase().match(/\bREQ-\d+\b/gu)).size
    || (text.match(/^[\t ]*(?:[-*+]|\d+[.)、])[\t ]+\S.*$/gmu) ?? []).length;
  const entity = weight(text, ENTITY_SIGNAL);
  const auth = weight(text, AUTH_SIGNAL);
  const state = weight(text, STATE_SIGNAL);
  if (count >= 12 || MODULAR_PROFILE.test(text) || (auth >= 14 && (entity >= 12 || state >= 12))) return true;
  const volume = text.length > 1400 ? 6 : text.length > 900 ? 3 : 0;
  const countScore = count >= 8 ? 16 : count >= 5 ? 8 : 2;
  return entity + auth + state + volume + countScore + (MODULAR_ARCHITECTURE.test(text) ? 6 : 0) >= 45;
}

export function useOutline(ctx) {
  return ctx.template === 'standard' && !ctx.trimmedIteration && ctx.runDesignReview
    && ctx.nodeEnabled('spec', true) && ctx.nodeEnabled('planning', true)
    && needsSharedOutline(ctx.effectiveRequirements.trim());
}
