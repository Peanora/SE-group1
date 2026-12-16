import { randomUUID } from 'node:crypto';
import { callMcpTool, probeMcpServer } from '../../integrations/mcp-client.mjs';
import { hashJson } from '../workspace/library.mjs';
import { now } from './ledger.mjs';

// Only public capabilities are exposed to the planner. Credentials and processes stay on the host.
function capabilities(server) {
  return server.lastTest.tools.map(({ name, description, parameters }) => ({
    serverId: server.id,
    server: server.name,
    name,
    description: description?.slice(0, 260),
    parameters,
  }));
}
export function offeredTools(store) {
  if (!store) return { revision: 0, tools: [] };
  const { revision, servers } = store.view();
  const tools = servers
    .filter((s) => s.enabled && s.lastTest?.ok && s.lastTest.tools?.length)
    .flatMap(capabilities);
  return { revision, tools };
}
function available(ctx, serverId, name) {
  const catalog = offeredTools(ctx.mcpStore);
  if (!ctx.turn.external || ctx.turn.external.revision !== catalog.revision)
    throw Error('本轮没有授权外部工具，或配置已经变化。');
  const found = catalog.tools.find((t) => t.serverId === serverId && t.name === name);
  if (!found) throw Error('只能使用已启用并通过连接测试的工具。');
  return found;
}

export function describeTools(ctx, query = '') {
  if (!ctx.turn.external) return [];
  const q = String(query).toLowerCase();
  return ctx.turn.external.tools
    .filter((t) => [t.server, t.name, t.description].join(' ').toLowerCase().includes(q))
    .slice(0, 24);
}

function targetView(target) {
  if (target.transport === 'http') return new URL(target.url).origin;
  return '启动本机程序 ' + target.command;
}

function ask(ctx, request) {
  const { turn, signal, persist } = ctx;
  signal.throwIfAborted();
  if (ctx.approve) throw Error('请等待上一个操作确认。');
  const { promise, resolve } = Promise.withResolvers();
  const abort = () => resolve(false);
  const timer = setTimeout(abort, 180000);
  turn.pending = { ...request, id: randomUUID(), at: now() };
  const id = turn.pending.id;
  ctx.approve = (a) => {
    if (id !== a.challenge || typeof a.allow !== 'boolean' || !ctx.approve) throw Error('确认已失效。');
    delete ctx.approve;
    resolve(a.allow);
  };
  signal.addEventListener('abort', abort, { once: true });
  persist();
  return promise.finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    delete turn.pending;
    delete ctx.approve;
    persist();
  });
}

function cleanArgs(ctx, value) {
  const args = value ?? {};
  if (typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 16000)
    throw Error('需要不超过 16000 字的参数对象。');
  if (hashJson(args) !== hashJson(ctx.redact(args))) throw Error('工具参数含配置凭据，已拒绝。');
  return structuredClone(args);
}

function publicContent(ctx, result) {
  if (!result?.ok || result.isError)
    return { status: 'error', message: '工具返回错误，请查看服务端记录，禁止自动重发。' };
  const content = (Array.isArray(result.content) ? result.content : [])
    .slice(0, 20)
    .map((c) => (c?.type === 'text' && typeof c.text === 'string' ? c.text.slice(0, 8000) : '略过非文本响应'));
  return { status: 'received', content: ctx.redact(content) };
}
async function approvedRequest(ctx, target, name, args, describe) {
  const options = { signal: ctx.signal, fetchImpl: (url, init) => fetch(url, { ...init, redirect: 'error' }) };
  if (!describe)
    return publicContent(ctx, await (ctx.callMcp || callMcpTool)(target, { name, arguments: args }, options));
  const probe = await probeMcpServer(target, options);
  const item = probe.tools.find((t) => t.name === name);
  if (!item) return { status: 'error', message: '目标服务没有该工具。' };
  return { status: 'received', schema: ctx.redact(item.inputSchema) };
}
function preventReplay(turn, operation) {
  if (
    turn.extensionsLog.some(
      (row) =>
        row.serverId === operation.serverId &&
        row.name === operation.name &&
        row.argumentHash === operation.argumentHash &&
        ['declined', 'unknown', 'sent', 'error'].includes(row.status),
    )
  )
    throw Error('本轮已经拒绝该请求或暂时无法确认操作结果，不会重发。');
}

export async function callExternal(ctx, a, agent) {
  const { turn, mcpStore, signal } = ctx;
  if (turn.readOnly || agent.depth || !turn.external) throw Error('当前任务无权调用外部工具。');
  const { serverId, name } = a;
  const found = available(ctx, serverId, name);
  const target = mcpStore.resolveServer(serverId);
  if (!target.enabled) throw Error('服务已停用。');
  const describe = a.describe === true;
  const args = describe ? {} : cleanArgs(ctx, a.arguments);
  const identity = hashJson([target, serverId, name, args]);
  const operation = {
    server: found.server,
    serverId,
    name,
    describe,
    argumentHash: hashJson([describe, args]),
    requested: now(),
    status: 'pending',
  };
  preventReplay(turn, operation);
  turn.extensionsLog.push(operation);
  const approved = await ask(ctx, {
    server: found.server,
    serverId,
    name,
    describe,
    arguments: args,
    destination: ctx.redact(targetView(target)),
  });
  operation.status = 'declined';
  signal.throwIfAborted();
  if (!approved) return { status: 'declined', message: '用户未批准，请勿重试。未联系外部服务。' };
  available(ctx, serverId, name);
  if (identity !== hashJson([mcpStore.resolveServer(serverId), serverId, name, args]))
    throw Error('外部工具配置已变化，本次确认失效。');
  operation.status = 'sent';
  ctx.persist();
  try {
    const result = await approvedRequest(ctx, target, name, args, describe);
    operation.status = result.status;
    operation.output = hashJson(result);
    return result;
  } catch {
    operation.status = 'unknown';
    turn.unsafe = true;
    throw Object.assign(Error('已发送外部操作，回执不明。请先去目标服务确认，系统不会重试。'), {
      reconciliationRequired: true,
    });
  } finally {
    operation.ended = now();
    ctx.persist();
  }
}
