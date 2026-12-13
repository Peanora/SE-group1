/**
 * Shared valid grounded mock responses for multi-role requirements meetings.
 * Used by integration tests exercising downstream stages without mocking broken meetings.
 */
export function buildMockMeetingReply(purpose, {
  projectTitle = 'Demo App',
  summary = 'Demo application',
  items = [{ id: 'PRD-001', title: 'Core feature', priority: 'P0', requirement: 'Deliver the requested core feature.', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
} = {}) {
  const normalizedItems = items.map((item, idx) => ({
    id: item.id || `PRD-${String(idx + 1).padStart(3, '0')}`,
    title: item.title || `Feature ${idx + 1}`,
    priority: item.priority || 'P0',
    requirement: item.requirement || item.title || `Feature ${idx + 1}`,
    sourceBasis: item.sourceBasis || 'SRC-01',
    sourceIds: Array.isArray(item.sourceIds) && item.sourceIds.length ? item.sourceIds : ['SRC-01'],
  }));

  if (purpose.startsWith('meeting_seat_')) {
    return {
      stanceSummary: `${projectTitle} grounded proposal`,
      proposals: normalizedItems.map(item => ({
        topic: item.title,
        detail: item.requirement,
        sourceBasis: item.sourceBasis,
        sourceIds: item.sourceIds,
      })),
      risksAndQuestions: [],
      nonGoals: [],
    };
  }
  if (purpose.startsWith('meeting_critique_')) {
    return { critiques: [] };
  }
  if (purpose === 'meeting_moderator_converge') {
    return {
      projectTitle,
      executiveSummary: summary,
      inScope: normalizedItems,
      outOfScope: [],
      acceptanceCriteria: normalizedItems.map(item => `${item.title} verified`),
      openIssues: [],
    };
  }
  if (purpose.startsWith('meeting_vote_')) {
    return {
      votes: normalizedItems.map(item => ({ prdId: item.id, vote: 'agree', reason: 'Grounded in SRC-01' })),
    };
  }
  return null;
}
