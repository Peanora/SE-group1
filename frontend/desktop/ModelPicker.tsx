import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  Cpu,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  TerminalSquare,
} from 'lucide-react';
import {
  formatWindowK,
  shortModelName,
  type ModelCatalog,
  type ModelSelection,
} from './bridge';

export const EFFORT_META: Record<string, { label: string; title: string }> = {
  low: { label: '低', title: '快速轻量回复' },
  medium: { label: '中', title: '日常均衡' },
  high: { label: '高', title: '深度推理分析' },
  xhigh: { label: '极高', title: '复杂细致工程分析' },
  max: { label: '最高', title: '最高推理强度' },
};

const CLI_STATUS_LABEL: Record<string, string> = {
  ready: '已就绪',
  login: '需登录',
  unknown: '待核实',
  terminal: '仅终端',
  missing: '未安装',
};

export type ResolvedSelectionInfo = {
  targetId: string;
  providerLabel: string;
  modelLabel: string;
  shortLabel: string;
  contextWindow: number | null;
  kind: 'cli' | 'api' | 'env' | 'unset';
  cliKey?: string;
  supportedEfforts: string[];
  isRoleDefault: boolean;
};

export function resolveSelectionInfo(
  catalog: ModelCatalog | null,
  selection?: ModelSelection,
): ResolvedSelectionInfo {
  if (!catalog) {
    return {
      targetId: 'spec',
      providerLabel: '模型',
      modelLabel: '加载中…',
      shortLabel: '加载中…',
      contextWindow: null,
      kind: 'unset',
      supportedEfforts: [],
      isRoleDefault: true,
    };
  }
  const explicitTarget = selection?.targetId && selection.targetId !== 'spec' ? selection.targetId : '';
  const isRoleDefault = !explicitTarget;
  const effectiveTarget = explicitTarget || catalog.specRoleBinding || 'env';
  const explicitModel = selection?.model?.trim() || '';

  const cli = catalog.localClis.find((c) => c.id === effectiveTarget);
  if (cli) {
    const modelId = explicitModel || cli.defaultModel || cli.model;
    const discovered = cli.models?.find((m) => m.id === modelId);
    const contextWindow = discovered?.contextK ? discovered.contextK * 1000 : null;
    const isFallbackDefault = modelId === cli.key + '-default';
    return {
      targetId: cli.id,
      providerLabel: cli.name,
      modelLabel: isFallbackDefault ? `${cli.name} 默认` : modelId,
      shortLabel: isFallbackDefault ? cli.name : shortModelName(discovered?.label || modelId),
      contextWindow,
      kind: 'cli',
      cliKey: cli.key,
      supportedEfforts: discovered?.supportedEfforts ?? cli.supportedEfforts ?? [],
      isRoleDefault,
    };
  }

  const prov = catalog.providers.find((p) => p.id === effectiveTarget);
  if (prov) {
    return {
      targetId: prov.id,
      providerLabel: prov.name,
      modelLabel: prov.model,
      shortLabel: shortModelName(prov.model),
      contextWindow: prov.contextWindow ?? null,
      kind: 'api',
      supportedEfforts: ['low', 'medium', 'high'],
      isRoleDefault,
    };
  }

  if (effectiveTarget === 'env' && catalog.environment.configured) {
    return {
      targetId: 'env',
      providerLabel: '环境默认',
      modelLabel: catalog.environment.model,
      shortLabel: shortModelName(catalog.environment.model),
      contextWindow: catalog.environment.contextWindow ?? null,
      kind: 'env',
      supportedEfforts: ['low', 'medium', 'high'],
      isRoleDefault,
    };
  }

  return {
    targetId: effectiveTarget,
    providerLabel: '未配置',
    modelLabel: '点击选择模型',
    shortLabel: '选择模型',
    contextWindow: null,
    kind: 'unset',
    supportedEfforts: [],
    isRoleDefault,
  };
}

type AnchorRect = { left: number; bottom?: number; top?: number; maxHeight: number };

function computeAnchor(el: HTMLElement | null, width = 340): AnchorRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const left = Math.max(12, Math.min(r.left, window.innerWidth - width - 12));
  const above = r.top - 20;
  const below = window.innerHeight - r.bottom - 20;
  return above >= below
    ? { left, bottom: window.innerHeight - r.top + 8, maxHeight: Math.min(500, above) }
    : { left, top: r.bottom + 8, maxHeight: Math.min(500, below) };
}

export function ModelPicker({
  catalog,
  chat,
  selection,
  busy,
  onSelect,
  onRefresh,
  onOpenSettings,
  onOpenRoles,
}: {
  catalog: ModelCatalog | null;
  chat?:boolean;
  selection?: ModelSelection;
  busy?: boolean;
  onSelect: (next: ModelSelection | null) => void;
  onRefresh: () => Promise<void>;
  onOpenSettings: () => void;
  onOpenRoles: () => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const resolved = useMemo(() => resolveSelectionInfo(catalog, selection), [catalog, selection]);
  const roleDefaultInfo = useMemo(() => resolveSelectionInfo(catalog, undefined), [catalog]);

  useEffect(() => {
    if (!open) return;
    const sync = () => setAnchor(computeAnchor(triggerRef.current, 356));
    sync();
    window.addEventListener('resize', sync);
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && (triggerRef.current?.contains(target) || popRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
        return;
      }
      const options = [...(popRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:enabled') ?? [])];
      const index = options.findIndex(item => item === e.target);
      if (!options.length || (index < 0 && e.target !== searchRef.current)) return;
      if (e.key === 'Enter' && index === -1) {
        e.preventDefault();
        options[0].click();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const next = e.key === 'ArrowDown' ? index + 1 : index < 0 ? options.length - 1 : index - 1;
        const element = options[next] ?? searchRef.current;
        element?.focus({ preventScroll: true });
        element?.scrollIntoView({ block: 'nearest' });
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    const timer = window.setTimeout(() => {
      searchRef.current?.focus({ preventScroll: true });
      popRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }, 25);
    window.addEventListener('scroll', sync, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('scroll', sync, true);
      window.removeEventListener('resize', sync);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const q = query.trim().toLowerCase();

  const roleClis = useMemo(() => {
    const clis = (catalog?.localClis ?? []).filter((c) => c.role && c.installed);
    if (!q) return clis;
    return clis
      .map((c) => {
        const cliMatch = `${c.name} ${c.key} ${c.model}`.toLowerCase().includes(q);
        const filteredModels = (c.models ?? []).filter((m) =>
          `${m.id} ${m.label} ${m.provider ?? ''}`.toLowerCase().includes(q),
        );
        if (cliMatch) return c;
        if (filteredModels.length) return { ...c, models: filteredModels };
        return null;
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
  }, [catalog, q]);

  const apiProviders = useMemo(() => {
    const list = catalog?.providers ?? [];
    if (!q) return list;
    return list.filter((p) => `${p.name} ${p.model} ${p.baseUrl}`.toLowerCase().includes(q));
  }, [catalog, q]);

  const showEnv = Boolean(
    catalog?.environment.configured &&
      (!q || `环境默认 env ${catalog.environment.model}`.toLowerCase().includes(q)),
  );

  const activeEffort = selection?.reasoningEffort || '';
  const efforts = resolved.isRoleDefault ? [] : resolved.supportedEfforts;

  const choose = (next: ModelSelection | null) => {
    const supportsNative =
      next?.targetId === 'codex-local' || (!chat && (next?.targetId === 'cli-agy' || next?.targetId === 'cli-opencode'));
    const keepManaged = selection?.executor === 'managed' && selection?.targetId === next?.targetId;
    const native = supportsNative && !keepManaged;
    const keepEffort = next && resolveSelectionInfo(catalog, next).supportedEfforts.includes(activeEffort);
    onSelect(next || selection?.overrides ? {
      ...(next ?? { targetId: 'spec' }),
      ...(selection?.overrides ? { overrides: selection.overrides } : {}),
      ...(keepEffort ? { reasoningEffort: activeEffort } : {}),
      ...(native ? { executor: 'native' } : {}),
    } : null);
    setOpen(false);
  };

  const setEffort = (level: string) => {
    const current: ModelSelection = selection ? { ...selection } : {};
    if (!level) {
      delete current.reasoningEffort;
      onSelect(Object.keys(current).length ? current : null);
    } else {
      onSelect({ ...current, reasoningEffort: level });
    }
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const triggerTitle =
    resolved.kind === 'unset'
      ? '为会话和研发流程选择模型'
      : `${resolved.providerLabel} · ${resolved.modelLabel}${activeEffort ? ` · 推理 ${activeEffort}` : ''}`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={'modelPill' + (open ? ' isOpen' : '') + (resolved.kind === 'unset' ? ' isUnset' : '')}
        disabled={busy}
        aria-label="选择模型"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={(selection?.overrides ? '主管与未单独指定的步骤使用此默认模型 · ' : '') + triggerTitle}
        onClick={() => {
          setQuery('');
          setOpen((v) => !v);
        }}
      >
        <span className={'modelDot kind-' + (resolved.cliKey || resolved.kind)} aria-hidden="true" />
        <span className="modelPillLabel">{!chat&&selection?.overrides && '默认 · '}{!chat&&resolved.isRoleDefault && resolved.kind !== 'unset' ? '按角色分配' : resolved.shortLabel}</span>
        {activeEffort && EFFORT_META[activeEffort] && (
          <span className="modelEffortBadge">{EFFORT_META[activeEffort].label}</span>
        )}
        <ChevronDown className="modelChevron" />
      </button>

      {open &&
        anchor &&
        createPortal(
          <div
            ref={popRef}
            className="deskPopover modelPopover"
            role="listbox"
            aria-label="模型与推理强度选择"
            style={anchor}
          >
            <div className="popSearchRow">
              <Search className="popSearchIcon" />
              <input
                ref={searchRef}
                type="text"
                className="popSearchInput"
                placeholder="搜索模型、本机 CLI 或 API…"
                aria-label="搜索模型"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  popRef.current?.querySelector('.popScroll')?.scrollTo(0, 0);
                }}
              />
              <button
                type="button"
                className="popIconBtn"
                title="重新检测本机 CLI 与模型"
                disabled={refreshing}
                onClick={() => void handleRefresh()}
              >
                <RefreshCw className={refreshing ? 'spin' : ''} />
              </button>
            </div>

            <div className="popScroll">
              {!q && (
                <div className="popGroup">
                  <div className="popGroupTitle">会话与工作流</div>
                  <button
                    type="button"
                    role="option"
                    aria-selected={resolved.isRoleDefault}
                    className={'popOption' + (resolved.isRoleDefault ? ' isSelected' : '')}
                    onClick={() => choose(null)}
                  >
                    <Sparkles className="popOptIcon" />
                    <span className="popOptMain">
                      <strong>按角色分别使用模型</strong>
                      <small>
                        {roleDefaultInfo.kind === 'unset'
                          ? '尚未配置，请先选择或配置服务'
                          : `主管用 ${roleDefaultInfo.modelLabel}，开发按角色设置`}
                      </small>
                    </span>
                    {resolved.isRoleDefault && <Check className="popCheck" />}
                  </button>
                </div>
              )}

              {roleClis.length > 0 && (
                <div className="popGroup">
                  <div className="popGroupTitle">
                    <span>本机 CLI</span>
                    <small>{roleClis.filter((c) => c.configured).length} 个可用</small>
                  </div>
                  {roleClis.map((cli) => {
                    const models = cli.models?.length
                      ? cli.models
                      : [
                          {
                            id: cli.defaultModel || cli.model || cli.key + '-default',
                            label: `${cli.name} 默认模型`,
                            isUserDefault: true,
                          },
                        ];
                    return (
                      <div key={cli.id} className="popCliSection">
                        <div className="popCliSubhead">
                          <TerminalSquare className="popSubIcon" />
                          <span>{cli.name}</span>
                          {cli.version && <em>{cli.version}</em>}
                          <span className={'popStatusTag st-' + cli.status}>
                            {CLI_STATUS_LABEL[cli.status] ?? cli.status}
                          </span>
                        </div>
                        {models.map((m) => {
                          const isSelected =
                            !resolved.isRoleDefault &&
                            selection?.targetId === cli.id &&
                            (selection?.model || cli.defaultModel || cli.model) === m.id;
                          const ctxBadge = m.contextK ? formatWindowK(m.contextK * 1000) : '';
                          return (
                            <button
                              key={cli.id + '::' + m.id}
                              type="button"
                              role="option"
                              disabled={!cli.configured}
                              aria-selected={isSelected}
                              className={'popOption popIndent' + (isSelected ? ' isSelected' : '')}
                              onClick={() => choose({ targetId: cli.id, model: m.id })}
                            >
                              <span className={'modelDot kind-' + cli.key} aria-hidden="true" />
                              <span className="popOptMain">
                                <strong>
                                  {shortModelName(m.label || m.id)}
                                  {m.isUserDefault && <em className="popDefPill">默认</em>}
                                </strong>
                                {m.provider && m.provider !== cli.key && <small>{m.provider}</small>}
                              </span>
                              {ctxBadge && <span className="popCtxTag">{ctxBadge}</span>}
                              {isSelected && <Check className="popCheck" />}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              )}

              {(showEnv || apiProviders.length > 0) && (
                <div className="popGroup">
                  <div className="popGroupTitle">
                    <span>已配置 API 服务</span>
                    <small>{apiProviders.length + (showEnv ? 1 : 0)} 项</small>
                  </div>
                  {showEnv && catalog && (
                    <button
                      type="button"
                      role="option"
                      aria-selected={!resolved.isRoleDefault && selection?.targetId === 'env'}
                      className={
                        'popOption' +
                        (!resolved.isRoleDefault && selection?.targetId === 'env' ? ' isSelected' : '')
                      }
                      onClick={() => choose({ targetId: 'env' })}
                    >
                      <Cpu className="popOptIcon" />
                      <span className="popOptMain">
                        <strong>{catalog.environment.model}</strong>
                        <small>环境变量默认</small>
                      </span>
                      {catalog.environment.contextWindow && (
                        <span className="popCtxTag">{formatWindowK(catalog.environment.contextWindow)}</span>
                      )}
                      {!resolved.isRoleDefault && selection?.targetId === 'env' && <Check className="popCheck" />}
                    </button>
                  )}
                  {apiProviders.map((prov) => {
                    const isSelected = !resolved.isRoleDefault && selection?.targetId === prov.id;
                    return (
                      <button
                        key={prov.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={'popOption' + (isSelected ? ' isSelected' : '')}
                        onClick={() => choose({ targetId: prov.id })}
                      >
                        <Cpu className="popOptIcon" />
                        <span className="popOptMain">
                          <strong>{prov.model}</strong>
                          <small>{prov.name}</small>
                        </span>
                        {prov.contextWindow && (
                          <span className="popCtxTag">{formatWindowK(prov.contextWindow)}</span>
                        )}
                        {isSelected && <Check className="popCheck" />}
                      </button>
                    );
                  })}
                </div>
              )}

              {!roleClis.length && !apiProviders.length && !showEnv && (
                <div className="popEmpty">
                  {q ? '没有匹配的模型或服务' : '暂未检测到可用模型，请配置 API 服务或安装本机 CLI。'}
                </div>
              )}
            </div>

            {efforts.length > 0 && (
              <div className="popEffortBar">
                <span>推理深度</span>
                <div className="popEffortGroup" role="radiogroup" aria-label="推理深度">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!activeEffort}
                    className={'popEffortPill' + (!activeEffort ? ' isActive' : '')}
                    onClick={() => setEffort('')}
                  >
                    默认
                  </button>
                  {efforts.map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      role="radio"
                      aria-checked={activeEffort === lvl}
                      className={'popEffortPill' + (activeEffort === lvl ? ' isActive' : '')}
                      title={EFFORT_META[lvl]?.title ?? lvl}
                      onClick={() => setEffort(lvl)}
                    >
                      {EFFORT_META[lvl]?.label ?? lvl}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="popFooter">
              <button
                type="button"
                className="popFootBtn"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings();
                }}
              >
                <Settings2 />
                <span>API 服务</span>
              </button>
              <button
                type="button"
                className="popFootBtn"
                onClick={() => {
                  setOpen(false);
                  onOpenRoles();
                }}
              >
                <SlidersHorizontal />
                <span>研发角色映射</span>
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
