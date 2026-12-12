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
