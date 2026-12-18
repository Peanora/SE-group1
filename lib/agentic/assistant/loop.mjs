import { addStep, evidenceKey, now } from './ledger.mjs';
import { act, check, compact, verifyInputs, currentFiles } from './tools.mjs';
import { pageVersion } from './browser.mjs';
import { decodeReply, prompt } from './protocol.mjs';
import { hashJson } from '../workspace/library.mjs';
import { validatePublication } from './workflows.mjs';
import { candidatePaths, sealCandidate } from './candidates.mjs';
import { assignmentKey, validateWork } from './worker-proof.mjs';
import { verifyRoutes } from './routing-plan.mjs';
import { continuePlan } from './router.mjs';
import { checkPrograms, isTestProgram } from './gates.mjs';
import { askUser } from './dialog.mjs';

export const leadName = '主 Agent';
const budgetMessage = '本轮授权次数已用完。已保留结果，继续前需重新确认用量。';
const limited = () => Object.assign(Error(budgetMessage), { limited: true });
function eventResult(ctx, agent, entry) {
  const log = agent.depth ? agent.observations : ctx.turn.observations;
  log.push(entry);
  if (log.length > 28) log.shift();
  ctx.persist();
}

function applyUsageReceipt(call, receipt) {
  for (const k of ['inputTokens', 'outputTokens', 'cachedInputTokens'])
    call[k] = Number.isSafeInteger(receipt?.[k]) ? receipt[k] : null;
  if (Number.isSafeInteger(receipt?.contextTokens)) call.contextTokens = receipt.contextTokens;
  if (Number.isSafeInteger(receipt?.modelContextWindow) && receipt.modelContextWindow > 0)
    call.modelContextWindow = receipt.modelContextWindow;
  call.unknown = call.inputTokens == null || call.outputTokens == null;
}

function account(call, receipt, ok) {
  call.ended = now();
  call.status = ok ? 'completed' : receipt ? 'failed' : 'unknown';
  call.actualModel = receipt?.model;
  call.transport = receipt?.transport;
  if (receipt?.threadId) call.thread = hashJson(receipt.threadId).slice(0, 16);
  if (receipt?.turnId) call.turn = hashJson(receipt.turnId).slice(0, 16);
  call.attempts = receipt?.transportAttempts ?? null;
  applyUsageReceipt(call, receipt);
}

function liveFeedback(ctx, agent, call) {
  return {
    onDelta(id, text) {
      if (agent.depth || ctx.signal.aborted || call.ended || typeof text !== 'string') return;
      if (ctx.partial?.id !== id) ctx.partial = { id, text: '' };
      if (ctx.partial.text.length < 36000) ctx.partial.text += text.slice(0, 36000 - ctx.partial.text.length);
    },
    onReady(steer) {
      if (agent.depth || call.ended) return;
      ctx.steer = async (note) => {
        await steer(note.text);
        if (!ctx.signal.aborted && !call.ended) {
          note.delivered = 'current';
          ctx.persist();
        }
      };
    },
    onProgress(message) {
      const { turn, signal } = ctx;
      if (call.ended || signal.aborted || typeof message !== 'string' || turn.steps.length >= 210) return;
      if (!agent.depth) delete ctx.partial;
      addStep(turn, agent.name, '进展', ctx.redact(message).slice(0, 560), 'plan');
      ctx.persist();
    },
  };
}

function reportLength(ctx, agent, call) {
  const { turn } = ctx;
  call.finishReason = 'length';
  const error = '模型回复超过单次输出长度，已丢弃整批操作。请分多轮按文件完成，必要时拆分任务。';
  addStep(turn, agent.name, '回复过长', error, 'failed');
  eventResult(ctx, agent, { tool: 'response', ok: false, error });
  if (turn.calls.length >= turn.limit || agent.used >= agent.max) throw Error(error);
  return { actions: [] };
}

// The receipt is reserved durably before crossing the provider boundary. No implicit transport retry.
async function request(ctx, agent, messages, invoke) {
  const { turn, signal } = ctx;
  const binding = turn.bindings[agent.role];
  if (!binding) throw Error('协作者缺少有效的模型绑定。');
  signal.throwIfAborted();
  if (turn.calls.length >= turn.limit || agent.used >= agent.max) throw limited();
  const call = {
    agent: agent.name,
    contextWindow: agent.contextWindow,
    ...(ctx.draft ? { workerId: ctx.draft.id } : {}),
    role: agent.role,
    started: now(),
    status: 'sent',
    model: binding.model,
    executor: binding.executor,
    target: binding.targetId,
    effort: binding.reasoningEffort,
    unknown: true,
  };
  turn.calls.push(call);
  agent.used++;
  ctx.persist();
  let response;
  try {
    response = await ctx.invoke({
      turn,
      agent,
      binding,
      messages,
      signal,
      invoke,
      ...liveFeedback(ctx, agent, call),
    });
    const truncated = !response.native && response.finishReason === 'length';
    account(call, response.receipt, !truncated);
    signal.throwIfAborted();
    if (truncated) return reportLength(ctx, agent, call);
    if (response.native && !response.content?.trim() && waiting(ctx)) return { actions: [] };
    return decodeReply(ctx.redact(response.content), response.native);
  } catch (err) {
    account(call, response?.receipt ?? err.receipt, false);
    throw err;
  } finally {
    if (!agent.depth) {
      delete ctx.steer;
      delete ctx.partial;
    }
    ctx.persist();
  }
}

async function runActions(ctx, agent, actions) {
  if (!Array.isArray(actions) || !actions.length || actions.length > 12)
    throw Error('每批需提供 1 到 12 个动作。');
  const rows = [];
  for (const a of actions) {
    ctx.signal.throwIfAborted();
    let row;
    try {
      const result = await act(ctx, a, agent);
      row = { tool: a.tool, ok: a.tool !== 'route' || result.ok, result: compact(result, 8300) };
    } catch (e) {
      if (e.fatal || ctx.signal.aborted) throw e;
      row = { tool: String(a?.tool ?? '').slice(0, 48), ok: false, error: ctx.redact(e.message).slice(0, 650) };
    }
    rows.push(row);
    eventResult(ctx, agent, row);
    if (!row.ok || waiting(ctx)) break;
  }
  return rows;
}

function validateTask(task, index) {
  if (!task || typeof task.goal !== 'string' || !task.goal.trim() || task.goal.length > 3500)
    throw Error('子任务需要明确的目标。');
  const role = ['spec', 'planning', 'review'].includes(task.role) ? task.role : 'planning';
  const requested = task.calls ?? 2;
  if (!Number.isInteger(requested) || requested < 1 || requested > 10)
    throw Error('单项委派需分配 1 到 10 次请求。');
  const name = String(task.name || '协作者 ' + (index + 1))
    .trim()
    .slice(0, 40);
  return { name, goal: task.goal.trim(), role, max: requested, used: 0, observations: [] };
}

function assignments(ctx, tasks, parent) {
  const { turn } = ctx;
  if (!turn.workers || parent.depth >= 2) throw Error('未开启协作或已达到委派深度。');
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 3) throw Error('每批可分派 1 到 3 项独立任务。');
  const jobs = tasks.map((task, i) => {
    const child = validateTask(task, i);
    child.contract = task[assignmentKey];
    child.outputs = candidatePaths(ctx, task, parent, child.role);
    return child;
  });
  // A native lead receives results inside the open turn. A managed lead needs a final request.
  const cost = jobs.reduce((n, t) => n + t.max, 0);
  const reserve = turn.bindings[parent.role].executor === 'native' ? 0 : 1;
  if (cost + reserve > Math.min(parent.max - parent.used, turn.limit - turn.calls.length))
    throw Error('分工会占用主任务总结所需额度，请缩小分配或直接完成。');
  if (turn.workersLog.length + jobs.length > 12) throw Error('本轮已派发较多子任务，请先汇总。');
  if (turn.workersLog.filter((job) => job.status === 'running').length + jobs.length > 3)
    throw Error('同时最多三个子任务，请完成手头工作或缩小分工。');
  return jobs.map((child) => {
    child.depth = parent.depth + 1;
    const job = {
      id: turn.workersLog.length + 1,
      name: child.name,
      contract: child.contract,
      routeId: child.contract?.id,
      parent: parent.name,
      goal: child.goal,
      role: child.role,
      status: 'running',
      depth: child.depth,
      started: now(),
      allowance: child.max,
      outputs: child.outputs,
      files: [],
      proofs: [],
    };
    child.key = 'worker-' + job.id;
    turn.workersLog.push(job);
    return { job, child };
  });
}

async function delegate(ctx, tasks, parent) {
  const { turn } = ctx;
  const group = assignments(ctx, tasks, parent);
  // Only ordinary code writers participate as suppliers. A test can never
  // wait for another test (or itself), including on cancellation or failure.
  const pending = new Map(
    group
      .filter(({ job }) => job.contract?.publish && job.outputs.length && !job.outputs.some(isTestProgram))
      .map(({ job }) => [job, Promise.withResolvers()]),
  );
  const publishing = [...pending.values()].map((p) => p.promise);
  let fatal;
  ctx.persist();
  const results = await Promise.all(
    group.map(async ({ job, child }) => {
      let response;
      try {
        const result = await work(
          { ...ctx, draft: job, publishing: job.contract?.publish ? publishing : [] },
          child,
        );
        job.answer = result.answer.slice(0, 3600);
        job.status = result.status;
      } catch (e) {
        if (e.fatal || e.drift || e.reconciliationRequired) fatal = e;
        job.status = ctx.signal.aborted ? 'interrupted' : 'failed';
        job.answer = ctx.redact(e.message).slice(0, 400);
      } finally {
        job.ended = now();
        job.used = child.used;
        try {
          response = sealCandidate(turn, job, child);
        } finally {
          pending.get(job)?.resolve(job);
        }
        if (turn.calls.some((c) => c.workerId === job.id && c.status === 'unknown')) response.unknown = true;
        ctx.persist();
      }
      return response;
    }),
  );
  parent.used += group.reduce((n, t) => n + t.child.used, 0);
  ctx.signal.throwIfAborted();
  if (fatal) throw fatal;
  return results;
}

async function workflowProofs(ctx) {
  const { turn } = ctx;
  if (!turn.workflow) return [];
  const reports = ctx.verifiedReports ? [...(await ctx.verifiedReports()).values()] : [await ctx.workflowReport()];
  if (reports.length !== (turn.developments?.length ?? 0) + 1) throw Error('工程节点尚未全部交付。');
  return reports.map(report => ({ source: 'workflow', path: report.id, checks: [report.message], version: report.evidence }));
}

export async function verify(ctx, agent) {
  const { turn, ledger } = ctx;
  verifyRoutes(turn);
  const files = currentFiles(ctx);
  const proofs = await workflowProofs(ctx);
  for (const required of turn.required) {
    if (!files.has(required.path)) throw Error('尚未生成约定成果 ' + required.path);
    proofs.push({ ...(await check(ctx, { ...required, path: '@/' + required.path })), source: 'user' });
  }
  for (const spec of turn.checks) proofs.push({ ...(await check(ctx, spec)), source: 'agent' });
  proofs.push(...(await checkPrograms(ctx, agent)));
  await verifyPages(ctx, agent, files, proofs);
  if (turn.publication) await validatePublication(ctx);
  await verifyInputs(ctx);
  const edition = [...ledger.latest([turn]).values()].map(({ item }) => item.proof);
  const key = evidenceKey(turn, proofs);
  const inputs = turn.inputs.length + turn.references.length;
  turn.verification = { key, proofs, inputs, files: edition.length, at: now() };
  const detail =
    inputs +
    ' 份输入，' +
    edition.length +
    ' 项成果，' +
    proofs.length +
    ' 条检查' +
    (turn.pages.length ? '，' + turn.pages.length + ' 页双宽度实测' : '');
  if (edition.length || inputs || turn.directories.length || proofs.length)
    addStep(turn, '独立核对', '回读与版本核对', detail);
}

async function verifyPages(ctx, agent, files, proofs) {
  const { turn } = ctx;
  for (const path of files.keys()) {
    if (!/\.html?$/iu.test(path)) continue;
    const expected = turn.pageTests.find((p) => p.path === path)?.steps ?? [];
    if (
      !turn.pages.some(
        (p) => p.path === path && p.version === pageVersion(files) && hashJson(p.steps) === hashJson(expected),
      )
    )
      await act(ctx, { tool: 'browser', path }, agent);
  }
  for (const spec of turn.required.filter((f) => f.interaction)) {
    const page = turn.pages.find((p) => p.path === spec.path);
    if (!page?.rules.some((rule) => hashJson(rule) === hashJson(spec.interaction)))
      throw Error('缺少指定的页面交互证据。');
    const { click, appears } = spec.interaction;
    proofs.push({
      path: '@/' + spec.path,
      source: 'user',
      checks: ['1280px 与 390px，点击“' + click + '”后新出现“' + appears + '”'],
      version: page.version,
    });
  }
}

function callTools(ctx, agent) {
  let previous = Promise.resolve();
  let failure = null;
  const invoke = (actions) => {
    const next = previous.then(async () => {
      if (failure) throw failure;
      if (waiting(ctx)) return [{ ok: false, error: '待用户决定，不能继续执行。' }];
      if (!agent.depth) delete ctx.partial;
      return runActions(ctx, agent, actions);
    });
    previous = next.catch((err) => {
      failure = err;
    });
    return next;
  };
  return {
    invoke,
    async settle() {
      await previous;
      if (failure) throw failure;
    },
  };
}

function waiting({ turn, question }) {
  if (question) return question;
  if (turn.proposal && !turn.proposal.runId)
    return { status: 'approval', answer: '已准备开发方案。确认需求、执行范围和用量后才会启动软件开发。' };
  if (turn.publication?.status === 'waiting')
    return { status: 'approval', answer: '资料工作流正在等待你的选择，核对后可继续。' };
  return null;
}

function verifyLinks(ctx, answer) {
  const markdown = answer.replace(/```[\s\S]*?```|`[^`\n]+`/gu, '');
  for (const [, path] of markdown.matchAll(/\[[^\]\n]{1,180}\]\(@\/((?:[^()\n]|\([^()\n]*\)){1,360})\)/gu)) {
    let name = path;
    try {
      name = decodeURIComponent(path);
    } catch {
      /* The name can contain a literal percent sign. */
    }
    if (
      !ctx.turn.files.some((f) => f.path === name || f.path === path) &&
      !ctx.prior.some((t) => t.files.some((f) => f.path === name || f.path === path))
    )
      throw Error('答复引用了不存在的成果 @/' + path.slice(0, 200) + '。请生成文件或更正引用。');
  }
}
async function accepted(ctx, agent, revision, answer) {
  const { turn, signal } = ctx;
  try {
    if (agent.depth) {
      await verifyDraft(ctx, agent);
      return true;
    }
    verifyLinks(ctx, answer);
    await verify(ctx, agent);
    return revision === turn.steering.length;
  } catch (e) {
    if (e.drift || e.fatal || e.rejected || signal.aborted) throw e;
    const error = ctx.redact(e.message).slice(0, 500);
    addStep(turn, '独立核对', '验收未通过', error, 'failed');
    eventResult(ctx, agent, { ok: false, tool: 'verify', error });
    if (turn.calls.length >= turn.limit || agent.used >= agent.max) throw Error('验收未通过 · ' + error);
    return false;
  }
}

async function verifyDraft(ctx, agent) {
  const { turn, draft } = ctx;
  validateWork(ctx);
  const latest = ctx.ledger.latest([draft]);
  const proofs = [];
  for (const name of draft.outputs) {
    if (!latest.has(name)) throw Error('子任务缺少约定候选稿 ' + name);
    const specs = turn.required.filter((spec) => spec.path === name);
    for (const spec of specs.length ? specs : [{}]) proofs.push(await check(ctx, { ...spec, path: '@/' + name }));
  }
  proofs.push(...(await checkPrograms(ctx, agent)));
  draft.proofs = proofs;
}

function stalled(loops, last, actions) {
  const key = hashJson(last ?? actions);
  loops.set(key, (loops.get(key) ?? 0) + 1);
  if (loops.get(key) >= 3) throw Error('连续多次没有取得新结果，保留证据并停止。' + (last?.error ?? ''));
}

function steeringRevision(turn, agent, revision) {
  if (agent.depth) return revision;
  return turn.steering.slice(revision).every((note) => note.delivered === 'current')
    ? turn.steering.length
    : revision;
}
function enforceDecision(draft) {
  if (draft?.verdict?.accept === false) throw Error('复核退回 · ' + draft.verdict.reason);
}

async function work(ctx, agent) {
  const { turn, signal } = ctx;
  const observed = agent.depth ? agent.observations : turn.observations;
  const loops = new Map();
  while (true) {
    signal.throwIfAborted();
    const tools = callTools(ctx, agent);
    const priorObservation = observed.at(-1);
    let revision = turn.steering.length;
    let response;
    try {
      response = await request(ctx, agent, prompt(ctx, agent), tools.invoke);
    } finally {
      await tools.settle();
    }
    if (response.plan) addStep(turn, agent.name, '计划', response.plan, 'plan');
    if (response.actions.length) await runActions(ctx, agent, response.actions);
    enforceDecision(ctx.draft);
    signal.throwIfAborted();
    if (!agent.depth && waiting(ctx)) return waiting(ctx);
    // An old failure is feedback, not a new failed action. Final acceptance still rechecks every requirement.
    const last = observed.at(-1) === priorObservation ? undefined : observed.at(-1);
    revision = steeringRevision(turn, agent, revision);
    if (response.question) return askUser(response.question, response.options);
    if (last?.ok === false || !response.answer || revision !== turn.steering.length) {
      stalled(loops, last, response.actions);
      continue;
    }
    if (!(await accepted(ctx, agent, revision, response.answer))) {
      stalled(loops, observed.at(-1), response.actions);
      continue;
    }
    return { status: 'completed', answer: response.answer.slice(0, 36000) };
  }
}

export async function runAgent(ctx) {
  ctx.delegate = (tasks, agent) => delegate(ctx, tasks, agent);
  ctx.runSteps = (actions, agent) => runActions(ctx, agent, actions);
  const { turn, signal, persist } = ctx;
  try {
    const lead = {
      name: leadName,
      role: 'lead',
      depth: 0,
      key: 'lead',
      max: turn.limit - turn.calls.length,
      used: 0,
    };
    if (ctx.independent) {
      await ctx.checkScope();
      const result = await continuePlan(ctx, lead, true);
      signal.throwIfAborted();
      turn.workflow.backgroundFinished = now();
      turn.status = 'handed';
      turn.answer = '独立节点已调度。等待 ' + turn.workflow.nodeId + ' 的正式验收。';
      eventResult(ctx, lead, { tool: 'workflow', ok: true, result: compact(result.nodes, 6000) });
      return;
    }
    if (turn.workflow?.report?.verified) {
      await ctx.workflowReport();
      const result = await continuePlan(ctx, lead);
      eventResult(ctx, lead, { tool: 'workflow', ok: result.ok, result: compact(result, 6000) });
      if (waiting(ctx)) {
        Object.assign(turn, waiting(ctx));
        return;
      }
    }
    const result = await work(ctx, lead);
    signal.throwIfAborted();
    Object.assign(turn, result);
  } catch (e) {
    turn.status = signal.aborted ? (turn.stopping ? 'stopped' : 'paused') : e.limited ? 'limited' : 'failed';
    turn.issue = signal.aborted
      ? turn.stopping
        ? '已停止，成果草稿保留。'
        : '已暂停，可核对后继续。'
      : ctx.redact(e.message).slice(0, 600);
    if (turn.extensionsLog.some((item) => item.status === 'unknown'))
      turn.issue = '外部操作已发出，回执不明。请先到目标服务确认，系统不会重发。';
    if (e.fatal || e.drift) turn.unsafe = true;
  } finally {
    turn.ended = now();
    persist();
  }
}
