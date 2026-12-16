import { hashJson } from '../workspace/library.mjs';
import { now } from './ledger.mjs';
import { attachmentPlan, attachmentBytes } from './attachments.mjs';

// Preview the actual grants without starting a project or a model. Explicit test inputs are pinned by the grant.
export function brief(config, existing) {
  const {
    scope,
    runId,
    bindings,
    readOnly,
    workers,
    compute,
    execute,
    contribute,
    external,
    required,
    attachments,
    limit,
  } = config;
  const left = existing && existing.limit > existing.calls.length ? existing.limit - existing.calls.length : 0;
  return {
    stamp: hashJson([
      scope,
      runId,
      bindings,
      readOnly,
      workers,
      compute,
      execute,
      contribute,
      external,
      required,
      config.inputs,
      attachments,
      limit,
      existing?.id,
      existing?.updated,
    ]),
    targets: Object.entries(bindings).map(
      ([role, { targetId, model, executor, reasoningEffort, fingerprint }]) => ({
        role,
        targetId,
        model,
        executor,
        reasoningEffort,
        api: !!fingerprint,
      }),
    ),
    servers: [...new Set(external?.tools.map((t) => t.server))],
    allowance: limit - (existing?.calls.length ?? 0),
    remaining: existing?.status === 'question' && left > 0,
    readOnly,
    workers,
    compute,
    execute,
    contribute,
  };
}
export function verifyBrief(a, config, existing) {
  if (a.stamp === undefined) return;
  if (!a.stamp || a.stamp !== brief(config, existing).stamp)
    throw Error('本轮模型、权限、附件或工作目录已变化。请查看输入框下方的最新信息再发送。');
}
export function allowReply(turn, scope) {
  if (turn.status !== 'question' || turn.unsafe) return false;
  if (scope === turn.scope) return true;
  // A conversation that began without a folder may ask the user to attach one.
  // Never rebind an existing file, staged draft, or previous source reference to another folder.
  return (
    turn.scope === 'empty' &&
    !turn.external &&
    !turn.publication &&
    [
      turn.attachments,
      turn.inputs,
      turn.files,
      turn.references,
      turn.workersLog,
      turn.calculations,
      turn.runs,
      turn.routes,
    ].every((list) => !list?.length)
  );
}
export function nextGrant(turn, requested) {
  if (!turn) return requested;
  const used = turn.calls.length;
  if (turn.status === 'question' && turn.limit > used) return Math.min(turn.limit, used + requested);
  return used + requested;
}
export function planFiles(existing, a) {
  if (!existing) return attachmentPlan(a.attachments);
  if (existing.status !== 'question') return attachmentPlan(existing.attachments);
  if (a.attachments !== undefined && !Array.isArray(a.attachments)) throw Error('请检查补充附件。');
  return attachmentPlan([...existing.attachments, ...(a.attachments ?? [])]);
}
export function saveReply(ctx, config, upload) {
  const { turn, ledger } = ctx;
  const start = turn.attachments.length;
  const added = attachmentBytes(config.attachments.slice(start), upload);
  const row = { question: turn.answer, reply: config.reply, time: now(), files: added.map((f) => f.path) };
  (turn.clarifications ??= []).push(row);
  delete turn.answer;
  delete turn.choices;
  ledger.attach(turn, added, true);
}
export function askUser(question, options) {
  if (typeof question !== 'string' || !question.trim() || question.length > 4000)
    throw Error('请提出一个简短明确的问题。');
  const choices = Array.isArray(options)
    ? [
        ...new Set(
          options.filter((v) => typeof v === 'string' && v.trim() && v.length <= 120).map((v) => v.trim()),
        ),
      ].slice(0, 4)
    : [];
  return { status: 'question', answer: question.trim(), choices };
}
export function ask(ctx, a) {
  ctx.question = askUser(ctx.redact(a.question), ctx.redact(a.options ?? []));
  return { waiting: true, message: '等待用户在会话里补充信息。' };
}

// Only the active lead's visible message is previewed. Fragments and tool arguments
// are never written into history. Withhold the unfinished token until it can be scrubbed.
export function previewText(ctx) {
  if (!ctx?.partial || ctx.signal.aborted || ctx.question || ctx.turn.pending) return;
  const { text } = ctx.partial;
  let end = text.length;
  while (end > 0 && /[\w@+.:/=-]/u.test(text[end - 1])) end--;
  return end ? ctx.redact(text.slice(0, end)) : undefined;
}
