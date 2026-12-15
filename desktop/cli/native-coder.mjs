import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { runAppServer } from './app-server.mjs';
import { withNativeCopy } from './native-workspace.mjs';
import { runAntigravity } from './antigravity.mjs';
import { cliEnvironment } from './model.mjs';

function fileLabel(cwd, name) {
  if (!name || typeof name !== 'string') return '';
  const relative = path.relative(cwd, path.resolve(cwd, name)).replaceAll('\\', '/');
  return relative.startsWith('..') || path.isAbsolute(relative) ? '' : relative.slice(0, 240);
}

// Taskflow owns routing and cancellation. No renderer access to the process,
// raw command stream, server thread IDs, account or absolute workspace paths.
export function createNativeSessions() {
  const active = new Map();
  function open(run, task, model, cwd, provider) {
    const id = randomUUID();
    const ac = new AbortController();
    const info = { id, taskId: task.taskId, provider, model, startedAt: Date.now(), commands: 0, files: [], canSteer: false };
    const slot = { info, projectId: run?.projectId, runId: run?.id, ac };
    active.set(id, slot);
    function onEvent(item) {
      if (item.type === 'commandExecution') info.commands++;
      if (item.type === 'fileChange') {
        const files = (item.changes ?? []).map(change => fileLabel(cwd, change.path)).filter(Boolean);
        info.files = [...new Set([...info.files, ...files])].slice(-40);
      }
      task.onActivity?.({ commands: info.commands, files: [...info.files], type: item.type });
    }
    function onReady(steer) {
      slot.steer = steer;
      info.canSteer = true;
    }
    return { onEvent, onReady, close: () => active.delete(id), signal: ac.signal };
  }
  const matches = (item, projectId, runId) => Boolean(projectId && runId && item?.projectId === projectId && item.runId === runId);
  return {
    open,
    list: (projectId, runId) => [...active.values()].filter(s => matches(s, projectId, runId)).map(s => structuredClone(s.info)),
    async steer(projectId, runId, id, text) {
      const item = active.get(id);
      if (!matches(item, projectId, runId) || !item.steer || item.ac.signal.aborted) throw Error('这个任务已经结束或尚未就绪。');
      if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw Error('请填写 1 到 4000 字补充指令。');
      await item.steer(text.trim());
      return { ok: true };
    },
    shutdown() { for (const s of active.values()) s.ac.abort(new Error('任务已随桌面应用关闭。')); },
  };
}

function nativePrompt({ messages, nativeTask }) {
  return [
    ...messages.map(m => m.content),
    'Execution: use your native tools in this directory. The host handles verification after you return.',
    'Do not emit virtual tool calls. Add or edit UTF-8 text files only. Do not delete, rename or create links.',
    nativeTask.writePaths?.length ? 'Allowed writes ONLY: ' + JSON.stringify(nativeTask.writePaths) : '',
  ].filter(Boolean).join('\n\n');
}

function makeReceipt(meta, purpose, error = null) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const inputTokens = count(meta.usage?.inputTokens);
  const outputTokens = count(meta.usage?.outputTokens);
  return {
    role: 'coding', purpose, model: meta.model, transport: meta.transport,
    finishReason: error ? 'error' : 'stop', inputTokens, outputTokens,
    cachedInputTokens: count(meta.usage?.cachedInputTokens),
    usageKnown: inputTokens !== null && outputTokens !== null,
    durationMs: Date.now() - meta.start, transportAttempts: 1, error,
  };
}

export function createNativeCoder({ launch, model, reasoningEffort, run, nativeSessions = createNativeSessions(), execute }) {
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
      try {
        const result = await withNativeCopy(nativeTask, signal, async cwd => {
          const session = nativeSessions.open(run, nativeTask, model, cwd, agy ? 'Antigravity' : 'Codex');
          try {
            const response = await invoke({
              launch, cwd, model, reasoningEffort, prompt: nativePrompt(opts),
              signal: signal ? AbortSignal.any([signal, session.signal]) : session.signal,
              onEvent: session.onEvent, onReady: session.onReady, onUsage: update => Object.assign(meta, update),
            });
            Object.assign(meta, { model: response.model || model, usage: response.usage ?? meta.usage });
            session.signal.throwIfAborted();
            return response;
          } finally { session.close(); }
        });
        return { content: result.text, changes: result.changes, toolCalls: [], receipt: makeReceipt(meta, purpose) };
      } catch (err) {
        const error = err instanceof Error ? err : Error('原生编码未完成。');
        error.transportRetriesHandled = true;
        if (meta.sent) error.receipt = makeReceipt(meta, purpose, error.message);
        throw error;
      }
    },
  };
}
