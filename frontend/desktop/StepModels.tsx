import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, Check, GitFork, Layers3, X } from 'lucide-react';
import type { WorkflowModelPlan, WorkflowNodeModel } from '../studio/contracts';
import { stageLabel, stages, type ModelCatalog, type ModelSelection } from './bridge';
import { EFFORT_META } from './ModelPicker';
import './step-models.css';

type Source = { id: string; label: string; executor: 'managed' | 'native'; model?: string };
type Props = {
  selection?: ModelSelection;
  catalog: ModelCatalog | null;
  repository?: boolean;
  onClose: () => void;
  onSelect: (next: ModelSelection | null) => void;
  usePlan: (active: boolean, selection: ModelSelection, catalog: ModelCatalog | null) =>
    { plan?: WorkflowModelPlan; error?: string };
};
const stepIds = stages.map(([id]) => id).filter(id => !['intake', 'release'].includes(id));
const roleFor: Record<string, string> = {
  meeting: 'spec', spec: 'spec', planning: 'engineering', design_review: 'review', coding: 'coding',
  api_test: 'verification', e2e_test: 'verification', review: 'review',
};
const NATIVE_CLI_IDS = new Set(['codex-local', 'cli-agy', 'cli-opencode', 'cli-claude', 'cli-pi', 'cli-gemini']);
const isNativeCli = (item?: WorkflowNodeModel) =>
  Boolean(item?.targetId && NATIVE_CLI_IDS.has(item.targetId)) &&
  item?.executor === 'native';
const keyOf = (item: WorkflowNodeModel) => (item.executor || 'managed') + '/' + item.targetId;
const stepName = (id: string, repo?: boolean) => id === 'api_test' && repo ? '仓库测试' : stageLabel(id);

export function available(catalog: ModelCatalog | null): Source[] {
  if (!catalog) return [];
  const result: Source[] = [];
  for (const cli of catalog.localClis.filter(c => c.role && c.configured)) {
    const model = cli.defaultModel || cli.model;
    if (NATIVE_CLI_IDS.has(cli.id)) {
      result.push({ id: cli.id, model, label: cli.name + ' · 原生', executor: 'native' });
    }
    result.push({ id: cli.id, model, label: cli.name + ' · 托管', executor: 'managed' });
  }
  if (catalog.environment.configured) result.push({ id: 'env', label: '环境默认 · API', executor: 'managed' });
  for (const p of catalog.providers) result.push({ id: p.id, label: p.name + ' · API', executor: 'managed' });
  return result;
}

function serviceLabel(catalog: ModelCatalog | null | undefined, id: string) {
  if (id === 'env') return '环境默认';
  return catalog?.providers.find(p => p.id === id)?.name || catalog?.localClis.find(c => c.id === id)?.name || id;
}

export function NodeSummary({ plan, repository, catalog }: {
  plan: WorkflowModelPlan; repository?: boolean; catalog?: ModelCatalog | null;
}) {
  const entries = Object.entries(plan.nodes ?? {}).filter(([id]) => !repository || id !== 'e2e_test');
  return <details className="nodeSummary" open>
    <summary>步骤与授权范围</summary>
    {entries.map(([id, node]) => {
      const kind = node.executor === 'native' ? id === 'coding' ? '原生 · 副本编辑' : '原生 · 只读'
        : node.fingerprint ? 'API · 托管' : 'CLI · 托管';
      const local = repository && id === 'api_test' && !plan.independentTest;
      const source = serviceLabel(catalog, node.targetId) + ' · ' + node.model;
      return <div key={id}><span>{stepName(id, repository)}</span>
        <b>{local ? '运行仓库脚本' : kind}</b>
        <span title={local ? '本机执行' : source}>{local ? '本机执行' : source}</span></div>;
    })}
    <p>API 按服务商计费，CLI 使用本机登录额度。所选服务会收到相应需求、代码片段和测试结果。原生工具可读取过滤后的项目副本。</p>
    {repository && plan.independentTest && <p>独立对照测试目前支持无依赖的 Node.js 导出函数。其他仓库请让测试步骤跟随默认。</p>}
  </details>;
}

export function SourceRow({ id, item, sources, catalog, repository, change, resolved, caption, fallback }: {
  id: string; item?: WorkflowNodeModel; sources: Source[]; catalog: ModelCatalog | null; repository?: boolean;
  caption?: string; fallback?: string;
  change: (value?: WorkflowNodeModel) => void; resolved?: WorkflowNodeModel;
}) {
  const options = sources;
  const cli = catalog?.localClis.find(c => c.id === item?.targetId);
  const models = [...new Set([item?.model, cli?.defaultModel, ...(cli?.models ?? []).map(m => m.id)].filter(Boolean))];
  const choices = cli?.models?.find(m => m.id === item?.model)?.supportedEfforts || cli?.supportedEfforts || [];
  const name = caption || stepName(id, repository);
  const setSource = (key: string) => {
    const next = options.find(s => keyOf({ targetId: s.id, executor: s.executor }) === key);
    change(next ? { targetId: next.id, executor: next.executor, ...(next.model ? { model: next.model } : {}) } : undefined);
  };
  const local = repository && id === 'api_test' && !item;
  return <div className="stepRow">
    <span>{name}</span>
    <select aria-label={name + '执行方'} value={item ? keyOf(item) : ''} onChange={e => setSource(e.target.value)}>
      <option value="">{fallback ?? (repository && id === 'api_test' ? '仅仓库脚本' : '跟随默认')}</option>
      {item && !options.some(s => s.id === item.targetId && s.executor === (item.executor || 'managed'))
        && <option disabled value={keyOf(item)}>服务不可用</option>}
      {options.map(s => <option key={s.executor + s.id} value={s.executor + '/' + s.id}>{s.label}</option>)}
    </select>
    {cli ? <select aria-label={name + '模型'} value={item?.model || ''} onChange={e => change({
      targetId: item?.targetId, executor: item?.executor, model: e.target.value,
    })}>{models.map(m => <option key={m} value={m}>{m}</option>)}</select>
      : <small title={resolved?.model}>{local ? '本机执行' : resolved?.model || '默认模型'}</small>}
    {choices.length > 0 ? <select aria-label={name + '推理强度'} value={item?.reasoningEffort || ''}
      onChange={e => {
        const next = { ...item };
        if (e.target.value) next.reasoningEffort = e.target.value;
        else delete next.reasoningEffort;
        change(next);
      }}>
      <option value="">默认</option>
      {choices.map(s => <option key={s} value={s}>{EFFORT_META[s]?.label ?? s}</option>)}
    </select> : <small>—</small>}
  </div>;
}

export function StepModels({ selection, catalog, onClose, onSelect, usePlan, repository }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<ModelSelection>(selection ?? { targetId: 'spec' });
  const { plan, error } = usePlan(true, draft, catalog);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const sources = available(catalog);
  const native = sources.find(s => s.id === draft.targetId && s.executor === 'native')
    ?? sources.find(s => s.executor === 'native');
  const api = sources.find(s => !s.model && s.id === draft.targetId) ?? sources.find(s => !s.model);
  const sameNative = Boolean(selection && selection.targetId === native?.id);
  const nativePreset: WorkflowNodeModel = {
    targetId: native?.id || 'codex-local', executor: 'native',
    model: sameNative && selection?.model ? selection.model : native?.model,
    ...(sameNative && selection?.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
  };
  const fullNative = stepIds.every(id => isNativeCli(draft.overrides?.[id])) || (!draft.overrides && draft.executor === 'native');
  const hybrid = !!api && draft.targetId === api.id && isNativeCli(draft.overrides?.coding)
    && Object.keys(draft.overrides ?? {}).length === 1;
  const applyStep = (id: string, value?: WorkflowNodeModel) => {
    const overrides = { ...draft.overrides };
    if (value) overrides[id] = value;
    else delete overrides[id];
    const next: ModelSelection = { ...draft, overrides };
    if (!Object.keys(overrides).length) delete next.overrides;
    setDraft(next);
  };
  const managed = () => {
    const next = { ...draft, executor: 'managed' as const };
    delete next.overrides;
    setDraft(next);
  };
  return createPortal(<dialog ref={dialog} className="stepModels" aria-labelledby="stepModelsTitle"
    onCancel={e => { e.preventDefault(); onClose(); }} onKeyDown={e => e.stopPropagation()}
    onClick={event => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}>
    <div className="stepBody">
      <header><div><h2 id="stepModelsTitle">配置工作流</h2><p>默认服务为{draft.targetId && draft.targetId !== 'spec'
        ? '「' + serviceLabel(catalog, draft.targetId) + '」' : '各角色已选模型'}。单独指定的步骤优先，仅对随后提交的任务生效。</p></div>
        <button onClick={onClose} aria-label="关闭工作流配置"><X /></button></header>
      <div className="stepPresets">
        <button aria-pressed={!draft.overrides && draft.executor !== 'native'} onClick={managed}><GitFork />全程托管</button>
        <button disabled={!native || !api} title={!api ? '请先配置 API 服务' : 'API 负责需求和评审，原生 Agent 负责编码'} aria-pressed={hybrid}
          onClick={() => setDraft({ targetId: api?.id, executor: 'managed', overrides: { coding: nativePreset } })}><Layers3 />混合开发</button>
        <button disabled={!native} aria-pressed={fullNative} onClick={() => setDraft({
          ...nativePreset, overrides: Object.fromEntries(stepIds.map(id => [id, nativePreset])),
        })}><Bot />全流程原生</button>
      </div>
      <div className="stepRow stepHead"><span>工作流步骤</span><span>执行方</span><span>模型</span><span>推理</span></div>
      <div className="stepRows">{stepIds.filter(id => !repository || id !== 'e2e_test').map(id =>
        <SourceRow key={id} id={id} sources={sources} catalog={catalog} repository={repository}
          item={draft.overrides?.[id]} change={value => applyStep(id, value)}
          resolved={plan?.nodes?.[id] ?? plan?.bindings?.[roleFor[id]] ?? plan} />)}</div>
      <div className="stepInfo" aria-live="polite">
        {error ? <p role="alert">{error}</p> : <>
          <p>只有编码可写副本。原生分析与评审只读，平台独立执行测试。</p>
          <p>{repository && draft.overrides?.api_test ? '独立对照测试仅支持无依赖 Node.js 导出函数，其他仓库可改为仅仓库脚本。'
            : 'API 服务按用量计费，CLI 使用本机登录。所选服务会收到对应步骤的需求、代码和验证信息。'}</p>
        </>}
      </div>
      <footer><button onClick={onClose}>取消</button><button className="applySteps" disabled={!plan || !!error}
        onClick={() => { onSelect(draft); onClose(); }}><Check />应用配置</button></footer>
    </div>
  </dialog>, document.body);
}
