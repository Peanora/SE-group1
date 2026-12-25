import { createHash } from 'node:crypto';
import { createAgenticLlm } from '../../lib/agentic/llm.mjs';
import { HttpError } from '../../lib/core/documents.mjs';
import { isValidModelId, normalizeEffort } from './discovery-meta.mjs';
import { createNativeCoder, createNativeReader } from './native-coder.mjs';
import {
  getExecutorDescriptor,
  resolveRequestedExecutor,
  supportsNativeTarget,
} from './executor-registry.mjs';

const fields = new Set(['targetId', 'model', 'reasoningEffort', 'executor']);
const roles = ['spec', 'engineering', 'coding', 'verification', 'review'];
const EFFORT_RANK = Object.freeze({ low: 1, medium: 2, high: 3, xhigh: 4 });
const PRE_CODING_EFFORT_CAP = Object.freeze({
  meeting: 'low',
  spec: 'medium',
  planning: 'medium',
  design_review: 'medium',
});
const LOW_EFFORT_PURPOSE_RE = /^(?:meeting_compact_kickoff|design_spec_(?:prd_repair|patch|coverage_patch)|design_review_test_plan_repair|difficulty_classification)/u;

export function capReasoningEffort(effort, cap, supported = null) {
  if (!effort || !cap) return effort;
  const currentRank = EFFORT_RANK[effort] ?? 0;
  const capRank = EFFORT_RANK[cap] ?? 0;
  if (!currentRank || !capRank || currentRank <= capRank) return effort;
  if (!Array.isArray(supported) || !supported.length) return cap;
  if (supported.includes(cap)) return cap;
  const allowed = supported
    .filter(level => (EFFORT_RANK[level] ?? 99) <= capRank)
    .sort((a, b) => (EFFORT_RANK[b] ?? 0) - (EFFORT_RANK[a] ?? 0));
  return allowed[0] ?? effort;
}
export const workflowRoles = Object.freeze({
  meeting: 'spec', spec: 'spec', planning: 'engineering', design_review: 'review',
  coding: 'coding', api_test: 'verification', e2e_test: 'verification', review: 'review',
});
const defaultNodes = { spec: 'spec', engineering: 'planning', coding: 'coding', verification: 'api_test', review: 'review' };
const titles = { meeting: '需求会议', spec: '设计规格', planning: '任务规划', design_review: '设计评审',
  coding: '编码', api_test: '接口或仓库测试', e2e_test: '浏览器验收', review: '独立审查' };
const fingerprint = config => createHash('sha256').update(JSON.stringify([config.baseUrl, config.model])).digest('hex');

function checkFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !fields.has(key) || typeof raw[key] !== 'string')) {
    throw new HttpError(400, '模型选择格式无效。');
  }
}

function request(raw) {
  checkFields(raw);
  const { targetId = 'spec', model, executor: requestedExecutor, reasoningEffort } = raw;
  if (!/^[a-zA-Z0-9_-]{1,80}$/u.test(targetId) || (model && !isValidModelId(model))
    || (reasoningEffort && normalizeEffort(reasoningEffort) !== reasoningEffort)) {
    throw new HttpError(400, '模型、推理强度或执行模式无效。');
  }
  const executor = resolveRequestedExecutor(targetId, requestedExecutor);
  return { targetId, executor, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

const explicitOverrideBindings = new WeakSet();

function bindStep(id, source, custom = false) {
  const binding = source.bindings?.[workflowRoles[id]] ?? source;
  const native = source.executor === 'native' && supportsNativeTarget(binding.targetId);
  const bound = {
    targetId: binding.targetId, model: binding.model, executor: native ? 'native' : 'managed',
    ...(binding.fingerprint ? { fingerprint: binding.fingerprint } : {}),
    ...(source.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}),
  };
  if (custom) explicitOverrideBindings.add(bound);
  return bound;
}

function supportedEffortsFor(registry, binding) {
  const cli = registry.view().find(item => item.id === binding.targetId);
  if (!cli) return null;
  return cli.models?.find(entry => entry.id === binding.model)?.supportedEfforts ?? cli.supportedEfforts ?? null;
}

function effectiveStepEffort(registry, binding, nodeId, purpose = '') {
  if (!binding?.reasoningEffort || explicitOverrideBindings.has(binding)) return binding?.reasoningEffort;
  const nodeCap = PRE_CODING_EFFORT_CAP[nodeId];
  if (!nodeCap) return binding.reasoningEffort;
  const purposeCap = LOW_EFFORT_PURPOSE_RE.test(String(purpose || '')) ? 'low' : nodeCap;
  return capReasoningEffort(binding.reasoningEffort, purposeCap, supportedEffortsFor(registry, binding));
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
      const efforts = cli.models?.find(entry => entry.id === model)?.supportedEfforts ?? cli.supportedEfforts;
      if (effort && !efforts?.includes(effort)) throw new HttpError(400, '该 CLI 不支持所选推理强度。');
      return { targetId, model };
    }

    if(requested) throw new HttpError(400,'请在 API 服务中设置对应模型。');
    let config;
    try { config = settings.resolveProvider(targetId); }
    catch { throw new HttpError(409, '所选模型尚未配置。请在输入框选择可用模型，或在模型设置中分配研发角色。'); }
    return { targetId, model: config.model, fingerprint: fingerprint(config) };
  }

  function selectDefault(raw, required = roles) {
    const selected = request(raw);
    if (selected.targetId === 'spec') {
      if (raw.model) throw new HttpError(400, '使用角色配置时请勿覆盖模型名称。');
      const assigned = settings.view().roles;
      const bindings = {};
      for (const role of required) {
        try { bindings[role] = bind(assigned[role], undefined); }
        catch { throw new HttpError(409, '有研发角色未配置可用模型。请在输入框直接选一个模型，或打开「分配角色」。'); }
      }
      return { ...selected, bindings };
    }
    return { ...selected, ...bind(selected.targetId, raw.model, selected.reasoningEffort) };
  }

  const bindCapabilities=capabilityBinder(selectOverride);
  function select(raw){
    if(raw?.capabilityOverrides===undefined) return selectNodes(raw);
    const {capabilityOverrides,...rest}=raw;
    return {...selectNodes(rest),capabilityOverrides:bindCapabilities(capabilityOverrides)};
  }
  function selectNodes(raw) {
    if (raw?.overrides === undefined) return selectDefault(raw);
    const { overrides, ...defaults } = raw;
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)
      || Object.keys(overrides).some(id => !Object.hasOwn(workflowRoles, id))) {
      throw new HttpError(400, '工作流步骤无效。');
    }
    const inherited = Object.entries(workflowRoles).filter(([id]) => !Object.hasOwn(overrides, id));
    const plan = selectDefault(defaults, [...new Set(inherited.map(([, role]) => role))]);
    if (inherited.length === Object.keys(workflowRoles).length) return plan;
    const nodes = {};
    for (const id of Object.keys(workflowRoles)) {
      try {
        const custom = Object.hasOwn(overrides, id);
        nodes[id] = bindStep(id, custom ? selectOverride(overrides[id], id) : plan, custom);
      } catch (err) {
        throw new HttpError(err.status || 400, titles[id] + ' · ' + err.message);
      }
    }
    return { ...plan, nodes, independentTest: Object.hasOwn(overrides, 'api_test') };
  }

  function selectOverride(raw) {
    if (!raw?.targetId || raw.targetId === 'spec') throw new HttpError(400, '步骤需要指定具体服务，跟随默认请移除该项。');
    return selectDefault(raw);
  }

  function resolveProvider(role, binding, run, scope) {
    const { targetId, model } = binding;
    const reasoningEffort = effectiveStepEffort(registry, binding, scope?.nodeId);
    if (binding.fingerprint) {
      const config = settings.resolveProvider(targetId);
      if (fingerprint(config) !== binding.fingerprint) throw new HttpError(409, 'API 地址或模型已变更。请重新选择模型后从此节点返工。');
      return createAgenticLlm({ config: reasoningEffort ? { ...config, reasoningEffort } : config });
    }
    const config = registry.resolve(targetId, { model, reasoningEffort });
    if (config.model !== model) throw new HttpError(409, '本机 CLI 返回的模型与步骤配置不一致。');
    if (binding.executor === 'native') {
      const desc = getExecutorDescriptor(targetId);
      if (!desc?.supportsNative) {
        throw new HttpError(409, '需要本机 Codex、Antigravity、OpenCode、Claude Code、Pi 或 Gemini CLI。');
      }
      const options = { launch: registry.requireLaunch(desc.key), model, reasoningEffort, run, nativeSessions };
      if (role === 'coding') return createNativeCoder(options);
      return createNativeReader({ ...options, role, scope });
    }
    return createAgenticLlm({ config });
  }
  const pending = new Set();
  function resolve(role, selection, run, scope = {}) {
    const nodeId = scope.nodeId ?? defaultNodes[role];
    const binding=chooseBinding(selection,role,nodeId,scope);
    if (!binding || workflowRoles[nodeId] !== role) throw new HttpError(409, '缺少匹配的步骤模型，请重新选择。');
    const provider = resolveProvider(role, binding, run, { ...scope, nodeId });
    if (!run?.id) return provider;
    return {
      ...provider,
      async chat(opts) {
        const cappedEffort = effectiveStepEffort(registry, binding, nodeId, opts?.purpose);
        const route = { nodeId, executor: binding.executor, targetId: binding.targetId };
        const call = { ...route, model: binding.model, projectId: run.projectId, runId: run.id,
          startedAt: new Date().toISOString(), purpose: opts.purpose };
        pending.add(call);
        try {
          const callOpts = cappedEffort && cappedEffort !== provider.reasoningEffort
            ? { ...opts, reasoningEffort: cappedEffort }
            : opts;
          const result = await provider.chat(callOpts);
          if (result.receipt) Object.assign(result.receipt, route);
          return result;
        } catch (error) {
          if (error.receipt) Object.assign(error.receipt, route);
          throw error;
        }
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
    const { nodeId, executor, targetId, model } = calls[0];
    return { startedAt, phase, count: calls.length, nodeId, executor, targetId, model };
  }
  // Resolve only the roles actually requested by a file-based project. No
  // other provider is a fallback, and no provider secrets enter its ledger.
  function selectSteps(raw, ids) {
    const { overrides = {}, capabilityOverrides, ...defaults } = raw || {};
    const capabilities=bindCapabilities(capabilityOverrides);
    const nodes = {};
    for (const id of ids) {
      if (!Object.hasOwn(workflowRoles,id)) throw Error('任务角色不可用。');
      const custom = Object.hasOwn(overrides,id);
      const source = custom ? selectOverride(overrides[id], id) : selectDefault(defaults,[workflowRoles[id]]);
      nodes[id] = bindStep(id,source,custom);
    }
    if(nodes.coding && capabilities) nodes.coding.capabilityOverrides=capabilities;
    return nodes;
  }
  function resolveDefaultNativeCoding(targetId, run, scope = {}) {
    if (!supportsNativeTarget(targetId)) return null;
    const cli = registry.view().find(item => item.id === targetId);
    if (!cli?.configured || !cli?.role) return null;
    const model = cli.defaultModel || cli.model;
    return resolve('coding', { targetId, model, executor: 'native' }, run, { ...scope, nodeId: 'coding' });
  }
  return { select, selectSteps, resolve, resolveDefaultNativeCoding, activity };
}

function capabilityBinder(selectOverride){
  return function bindCapabilities(raw){
    if(raw===undefined) return undefined;
    const allowed=['frontend_visual','backend_systems','asset_pipeline','qa_verification'];
    if(!raw || typeof raw!=='object'||Array.isArray(raw)) throw new HttpError(400,'能力配置无效');
    return Object.fromEntries(Object.entries(raw).map(([key,spec])=>{
      if(!allowed.includes(key)||!spec?.targetId||!spec.model) throw new HttpError(400,'能力或模型无效');
      const targetId=spec.targetId==='cli-codex'?'codex-local':spec.targetId;
      const normalized={...spec,targetId};
      request(normalized);
      if(!supportsNativeTarget(targetId)) delete normalized.model;
      const binding=bindStep('coding',selectOverride(normalized));
      if(binding.model!==spec.model) throw new HttpError(400,'能力模型与服务配置不匹配');
      return [key,binding];
    }));
  }
}

function capabilityBinding(selection,nodeId,role,scope){
    return nodeId==='coding' && role==='coding' && Object.hasOwn(selection.capabilityOverrides || selection.nodes?.coding?.capabilityOverrides || {},scope.capability)
      ? (selection.capabilityOverrides || selection.nodes.coding.capabilityOverrides)[scope.capability] : null;
}

function chooseBinding(selection,role,nodeId,scope){
    const roleBinding = selection.bindings?.[role];
    const defaultExecutor = roleBinding
      ? (roleBinding.executor ?? (supportsNativeTarget(roleBinding.targetId) && selection.executor === 'native' ? 'native' : 'managed'))
      : (supportsNativeTarget(selection.targetId) && selection.executor === 'native' ? 'native' : 'managed');
    const custom=capabilityBinding(selection,nodeId,role,scope);
    return custom || (selection.nodes ? selection.nodes[nodeId] : {
      ...selection, ...roleBinding, executor: defaultExecutor,
    });
}
