import { buildSourceEvidenceSegments } from '../../core/contracts.mjs';
import { auditAndSanitizeEvidence, normalizeModeratorOutput } from '../meeting.mjs';
import { summarizeReceipts } from '../llm.mjs';
import { digestText } from '../context.mjs';

// Keep SRC identifiers tied to the original paragraphs even when an anchor
// and additional requirements occur on separate lines in the same paragraph.
const REQ_ANCHOR = /^\s*[#>*\-\d.)\s]*(REQ-\d+)\b(.*)$/u;
const EXCLUDED = /^(?:非目标|范围外|不在范围内|不包含|本期不做|不做事项|out of scope|non[- ]?goals?)\s*[:：]?$/iu;
const SECTION = /^(?:需求说明|需求列表|验收标准|验收条件|功能需求|非功能需求|项目需求|需求范围|本期范围|目标|约束|功能列表|范围内|in scope|acceptance criteria|requirements)\s*[:：]?$/iu;
const EXCLUDED_LINE = /^(?:(?:非目标|范围外|out of scope|non[- ]?goals?)\s*[:：]|(?:本期|本次|本版|当前版本)(?:明确)?(?:不做|不包含|不支持|暂不实现))/iu;
const POST_RELEASE_TAIL_RE = /(?:请用实际操作和测试确认[。.]?\s*)?(?:交付后|完成后)在原会话.{0,120}(?:交接说明|汇报|回报|检查结果)[。.]?\s*$/u;

function stripPostReleaseTail(text) {
  const cleaned = String(text || '').replace(POST_RELEASE_TAIL_RE, '').trim();
  return cleaned || String(text || '').trim();
}

function readSection(line, state) {
  const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
  const label = (heading?.[2] || line).replaceAll('**', '').trim();
  const depth = heading?.[1].length ?? 1;
  if (!heading && !EXCLUDED.test(label) && !SECTION.test(label)) return false;
  if (state.exclude && depth > state.exclude) return true;
  state.exclude = EXCLUDED.test(label) ? depth : 0;
  if (heading && !state.exclude && /必须|应当|需要|支持|禁止|允许|实现|不得|\b(?:must|shall|required)\b/iu.test(label)) return false;
  return true;
}

function addAnchor(index, match, row) {
  const [, id, rest] = match;
  if (index.has(id)) throw new Error('Duplicate requirement in source: ' + id);
  const description = rest.replaceAll('**', '').replace(/^[\s:：—-]+/u, '').trim();
  const entry = { ...row, id, title: description.split(/[：:]/u)[0].slice(0, 48), description };
  index.set(id, entry);
  return entry;
}

function continuesAnchor(raw, previous) {
  if (!previous) return false;
  // Indented subclauses and the outcome of the preceding operation belong
  // to that anchor. Plain standalone requirements keep their own source row.
  return /^\s+/u.test(raw)
    || /^(?:其中|否则|此时|该操作|该接口|若失败|失败时|成功时|if so\b|otherwise\b)/iu.test(raw)
    || /^(?:并发|重复|异常|再次|越权|超时|无效).*(?:返回|响应|拒绝|不再|不得)/u.test(raw);
}

function collectSegment(segment, state) {
  let lines = [];
  let previous = null;
  const row = sourceQuote => ({ sourceIds: [segment.id], sourceQuote });
  const flush = () => {
    const quote = lines.join('\n').trim();
    if (quote) state.source.push(row(quote));
    lines = [];
  };
  for (const raw of segment.text.split('\n')) {
    const line = raw.trim();
    const match = line.match(REQ_ANCHOR);
    const heading = !match && readSection(line, state);
    const excluded = state.exclude || EXCLUDED_LINE.test(line.replace(/^[-*+]\s+/u, ''));
    if (match || heading || excluded || /^(?:[-*+#]|\d+[.)、])\s+/u.test(line)) {
      flush();
      previous = null;
    }
    if (heading || !line) continue;
    if (excluded) state.outOfScope.push(line);
    else if (match) {
      previous = addAnchor(state.index, match, row(line));
      state.source.push(previous);
    } else if (continuesAnchor(raw, previous)) {
      previous.sourceQuote += '\n' + raw;
      previous.description += '\n' + line;
    } else {
      previous = null;
      lines.push(raw);
    }
  }
  flush();
}

function collectSource(segments) {
  const state = { source: [], index: new Map(), outOfScope: [], exclude: 0 };
  for (const segment of segments) collectSegment(segment, state);
  return state;
}

export function sourceRequirements(text) {
  return collectSource(buildSourceEvidenceSegments(text)).index;
}

export function captureRequirements(text) {
  const sourceSegments = buildSourceEvidenceSegments(text);
  if (!sourceSegments.length) throw new Error('Empty requirement baseline');
  const { source, index, outOfScope } = collectSource(sourceSegments);
  const title = text.split('\n').find(line => line.trim())?.replace(/^#+\s*/u, '').slice(0, 90);
  const prd = normalizeModeratorOutput({
    projectTitle: title, executiveSummary: '按原始需求建立基线，业务规则和边界以原文为准。',
    outOfScope,
    inScope: source.map(row => {
      const reqText = stripPostReleaseTail(row.sourceQuote);
      return {
        sourceIds: row.sourceIds, sourceBasis: reqText,
        title: row.title || reqText.slice(0, 64), requirement: reqText,
      };
    }),
  });
  // Keep only anchors extracted from the raw line. A generated PRD number
  // carries no information about the REQ number used in that line.
  const anchors = new Map([...index.values()].map(row => [row.sourceQuote, row.id]));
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
