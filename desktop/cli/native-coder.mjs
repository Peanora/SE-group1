import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { runAppServer } from './app-server.mjs';
import { withNativeCopy, withReadOnlyCopy } from './native-workspace.mjs';
import { runAntigravity } from './antigravity.mjs';
import { buildPrompt, cliEnvironment, decodeTools } from './model.mjs';
import { extractJsonObject } from '../../lib/agentic/llm.mjs';

function fileLabel(cwd, name) {
  if (!name || typeof name !== 'string') return '';
  const relative = path.relative(cwd, path.resolve(cwd, name)).replaceAll('\\', '/');
  return relative.startsWith('..') || path.isAbsolute(relative) ? '' : relative.slice(0, 240);
}

const DEFAULT_SEAT_CONTEXT_SOFT_CAP = 200_000;

function trimHandoffSummary(text) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (!clean) return '';
  return clean.length > 600 ? clean.slice(-600) : clean;
}

function resolvePersistedSeat(memoryStore, run, seatKey, meta) {
  if (!memoryStore || !run?.projectId || !seatKey) return null;
  return memoryStore.resolveRoleSession({
    projectId: run.projectId,
    role: seatKey,
    executor: meta?.executor || 'agy',
    model: meta?.model || '',
    paths: meta?.paths || [],
  });
}

function pickText(primary, secondary, fallback = '') {
  return primary || secondary || fallback;
}

function persistSeatRelease(memoryStore, run, seatKey, meta, nextId, reset, usageMeta) {
  if (!memoryStore || !run || !run.projectId || !seatKey || reset || !nextId) return;
  const prev = memoryStore.getRoleSession(run.projectId, seatKey) || {};
  const info = meta || {};
  const tokens = usageMeta && usageMeta.inputTokens != null ? usageMeta.inputTokens : prev.contextTokens;
  memoryStore.saveRoleSession({
    projectId: run.projectId,
    role: seatKey,
    executor: pickText(info.executor, prev.executor, 'agy'),
    sessionId: nextId,
    model: pickText(info.model, prev.model),
    turnCount: Number(prev.turnCount || 0) + 1,
    contextTokens: Number(tokens || 0),
    lastCommit: pickText(info.commit, prev.lastCommit),
  });
}

function createRoleMemory(memoryStore = null) {
  const seats = new Map();
  const busy = new Set();
  const makeKey = (run, seatKey) => run?.projectId && run?.id && seatKey
    ? `${run.projectId}:${run.id}:${seatKey}` : null;
  return {
    acquire(run, seatKey, meta = null) {
      const fullKey = makeKey(run, seatKey);
      if (!fullKey || busy.has(fullKey)) {
        return { conversationId: null, handoffSummary: '', memoryContext: '', persistThread: false, release() {} };
      }
      busy.add(fullKey);
      const persisted = resolvePersistedSeat(memoryStore, run, seatKey, meta);
      const localEntry = seats.get(fullKey);
      const conversationId = localEntry?.conversationId ?? (persisted?.action === 'resume' ? persisted.session?.sessionId ?? null : null);
      const handoffSummary = localEntry?.handoffSummary ?? '';
      const memoryContext = persisted?.promptContext || '';
      const persistThread = Boolean(memoryStore);
      let released = false;
      return {
        conversationId,
        handoffSummary,
        memoryContext,
        persistThread,
        release(nextId, reset = false, nextHandoff = '', usageMeta = null) {
          if (released) return;
          released = true;
          busy.delete(fullKey);
          if (reset) {
            if (nextHandoff) seats.set(fullKey, { conversationId: null, handoffSummary: nextHandoff });
            else seats.delete(fullKey);
          } else if (typeof nextId === 'string' && nextId) {
            seats.set(fullKey, { conversationId: nextId, handoffSummary: '' });
          }
          persistSeatRelease(memoryStore, run, seatKey, meta, nextId, reset, usageMeta);
        },
      };
    },
    clear() {
      seats.clear();
      busy.clear();
    },
  };
}

// Taskflow owns routing and cancellation. No renderer access to the process,
// raw command stream, server thread IDs, account or absolute workspace paths.
export function createNativeSessions({ memoryStore = null } = {}) {
  const active = new Map();
  const memory = createRoleMemory(memoryStore);
  function open(run, task, model, cwd, provider) {
    const id = randomUUID();
    const ac = new AbortController();
    const info = { id, taskId: task.taskId, provider, model, startedAt: Date.now(), commands: 0, files: [], canSteer: false,
      readOnly: Boolean(task.readOnly), nodeId: task.nodeId || 'coding', failedCommands: 0 };
    const slot = { info, projectId: run?.projectId, runId: run?.id, ac };
    active.set(id, slot);
    const maxCommands = !task.readOnly ? (task.maxCommands ?? 80) : 0;
    function onEvent(item) {
      if (item.type === 'commandExecution') {
        info.commands++;
        if (item.status === 'failed' || item.exitCode > 0) info.failedCommands++;
        if (maxCommands > 0 && info.commands >= maxCommands && !ac.signal.aborted) {
          ac.abort(Object.assign(
            Error('原生 Agent 单轮执行命令过多（已达 ' + info.commands + ' 次），已提前熔断。'),
            { code: 'native_command_loop' },
          ));
        }
      }
      if (item.type === 'fileChange') {
        if (task.readOnly) info.writeAttempted = true;
        const files = (item.changes ?? []).map(change => fileLabel(cwd, change.path)).filter(Boolean);
        info.files = [...new Set([...info.files, ...files])].slice(-40);
      }
      task.onActivity?.({ commands: info.commands, files: [...info.files], type: item.type });
    }
    function onReady(steer) {
      slot.steer = steer;
      info.canSteer = true;
    }
    return { onEvent, onReady, info, close: () => active.delete(id), signal: ac.signal };
  }
  const matches = (item, projectId, runId) => Boolean(projectId && runId && item?.projectId === projectId && item.runId === runId);
  return {
    open,
    acquireSeat: (run, seatKey, meta) => memory.acquire(run, seatKey, meta),
    list: (projectId, runId) => [...active.values()].filter(s => matches(s, projectId, runId)).map(s => structuredClone(s.info)),
    async steer(projectId, runId, id, text) {
      const item = active.get(id);
      if (!matches(item, projectId, runId) || !item.steer || item.ac.signal.aborted) throw Error('这个任务已经结束或尚未就绪。');
      if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw Error('请填写 1 到 4000 字补充指令。');
      await item.steer(text.trim());
      return { ok: true };
    },
    shutdown() {
      for (const s of active.values()) s.ac.abort(new Error('任务已随桌面应用关闭。'));
      memory.clear();
    },
  };
}

function nativePrompt({ messages, nativeTask }, resumed = false, handoffSummary = '', memoryContext = '') {
  return [
    resumed
      ? 'Session context: continuing your developer seat in a fresh isolated workspace copy containing the latest integrated files. Inspect current files before editing.'
      : (handoffSummary ? 'Prior seat handoff (fresh session after context cap): ' + handoffSummary : ''),
    !resumed && memoryContext ? memoryContext : '',
    ...messages.map(m => m.content),
    'Execution: use your native tools in this directory. The host handles independent verification after you return.',
    'Do not emit virtual tool calls. Add or edit UTF-8 text files only. Do not delete, rename or create links.',
    'If you create or update frontend modules under public/, ensure public/index.html or an entry script loads them.',
    nativeTask.writePaths?.length ? 'Allowed writes ONLY (editing any other path rejects the whole batch): ' + JSON.stringify(nativeTask.writePaths) : '',
  ].filter(Boolean).join('\n\n');
}

function makeReceipt(meta, purpose, error = null) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const inputTokens = count(meta.usage?.inputTokens);
  const outputTokens = count(meta.usage?.outputTokens);
  return {
    role: meta.role || 'coding', purpose, model: meta.model, transport: meta.transport,
    commands: meta.session?.commands ?? 0, failedCommands: meta.session?.failedCommands ?? 0,
    ...(meta.commit ? { snapshotCommit: meta.commit } : {}),
    finishReason: error ? 'error' : 'stop', inputTokens, outputTokens,
    cachedInputTokens: count(meta.usage?.cachedInputTokens),
    usageKnown: inputTokens !== null && outputTokens !== null,
    durationMs: Date.now() - meta.start, transportAttempts: 1, error,
  };
}

function releaseSeatWithCap(seat, response, fallbackId, softCap) {
  const inputTokens = Number(response?.usage?.inputTokens ?? 0);
  if (softCap > 0 && inputTokens >= softCap) {
    seat.release(null, true, trimHandoffSummary(response?.text), response?.usage);
    return;
  }
  const nextId = response?.conversationId ?? fallbackId;
  seat.release(nextId ?? null, !nextId, '', response?.usage);
}

async function invokeWithSeat(invoke, seat, buildArgs, signal, softCap = DEFAULT_SEAT_CONTEXT_SOFT_CAP) {
  const resumeId = seat.conversationId;
  try {
    const response = await invoke(buildArgs(resumeId, seat.handoffSummary || ''));
    releaseSeatWithCap(seat, response, resumeId, softCap);
    return response;
  } catch (err) {
    if (resumeId && !signal?.aborted && !['native_timeout', 'native_command_loop', 'native_out_of_scope'].includes(err?.code)) {
      try {
        const retry = await invoke(buildArgs(null, seat.handoffSummary || ''));
        releaseSeatWithCap(seat, retry, null, softCap);
        return retry;
      } catch (retryErr) {
        seat.release(null, true);
        throw retryErr;
      }
    }
    seat.release(null, Boolean(resumeId));
    throw err;
  }
}

export function createNativeCoder({ launch, model, reasoningEffort, run, nativeSessions = createNativeSessions(), execute,
  seatContextSoftCap = DEFAULT_SEAT_CONTEXT_SOFT_CAP }) {
  const agy = launch.key === 'agy';
  const invoke = execute ?? (agy
    ? options => runAntigravity({ ...options, env: cliEnvironment('agy'), native: true })
    : runAppServer);
  return {
    model, nativeAgent: true,
    async chat(opts) {
      const { nativeTask, signal, purpose } = opts;
      if (!nativeTask) throw Error('原生编码需要工作流提供隔离工作区。');
      const meta = { start: Date.now(), model, transport: agy ? 'antigravity-cli' : 'codex-app-server' };
      const seatKey = 'dev:' + (nativeTask.owner || nativeTask.taskId || 'coding');
      const seat = nativeSessions.acquireSeat?.(run, seatKey, { executor: agy ? 'agy' : 'codex', model, paths: nativeTask.writePaths })
        ?? { conversationId: null, handoffSummary: '', memoryContext: '', persistThread: false, release() {} };
      try {
        const result = await withNativeCopy(nativeTask, signal, async cwd => {
          const session = nativeSessions.open(run, nativeTask, model, cwd, agy ? 'Antigravity' : 'Codex');
          meta.session = session.info;
          const runSignal = signal ? AbortSignal.any([signal, session.signal]) : session.signal;
          try {
            const response = await invokeWithSeat(invoke, seat, (resumeConversationId, handoff) => ({
              launch, cwd, model, reasoningEffort, prompt: nativePrompt(opts, Boolean(resumeConversationId), handoff, seat.memoryContext || ''),
              ...(resumeConversationId ? { resumeConversationId } : {}),
              ...(seat.persistThread ? { persistThread: true } : {}),
              signal: runSignal,
              onEvent: session.onEvent, onReady: session.onReady, onUsage: update => Object.assign(meta, update),
            }), runSignal, seatContextSoftCap);
            Object.assign(meta, { model: response.model || model, usage: response.usage ?? meta.usage });
            session.signal.throwIfAborted();
            return response;
          } finally { session.close(); }
        });
        return { content: result.text, changes: result.changes, toolCalls: [], receipt: makeReceipt(meta, purpose) };
      } catch (err) {
        seat.release(null, false);
        const error = err instanceof Error ? err : Error('原生编码未完成。');
        error.transportRetriesHandled = true;
        if (meta.sent) error.receipt = makeReceipt(meta, purpose, error.message);
        throw error;
      }
    },
  };
}

function readResponse(text, body) {
  if (!text?.trim()) throw Error('原生只读任务没有返回结果。');
  if (!body.tools?.length) {
    if (body.response_format) extractJsonObject(text);
    return { content: text, toolCalls: [] };
  }
  const message = decodeTools(text, body);
  const toolCalls = (message.tool_calls || []).map(call => ({
    id: call.id, name: call.function.name, argumentsText: call.function.arguments,
    arguments: JSON.parse(call.function.arguments), parseError: null,
  }));
  return { content: message.content, toolCalls };
}

function readerSeatKey(role, scope, purpose) {
  const nodeId = scope?.nodeId || role;
  if (role === 'engineering' || nodeId === 'planning') return 'supervisor';
  if (nodeId === 'review') return 'review:' + (scope?.commit || 'new');
  if (nodeId === 'api_test' || nodeId === 'e2e_test') return 'verify:' + nodeId + ':' + (scope?.commit || 'new');
  if (nodeId === 'meeting') return 'meeting:' + (purpose || 'seat');
  return nodeId;
}

function readerPrompt(scope, body, resumed, memoryContext = '') {
  const lead = scope.repoPath || scope.files?.length
    ? 'Inspect the relevant files in this snapshot before deciding. Distinguish existing behavior from requested changes. Cite only evidence permitted by the output contract. Read-only: do NOT edit files or run shell commands.'
    : 'This is a new project with no code yet. Use the supplied requirements. Read-only: do NOT edit files or run shell commands.';
  return [
    resumed ? 'Session context: continuing your read-only analyst seat on the current workspace snapshot.' : '',
    !resumed && memoryContext ? memoryContext : '',
    lead,
    buildPrompt(body, true),
  ].filter(Boolean).join('\n');
}

// Each seat gets an isolated read-only snapshot; sequential calls for the same
// Antigravity role seat reuse conversation memory within the same run.
export function createNativeReader({ launch, model, reasoningEffort, run, role, scope,
  nativeSessions = createNativeSessions(), execute }) {
  const agy = launch?.key === 'agy';
  const invoke = execute ?? (agy
    ? options => runAntigravity({ ...options, env: cliEnvironment('agy'), native: true, readOnly: true })
    : runAppServer);
  const transport = agy ? 'antigravity-cli' : 'codex-app-server';
  return {
    model, reasoningEffort, nativeAgent: true, readOnly: true,
    baseUrl: transport + '://' + scope.nodeId + '/' + (scope.commit || 'new'),
    async chat(opts) {
      const { signal, purpose } = opts;
      const body = { messages: opts.messages, tools: opts.tools, tool_choice: opts.toolChoice,
        response_format: opts.jsonMode, max_tokens: opts.maxOutputTokens };
      const meta = { start: Date.now(), role, model, transport, commit: scope.commit };
      const task = { nodeId: scope.nodeId, taskId: purpose || scope.nodeId, readOnly: true };
      const seatKey = readerSeatKey(role, scope, purpose);
      const seat = nativeSessions.acquireSeat?.(run, seatKey, { executor: agy ? 'agy' : 'codex', model, commit: scope.commit })
        ?? { conversationId: null, memoryContext: '', persistThread: false, release() {} };
      try {
        const result = await withReadOnlyCopy(scope, signal, async cwd => {
          const session = nativeSessions.open(run, task, model, cwd, agy ? 'Antigravity' : 'Codex');
          meta.session = session.info;
          const runSignal = signal ? AbortSignal.any([signal, session.signal]) : session.signal;
          try {
            const response = await invokeWithSeat(invoke, seat, resumeConversationId => ({
              launch, cwd, model, reasoningEffort, readOnly: true, outputSchema: opts.outputSchema,
              ...(resumeConversationId ? { resumeConversationId } : {}),
              ...(seat.persistThread ? { persistThread: true } : {}),
              prompt: readerPrompt(scope, body, Boolean(resumeConversationId), seat.memoryContext || ''),
              signal: runSignal,
              onEvent: session.onEvent, onReady: session.onReady, onUsage: update => Object.assign(meta, update),
            }), runSignal);
            Object.assign(meta, { model: response.model || model, usage: response.usage ?? meta.usage });
            session.signal.throwIfAborted();
            if (session.info.writeAttempted) throw Error('只读任务出现文件变更，已拒绝该结果。');
            return readResponse(response.text, body);
          } finally { session.close(); }
        });
        return { ...result, receipt: makeReceipt(meta, purpose) };
      } catch (err) {
        seat.release(null, false);
        const error = err instanceof Error ? err : Error('原生只读任务未完成。');
        error.transportRetriesHandled = true;
        if (meta.sent) error.receipt = makeReceipt(meta, purpose, error.message);
        throw error;
      }
    },
  };
}
