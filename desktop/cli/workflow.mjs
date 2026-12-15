import { createHash } from 'node:crypto';
import { createAgenticLlm } from '../../lib/agentic/llm.mjs';
import { HttpError } from '../../lib/core/documents.mjs';
import { isValidModelId, normalizeEffort } from './discovery-meta.mjs';
import { createNativeCoder } from './native-coder.mjs';

const fields = new Set(['targetId', 'model', 'reasoningEffort', 'executor']);
const roles = ['spec', 'engineering', 'coding', 'verification', 'review'];
const nativeKeys = new Map([['codex-local', 'codex'], ['cli-agy', 'agy']]);
const fingerprint = config => createHash('sha256').update(JSON.stringify([config.baseUrl, config.model])).digest('hex');

function checkFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !fields.has(key) || typeof raw[key] !== 'string')) {
    throw new HttpError(400, '模型选择格式无效。');
  }
}

function request(raw) {
  checkFields(raw);
  const { targetId = 'spec', model, executor = 'managed', reasoningEffort } = raw;
  if (!/^[a-zA-Z0-9_-]{1,80}$/u.test(targetId) || (model && !isValidModelId(model))
    || (reasoningEffort && normalizeEffort(reasoningEffort) !== reasoningEffort)
    || !['managed', 'native'].includes(executor)) throw new HttpError(400, '模型、推理强度或执行模式无效。');
  if (executor === 'native' && !nativeKeys.has(targetId)) throw new HttpError(400, '原生 Agent 模式需要本机 Codex 或 Antigravity。');
  return { targetId, executor, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

// Bind only non-secret identities. Re-resolve credentials on use and reject drift
// instead of silently falling through to a different model or account endpoint.
export function createDesktopWorkflows(registry, settings, nativeSessions) {
  function bind(targetId, requested, effort) {
    const cli = registry.view().find(item => item.id === targetId);
    if (cli) {
      if (!cli.configured || !cli.role) throw new HttpError(409, '请在本机 CLI 检查工具安装和登录后重新选择。');
      const model = requested || cli.defaultModel || cli.model;
      if (!isValidModelId(model)) throw new HttpError(400, '请选择有效的 CLI 模型。');
      if (effort && !cli.supportedEfforts?.includes(effort)) throw new HttpError(400, '该 CLI 不支持所选推理强度。');
      return { targetId, model };
    }
    if (requested) throw new HttpError(400, '请在 API 服务中设置对应模型。');
    let config;
    try { config = settings.resolveProvider(targetId); }
    catch { throw new HttpError(409, '所选模型尚未配置。请在输入框选择可用模型，或在模型设置中分配研发角色。'); }
    return { targetId, model: config.model, fingerprint: fingerprint(config) };
  }

  function select(raw) {
    const selected = request(raw);
    if (selected.targetId === 'spec') {
      if (raw.model) throw new HttpError(400, '使用角色配置时请勿覆盖模型名称。');
      const assigned = settings.view().roles;
      const bindings = {};
      for (const role of roles) {
        try { bindings[role] = bind(assigned[role], undefined); }
        catch { throw new HttpError(409, '有研发角色未配置可用模型。请在输入框直接选一个模型，或打开「分配角色」。'); }
      }
      return { ...selected, bindings };
    }
    return { ...selected, ...bind(selected.targetId, raw.model, selected.reasoningEffort) };
  }

  function resolveProvider(role, selection, run) {
    const binding = selection.bindings?.[role] ?? selection;
    const { targetId, model } = binding;
    const reasoningEffort = selection.reasoningEffort;
    if (binding.fingerprint) {
      const config = settings.resolveProvider(targetId);
      if (fingerprint(config) !== binding.fingerprint) throw new HttpError(409, 'API 地址或模型已变更。请重新选择模型后从此节点返工。');
      return createAgenticLlm({ config: reasoningEffort ? { ...config, reasoningEffort } : config });
    }
    const config = registry.resolve(targetId, { model, reasoningEffort });
    if (selection.executor === 'native' && role === 'coding') {
      const key = nativeKeys.get(targetId);
      if (!key) throw new HttpError(409, '需要本机 Codex 或 Antigravity。');
      return createNativeCoder({ launch: registry.requireLaunch(key), model, reasoningEffort, run, nativeSessions });
    }
    return createAgenticLlm({ config });
  }
  const pending = new Set();
  function resolve(role, selection, run) {
    const provider = resolveProvider(role, selection, run);
    if (!run?.id) return provider;
    return {
      ...provider,
      async chat(opts) {
        const call = { projectId: run.projectId, runId: run.id, startedAt: new Date().toISOString(), purpose: opts.purpose };
        pending.add(call);
        try { return await provider.chat(opts); }
        finally { pending.delete(call); }
      },
    };
  }
  function activity(projectId, runId) {
    const calls = [...pending].filter(call => call.projectId === projectId && call.runId === runId);
    if (!calls.length) return null;
    const { startedAt, purpose = '' } = calls[0];
    const phase = purpose.startsWith('meeting_seat_') ? '三席提案'
      : purpose.startsWith('meeting_critique_') ? '交叉评审'
      : purpose === 'meeting_moderator_converge' ? '主持人汇总需求'
      : purpose.startsWith('meeting_vote_') ? '需求表决' : '模型调用';
    return { startedAt, phase, count: calls.length };
  }
  return { select, resolve, activity };
}
