import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createAssetAccess } from './delivery.mjs';
import { runtimeInfo } from './catalog.mjs';
import { extraCriteria, pinOracles, validateTestAttachments } from './criteria.mjs';
import { hashJson } from '../workspace/library.mjs';
import { createAgentLedger, now } from './ledger.mjs';
import { safePath, workspaceId, inventoryView } from './files.mjs';
import { skillPaths, verifyInputs } from './tools.mjs';
import { runAgent, verify } from './loop.mjs';
import { createDevelopment } from './development.mjs';
import { createHandoff } from './handoff.mjs';
import { offeredTools } from './extensions.mjs';
import { attachmentBytes } from './attachments.mjs';
import { allowReply, brief, nextGrant, planFiles, saveReply, verifyBrief, previewText } from './dialog.mjs';

function pageRule(path, raw) {
  if (
    !/\.html?$/iu.test(path) ||
    ![raw.click, raw.appears].every((s) => typeof s === 'string' && s.trim() && s.length <= 200)
  )
    throw Error('页面验收请填写要点击的完整文字和点击后才出现的完整文字。');
  return { click: raw.click.trim(), appears: raw.appears.trim() };
}
function requiredOutputs(raw = [], execute = false) {
  if (!Array.isArray(raw) || raw.length > 12) throw Error('请分批核对指定文件。');
  return raw.map((item) => {
    const spec = { path: safePath(item?.path) };
    if (item.interaction) spec.interaction = pageRule(spec.path, item.interaction);
    if (item.rows != null) {
      if (!Number.isSafeInteger(item.rows) || item.rows < 0) throw Error('请填写非负整数行数。');
      spec.rows = item.rows;
    }
    if (item.contains) {
      if (typeof item.contains !== 'string' || item.contains.length > 300) throw Error('请填写较短的必含文字。');
      spec.contains = item.contains;
    }
    if (item.sum) {
      if (!Number.isFinite(item.sum.value) || typeof item.sum.column !== 'string' || !item.sum.column.trim())
        throw Error('请填写合计列和数值。');
      spec.sum = { column: item.sum.column, value: item.sum.value };
    }
    return { ...spec, ...extraCriteria(item, execute) };
  });
}

function text(value, max = 16000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw Error('请填写 1 到 ' + max + ' 字的任务。');
  return value.trim();
}
function summary(turn) {
  const { inputs, calculations } = turn;
  const safe = Object.fromEntries(
    Object.entries(turn).filter(
      ([key]) =>
        ![
          'observations',
          'bindings',
          'scope',
          'stopping',
          'calculations',
          'inputs',
          'runSources',
          'programChecks',
          'queue',
        ].includes(key),
    ),
  );
  return structuredClone({
    ...safe,
    workersLog: turn.workersLog.map(({ programChecks, ...item }) => item),
    external: !!turn.external,
    inputs: inputs.map(({ path, hash }) => ({ path, hash })),
    calculations: calculations.map(({ agent, codeHash, inputHash, outputHash, paths }) => ({
      agent,
      codeHash,
      inputHash,
      outputHash,
      paths,
    })),
  });
}

function initial(owner, config) {
  return {
    owner,
    id: randomUUID(),
    created: now(),
    ...config,
    status: 'running',
    inputs: config.inputs ?? [],
    observations: [],
    steps: [],
    steering: [],
    files: [],
    pages: [],
    calculations: [],
    calls: [],
    workersLog: [],
    checks: [],
    directories: [],
    references: [],
    pageTests: [],
    extensionsLog: [],
  };
}
const resumable = new Set(['failed', 'limited', 'interrupted', 'paused', 'ready']);
function canResume(existing, scope) {
  return (
    allowReply(existing, scope) || (scope === existing.scope && !existing.unsafe && resumable.has(existing.status))
  );
}
function externalGrant(mcpStore, redact, options, a, existing) {
  const external = (existing ? !!existing.external : a.external === true) ? redact(offeredTools(mcpStore)) : null;
  if (external && options.readOnly) throw Error('只读分析不调用外部工具。');
  if (external && !external.tools.length) throw Error('请先在 MCP 设置启用服务并测试连接，或取消外部工具选项。');
  if (existing && external && external.revision !== existing.external.revision)
    throw Error('外部工具配置已变化，需新开一轮。');
  return external;
}
function optionsFor(a, existing, redact) {
  return existing
    ? {
        goal: existing.goal,
        readOnly: existing.readOnly,
        workers: existing.workers,
        contribute: existing.contribute,
        compute: existing.compute,
        execute: !!existing.execute,
        required: existing.required,
      }
    : {
        goal: redact(text(a.text, 100000)),
        readOnly: a.readOnly === true,
        workers: a.workers === true,
        contribute: a.workers === true && a.readOnly !== true && a.contribute === true,
        compute: a.compute === true,
        execute: a.execute === true,
        required: requiredOutputs(a.required, a.execute === true),
      };
}
function createGrants({ scopeFor, mcpStore, redact, bind, quotes }) {
  async function configuration(root, owner, a, existing) {
    const scope = await scopeFor(root);
    if (existing && !canResume(existing, scope)) throw Error('工作目录或任务状态已改变，不能继续旧任务。');
    const grant = a.limit;
    if (!Number.isSafeInteger(grant) || grant < 1 || grant > 100) throw Error('请输入 1 到 100 的本轮授权次数。');
    const options = optionsFor(a, existing, redact);
    if (options.readOnly && options.required.length) throw Error('只读时不能要求生成文件。');
    const external = externalGrant(mcpStore, redact, options, a, existing);
    const bindings = bind(a.selection || {}, options.workers);
    if (existing && hashJson(bindings) !== hashJson(existing.bindings))
      throw Error('模型绑定已变化，请切回原配置或开启新一轮。');
    const attachments = planFiles(existing, a);
    validateTestAttachments(attachments, options);
    const runId = existing ? existing.runId : a.runId;
    const inputs = existing ? existing.inputs : await pinOracles(root, options.required, attachments);
    return {
      inputs,
      scope,
      runId,
      bindings,
      external,
      attachments,
      ...options,
      limit: nextGrant(existing, grant),
    };
  }

  function quote(owner, config, existing) {
    const id = randomUUID();
    quotes.set(owner, {
      id,
      hash: hashJson([config, existing?.id, existing?.updated]),
      until: Date.now() + 600000,
    });
    const servers = [...new Set(config.external?.tools.map((t) => t.server))];
    return {
      id,
      servers,
      targets: Object.entries(config.bindings).map(([role, { targetId, model, executor, reasoningEffort }]) => ({
        role,
        targetId,
        model,
        executor,
        reasoningEffort,
      })),
    };
  }

  return { configuration, quote };
}
function consumeQuote(quotes, owner, a, config, existing) {
  const issued = quotes.get(owner);
  if (
    a.confirmed !== true ||
    !issued ||
    issued.until < Date.now() ||
    issued.id !== a.grant ||
    issued.hash !== hashJson([config, existing?.id, existing?.updated])
  )
    throw Error('请重新确认本轮任务、目录、模型及用量。');
  quotes.delete(owner);
}

async function loadPrior(ledger, bridge, turn, scope) {
  const previous = turn.priorIds
    ? turn.priorIds.map((id) => ledger.load(turn.owner, id))
    : ledger.history(turn.owner, 40);
  const prior = [];
  for (const item of previous) {
    if (
      item.scope !== scope ||
      item.id === turn.id ||
      !['completed', 'approval', 'question', 'handed', 'ready'].includes(item.status)
    )
      continue;
    if (item.workflow?.report?.verified) {
      try {
        await bridge.reportFor(item);
      } catch {
        continue;
      }
    }
    prior.push(item.status === 'completed' ? item : { ...item, files: [] });
  }
  turn.priorIds = prior.map((t) => t.id);
  return prior;
}

async function controlActive(current, a, ledger, redact) {
  if (!current || current.turn.id !== a.id) throw Error('这轮任务当前没有运行。');
  if (a.verb === 'decide') {
    if (!current.ctx.approve) throw Error('确认已失效。');
    current.ctx.approve(a);
  } else if (a.verb === 'steer') {
    if (current.turn.steering.length >= 20) throw Error('本轮追加内容过多。');
    const note = { time: now(), text: redact(text(a.text, 4000)), delivered: 'next' };
    current.turn.steering.push(note);
    ledger.persist(current.turn);
    // A late or unsupported steer is reflected in the next model request, still within this grant.
    if (current.ctx.steer) void current.ctx.steer(note).catch(() => {});
  } else if (['pause', 'stop'].includes(a.verb)) {
    current.turn.stopping = a.verb === 'stop';
    current.controller.abort();
    await current.done;
  } else throw Error('未知的任务操作。');
  return summary(current.turn);
}

function mayRunIndependent(view) {
  return !view.disconnected && !view.invalidated && view.status === 'handed'
    && view.workflow?.ticket?.continueIndependent && !view.workflow.backgroundStarted
    && view.workflow.report?.status === 'running';
}

function hasReadyIndependentTask(turn) {
  const rows = new Map(turn.routes.map(r => [r.id, r]));
  const selected = turn.workflow.ticket.independentIds;
  return turn.queue.some(n => n.kind !== 'development' && ['queued', 'blocked'].includes(rows.get(n.id)?.status)
    && (!selected || selected.includes(n.id)) && n.after.every(id => rows.get(id)?.status === 'passed'));
}

async function startIndependentWork({ root, owner, view, ledger, launch, scopeFor }, id) {
  if (!mayRunIndependent(view)) return view;
  const turn = ledger.load(owner, id);
  if (!mayRunIndependent(turn) || !hasReadyIndependentTask(turn) || turn.stopping || turn.unsafe
    || turn.scope !== (await scopeFor(root))) return view;
  return launch(root, owner, turn, { limit: turn.limit, scope: turn.scope }, null, true);
}

export function createAgentDesk({
  base,
  bind,
  invoke,
  workroom,
  mcpStore,
  callMcp,
  redact = (x) => x,
  sandbox,
  context = () => ({}),
  development,
  release = () => {},
}) {
  const ledger = createAgentLedger(base);
  const active = new Map(),
    locks = new Set(),
    quotes = new Map();
  let closed = false;
  const scopeFor = (root) => workspaceId(root, path.dirname(base));

  const asset = createAssetAccess(ledger);
  const { link, synchronize } = createHandoff({ ledger, workroom, scopeFor, summary, redact });
  const bridge = createDevelopment({ ledger, scopeFor, summary, development, redact });
  const { configuration, quote } = createGrants({ scopeFor, mcpStore, redact, bind, quotes });
  async function start(root, owner, a) {
    const existing = a.id ? ledger.load(owner, a.id) : null;
    if (a.verb === 'brief') {
      const view = await configuration(root, owner, { ...a, text: '预览' }, existing);
      const info = brief(view, existing);
      if (a.inspectRuntime === true)
        info.runtime = await runtimeInfo({ turn: view, signal: new AbortController().signal, sandbox, redact });
      return info;
    }
    const config = await configuration(root, owner, a, existing);
    if (existing?.status === 'question') config.reply = redact(text(a.text));
    verifyBrief(a, config, existing);
    if (a.verb === 'estimate') return quote(owner, config, existing);
    consumeQuote(quotes, owner, a, config, existing);
    return launch(root, owner, existing, config, a.upload);
  }

  async function launch(root, owner, existing, config, upload, independent = false) {
    const turn = existing || initial(owner, config);
    if (config.reply) turn.scope = config.scope;
    const controller = new AbortController();
    const prior = await loadPrior(ledger, bridge, turn, config.scope);
    const ctx = {
      root,
      turn,
      independent,
      prior,
      probes: {},
      signal: controller.signal,
      ledger,
      workroom,
      mcpStore,
      callMcp,
      redact,
      sandbox,
      invoke,
      persist: () => ledger.persist(turn),
      async checkScope() {
        if ((await scopeFor(root)) !== turn.scope)
          throw Object.assign(Error('工作目录标识已变化，禁止继续。'), { drift: true });
      },
    };
    await bridge.connect(ctx, independent);
    ctx.project = await context(owner, turn.proposal?.runId ?? config.runId);
    const directory = await inventoryView(ctx, '', false, 70);
    ctx.directory = { connected: !!root, ...directory };
    ctx.skills = await skillPaths(ctx);
    if (existing || turn.inputs.length) await verifyInputs(ctx);
    if (closed) throw Error('工作台已关闭。');
    if (active.has(owner)) throw Error('当前任务仍在运行。');
    if (independent) turn.workflow.backgroundStarted = now();
    Object.assign(turn, { status: 'running', limit: config.limit, issue: '', ended: undefined, stopping: false });
    if (!existing) ledger.attach(turn, attachmentBytes(config.attachments, upload));
    else if (config.reply) saveReply(ctx, config, upload);
    else ctx.persist();
    const entry = { controller, turn, ctx };
    active.set(owner, entry);
    entry.done = runAgent(ctx).finally(() => active.delete(owner));
    return summary(turn);
  }

  async function control(root, owner, a) {
    const current = active.get(owner);
    if (a.verb === 'prepareDevelopment') {
      if (current) throw Error('请先等待当前任务结束。');
      return bridge.prepare(root, owner, a);
    }
    if (['link', 'sync'].includes(a.verb) && ledger.load(owner, a.id).workflow) {
      if (current?.turn.id === a.id) return summary(current.turn);
      const view = await bridge.sync(root, owner, a, verify);
      if (current) return view;
      return startIndependentWork({ root, owner, view, ledger, launch, scopeFor }, a.id);
    }
    if (a.verb === 'sync') return synchronize(root, owner, a.id);
    if (a.verb === 'link') return link(root, owner, a, current);
    if (current && ['estimate', 'start'].includes(a.verb)) throw Error('当前任务仍在运行。');
    if (['estimate', 'start'].includes(a.verb)) return start(root, owner, a);
    return controlActive(current, a, ledger, redact);
  }

  async function status(root, owner, id) {
    const turn = await bridge.project(ledger.load(owner, id), root);
    const current = active.get(owner);
    if (current?.turn.id === turn.id && turn.status === 'running') {
      const partial = previewText(current.ctx);
      if (partial) turn.partial = partial;
    }
    return turn;
  }

  async function dispatch(root, a) {
    if (closed) throw Error('工作台已关闭。');
    const owner = a.projectId;
    if (!/^[\w-]{1,128}$/u.test(owner ?? '')) throw Error('无效会话。');
    if (owner === '_new' && (a.verb !== 'brief' || a.id)) throw Error('请先保存会话。');
    if (a.verb === 'brief') return start(root, owner, a);
    if (a.verb === 'history') {
      // Re-check one archive at a time, without persisting a transient outage.
      const history = [];
      for (const row of ledger.history(owner)) history.push(await bridge.project(row, root));
      return history;
    }
    if (a.verb === 'status') return status(root, owner, a.id);
    if (['artifact', 'site', 'export', 'shot', 'preview', 'script'].includes(a.verb)) {
      const item = ledger.load(owner, a.id);
      if (item.workflow && ['export', 'preview'].includes(a.verb)) await bridge.reportFor(item);
      return asset(item, a);
    }
    if (locks.has(owner)) throw Error('请等待上次操作结束。');
    locks.add(owner);
    try {
      return await control(root, owner, a);
    } finally {
      locks.delete(owner);
    }
  }
  async function close() {
    closed = true;
    const entries = [...active.values()];
    for (const e of entries) e.controller.abort();
    await Promise.allSettled(entries.map((t) => t.done));
    await release();
    ledger.close();
  }
  return {
    dispatch,
    close,
    claimDevelopment: bridge.claim,
    running: (owner) => (owner ? active.has(owner) : !!active.size),
  };
}
