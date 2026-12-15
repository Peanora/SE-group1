import { randomUUID } from 'node:crypto';
import { affectedBy, decideBatch, recoveryDecision } from '../workflow/router.mjs';
import { taskById, scopeTickets, enrichTickets, finalTickets, sealedInput } from './tickets.mjs';
import { logEvent } from './store.mjs';
import { executeWorker } from './workers.mjs';

export function attachBindings(job, tickets) {
  for (const t of tickets) {
    if (Object.hasOwn(job.bindings, t.id)) t.binding = job.bindings[t.id];
    t.attempt = job.history.findLast((previous) => previous.id === t.id)?.attempt ?? t.attempt;
  }
}
function expandAfter(job, t, value) {
  let extra = [];
  if (t.id === 'join' || t.id === 'curate') {
    if (t.id === 'join') extra = scopeTickets(job, value);
    else if (!job.criteria) extra = enrichTickets(job);
    job.statistics = {
      rows: value.records.length,
      images: value.images.length,
      matched: value.records.filter((r) => r.image).length,
      quotes: value.records.filter((r) => r.quote).length,
      issues: value.issues,
      conflicts: value.conflicts,
      stage: t.id,
    };
    job.conflicts = value.conflicts;
  }
  if (t.id === 'compose') {
    extra = finalTickets(job);
    job.candidates = value.editions.map(({ id, label, hash, title }) => ({ id, label, hash, title }));
  }
  if (t.id === 'plan') {
    job.route = value;
    if (job.criteria) extra = enrichTickets(job);
  }
  if (t.id === 'publish') job.versions.push({ ...value, time: t.ended, version: job.versions.length + 1 });
  if (!extra.length) return;
  attachBindings(job, extra);
  job.tasks.push(...extra);
  logEvent(job, t.id, '根据本步结果安排 · ' + extra.map((v) => v.title).join('、'), 'expand');
}

function timeoutFor(t) {
  return t.binding ? 960000 : 240000;
}

function recordFailure(env, job, t, e) {
  if (t.id === 'criteria' && e.checks) t.checks = e.checks;
  if (t.id !== 'review' || e.code !== 'review_rejected' || !e.hash) return;
  job.rejections ??= [];
  if (!job.rejections.some((r) => r.hash === e.hash))
    job.rejections.push({ hash: e.hash, reason: env.redact(e.reason) });
}

async function runOne(env, job, t, stop) {
  const { ledger } = env;
  const deadline = AbortSignal.timeout(timeoutFor(t));
  const signal = AbortSignal.any([stop, deadline]);
  try {
    for (const dep of t.deps) ledger.read(job, dep);
    const read = (id) => ledger.read(job, id);
    // Workers only return data. The coordinator owns checkpoint/receipt state.
    const outcome = await executeWorker({ ...env, job, t, read, signal });
    signal.throwIfAborted();
    ledger.finish(job, t, outcome.value, outcome.summary);
    expandAfter(job, t, outcome.value);
  } catch (e) {
    t.status = stop.aborted ? 'interrupted' : 'failed';
    t.ended = new Date().toISOString();
    const reason = deadline.aborted ? '工作长时间没有结束，已停止本项。' : String(e?.message || '任务中断');
    t.error = env.redact(reason.replaceAll(env.root, '[输入目录]').replaceAll(env.base, '[工作区]')).slice(0, 600);
    recordFailure(env, job, t, e);
    const route = recoveryDecision(t, e?.code, job.chosen ?? 'A');
    t.recovery = route.reason;
    t.recommended = route.target;
    logEvent(job, t.id, t.error + ' ' + t.recovery, 'failure');
  } finally {
    ledger.persist(job);
  }
}

function openStep(job, t, reason) {
  t.started = new Date().toISOString();
  t.attempt++;
  t.status = t.kind === 'human' ? 'waiting' : 'running';
  if (t.kind === 'human') t.challenge = { id: randomUUID(), hash: sealedInput(job, t) };
  t.assignment = randomUUID();
  t.reason = reason;
  t.wave = job.wave;
  const runner = t.binding?.model ?? (t.kind === 'human' ? '等待确认' : '本地处理');
  logEvent(job, t.id, t.title + ' · ' + runner + ' · ' + reason, 'dispatch');
}

function nextStop(job) {
  if (job.tasks.some((t) => t.status === 'failed')) return 'failed';
  if (job.tasks.some((t) => t.status === 'waiting')) return 'waiting';
  if (job.tasks.every((t) => t.status === 'completed')) return 'completed';
  if (job.status === 'pausing') return 'paused';
  throw Error('任务依赖未满足，未生成新结果。');
}

export async function drive(env, job, stop) {
  try {
    while (!stop.aborted && job.status === 'running') {
      const batch = decideBatch(job.tasks, { width: job.width });
      if (!batch.length) break;
      job.wave = (job.wave ?? 0) + 1;
      for (const d of batch) openStep(job, taskById(job, d.id), d.reason);
      env.ledger.persist(job);
      const workers = batch.map((d) => taskById(job, d.id)).filter((t) => t.status === 'running');
      await Promise.all(workers.map((t) => runOne(env, job, t, stop)));
      if (workers.some((t) => t.status === 'failed')) break;
    }
    job.status = stop.aborted ? (job.status === 'stopping' ? 'stopped' : 'interrupted') : nextStop(job);
  } catch (e) {
    job.status = 'failed';
    logEvent(job, 'router', env.redact(e.message), 'failure');
  } finally {
    env.ledger.persist(job);
  }
}

function approvedValue(t, job, ledger, action) {
  if (t.id === 'choice') {
    if (!ledger.read(job, 'compose').editions.some((c) => c.id === action.edition))
      throw Error('请选择候选版本。');
    return { edition: action.edition };
  }
  const choices = action.resolutions ?? {};
  if (typeof choices !== 'object' || Array.isArray(choices)) throw Error('归属选择无效。');
  const images = ledger.read(job, 'images').items;
  if (!job.statistics.rows && !job.statistics.images && !Object.keys(choices).length) {
    throw Error('所有图片都有题名冲突，请至少选定一张图的来源。');
  }
  for (const [id, source] of Object.entries(choices)) {
    if (!images.some((item) => item.id === id && item.conflict && item.choices.some((c) => c.id === source)))
      throw Error('图片归属不在确认范围内。');
  }
  return { resolutions: choices };
}

export function approve(job, ledger, action) {
  const t = taskById(job, action.ticket);
  if (
    job.status !== 'waiting' ||
    t.status !== 'waiting' ||
    !action.challenge ||
    t.challenge?.id !== action.challenge ||
    t.challenge.hash !== sealedInput(job, t) ||
    action.confirmed !== true
  )
    throw Error('审批已变化，请刷新。');
  for (const dep of t.deps) ledger.read(job, dep);
  const value =
    t.id === 'resolve' && !job.tasks.some((k) => k.id === 'images')
      ? { resolutions: {} }
      : approvedValue(t, job, ledger, action);
  const summary =
    t.id === 'choice' ? '人工选定方案 ' + value.edition : '人工确认材料范围，未指定归属的争议图片保持隔离';
  ledger.finish(job, t, { ...value, approval: t.challenge.id }, summary);
  if (t.id === 'choice') job.chosen = value.edition;
  delete t.challenge;
}

function resetTask(t) {
  for (const k of [
    'assignment',
    'started',
    'ended',
    'error',
    'recovery',
    'evidence',
    'challenge',
    'reason',
    'recommended',
    'checks',
    'wave',
  ])
    delete t[k];
  t.status = 'pending';
}

export function rewind(job, id) {
  const affected = affectedBy(job.tasks, id);
  if (id === 'scan') throw Error('要切换输入，请发起新一轮。');
  const keep = [];
  for (const t of job.tasks) {
    if (!affected.has(t.id)) {
      keep.push(t);
      continue;
    }
    if (t.attempt)
      job.history.push({
        id: t.id,
        assignment: t.assignment,
        attempt: t.attempt,
        status: t.status,
        evidence: t.evidence,
        error: t.error,
        model: t.binding?.model,
        note: t.note,
      });
    if (affected.has(t.parentId)) continue;
    resetTask(t);
    keep.push(t);
  }
  job.tasks = keep;
  if (affected.has('compose')) {
    job.candidates = [];
    delete job.chosen;
  }
  if (affected.has('curate') || affected.has('join')) job.statistics = null;
  if (affected.has('join')) job.conflicts = [];
  if (affected.has('plan')) job.route = null;
  logEvent(
    job,
    id,
    '重做 ' + taskById(job, id).title + '，撤销 ' + (affected.size - 1) + ' 个下游结论。其他任务保留。',
    'replan',
  );
}
