import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openAgentThread } from './app-server.mjs';
import { workflowRoles } from './workflow.mjs';
import { hashJson, within } from '../../lib/agentic/workspace/library.mjs';
import { nativeInstructions } from '../../lib/agentic/assistant/protocol.mjs';
import { toolNames } from '../../lib/agentic/assistant/tools.mjs';

export const agentBridge = {
  instructions: nativeInstructions,
  tool: {
    type: 'function',
    name: 'taskflow',
    description:
      '唯一工作区工具。传入 actions 数组，按先后顺序执行工具发现、读写、搜索、受限程序与测试、浏览器验证、动态任务编排或子任务委派，实际结果以工具回传为准。',
    inputSchema: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', enum: Object.keys(toolNames) },
              path: { type: 'string' },
              paths: { type: 'array', items: { type: 'string' } },
              content: { type: 'string' },
              cells: { type: 'array', items: { type: 'array' } },
              to: { type: 'string' },
              script: { type: 'string' },
              command: { type: 'string' },
              args: { type: 'array', items: { type: 'string' } },
              stdin: { type: 'string' },
              expect: { type: 'string' },
              accept: { type: 'boolean' },
              reason: { type: 'string' },
              outputs: { type: 'array', items: { type: 'string' } },
              reconcile: { type: 'object' },
              json: { type: 'object' },
              query: { type: 'string' },
              question: { type: 'string' },
              options: { type: 'array', items: { type: 'string' } },
              find: { type: 'string' },
              with: { type: 'string' },
              rows: { type: 'integer' },
              contains: { type: 'string' },
              sum: { type: 'object' },
              steps: { type: 'array', items: { type: 'object' } },
              tasks: { type: 'array', items: { type: 'object' } },
              format: { type: 'string' },
              request: { type: 'string' },
              offset: { type: 'integer' },
              deep: { type: 'boolean' },
              template: { type: 'string' },
              compare: { type: 'boolean' },
              serverId: { type: 'string' },
              name: { type: 'string' },
              arguments: { type: 'object' },
              describe: { type: 'boolean' },
              workerId: { type: 'integer' },
            },
            required: ['tool'],
          },
        },
      },
      required: ['actions'],
      additionalProperties: false,
    },
  },
};

export function createLeadModels({ workflows, registry, openThread = openAgentThread }) {
  const threads = new Map();
  function bind(raw, workers) {
    const { overrides = {}, ...defaults } = raw;
    const roles = workers ? ['lead', 'spec', 'planning', 'review'] : ['lead'];
    return Object.fromEntries(
      roles.map((role) => {
        const node = role === 'lead' ? 'spec' : role;
        const selected = role === 'lead' ? defaults : overrides[node] || defaults;
        if (selected.executor === 'native' && selected.targetId !== 'codex-local')
          throw Error(
            '原生主会话和只读协作者需要 Codex。其他 CLI 可选 Taskflow 托管，原生编码仍可在软件流程使用。',
          );
        const normalized =
          selected.executor !== 'native' && selected.targetId && selected.targetId !== 'spec' && selected.targetId !== 'codex-local'
            ? { ...selected, executor: 'managed' }
            : selected;
        const options = normalized.executor === 'native' ? { overrides: { [node]: normalized } } : normalized;
        const binding = workflows.selectSteps(options, [node])[node];
        return [role, binding];
      }),
    );
  }
  async function releaseSlot(slot) {
    clearTimeout(slot.timer);
    if (threads.get(slot.owner) === slot) threads.delete(slot.owner);
    try {
      await slot.thread?.close();
    } finally {
      if (
        within(slot.root, slot.cwd) &&
        path.basename(slot.cwd).startsWith('tf-lead-') &&
        !path.relative(slot.cwd, await realpath(slot.cwd))
      )
        await rm(slot.cwd, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    }
  }
  async function open(turn, binding, signal, worker) {
    if (binding.targetId !== 'codex-local') {
      throw Error(
        '原生主会话和只读协作者需要 Codex。其他 CLI 可选 Taskflow 托管，原生编码仍可在软件流程使用。',
      );
    }
    const launch = registry.requireLaunch('codex');
    const key = hashJson([
      turn.scope,
      turn.runId,
      binding,
      turn.readOnly,
      turn.compute,
      turn.execute,
      turn.workers,
      turn.contribute,
      turn.external?.revision,
      launch.command,
    ]);
    const prior = threads.get(turn.owner);
    if (!worker && prior) {
      clearTimeout(prior.timer);
      if (prior.key === key) return prior;
      await releaseSlot(prior);
    }
    const root = await realpath(tmpdir());
    const cwd = await mkdtemp(path.join(root, 'tf-lead-'));
    const slot = { owner: turn.owner, key, root, cwd };
    try {
      await mkdir(path.join(cwd, '.taskflow-tmp'));
      slot.thread = await openThread({ launch, cwd, model: binding.model, signal, bridge: agentBridge });
      if (!worker) threads.set(turn.owner, slot);
      return slot;
    } catch (err) {
      await releaseSlot(slot);
      throw err;
    }
  }
  async function native({ turn, agent, binding, messages, invoke, signal, onReady, onProgress, onDelta }) {
    const slot = await open(turn, binding, signal, agent.depth > 0);
    let failed = true;
    try {
      const response = await slot.thread.turn({
        signal,
        reasoningEffort: binding.reasoningEffort,
        invoke,
        onReady,
        onDelta,
        onEvent(item) {
          if (item.type === 'agentMessage' && item.phase === 'commentary') onProgress?.(item.text);
        },
        prompt: messages
          .slice(1)
          .map((m) => m.content)
          .join('\n'),
      });
      failed = false;
      return {
        content: response.text,
        native: true,
        receipt: {
          transport: 'codex-app-server',
          model: response.model,
          ...response.usage,
          transportAttempts: 1,
          threadId: response.threadId,
          turnId: response.turnId,
        },
      };
    } finally {
      if (failed || agent.depth > 0) await releaseSlot(slot);
      else {
        slot.timer = setTimeout(() => void releaseSlot(slot).catch(() => {}), 15 * 60 * 1000);
        slot.timer.unref();
      }
    }
  }
  async function invoke(params) {
    const { turn, agent, binding, messages, signal } = params;
    if (binding.executor === 'native') return native(params);
    const nodeId = agent.role === 'lead' ? 'spec' : agent.role;
    const role = workflowRoles[nodeId];
    const provider = workflows.resolve(
      role,
      { nodes: { [nodeId]: binding } },
      { id: turn.id, projectId: turn.owner },
      { nodeId },
    );
    return provider.chat({
      messages,
      role,
      purpose: 'agent_' + agent.key,
      signal,
      jsonMode: true,
      transportRetry: false,
      useConfiguredReasoning: true,
      maxOutputTokens: 12000,
    });
  }
  const release = () => Promise.allSettled([...threads.values()].map(releaseSlot));
  function preview(raw) {
    const nodes = {};
    for (const [role, { targetId, model, executor, reasoningEffort }] of Object.entries(bind(raw || {}, true)))
      nodes[role] = { targetId, model, executor, reasoningEffort };
    return { nodes };
  }
  return { bind, invoke, release, preview };
}
