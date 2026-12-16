import { getModelConfig } from '../../lib/core/model-config.mjs';
import { createLeadModels } from '../../desktop/cli/lead.mjs';
import { createDesktopWorkflows } from '../../desktop/cli/workflow.mjs';
import { createRegistry } from '../../desktop/cli/catalog.mjs';

export function fixtureModel(problem) {
  const receipt = { model: 'offline-fixture', transport: 'fixture', transportAttempts: 0 };
  const binding = { targetId: 'fixture', model: receipt.model, executor: problem.mode };
  return {
    bind: (_, workers) =>
      Object.fromEntries(
        (workers ? ['lead', 'spec', 'planning', 'review'] : ['lead']).map((role) => [role, binding]),
      ),
    async invoke({ messages, invoke }) {
      const data = JSON.parse(messages[1].content.split('\n').slice(1).join('\n'));
      const reply = problem.fixture(data);
      if (problem.mode === 'managed') return { content: JSON.stringify(reply), receipt };
      const result = await invoke(reply.actions);
      if (!reply.answer) {
        const next = problem.fixture({ ...data, latest: result });
        await invoke(next.actions);
        return { content: next.answer, receipt, native: true };
      }
      return { content: reply.answer, receipt, native: true };
    },
  };
}

export async function selectedModel(engine, { model, effort } = {}) {
  if (engine === 'api') {
    const config = getModelConfig();
    if (!config.configured) throw Error('请配置 LLM_BASE_URL、LLM_MODEL 及服务要求的 LLM_API_KEY。');
    const apiKey = process.env.LLM_API_KEY?.trim() || '';
    const settings = { resolveProvider: () => ({ ...config, apiKey }) };
    const registry = { view: () => [] };
    const redact = (value) => {
      if (!apiKey || value == null) return value;
      if (typeof value === 'string') return value.replaceAll(apiKey, '[hidden]');
      if (Array.isArray(value)) return value.map(redact);
      if (typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), redact(v)]));
    };
    return {
      provider: createLeadModels({ registry, workflows: createDesktopWorkflows(registry, settings) }),
      selection: { executor: 'managed', targetId: 'env' },
      redact,
    };
  }
  if (engine !== 'native') throw Error('真实运行需明确选择 native 或 api。');
  const registry = createRegistry();
  const local = (await registry.refresh()).find((c) => c.id === 'codex-local' && c.configured);
  if (!local) throw Error('未发现已登录的本机 Codex。');
  const selection = { targetId: 'codex-local', executor: 'native' };
  if (model) selection.model = model;
  if (effort) selection.reasoningEffort = effort;
  return {
    provider: createLeadModels({ registry, workflows: createDesktopWorkflows(registry, null) }),
    selection,
  };
}
