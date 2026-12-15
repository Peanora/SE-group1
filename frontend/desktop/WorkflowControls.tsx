import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, Check, ChevronDown, GitFork, LoaderCircle, SlidersHorizontal, Unplug } from 'lucide-react';
import type { WorkflowModelPlan } from '../studio/types';
import { desktop, reason, type ModelCatalog, type ModelSelection } from './bridge';
import { EFFORT_META, ModelPicker } from './ModelPicker';
import { NodeSummary, StepModels } from './StepModels';

type Props = {
  catalog: ModelCatalog | null;
  repository?: boolean;
  selection?: ModelSelection;
  busy: boolean;
  onSelect: (next: ModelSelection | null) => void;
  onRefresh: () => Promise<void>;
  onOpenSettings: () => void;
  onOpenRoles: () => void;
};

const roleNames: Record<string, string> = {
  spec: '需求', engineering: '设计', coding: '编码', verification: '测试', review: '评审',
};

export function planTitle(plan?: WorkflowModelPlan) {
  if (!plan) return '沿用本轮角色配置';
  if (plan.nodes) {
    const list = Object.values(plan.nodes);
    return list.every(node => node.executor === 'native' && node.targetId === 'codex-local')
      ? '全流程 Codex' : '按步骤配置 · ' + new Set(list.map(node => node.model)).size + ' 个模型';
  }
  const effort = plan.reasoningEffort && EFFORT_META[plan.reasoningEffort]?.label;
  const executor = plan.executor === 'native' ? '原生 Agent' : 'Taskflow';
  const name = plan.bindings ? '按角色分配' : plan.model;
  return [executor, name, effort && '推理 ' + effort].filter(Boolean).join(' · ');
}

export function useModelPlan(active: boolean, selection?: ModelSelection, catalog?: ModelCatalog | null) {
  const [state, setState] = useState<{ plan?: WorkflowModelPlan; error?: string; selection?: ModelSelection }>({});
  useEffect(() => {
    let live = true;
    setState({});
    if (active) {
      void desktop<WorkflowModelPlan>('modelPlan', { selection: selection ?? { targetId: 'spec' } })
        .then((plan) => { if (live) setState({ plan, selection }); })
        .catch((err) => { if (live) setState({ error: reason(err), selection }); });
    }
    return () => { live = false; };
  }, [active, selection, catalog]);
  return state.selection === selection ? state : {};
}

export function PlanDetail({ plan, error, repository, catalog }: {
  plan?: WorkflowModelPlan; error?: string; repository?: boolean; catalog?: ModelCatalog | null;
}) {
  if (error) return <p className="planAlert" role="alert"><Unplug />{error}</p>;
  if (!plan) return <p className="planHint"><LoaderCircle className="spin" />正在检查本轮模型…</p>;
  if (plan.nodes) return <NodeSummary plan={plan} repository={repository} catalog={catalog} />;
  if (plan.bindings) return (
    <div className="roleBindings">
      {Object.entries(plan.bindings).map(([id, value]) => (
        <div key={id}><span>{roleNames[id] ?? id}</span><b title={value.model}>{value.model}</b></div>
      ))}
    </div>
  );
  return (
    <p className="planHint">
      {plan.executor === 'native'
        ? plan.targetId === 'cli-agy'
          ? '各阶段使用 Antigravity。原生编码在独立副本中编辑，命令请求使用沙箱。Taskflow 导入范围内的 UTF-8 文本并独立验收。'
          : '各阶段使用所选 Codex 模型。编码时由 App Server 在独立副本运行命令，仅导入新增和修改的 UTF-8 文本，再由 Taskflow 验收。'
        : '需求、设计、编码、测试和评审均使用所选模型。文件修改和测试由 Taskflow 执行。'}
    </p>
  );
}

function ExecutorMenu({ catalog, selection, onSelect, onRefresh, busy, repository }: Props) {
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<{ left: number; bottom: number }>();
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const custom = Boolean(selection?.overrides);
  const native = !custom && selection?.executor === 'native';
  const providers = [
    { id: 'codex-local', name: 'Codex', login: '请安装 Codex 并用 ChatGPT 登录。' },
    { id: 'cli-agy', name: 'Antigravity', login: '请安装 agy 并登录 Google 账号。' },
  ].map(p => ({ ...p, cli: catalog?.localClis.find(cli => cli.id === p.id) }));
  const close = () => setAnchor(undefined);
  const position = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (rect) setAnchor({
      left: Math.max(12, Math.min(rect.left, window.innerWidth - 334)),
      bottom: Math.max(12, Math.min(window.innerHeight - rect.top + 8, window.innerHeight - 385)),
    });
  };
  useEffect(() => {
    if (!anchor) return;
    const outside = (e: MouseEvent) => {
      if (!popup.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); close(); trigger.current?.focus(); }
    };
    document.addEventListener('mousedown', outside);
    window.addEventListener('keydown', key, true);
    window.addEventListener('resize', position);
    popup.current?.querySelector<HTMLButtonElement>('button[aria-checked="true"]')?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('mousedown', outside);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', position);
    };
  }, [anchor]);
  const select = (cli?: ModelCatalog['localClis'][number]) => {
    const base = { ...selection };
    delete base.overrides;
    if (cli?.configured) {
      const current = selection?.targetId === cli.id ? base : {};
      onSelect({ ...current, targetId: cli.id, model: current.model || cli.defaultModel || cli.model, executor: 'native' });
    } else if (!cli && (native || custom)) {
      onSelect({ ...base, executor: 'managed' });
    }
    close();
    trigger.current?.focus();
  };
  return (
    <>
      <button type="button" className={'executor' + (native || custom ? ' native' : '')} ref={trigger}
        aria-label="执行模式" aria-haspopup="menu" aria-expanded={Boolean(anchor)} disabled={busy}
        title={custom ? '已按步骤配置模型，旁边的模型作为默认值' : native ? '原生 Agent · 在独立副本中编码' : 'Taskflow 执行工具 · 支持 API 与本机 CLI'}
        onClick={() => anchor ? close() : position()}>
        {native ? <Bot /> : <GitFork />}{custom ? '按步骤' : native ? '原生 Agent' : 'Taskflow'}<ChevronDown />
      </button>
      {anchor && createPortal(
        <div ref={popup} role="menu" aria-label="选择执行模式" className="deskPopover executorMenu" style={anchor}>
          <button role="menuitemradio" aria-checked={!native && !custom} onClick={() => select()}>
            <GitFork /><span><b>Taskflow 托管</b><small>用 API 或本机 CLI 推理，平台执行工具。</small></span>{!native && !custom && <Check />}
          </button>
          {providers.map(({ id, name, login, cli }) => {
            const selected = native && selection?.targetId === id;
            return <button key={id} role="menuitemradio" aria-checked={selected} disabled={!cli?.configured} onClick={() => select(cli)}>
              <Bot /><span><b>{name} 原生 Agent</b><small>{cli?.configured
                ? '使用本机 ' + name + ' 在独立副本中编码。'
                : login}</small></span>{selected && <Check />}
            </button>;
          })}
          <button role="menuitem" className="openSteps" onClick={() => { close(); setConfiguring(true); }}>
            <SlidersHorizontal /><span><b>按步骤配置</b><small>混合开发、全流程 Codex 或逐步选择模型</small></span>{custom && <Check />}
          </button>
          {providers.some(p => !p.cli?.configured) && <button disabled={refreshing} onClick={async () => {
            setError(''); setRefreshing(true);
            try { await onRefresh(); } catch (err) { setError(reason(err)); } finally { setRefreshing(false); }
          }}>{refreshing ? '正在检测…' : '重新检测本机 CLI'}</button>}
          {error && <p className="alert">{error}</p>}
        </div>, document.body)}
      {configuring && <StepModels catalog={catalog} selection={selection} repository={repository}
        usePlan={useModelPlan} onSelect={onSelect} onClose={() => { setConfiguring(false); trigger.current?.focus(); }} />}
    </>
  );
}

export function WorkflowControls(props: Props) {
  return <><ExecutorMenu {...props} /><ModelPicker {...props} /></>;
}
export type WorkflowControlsProps = Props;
