import { isDeepStrictEqual } from 'node:util';

export function unresolvedMeetingRequest(request) {
  return request?.usage == null && request?.terminationConfirmed !== true;
}

const closedAttempt = attempt => Number.isInteger(attempt.used) && Array.isArray(attempt.requests)
  && attempt.used === attempt.requests.length;

function completedLater(round, attempts, attempt) {
  const node = round.nodes?.find(item => item.id === attempt.nodeId);
  if (node?.status !== 'passed') return false;
  const stoppedAt = Date.parse(attempt.startedAt);
  return attempts.some(later => later.nodeId === attempt.nodeId && closedAttempt(later)
    && later.requests.every(request => !unresolvedMeetingRequest(request)) && Date.parse(later.startedAt) > stoppedAt
    && node.attempts?.some(pass => pass.status === 'passed' && isDeepStrictEqual(pass.binding, round.binding)
      && Date.parse(pass.at) >= Date.parse(later.startedAt) && Date.parse(pass.finishedAt) >= Date.parse(pass.at)));
}

/** A newer successful checkpoint releases control flow, retaining unknown older use. */
export function hasUnresolvedMeetingRequests(run) {
  return (run.specReview?.rounds ?? []).some(round => {
    const attempts = round.modelRequests?.attempts ?? [];
    return attempts.some(attempt => !closedAttempt(attempt)
      || attempt.requests.some(unresolvedMeetingRequest) && !completedLater(round, attempts, attempt));
  });
}
