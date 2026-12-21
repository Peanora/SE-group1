import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, Check, Users, X } from 'lucide-react';
import type { WorkflowNodeModel } from '../../studio/contracts';
import { type ModelCatalog, type ModelSelection } from '../bridge';
import { available, SourceRow } from '../StepModels';
import type { useModelPlan } from '../WorkflowControls';

const names = { lead: '主 Agent', spec: '研究', planning: '分析', review: '复核' };
type Role = keyof typeof names;
type Props = {
  selection?: ModelSelection;
  catalog: ModelCatalog | null;
  onClose: () => void;
  onSelect: (next: ModelSelection | null) => void;
  usePlan: typeof useModelPlan;
};

export function TeamModels({ selection, catalog, onClose, onSelect, usePlan }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<ModelSelection>(selection ?? { targetId: 'spec' });
  const { plan, error } = usePlan(true, draft, catalog, true);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const sources = available(catalog).filter((s) => s.executor !== 'native' || s.id === 'codex-local');
  const native = sources.find((s) => s.id === 'codex-local' && s.executor === 'native');
  const { overrides, ...defaults } = draft;
  const useRoles = !defaults.targetId || defaults.targetId === 'spec';
  function apply(role: Role, value?: WorkflowNodeModel) {
    if (role === 'lead') {
      setDraft({ ...(value ?? { targetId: 'spec' }), ...(overrides && { overrides }) });
      return;
    }
    const next = { ...overrides };
    if (value) next[role] = value;
    else delete next[role];
    setDraft({ ...defaults, ...(Object.keys(next).length > 0 && { overrides: next }) });
  }
  const codex = () => {
    if (!native) return;
    const current = defaults.targetId === native.id ? defaults : { model: native.model };
    setDraft({ ...current, targetId: native.id, executor: 'native' });
  };
  return createPortal(
    <dialog
      ref={dialog}
      className="stepModels"
      aria-labelledby="assistantTeamTitle"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="stepBody">
        <header>
          <div>
            <h2 id="assistantTeamTitle">配置协作模型</h2>
            <p>主 Agent 决定是否分工。所有协作者共享本轮授权，复核角色始终只读。</p>
          </div>
          <button onClick={onClose} aria-label="关闭协作配置">
            <X />
          </button>
        </header>
        <div className="stepPresets">
          <button aria-pressed={!overrides && useRoles} onClick={() => setDraft({ targetId: 'spec' })}>
            <Users />
            按角色分配
          </button>
          <button
            disabled={!native}
            aria-pressed={!overrides && defaults.executor === 'native' && defaults.targetId === 'codex-local'}
            onClick={codex}
          >
            <Bot />
            全部使用 Codex
          </button>
          <button disabled={!overrides} onClick={() => setDraft(defaults)}>
            清除协作者单独配置
          </button>
        </div>
        <div className="stepRow stepHead">
          <span>协作角色</span>
          <span>执行方</span>
          <span>模型</span>
          <span>推理</span>
        </div>
        <div className="stepRows">
          {(Object.keys(names) as Role[]).map((id) => (
            <SourceRow
              key={id}
              id={id}
              caption={names[id]}
              sources={sources}
              catalog={catalog}
              fallback={id === 'lead' || useRoles ? '按角色分配' : '跟随主 Agent'}
              item={id === 'lead' ? (useRoles ? undefined : defaults) : overrides?.[id]}
              change={(value) => apply(id, value)}
              resolved={plan?.nodes?.[id]}
            />
          ))}
        </div>
        <div className="stepInfo" aria-live="polite">
          {error ? (
            <p role="alert">{error}</p>
          ) : (
            <>
              <p>按角色分配时，主 Agent 和研究沿用需求模型，分析沿用设计模型，复核沿用评审模型。</p>
              <p>此配置仅用于通用会话。软件开发保留自己的步骤和模型配置。</p>
            </>
          )}
        </div>
        <footer>
          <button onClick={onClose}>取消</button>
          <button
            className="applySteps"
            disabled={!plan || !!error}
            onClick={() => {
              onSelect(draft);
              onClose();
            }}
          >
            <Check />
            应用配置
          </button>
        </footer>
      </div>
    </dialog>,
    document.body,
  );
}
