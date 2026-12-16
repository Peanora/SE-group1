import { setTimeout as delay } from 'node:timers/promises';
import { addStep } from './ledger.mjs';

export const publicationBusy = (job) => ['running', 'pausing', 'stopping'].includes(job.status);
export function describePublication(job) {
  const version = job.versions.at(-1);
  return {
    id: job.id,
    status: job.status,
    title: job.name,
    statistics: job.statistics,
    revision: job.revision,
    done: job.tasks.filter((t) => t.status === 'completed').length,
    total: job.tasks.length,
    active: job.tasks.filter((t) => ['waiting', 'running'].includes(t.status)).map((t) => t.title),
    ...(version ? { version: version.version, hash: version.hash } : {}),
  };
}

export async function validatePublication(ctx) {
  const { publication: record } = ctx.turn;
  if (record.status !== 'completed' || !record.hash || !record.version)
    throw Error('资料任务尚未通过交付复验，请查看资料核对面板。');
  const get = (action) => ctx.workroom.dispatch(ctx.root, { ...action, runId: record.id });
  const actual = await get({ verb: 'status' });
  if (actual.versions.find((v) => v.version === record.version)?.hash !== record.hash)
    throw Error('作品版本与交付凭据不一致。');
  await get({ verb: 'export', version: record.version });
  await get({ verb: 'preview', version: record.version });
}

// A publication uses its own offline checks. It cannot spend an implicit second model allowance.
export async function publication(ctx, a) {
  const { turn, workroom, root, signal, persist } = ctx;
  if (!root || !workroom) throw Error('请先选择包含原始资料的工作目录。');
  const get = (action) => workroom.dispatch(root, action);
  let job;
  if (turn.publication) {
    job = await get({ verb: 'status', runId: turn.publication.id });
    if (['paused', 'interrupted'].includes(job.status) && !job.calls.length)
      job = await get({ verb: 'resume', runId: job.id, revision: job.revision });
  } else {
    const scan = await get({ verb: 'scan' });
    signal.throwIfAborted();
    job = await get({
      verb: 'start',
      request: (a.request || turn.goal).slice(0, 4000),
      source: scan.digest,
      modelRoles: [],
      format: a.format || 'auto',
      isolate: false,
      explore: a.compare === true,
    });
  }
  const mark = () => {
    turn.publication = describePublication(job);
    persist();
  };
  mark();
  try {
    while (publicationBusy(job)) {
      await delay(600, null, { signal });
      job = await get({ verb: 'status', runId: job.id });
      mark();
    }
    if (job.status === 'waiting') return { ...turn.publication, requiresHuman: true };
    await validatePublication(ctx);
    addStep(turn, '资料工作流', '作品包复验通过', turn.publication.hash);
    return turn.publication;
  } finally {
    if (signal.aborted && job.status === 'running') {
      await get({ verb: turn.stopping ? 'stop' : 'pause', runId: job.id, revision: job.revision }).catch(() => {});
    }
  }
}

export function softwareProposal(turn, a) {
  if (typeof a.request !== 'string' || !a.request.trim() || a.request.length > 16000)
    throw Error('需要明确的软件需求。');
  turn.proposal = { request: a.request.trim(), template: a.template === 'fast' ? 'fast' : 'standard' };
  return { requiresHuman: true, summary: '待用户核对开发范围、工作区和模型用量。尚未开始开发。' };
}
