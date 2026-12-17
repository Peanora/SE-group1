// Read-only, bounded context for the conversation. Source, native prompts,
// QA scripts and draft bodies live exclusively in the execution checkpoint.
export function summarizeCoordination(view) {
  if (!view) return {};
  const recent = view.events?.at(-1);
  const tasks = view.stages.flatMap(stage => [...stage.tasks, stage.repair].filter(Boolean));
  return { coordination: {
    planRevision: view.planRevision, scheduleRevision: view.scheduleRevision,
    sequence: view.sequence, status: view.status, pauseReason: view.pauseReason, firstError: view.firstError,
    stable: view.stable?.version, candidate: view.candidate?.version, activity: view.activity,
    blockers: view.issues.filter(i => i.status !== 'resolved').map(i => i.id),
    incidents: view.issues.filter(i => i.status !== 'resolved').slice(-4).map(i => ({
      id: i.id, version: i.version, type: i.impact.kind, status: i.status,
      owner: i.assignedTo || i.impact.owner, held: i.impact.recalled, error: i.error.slice(0, 380),
    })),
    current: view.leases.filter(l => ['active', 'revoking'].includes(l.status))
      .map(({ kind, stageIndex, taskId, owner, status }) => ({ kind, stageIndex, taskId, owner, status })),
    waiting: tasks.filter(r => ['held', 'question', 'pausing'].includes(r.status) ||
      (r.status === 'pending' && r.reason !== '等待阶段开启')).slice(0, 10)
      .map(({ id, owner, reason }) => ({ id, owner, reason: reason.slice(0, 240) })),
    questions: view.questions.filter(q => !q.answer).slice(-4)
      .map(({ taskId, text }) => ({ taskId, text: text.slice(0, 360) })),
    changed: view.scopeChange?.affected, recheck: view.scopeChange?.recheck,
    event: recent?.type, message: recent?.text?.slice(0, 360),
  } };
}
