import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { digestText } from '../context.mjs';
import { renderMeetingMinutesMarkdown, renderPrdMarkdown } from '../meeting.mjs';
import { renderArchitectureMarkdown, renderSchedulePlanMarkdown, renderSpecMarkdown, renderTasksMarkdown } from '../planning.mjs';
import { renderDesignReviewMarkdown, renderRiskRegisterMarkdown, renderTestPlanMarkdown } from '../design-review.mjs';

const MIN_REFERENCE_BYTES = 1024;
const reports = [
  [null, 'architectureMarkdown', 'architecture.md', snap => renderArchitectureMarkdown(snap.taskPlan?.architecture, snap.specResult?.spec)],
  [null, 'tasksMarkdown', 'task.md', snap => renderTasksMarkdown(snap.taskPlan.tasks, snap.specResult?.spec, snap.taskPlan)],
  [null, 'scheduleMarkdown', 'schedule-plan.md', snap => renderSchedulePlanMarkdown(snap.planSchedule ?? snap.taskPlan.schedule, snap.specResult?.spec)],
  ['meetingResult', 'minutesMarkdown', 'meeting-minutes.md', snap => {
    const { prd, seatOutputs, ...options } = snap.meetingResult;
    return renderMeetingMinutesMarkdown(seatOutputs, prd, options);
  }],
  ['meetingResult', 'prdMarkdown', 'prd.md', snap => renderPrdMarkdown(snap.meetingResult.prd)],
  ['specResult', 'specMarkdown', 'spec.md', (snap, requirements) => renderSpecMarkdown(snap.specResult.spec, requirements)],
  ['designReview', 'designReviewMarkdown', 'design-review-report.md', snap => renderDesignReviewMarkdown(snap.designReview, snap.specResult?.spec)],
  ['designReview', 'testPlanMarkdown', 'test-plan.md', snap => renderTestPlanMarkdown(snap.designReview.testPlan, snap.specResult?.spec)],
  ['designReview', 'riskRegisterMarkdown', 'risk-register.md', snap => renderRiskRegisterMarkdown(snap.designReview.risks, snap.specResult?.spec)],
];
const reportNames = new Set(reports.map(([, , name]) => name));

function mapReports(snapshot, mapValue) {
  if (!snapshot) return snapshot;
  const result = { ...snapshot };
  for (const [container, key, name, render] of reports) {
    const source = container ? result[container] : result;
    if (source?.[key] == null) continue;
    const value = mapValue(source[key], name, render);
    if (container) result[container] = { ...source, [key]: value };
    else result[key] = value;
  }
  return result;
}

function artifactReference(name, content) {
  return { artifactRef: name, sha256: digestText(content), bytes: Buffer.byteLength(content), summary: content.trimStart().split(/\r?\n/u, 1)[0].slice(0, 160) };
}

export function offloadSnapshotReports(snapshot, artifacts) {
  const byName = new Map(artifacts.map(artifact => [artifact.name, artifact]));
  return mapReports(snapshot, (content, name) => {
    if (typeof content !== 'string' || Buffer.byteLength(content) < MIN_REFERENCE_BYTES) return content;
    if (byName.get(name)?.content !== content) return content;
    return artifactReference(name, content);
  });
}

export function hydrateSnapshotReports(snapshot, artifacts = [], requirements = '') {
  const byName = new Map(artifacts.map(artifact => [artifact.name, artifact]));
  return mapReports(snapshot, (value, name, render) => {
    if (value.artifactRef !== name) return value;
    const content = byName.get(name)?.content;
    if (typeof content === 'string' && digestText(content) === value.sha256) return content;
    return render(snapshot, requirements);
  });
}

function isLargeReport(artifact) {
  return reportNames.has(artifact.name) && typeof artifact.content === 'string' && Buffer.byteLength(artifact.content) >= MIN_REFERENCE_BYTES;
}

export async function persistCheckpointArtifacts(directory, artifacts = []) {
  if (!artifacts.some(isLargeReport)) return artifacts;
  const artifactDir = path.join(directory, 'checkpoint-artifacts');
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  return Promise.all(artifacts.map(async artifact => {
    if (!isLargeReport(artifact)) return artifact;
    const { content, ...metadata } = artifact;
    const reference = artifactReference(artifact.name, content);
    await writeFile(path.join(artifactDir, reference.sha256), content, { encoding: 'utf8', mode: 0o600 });
    return { ...metadata, ...reference };
  }));
}

async function loadCheckpointArtifact(directory, artifact) {
  if (!artifact.artifactRef) return artifact;
  if (!/^[a-f0-9]{64}$/u.test(artifact.sha256)) return null;
  try {
    const content = await readFile(path.join(directory, 'checkpoint-artifacts', artifact.sha256), 'utf8');
    if (digestText(content) !== artifact.sha256) return null;
    const restored = { ...artifact, content };
    delete restored.artifactRef;
    delete restored.summary;
    return restored;
  } catch {
    return null;
  }
}

export async function restoreCheckpointArtifacts(directory, checkpoint) {
  if (!checkpoint?.priorArtifacts?.some(artifact => artifact.artifactRef)) return checkpoint;
  const artifacts = await Promise.all(checkpoint.priorArtifacts.map(artifact => loadCheckpointArtifact(directory, artifact)));
  return { ...checkpoint, priorArtifacts: artifacts.filter(Boolean) };
}
