import { hashJson } from '../workspace/library.mjs';
import { safePath, decoded } from './files.mjs';

// Children cannot see sibling drafts. Only the parent may import a completed candidate.
export function visibleFiles(ctx) {
  const { prior, turn, ledger, draft } = ctx;
  const visible = draft
    ? [...prior, turn, { ...turn, files: [...(ctx.integratedSources ?? []), ...draft.files] }]
    : [...prior, turn];
  return ledger.latest(visible);
}

export function candidatePaths(ctx, task, parent, role) {
  if (task.outputs == null) return [];
  if (!Array.isArray(task.outputs) || task.outputs.length > 8) throw Error('每个子任务最多声明八个候选文件。');
  if (!task.outputs.length) return [];
  if (!ctx.turn.contribute || ctx.turn.readOnly || parent.depth || role === 'review')
    throw Error('本次只能委派只读分析，复核角色不能写入候选稿。');
  const names = task.outputs.map(safePath);
  if (new Set(names.map((s) => s.toLowerCase())).size !== names.length) throw Error('候选文件不得重名。');
  return names;
}

function candidateEvidence(turn, job) {
  return hashJson([
    turn.id,
    job.id,
    job.goal,
    job.name,
    job.status,
    job.outputs,
    job.resultHash,
    job.answer,
    job.files.map((f) => f.proof),
    job.proofs,
    ...(job.contract ? [job.contract, job.reads] : []),
    ...(job.verdict ? [job.verdict] : []),
    ...(job.runs?.length ? [job.runs, job.programChecks] : []),
  ]);
}

export function sealCandidate(turn, job, agent) {
  job.resultHash = hashJson(agent.observations);
  job.evidence = candidateEvidence(turn, job);
  return {
    name: job.name,
    workerId: job.id,
    status: job.status,
    ...(job.verdict ? { verdict: job.verdict } : {}),
    answer: job.answer,
    evidence: job.evidence,
    candidates: [
      ...new Map(job.files.map((f) => [f.path, { path: f.path, hash: f.hash, check: f.check }])).values(),
    ],
  };
}

function candidates(ctx, a, agent) {
  const { turn, ledger } = ctx;
  if (agent.depth || turn.readOnly || !turn.contribute) throw Error('只允许主 Agent 操作已授权的文件候选稿。');
  const job = turn.workersLog.find((row) => row.id === a.workerId && row.depth === 1);
  if (!job || job.status !== 'completed' || !job.files.length) throw Error('子任务尚未交回完整候选稿。');
  if (candidateEvidence(turn, job) !== job.evidence)
    throw Object.assign(Error('候选稿凭据不匹配。'), { drift: true });
  return { job, files: ledger.latest([job]) };
}

export function readCandidate(ctx, a, agent) {
  const { files } = candidates(ctx, a, agent);
  const item = files.get(safePath(a.path))?.item;
  if (!item) throw Error('请提供该子任务实际交回的文件名。');
  const value = decoded(item.path, ctx.ledger.read(ctx.turn, item));
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const start = Number.isSafeInteger(a.offset) && a.offset > 0 ? a.offset : 0;
  return {
    path: item.path,
    bytes: item.size,
    sha256: item.hash,
    length: text.length,
    text: text.slice(start, start + 6900),
  };
}

export function adopt(ctx, a, agent) {
  const { job, files } = candidates(ctx, a, agent);
  const selected = a.paths ?? [...files.keys()];
  if (!Array.isArray(selected) || !selected.length || selected.length > files.size)
    throw Error('请选择要纳入的候选稿。');
  const current = ctx.ledger.latest([ctx.turn]);
  const entries = selected.map((path) => {
    const item = files.get(safePath(path))?.item;
    if (!item) throw Error('没有名为 ' + path + ' 的候选稿。');
    const existing = current.get(path)?.item;
    if (existing) throw Error('主任务已有同名文件，请读取候选后以 replace 合并。');
    return [path, ctx.ledger.read(ctx.turn, item), item.id];
  });
  const adopted = ctx.ledger.write(ctx.turn, job.name, entries, null, job.id);
  return adopted.map((f) => ({ path: '@/' + f.path, sha256: f.hash, check: f.check }));
}
