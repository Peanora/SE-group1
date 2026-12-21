import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Bot,
  Check,
  ChevronDown,
  Cpu,
  GitFork,
  Layers3,
  LockKeyhole,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Terminal,
  TerminalSquare,
  Users,
  X,
} from 'lucide-react';
import type { WorkflowNodeModel } from '../studio/contracts';
import {
  formatWindowK,
  shortModelName,
  stageLabel,
  stages,
  type ModelCatalog,
  type ModelSelection,
} from './bridge';
import { EFFORT_META, resolveSelectionInfo } from './ModelPicker';
import { available } from './StepModels';
import { limits, type Environment, type QuickChat } from './assistant/quick';

const CLI_STATUS_LABEL: Record<string, string> = {
  ready: '就绪',
  login: '需登录',
  unknown: '待核实',
  terminal: '仅终端',
  missing: '未安装',
};

const TEAM_ROLES: { id: 'lead' | 'spec' | 'planning' | 'review'; label: string }[] = [
  { id: 'lead', label: '主控 Agent' },
  { id: 'spec', label: '研究调研' },
  { id: 'planning', label: '分析拆解' },
  { id: 'review', label: '独立复核' },
];

const DEV_STAGE_IDS = stages
  .map(([id]) => id)
  .filter((id) => !['intake', 'release'].includes(id));

const keyOf = (item: WorkflowNodeModel) => (item.executor || 'managed') + '/' + item.targetId;

type AnchorRect = { left: number; bottom?: number; top?: number; maxHeight: number };

function computeAnchor(el: HTMLElement | null, width: number): AnchorRect | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const left = Math.max(12, Math.min(r.left, window.innerWidth - width - 12));
  const above = r.top - 16;
  const below = window.innerHeight - r.bottom - 16;
  return above >= below
    ? { left, bottom: window.innerHeight - r.top + 8, maxHeight: Math.min(560, above) }
    : { left, top: r.bottom + 8, maxHeight: Math.min(560, below) };
}

export type HarnessToolPickerProps = {
  catalog: ModelCatalog | null;
  teamSelection?: ModelSelection;
  devSelection?: ModelSelection;
  repository?: boolean;
  busy?: boolean;
  quick?: QuickChat;
  canReview?: boolean;
  onSelectTeam: (next: ModelSelection | null) => void;
  onSelectDev: (next: ModelSelection | null) => void;
  onRefresh: () => Promise<void>;
  onOpenSettings: () => void;
  onOpenRoles: () => void;
  onCustomGrant?: () => void;
};

export function HarnessToolPicker({
  catalog,
  teamSelection,
  devSelection,
  repository,
  busy,
  quick,
  canReview,
  onSelectTeam,
  onSelectDev,
  onRefresh,
  onOpenSettings,
  onOpenRoles,
  onCustomGrant,
}: HarnessToolPickerProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'tools' | 'stages' | 'limits'>('tools');
  const [stageScope, setStageScope] = useState<'team' | 'dev'>('team');
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [envProbe, setEnvProbe] = useState<{ busy: boolean; result?: Environment; error?: string }>({ busy: false });

  const resolved = useMemo(() => resolveSelectionInfo(catalog, teamSelection), [catalog, teamSelection]);
  const sources = useMemo(() => available(catalog), [catalog]);
  const teamSources = useMemo(
    () => sources.filter((s) => s.executor !== 'native' || s.id === 'codex-local'),
    [sources],
  );
  const teamOverrideCount = Object.keys(teamSelection?.overrides ?? {}).length;
  const devOverrideCount = Object.keys(devSelection?.overrides ?? {}).length;
  const totalStageCustom = teamOverrideCount + devOverrideCount;
  const isNative =
    teamSelection?.targetId === 'codex-local'
      ? teamSelection?.executor === 'native'
      : devSelection?.targetId === teamSelection?.targetId
        ? devSelection?.executor === 'native'
        : false;
  const activeEffort = teamSelection?.reasoningEffort || '';
  const efforts = resolved.isRoleDefault ? [] : resolved.supportedEfforts;
  const popWidth = tab === 'stages' ? 488 : 376;

  useEffect(() => {
    if (!open) return;
    const sync = () => setAnchor(computeAnchor(triggerRef.current, popWidth));
    sync();
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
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
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    const timer = tab === 'tools' ? window.setTimeout(() => searchRef.current?.focus({ preventScroll: true }), 25) : 0;
    return () => {
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, tab, popWidth]);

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

  const chooseMainTool = (next: ModelSelection | null, explicitExecutor?: 'native' | 'managed') => {
    const supportsNative =
      next?.targetId === 'codex-local' || next?.targetId === 'cli-agy' || next?.targetId === 'cli-opencode';
    const executor = explicitExecutor
      ? explicitExecutor
      : supportsNative
        ? 'native'
        : 'managed';
    const keepEffort = next && resolveSelectionInfo(catalog, next).supportedEfforts.includes(activeEffort);
    const builtTeam: ModelSelection | null = next
      ? {
          ...next,
          ...(teamSelection?.overrides ? { overrides: teamSelection.overrides } : {}),
          ...(keepEffort ? { reasoningEffort: activeEffort } : {}),
          ...(executor === 'native' && next.targetId === 'codex-local'
            ? { executor: 'native' }
            : supportsNative
              ? { executor: 'managed' }
              : {}),
        }
      : teamSelection?.overrides
        ? { targetId: 'spec', overrides: teamSelection.overrides }
        : null;
    const builtDev: ModelSelection | null = next
      ? {
          ...next,
          ...(devSelection?.overrides ? { overrides: devSelection.overrides } : {}),
          ...(keepEffort ? { reasoningEffort: activeEffort } : {}),
          ...(executor === 'native' && supportsNative
            ? { executor: 'native' }
            : supportsNative
              ? { executor: 'managed' }
              : {}),
        }
      : devSelection?.overrides
        ? { targetId: 'spec', overrides: devSelection.overrides }
        : null;
    onSelectTeam(builtTeam);
    onSelectDev(builtDev);
  };

  const setEffort = (level: string) => {
    const patch = (cur?: ModelSelection): ModelSelection | null => {
      const next: ModelSelection = cur ? { ...cur } : {};
      if (!level) delete next.reasoningEffort;
      else next.reasoningEffort = level;
      return Object.keys(next).length ? next : null;
    };
    onSelectTeam(patch(teamSelection));
    onSelectDev(patch(devSelection));
  };

  const toggleExecutor = (exec: 'native' | 'managed') => {
    if (!teamSelection?.targetId) return;
    const teamExec = exec === 'native' && teamSelection.targetId !== 'codex-local' ? 'managed' : exec;
    onSelectTeam({ ...teamSelection, executor: teamExec });
    if (devSelection?.targetId === teamSelection.targetId) {
      onSelectDev({ ...devSelection, executor: exec });
    }
  };

  const updateTeamStage = (roleId: 'lead' | 'spec' | 'planning' | 'review', value?: WorkflowNodeModel) => {
    const base = teamSelection ?? { targetId: 'spec' };
    const { overrides, ...defaults } = base;
    if (roleId === 'lead') {
      onSelectTeam({ ...(value ?? { targetId: 'spec' }), ...(overrides ? { overrides } : {}) });
      return;
    }
    const nextOverrides = { ...overrides };
    if (value) nextOverrides[roleId] = value;
    else delete nextOverrides[roleId];
    onSelectTeam({
      ...defaults,
      ...(Object.keys(nextOverrides).length ? { overrides: nextOverrides } : {}),
    });
  };

  const updateDevStage = (stageId: string, value?: WorkflowNodeModel) => {
    const base = devSelection ?? teamSelection ?? { targetId: 'spec' };
    const nextOverrides = { ...(base.overrides ?? {}) };
    if (value) nextOverrides[stageId] = value;
    else delete nextOverrides[stageId];
    const next: ModelSelection = { ...base };
    if (Object.keys(nextOverrides).length) next.overrides = nextOverrides;
    else delete next.overrides;
    onSelectDev(next);
  };

  const applyPreset = (preset: 'unified' | 'hybrid' | 'full-native') => {
    const native =
      sources.find((s) => s.id === teamSelection?.targetId && s.executor === 'native') ??
      sources.find((s) => s.executor === 'native');
    const api = sources.find((s) => !s.model && s.id === teamSelection?.targetId) ?? sources.find((s) => !s.model);
    if (preset === 'unified') {
      const cleanTeam = teamSelection ? { ...teamSelection } : { targetId: 'spec' };
      delete cleanTeam.overrides;
      onSelectTeam(cleanTeam);
      const cleanDev = devSelection ? { ...devSelection } : { ...cleanTeam };
      delete cleanDev.overrides;
      onSelectDev(cleanDev);
      return;
    }
    if (preset === 'hybrid' && native && api) {
      const codingNode: WorkflowNodeModel = { targetId: native.id, executor: 'native', model: native.model };
      onSelectDev({ targetId: api.id, executor: 'managed', overrides: { coding: codingNode } });
      setStageScope('dev');
      return;
    }
    if (preset === 'full-native' && native) {
      const node: WorkflowNodeModel = { targetId: native.id, executor: 'native', model: native.model };
      onSelectTeam(
        native.id === 'codex-local'
          ? node
          : { targetId: native.id, executor: 'managed', model: native.model },
      );
      onSelectDev({
        ...node,
        overrides: Object.fromEntries(DEV_STAGE_IDS.map((id) => [id, node])),
      });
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

  const runEnvProbe = async () => {
    if (!quick || envProbe.busy) return;
    setEnvProbe({ busy: true });
    try {
      setEnvProbe({ busy: false, result: await quick.inspect() });
    } catch {
      setEnvProbe({ busy: false, error: '检查失败' });
    }
  };

  const renderStageRow = (
    id: string,
    label: string,
    item: WorkflowNodeModel | undefined,
    fallback: string,
    onChange: (value?: WorkflowNodeModel) => void,
    rowSources = sources,
  ) => {
    const cli = catalog?.localClis.find((c) => c.id === item?.targetId);
    const models = [
      ...new Set([item?.model, cli?.defaultModel, ...(cli?.models ?? []).map((m) => m.id)].filter(Boolean)),
    ] as string[];
    const rowEfforts = cli?.models?.find((m) => m.id === item?.model)?.supportedEfforts || cli?.supportedEfforts || [];

    return (
      <div key={id} className="htStageRow">
        <span className="htStageName">{label}</span>
        <select
          aria-label={label + '工具'}
          value={item ? keyOf(item) : ''}
          onChange={(e) => {
            const val = e.target.value;
            if (!val) return onChange(undefined);
            const found = rowSources.find((s) => keyOf({ targetId: s.id, executor: s.executor }) === val);
            if (found) {
              onChange({ targetId: found.id, executor: found.executor, ...(found.model ? { model: found.model } : {}) });
            }
          }}
        >
          <option value="">{fallback}</option>
          {rowSources.map((s) => (
            <option key={s.executor + ':' + s.id} value={s.executor + '/' + s.id}>
              {s.label}
            </option>
          ))}
        </select>
        {cli ? (
          <select
            aria-label={label + '模型'}
            value={item?.model || ''}
            onChange={(e) => onChange({ ...item, model: e.target.value })}
          >
            {models.map((m) => (
              <option key={m} value={m}>
                {shortModelName(m)}
              </option>
            ))}
          </select>
        ) : (
          <span className="htStageMuted">{item ? '默认模型' : '—'}</span>
        )}
        {rowEfforts.length > 0 ? (
          <select
            aria-label={label + '推理'}
            value={item?.reasoningEffort || ''}
            onChange={(e) => {
              const next = { ...item };
              if (e.target.value) next.reasoningEffort = e.target.value;
              else delete next.reasoningEffort;
              onChange(next);
            }}
          >
            <option value="">默认</option>
            {rowEfforts.map((ef) => (
              <option key={ef} value={ef}>
                {EFFORT_META[ef]?.label ?? ef}
              </option>
            ))}
          </select>
        ) : (
          <span className="htStageMuted">—</span>
        )}
      </div>
    );
  };

  const canSwitchNative =
    !resolved.isRoleDefault &&
    (teamSelection?.targetId === 'codex-local' ||
      teamSelection?.targetId === 'cli-agy' ||
      teamSelection?.targetId === 'cli-opencode');

  const nativeSource = sources.find((s) => s.executor === 'native');
  const apiSource = sources.find((s) => !s.model);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={
          'harnessToolPill' +
          (open ? ' isOpen' : '') +
          (resolved.kind === 'unset' ? ' isUnset' : '')
        }
        disabled={busy}
        aria-label="选择本机工具与环节 Agent"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setQuery('');
          setOpen((v) => !v);
        }}
      >
        <span className={'modelDot kind-' + (resolved.cliKey || resolved.kind)} aria-hidden="true" />
        <span className="htPillProvider">
          {resolved.kind === 'unset'
            ? '选择工具'
            : resolved.isRoleDefault
              ? resolved.providerLabel
              : `${resolved.providerLabel} · ${resolved.shortLabel}`}
        </span>
        {activeEffort && EFFORT_META[activeEffort] && (
          <span className="htPillTag">{EFFORT_META[activeEffort].label}</span>
        )}
        {totalStageCustom > 0 && (
          <span className="htPillTag isAccent">{totalStageCustom} 环节</span>
        )}
        {quick?.readOnly && (
          <span className="htPillTag">只读</span>
        )}
        <ChevronDown className="modelChevron" />
      </button>

      {open &&
        anchor &&
        createPortal(
          <div
            ref={popRef}
            className="deskPopover harnessPopover"
            role="dialog"
            aria-label="本机工具与各环节 Agent"
            style={{
              left: anchor.left,
              ...(anchor.bottom !== undefined ? { bottom: anchor.bottom } : { top: anchor.top }),
              width: popWidth,
              maxHeight: anchor.maxHeight,
            }}
          >
            <div className="htTabs">
              <button
                type="button"
                className={tab === 'tools' ? 'isActive' : ''}
                onClick={() => setTab('tools')}
              >
                <TerminalSquare />
                本机工具
              </button>
              <button
                type="button"
                className={tab === 'stages' ? 'isActive' : ''}
                onClick={() => setTab('stages')}
              >
                <Users />
                环节 Agent
                {totalStageCustom > 0 && <em>{totalStageCustom}</em>}
              </button>
              {quick && (
                <button
                  type="button"
                  className={tab === 'limits' ? 'isActive' : ''}
                  onClick={() => setTab('limits')}
                >
                  <SlidersHorizontal />
                  权限
                </button>
              )}
              <button
                type="button"
                className="popIconBtn htCloseBtn"
                aria-label="关闭"
                onClick={() => setOpen(false)}
              >
                <X />
              </button>
            </div>

            {tab === 'tools' && (
              <>
                <div className="popSearchRow">
                  <Search className="popSearchIcon" />
                  <input
                    ref={searchRef}
                    type="text"
                    className="popSearchInput"
                    placeholder="搜索本机 CLI 或模型…"
                    aria-label="搜索工具与模型"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <button
                    type="button"
                    className="popIconBtn"
                    title="重新检测本机工具"
                    disabled={refreshing}
                    onClick={() => void handleRefresh()}
                  >
                    <RefreshCw className={refreshing ? 'spin' : ''} />
                  </button>
                </div>

                <div className="popScroll">
                  {roleClis.length > 0 && (
                    <div className="popGroup">
                      <div className="popGroupTitle">
                        <span>本机工具</span>
                        <small>{roleClis.filter((c) => c.configured).length} 可用</small>
                      </div>
                      {roleClis.map((cli) => {
                        const models = cli.models?.length
                          ? cli.models
                          : [
                              {
                                id: cli.defaultModel || cli.model || cli.key + '-default',
                                label: `${cli.name} 默认`,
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
                                teamSelection?.targetId === cli.id &&
                                (teamSelection?.model || cli.defaultModel || cli.model) === m.id;
                              const ctxBadge = m.contextK ? formatWindowK(m.contextK * 1000) : '';
                              return (
                                <button
                                  key={cli.id + '::' + m.id}
                                  type="button"
                                  role="option"
                                  disabled={!cli.configured}
                                  aria-selected={isSelected}
                                  className={'popOption popIndent' + (isSelected ? ' isSelected' : '')}
                                  onClick={() => {
                                    chooseMainTool({ targetId: cli.id, model: m.id });
                                    setOpen(false);
                                  }}
                                >
                                  <span className={'modelDot kind-' + cli.key} aria-hidden="true" />
                                  <span className="popOptMain">
                                    <strong>
                                      {shortModelName(m.label || m.id)}
                                      {m.isUserDefault && <em className="popDefPill">默认</em>}
                                    </strong>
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
                        <span>API 服务</span>
                      </div>
                      {showEnv && catalog && (
                        <button
                          type="button"
                          role="option"
                          aria-selected={!resolved.isRoleDefault && teamSelection?.targetId === 'env'}
                          className={
                            'popOption' +
                            (!resolved.isRoleDefault && teamSelection?.targetId === 'env' ? ' isSelected' : '')
                          }
                          onClick={() => {
                            chooseMainTool({ targetId: 'env' }, 'managed');
                            setOpen(false);
                          }}
                        >
                          <Cpu className="popOptIcon" />
                          <span className="popOptMain">
                            <strong>{catalog.environment.model}</strong>
                            <small>环境变量</small>
                          </span>
                          {catalog.environment.contextWindow && (
                            <span className="popCtxTag">{formatWindowK(catalog.environment.contextWindow)}</span>
                          )}
                          {!resolved.isRoleDefault && teamSelection?.targetId === 'env' && <Check className="popCheck" />}
                        </button>
                      )}
                      {apiProviders.map((prov) => {
                        const isSelected = !resolved.isRoleDefault && teamSelection?.targetId === prov.id;
                        return (
                          <button
                            key={prov.id}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            className={'popOption' + (isSelected ? ' isSelected' : '')}
                            onClick={() => {
                              chooseMainTool({ targetId: prov.id }, 'managed');
                              setOpen(false);
                            }}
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
                    <div className="popEmpty">未检测到可用工具或模型</div>
                  )}
                </div>

                {canSwitchNative && (
                  <div className="popEffortBar">
                    <span>执行方式</span>
                    <div className="popEffortGroup" role="radiogroup" aria-label="执行方式">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={isNative}
                        className={'popEffortPill' + (isNative ? ' isActive' : '')}
                        onClick={() => toggleExecutor('native')}
                      >
                        原生
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={!isNative}
                        className={'popEffortPill' + (!isNative ? ' isActive' : '')}
                        onClick={() => toggleExecutor('managed')}
                      >
                        托管
                      </button>
                    </div>
                  </div>
                )}

                {efforts.length > 0 && (
                  <div className="popEffortBar">
                    <span>推理强度</span>
                    <div className="popEffortGroup" role="radiogroup" aria-label="推理强度">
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
                    <span>API 设置</span>
                  </button>
                  <button
                    type="button"
                    className="popFootBtn"
                    onClick={() => setTab('stages')}
                  >
                    <Users />
                    <span>编辑各环节 Agent</span>
                  </button>
                </div>
              </>
            )}

            {tab === 'stages' && (
              <div className="htStagesPane">
                <div className="htPresetBar">
                  <button type="button" onClick={() => applyPreset('unified')}>
                    <GitFork />
                    统一默认
                  </button>
                  <button type="button" disabled={!nativeSource || !apiSource} onClick={() => applyPreset('hybrid')}>
                    <Layers3 />
                    混合开发
                  </button>
                  <button type="button" disabled={!nativeSource} onClick={() => applyPreset('full-native')}>
                    <Bot />
                    全流程原生
                  </button>
                </div>

                <div className="htScopeBar" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={stageScope === 'team'}
                    className={stageScope === 'team' ? 'isActive' : ''}
                    onClick={() => setStageScope('team')}
                  >
                    对话协作 ({TEAM_ROLES.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={stageScope === 'dev'}
                    className={stageScope === 'dev' ? 'isActive' : ''}
                    onClick={() => setStageScope('dev')}
                  >
                    工程研发 ({DEV_STAGE_IDS.filter((id) => !repository || id !== 'e2e_test').length})
                  </button>
                </div>

                <div className="htStageHead">
                  <span>环节</span>
                  <span>工具 / 执行方</span>
                  <span>模型</span>
                  <span>推理</span>
                </div>

                <div className="popScroll htStageList">
                  {stageScope === 'team'
                    ? TEAM_ROLES.map((r) => {
                        const { overrides, ...defaults } = teamSelection ?? {};
                        const useRoles = !defaults.targetId || defaults.targetId === 'spec';
                        const item = r.id === 'lead' ? (useRoles ? undefined : defaults) : overrides?.[r.id];
                        return renderStageRow(
                          r.id,
                          r.label,
                          item,
                          r.id === 'lead' ? '默认角色' : '跟随主控',
                          (val) => updateTeamStage(r.id, val),
                          teamSources,
                        );
                      })
                    : DEV_STAGE_IDS.filter((id) => !repository || id !== 'e2e_test').map((id) =>
                        renderStageRow(
                          id,
                          id === 'api_test' && repository ? '仓库测试' : stageLabel(id),
                          devSelection?.overrides?.[id],
                          repository && id === 'api_test' ? '仅仓库脚本' : '跟随默认',
                          (val) => updateDevStage(id, val),
                        ),
                      )}
                </div>

                <div className="popFooter">
                  <button
                    type="button"
                    className="popFootBtn"
                    onClick={() => {
                      setOpen(false);
                      onOpenRoles();
                    }}
                  >
                    <SlidersHorizontal />
                    <span>全局角色映射</span>
                  </button>
                  <button type="button" className="popFootBtn isPrimary" onClick={() => setOpen(false)}>
                    <Check />
                    <span>完成</span>
                  </button>
                </div>
              </div>
            )}

            {tab === 'limits' && quick && (
              <div className="htLimitsPane">
                <div className="htLimitSection">
                  <span className="htLimitLabel">单轮调用上限</span>
                  <div className="chatLimits">
                    {limits.map((n) => (
                      <button key={n} type="button" onClick={() => quick.changeLimit(n)} aria-pressed={quick.cap === n}>
                        {n} 次
                      </button>
                    ))}
                  </div>
                </div>

                {!quick.pending && (
                  <div className="chatSwitches">
                    <button type="button" aria-pressed={quick.readOnly} onClick={() => quick.toggleReadOnly(!quick.readOnly)}>
                      <LockKeyhole />
                      只读模式（不写入文件）
                      {quick.readOnly && <Check />}
                    </button>
                    <button type="button" aria-pressed={quick.workers} onClick={() => quick.toggleWorkers(!quick.workers)}>
                      <Users />
                      允许并行子任务协作
                      {quick.workers && <Check />}
                    </button>
                    <button type="button" aria-pressed={quick.execute} onClick={() => quick.toggleExecute(!quick.execute)}>
                      <Terminal />
                      允许沙箱运行程序与测试
                      {quick.execute && <Check />}
                    </button>
                  </div>
                )}

                <div className="htEnvRow">
                  <button type="button" className="minor" disabled={envProbe.busy} onClick={() => void runEnvProbe()}>
                    {envProbe.busy ? '检测中…' : '检测本地运行环境'}
                  </button>
                  {(envProbe.result || envProbe.error) && (
                    <small>
                      {envProbe.error ||
                        envProbe.result?.reason ||
                        [envProbe.result?.node && `Node ${envProbe.result.node}`, envProbe.result?.python && `Python ${envProbe.result.python}`]
                          .filter(Boolean)
                          .join(' · ')}
                    </small>
                  )}
                </div>

                {onCustomGrant && !quick.pending && (
                  <div className="popFooter">
                    <button
                      type="button"
                      className="popFootBtn"
                      disabled={!canReview}
                      onClick={() => {
                        setOpen(false);
                        onCustomGrant();
                      }}
                    >
                      <SlidersHorizontal />
                      <span>自定义验收条件 / MCP 授权</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
