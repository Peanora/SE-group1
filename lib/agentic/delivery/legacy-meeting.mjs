import { buildSourceEvidenceSegments } from '../../core/contracts.mjs';
import { CODEX_MODEL_ENDPOINT, CODEX_PROVIDER_ID } from '../../core/codex-provider.mjs';
import { digestText } from '../context.mjs';
import { buildMeetingDraft, normalizeCritiqueOutput } from '../meeting.mjs';
import { MEETING_SEATS, buildMeetingCritiqueMessages } from '../prompts/meeting.mjs';
import { readPrompt } from './prompt-archive.mjs';

// Old seat response previews could be clipped. Each normalized proposal also
// appears in two independently archived critique inputs. Require both copies.
function timedOutDuringSummary(cp, selection) {
  const last = cp.priorReceipts?.at(-1);
  return selection?.targetId === CODEX_PROVIDER_ID && last?.model === selection.model
    && last?.purpose === 'meeting_moderator_converge' && last.error === 'model_timeout';
}

function eligible(cp, selection) {
  const trace = cp.priorNodeTraces?.meeting;
  return timedOutDuringSummary(cp, selection)
    && trace?.status === 'failed' && trace.inputContext?.meetingRound === 1
    && trace.promptIndex?.length === 6 && !trace.inputContext.revisionFeedback
    && trace.inputContext.requirementHash === digestText(cp.requirements)
    && cp.workflowGraph?.enableCrossCritique !== false;
}

async function loadCritique(dir, trace, seat, model) {
  const purpose = 'meeting_critique_' + seat.id;
  const ref = trace.promptIndex.find(entry => entry.purpose === purpose);
  const row = await readPrompt(dir, trace, ref?.callIndex);
  if (row.model !== model || row.purpose !== purpose || row.truncated || row.error
    || row.responsePreview.includes('[redacted]') || row.userPrompt.includes('[redacted]')) return null;
  const { peerProposals } = JSON.parse(row.userPrompt);
  const reply = JSON.parse(row.responsePreview);
  if (!Array.isArray(reply.critiques) || peerProposals.length !== 2) return null;
  return { seat, row, peerProposals, reply };
}

function reconstruct(rows, requirements, selection) {
  const peers = rows.flatMap(item => item.peerProposals);
  const seatOutputs = MEETING_SEATS.map(seat => ({
    ...peers.find(peer => peer.seatId === seat.id), parseFailed: false,
  }));
  const sourceSegments = buildSourceEvidenceSegments(requirements);
  const rawCritiques = [];
  for (const { seat, row, reply } of rows) {
    const ownOutput = seatOutputs.find(o => o.seatId === seat.id);
    const peerOutputs = seatOutputs.filter(o => o.seatId !== seat.id);
    const [system, user] = buildMeetingCritiqueMessages({ seat, ownOutput, peerOutputs, sourceSegments });
    if (system.content !== row.systemPrompt || user.content !== row.userPrompt) return null;
    if (ownOutput.proposals.some(p => p.detail.endsWith('…'))) return null;
    rawCritiques.push(...normalizeCritiqueOutput(seat, reply, peerOutputs.map(peer => peer.seatId)));
  }
  const llm = { model: selection.model, reasoningEffort: selection.reasoningEffort, baseUrl: CODEX_MODEL_ENDPOINT };
  return buildMeetingDraft({ requirements, llm }, seatOutputs, rawCritiques);
}

export async function recoverLegacyMeeting(dir, cp, selection, feedback = '') {
  try {
    if (String(feedback).trim() || cp.greenfieldSnapshot?.meetingDraft || !eligible(cp, selection)) return null;
    const trace = cp.priorNodeTraces.meeting;
    const rows = await Promise.all(MEETING_SEATS.map(seat => loadCritique(dir, trace, seat, selection.model)));
    return rows.every(Boolean) ? reconstruct(rows, cp.requirements, selection) : null;
  } catch {
    // Missing, malformed or mismatched archives are never used as meeting inputs.
    return null;
  }
}
