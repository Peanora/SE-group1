import { suggestWorkflow } from '../../lib/agentic/spec/scope-profile.mjs';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CloudUpload, Container, FolderGit2, FolderPlus, Play, X } from 'lucide-react';
import { studioApi } from './api';
import type {
  AppProfile,
  CommandTrustStatus,
  ExecutionMode,
  GitRepoInspection,
  HealthInfo,
  ProjectManifestSummary,
  RuntimeEnvironmentInfo,
  StackCatalogSnapshot,
  WorkflowPreset,
  WorkflowVersionRecord,
} from './types';

const SAMPLE_REQUIREMENT = `# 个人任务管理系统

构建一个简洁现代的看板式任务管理 Web 应用：
1. 支持任务创建、编辑和删除，包含标题、描述、优先级（低/中/高）和截止日期。
2. 三列看板（待完成 / 进行中 / 已完成），支持拖拽或快捷按钮切换任务状态。
3. 支持按关键词搜索、按优先级筛选、按截止日期排序，以及顶部统计（总数、完成率、逾期数）。
4. 支持浅色/深色主题切换，所有任务和主题设置持久化到本地 SQLite，重启后数据不丢失。
5. 桌面端与手机窄屏均自适应布局，空状态与非法输入有清晰提示。`;

export function NewProjectModal({
  open,
  busy,
  onClose,
  onOpenRuntimeEnv,
  onCreate,
}: {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  onOpenRuntimeEnv?: () => void;
  onCreate: (payload: { name?: string; filename: string; content?: string; fileBase64?: string; appProfile?: AppProfile }) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const [filename, setFilename] = useState('requirements.md');
  const [fileBase64, setFileBase64] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<StackCatalogSnapshot | null>(null);
  const [runtimeEnv, setRuntimeEnv] = useState<RuntimeEnvironmentInfo | null>(null);
  const [archetypeId, setArchetypeId] = useState('web-fullstack');
  const [stackId, setStackId] = useState('node-zero-dep-web');
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setError('');
    let cancelled = false;
    void Promise.all([
      studioApi.getStacks().catch(() => null),
      studioApi.getRuntimeEnvironment().then(r => r.environment).catch(() => null),
    ]).then(([stacksData, envData]) => {
      if (cancelled) return;
      if (stacksData) setCatalog(stacksData);
      if (envData) setRuntimeEnv(envData);
    });
    return () => { cancelled = true; };
  }, [open]);

  const activeArchetype = useMemo(
    () => catalog?.archetypes.find(a => a.id === archetypeId) ?? null,
    [catalog, archetypeId],
  );
  const compatibleStacks = useMemo(
    () => (catalog?.stacks ?? []).filter(s => s.archetypes.includes(archetypeId)),
    [catalog, archetypeId],
  );
  const activeStack = useMemo(
    () => compatibleStacks.find(s => s.id === stackId) ?? compatibleStacks[0] ?? null,
    [compatibleStacks, stackId],
  );

  if (!open) return null;

  const handleSelectArchetype = (nextId: string) => {
    setArchetypeId(nextId);
    const nextArch = catalog?.archetypes.find(a => a.id === nextId);
    const nextStacks = (catalog?.stacks ?? []).filter(s => s.archetypes.includes(nextId));
    if (nextArch && nextStacks.some(s => s.id === nextArch.defaultStackId)) {
      setStackId(nextArch.defaultStackId);
    } else if (nextStacks[0]) {
      setStackId(nextStacks[0].id);
    }
  };

  const handleFillSample = () => {
    setFileBase64(null);
    setFilename('requirements.md');
    setContent(activeArchetype?.sampleRequirement || SAMPLE_REQUIREMENT);
    if (!name.trim()) setName(activeArchetype?.sampleName || '个人任务管理系统');
  };

  const handleFile = async (file: File | null) => {
    if (!file) return;
    setError('');
    setFilename(file.name);
    if (!name.trim()) setName(file.name.replace(/\.(md|txt|docx)$/i, ''));
    if (/\.docx$/i.test(file.name)) {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      setFileBase64(btoa(binary));
      setContent('');
    } else {
      const text = await file.text();
      setFileBase64(null);
      setContent(text);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fileBase64 && !content.trim()) {
      setError('请输入需求内容，或上传 .md / .txt / .docx 文档。');
      return;
    }
    const chosenStackId = activeStack?.id || stackId;
    try {
      await onCreate({
        name: name.trim() || undefined,
        filename,
        ...(fileBase64 ? { fileBase64 } : { content }),
        appProfile: {
          archetypeId,
          stackId: chosenStackId,
          runtimeMode: 'auto',
        },
      });
      setName('');
      setContent('');
      setFileBase64(null);
      setFilename('requirements.md');
      setArchetypeId('web-fullstack');
      setStackId('node-zero-dep-web');
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建项目失败');
    }
  };

  const needsDockerWarning = Boolean(activeStack?.requiresDocker && runtimeEnv && !runtimeEnv.dockerMode.daemonRunning);

  return (
    <div className="st-modal-backdrop" role="presentation" onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="st-modal st-modal-lg" role="dialog" aria-modal="true" aria-labelledby="new-project-title">
        <div className="st-modal-head">
          <div className="st-modal-title">
            <FolderPlus size={18} />
            <h2 id="new-project-title">新建项目</h2>
          </div>
          <button type="button" className="st-icon-btn" onClick={onClose} aria-label="关闭" disabled={busy}><X size={16} /></button>
        </div>
        <form id="project-form" onSubmit={handleSubmit}>
          <div className="st-modal-body">
            {catalog && (
              <div className="st-field">
                <div className="st-field-row">
                  <span>应用类型 <small>支持 9 类形态</small></span>
                  {activeArchetype && <small className="st-arch-hint">{activeArchetype.description}</small>}
                </div>
                <div className="st-archetype-grid" role="radiogroup" aria-label="应用类型">
                  {catalog.archetypes.map(item => (
                    <button
                      key={item.id}
                      type="button"
                      data-archetype-id={item.id}
                      className={`st-archetype-pill${archetypeId === item.id ? ' is-selected' : ''}`}
                      onClick={() => handleSelectArchetype(item.id)}
                    >
                      {item.shortLabel}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {compatibleStacks.length > 0 && (
              <div className="st-field">
                <div className="st-field-row">
                  <span>技术栈与运行模式</span>
                  {onOpenRuntimeEnv && (
                    <button type="button" className="st-link-btn" onClick={onOpenRuntimeEnv}>
                      <Container size={12} /> 检测双模式环境
                    </button>
                  )}
                </div>
                <div className="st-stack-list" role="radiogroup" aria-label="技术栈">
                  {compatibleStacks.map(item => {
                    const selected = (activeStack?.id || stackId) === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-stack-id={item.id}
                        className={`st-stack-option${selected ? ' is-selected' : ''}`}
                        onClick={() => setStackId(item.id)}
                      >
                        <div className="st-stack-option-head">
                          <strong>{item.name}</strong>
                          <span className={`st-mode-badge ${item.supportsNative ? 'is-native' : 'is-docker'}`}>
                            {item.supportsNative ? '免 Docker' : 'Docker 沙盒'}
                          </span>
                        </div>
                        <small>{item.summary}</small>
                      </button>
                    );
                  })}
                </div>
                {needsDockerWarning && (
                  <div className="st-docker-hint">
                    <span>
                      当前本机 Docker {runtimeEnv?.dockerMode.installed ? '未启动' : '未安装'}；仍可先创建项目，运行前在「运行环境」一键配置 Docker 即可。
                    </span>
                    {onOpenRuntimeEnv && (
                      <button type="button" className="st-link-btn" onClick={onOpenRuntimeEnv}>去配置</button>
                    )}
                  </div>
                )}
              </div>
            )}

            <label className="st-field">
              <span>项目名称 <small>选填</small></span>
              <input
                id="project-name-input"
                type="text"
                maxLength={100}
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder={activeArchetype ? `例如：${activeArchetype.sampleName}` : '例如：实验室设备预约系统'}
              />
            </label>
            <div className="st-field">
              <div className="st-field-row">
                <span>需求描述</span>
                <div className="st-field-actions">
                  <button type="button" className="st-link-btn" onClick={handleFillSample}>
                    填入示例
                  </button>
                  <button type="button" className="st-link-btn" onClick={() => fileInputRef.current?.click()}>
                    <CloudUpload size={13} /> 导入文档
                  </button>
                  <input
                    ref={fileInputRef}
                    id="file-input"
                    type="file"
                    accept=".md,.txt,.docx"
                    hidden
                    onChange={e => void handleFile(e.target.files?.[0] ?? null)}
                  />
                </div>
              </div>
              {fileBase64 ? (
                <div className="st-file-chip">
                  <span>已选择 Word 文档：<strong>{filename}</strong></span>
                  <button type="button" className="st-link-btn" onClick={() => { setFileBase64(null); setFilename('requirements.md'); }}>移除</button>
                </div>
              ) : (
                <textarea
                  id="source-input"
                  rows={6}
                  value={content}
                  onChange={e => setContent(e.target.value)}
                  placeholder="直接粘贴你的业务需求、核心功能、数据与验收要求…"
                />
              )}
            </div>
            {error && <p className="st-inline-error" role="alert">{error}</p>}
          </div>
          <div className="st-modal-foot">
            <button type="button" className="st-btn st-btn-ghost" onClick={onClose} disabled={busy}>取消</button>
            <button type="submit" id="create-project-button" className="st-btn st-btn-primary" disabled={busy}>
              {busy ? '正在创建…' : '创建项目'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

import { StageEditor, stageWarning, supportsStages, defaultPolicy } from './stages/StageEditor';
import type { StagePolicy } from './contracts';

export function StartDeliveryModal({
  appProfile,
  previous,
  requirements,
  open,
  busy,
  health,
  projectId,
  launchVersion,
  onClose,
  onStart,
}: {
  open: boolean;
  busy: boolean;
  health: HealthInfo | null;
  projectId?: string;
  requirements: string;
  launchVersion?: WorkflowVersionRecord | null;
  appProfile?: import('./types').AppProfile;
  previous?: import('./types').RunRecord | null;
  onClose: () => void;
  onStart: (opts: {
    stagePolicy?: StagePolicy;
    engine: 'agentic' | 'legacy';
    workflowTemplate: 'standard' | 'fast';
    preparationMode?: 'efficient' | 'deliberate' | 'legacy';
    workflowPreset?: WorkflowPreset;
    enableE2e?: boolean;
    enableReview?: boolean;
    enableAutoRework?: boolean;
    requirePrdApproval: boolean;
    workflowVersionId?: string;
    executionMode?: ExecutionMode;
    targetRepoPath?: string;
    sourceCommit?: string | null;
  }) => Promise<void>;
}) {
  const agenticReady = health?.agenticDelivery?.ready === true;
  const agenticDefault = health?.agenticDelivery?.default !== false;
  const legacyReady = health?.automaticDelivery?.ready === true && health?.automaticDelivery?.available === true;
  const defaultUseAgentic = agenticReady && (agenticDefault || !legacyReady);
  const [useAgenticOverride, setUseAgenticOverride] = useState<boolean | null>(null);
  const useAgentic = useAgenticOverride ?? defaultUseAgentic;
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('greenfield');
  const [targetRepoPath, setTargetRepoPath] = useState('');
  const [repoInfo, setRepoInfo] = useState<GitRepoInspection | null>(null);
  const [repoManifest, setRepoManifest] = useState<ProjectManifestSummary | null>(null);
  const [commandTrust, setCommandTrust] = useState<CommandTrustStatus | null>(null);
  const [approvingCommands, setApprovingCommands] = useState(false);
  const [repoError, setRepoError] = useState('');
  const [template, setTemplate] = useState<'standard' | 'fast'>('standard');
  const [workflowPreset, setWorkflowPreset] = useState<WorkflowPreset>('standard');
  const [enableRepoE2e, setEnableRepoE2e] = useState(true);
  const [requirePrdApproval, setRequirePrdApproval] = useState(true);
  const [efficientPrep, setEfficientPrep] = useState(false);
  const [stagePolicy, setStagePolicy] = useState<StagePolicy | undefined>(defaultPolicy);
  const [lockedVersions, setLockedVersions] = useState<WorkflowVersionRecord[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState('');
  const [consented, setConsented] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const inspection = useRef(0);
  const [versionError, setVersionError] = useState('');
  const resetRepo = (path = '') => {
    inspection.current++;
    setInspecting(false);
    setTargetRepoPath(path);
    setRepoInfo(null);
    setRepoManifest(null);
    setCommandTrust(null);
    setRepoError('');
  };
  const selectVersion = (v?: WorkflowVersionRecord | null) => {
    setSelectedVersionId(v?.id ?? '');
    setExecutionMode(v?.graph.executionMode ?? 'greenfield');
    resetRepo(v?.graph.targetRepoPath ?? '');
    setTemplate('standard');
    setWorkflowPreset('standard');
    setRequirePrdApproval(true);
    setConsented(false);
  };

  useEffect(() => {
    if (!open) return;
    let active = true;
    setUseAgenticOverride(launchVersion ? true : null);
    setStagePolicy(defaultPolicy);
    selectVersion(launchVersion);
    setLockedVersions(launchVersion ? [launchVersion] : []);
    setVersionError('');
    if (projectId) {
      studioApi.getWorkflowDraft(projectId).then(res => {
        if (!active) return;
        const versions = res.versions || [];
        setLockedVersions(launchVersion && !versions.some(v => v.id === launchVersion.id)
          ? [launchVersion, ...versions] : versions);
      }).catch(() => { if (active) setVersionError('未能加载版本列表，请关闭后重试。'); });
    }
    return () => { active = false; inspection.current++; };
  }, [open, projectId, launchVersion]);

  if (!open) return null;

  const budget = health?.agenticDelivery?.budget;
  const suggestion = open && requirements ? suggestWorkflow(requirements) : null;
  const locked = lockedVersions.find(v => v.id === selectedVersionId);
  const meeting = locked?.graph.nodes.find(n => n.id === 'meeting' && n.enabled !== false);
  const isSingleDevMvp = !locked && workflowPreset === 'single_dev_mvp';
  const standard = template === 'standard' && !isSingleDevMvp;
  const canUseStages = useAgentic && standard && !selectedVersionId && executionMode === 'greenfield' && supportsStages(appProfile);
  const requireRevisionReview = canUseStages && !!stagePolicy?.origin;
  const humanMeeting = locked ? !!meeting?.requireHumanApproval : (!isSingleDevMvp && (requirePrdApproval || requireRevisionReview));
  const canStart = consented && !busy && !inspecting && (useAgentic ? agenticReady : legacyReady)
    && (!selectedVersionId || Boolean(locked)) && (!canUseStages || !stageWarning(stagePolicy));

  const handleInspect = async () => {
    if (!targetRepoPath.trim()) {
      setRepoError('请先填写本地 Git 仓库路径');
      return;
    }
    const token = ++inspection.current;
    setInspecting(true);
    setRepoError('');
    try {
      const { repo, onboarding, commandTrust: trust } = await studioApi.inspectGitRepo(targetRepoPath.trim());
      if (token !== inspection.current) return;
      setRepoInfo(repo);
      setRepoManifest(onboarding?.manifest ?? null);
      setCommandTrust(trust ?? null);
      setTargetRepoPath(repo.repoPath);
    } catch (err) {
      if (token !== inspection.current) return;
      setRepoInfo(null);
      setRepoManifest(null);
      setCommandTrust(null);
      setRepoError(err instanceof Error ? err.message : 'Git 仓库检测失败');
    } finally {
      if (token === inspection.current) setInspecting(false);
    }
  };

  const handleApproveCommands = async () => {
    if (!repoInfo?.repoPath || !commandTrust?.currentFingerprint) return;
    setApprovingCommands(true);
    setRepoError('');
    try {
      const res = await studioApi.approveRepoCommands(repoInfo.repoPath, commandTrust.currentFingerprint);
      setCommandTrust({
        approved: res.approved,
        reason: 'matched',
        currentFingerprint: commandTrust.currentFingerprint,
        approval: res.approval,
      });
    } catch (err) {
      setRepoError(err instanceof Error ? err.message : '命令指纹授权失败');
    } finally {
      setApprovingCommands(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canStart) return;
    if (useAgentic && executionMode === 'brownfield' && !selectedVersionId && !targetRepoPath.trim()) {
      setRepoError('已有仓库增量改造模式必须填写本地 Git 仓库路径');
      return;
    }
    await onStart({
      engine: useAgentic ? 'agentic' : 'legacy',
      workflowTemplate: isSingleDevMvp ? 'fast' : template,
      ...(useAgentic && standard && !selectedVersionId && executionMode === 'greenfield' && efficientPrep
        ? { preparationMode: 'efficient' }
        : {}),
      ...(isSingleDevMvp ? { workflowPreset: 'single_dev_mvp', enableAutoRework: true } : {}),
      ...(isSingleDevMvp && executionMode === 'brownfield' ? { enableE2e: enableRepoE2e, enableReview: true } : {}),
      requirePrdApproval: useAgentic && humanMeeting,
      ...(canUseStages && stagePolicy ? { stagePolicy } : {}),
      ...(useAgentic && selectedVersionId ? { workflowVersionId: selectedVersionId } : {}),
      executionMode: useAgentic ? executionMode : 'greenfield',
      ...(useAgentic && executionMode === 'brownfield' && !selectedVersionId
        ? { targetRepoPath: targetRepoPath.trim(), sourceCommit: repoInfo?.sourceCommit ?? null }
        : {}),
    });
  };

  return (
    <div className="st-modal-backdrop" role="presentation" onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div id="automatic-delivery-dialog" className="st-modal" role="dialog" aria-modal="true" aria-labelledby="automatic-delivery-title">
        <div className="st-modal-head">
          <div className="st-modal-title">
            <Play size={17} />
            <h2 id="automatic-delivery-title">启动工作流</h2>
          </div>
          <button type="button" className="st-icon-btn" onClick={onClose} aria-label="关闭" disabled={busy}><X size={16} /></button>
        </div>
        <form id="automatic-delivery-form" onChange={e => {
          if (e.target.id !== 'automatic-consent') setConsented(false);
        }} onSubmit={handleSubmit}>
          <div className="st-modal-body">
            {useAgentic && (
              <>
                {versionError && <div role="alert" className="st-callout">{versionError}</div>}
                {lockedVersions.length > 0 && (
                  <div className="st-field">
                    <label htmlFor="automatic-workflow-version">工作流版本</label>
                    <select
                      id="automatic-workflow-version"
                      data-testid="start-modal-workflow-version"
                      value={selectedVersionId}
                      onChange={e => selectVersion(lockedVersions.find(v => v.id === e.target.value))}
                    >
                      <option value="">自定义本次运行</option>
                      {lockedVersions.map(v => (
                        <option key={v.id} value={v.id}>
                          {v.versionTag} · {v.label} · {v.graph.nodes.filter(n => n.enabled !== false).length} 个节点
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="st-field">
                  <label htmlFor="automatic-execution-mode">开发方式</label>
                  <select
                    id="automatic-execution-mode"
                    value={executionMode}
                    disabled={!!locked}
                    onChange={e => {
                      const next = e.target.value === 'brownfield' ? 'brownfield' : 'greenfield';
                      resetRepo();
                      setExecutionMode(next);
                      setTemplate('standard');
                      setRequirePrdApproval(next !== 'brownfield');
                    }}
                  >
                    <option value="greenfield">新建 Web 应用</option>
                    <option value="brownfield">本地文件夹或 Git 仓库</option>
                  </select>
                </div>

                {executionMode === 'brownfield' && (
                  <div className="st-field">
                    <label htmlFor="automatic-target-repo-path">本地工程路径</label>
                    {!locked && <small>可填写空文件夹，直接点“确认并启动”。Unity 工程首次导入可能需要几分钟。“检测仓库”只用于已有仓库。</small>}
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        id="automatic-target-repo-path"
                        type="text"
                        placeholder="例如：E:\workspace\my-node-app"
                        value={targetRepoPath}
                        disabled={!!locked}
                        title={targetRepoPath}
                        onChange={e => resetRepo(e.target.value)}
                      />
                      {!locked && <button type="button" className="st-btn st-btn-ghost st-btn-sm" onClick={() => void handleInspect()} disabled={busy || inspecting}>
                        <FolderGit2 size={13} /> {inspecting ? '检测中' : '检测仓库'}
                      </button>}
                    </div>
                    {repoError && <span style={{ color: '#dc2626', fontSize: 12 }}>{repoError}</span>}
                    {repoInfo && (
                      <div className="st-callout" style={{ marginTop: 6 }}>
                        <div>
                          分支 <code>{repoInfo.defaultBranch}</code> · 提交 <code>{repoInfo.sourceCommit.slice(0, 10)}</code> · {repoInfo.existingPaths.length} 个文件 · 测试命令 <code>{repoManifest?.commands?.test || repoInfo.testCommands[0]?.command || 'npm test'}</code>
                        </div>
                        {repoManifest && (
                          <div style={{ marginTop: 4, fontSize: 12 }}>
                            清单形态：<code>{repoManifest.archetype || 'generic-repo'}</code>
                            {repoManifest.languages?.length ? <> · 语言 <code>{repoManifest.languages.join(', ')}</code></> : null}
                            {repoManifest.mcpVerifiers?.length ? <> · MCP 验收器 <code>{repoManifest.mcpVerifiers.length}</code> 项</> : null}
                            {(repoManifest.archetype === 'game-engine' || repoManifest.frameworks?.includes('Unity')) && (
                              <> · <a href="/factory.html?view=mcp" target="_blank" rel="noopener noreferrer">一句话接入 Unity MCP</a></>
                            )}
                          </div>
                        )}
                        {commandTrust && (
                          <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                            <span>
                              清单命令指纹 <code>{commandTrust.currentFingerprint.slice(0, 12)}</code>：
                              <strong>{commandTrust.approved ? '已授权' : '未授权自定义命令'}</strong>
                            </span>
                            {!commandTrust.approved && (
                              <button
                                type="button"
                                className="st-btn st-btn-ghost st-btn-sm"
                                disabled={approvingCommands || busy}
                                onClick={() => void handleApproveCommands()}
                              >
                                {approvingCommands ? '授权中…' : '批准清单命令指纹'}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div id="automatic-workflow-template-field" className="st-field">
                  <label htmlFor="automatic-workflow-template">工作流</label>
                  <select
                    id="automatic-workflow-template"
                    value={isSingleDevMvp ? 'single_dev_mvp' : template}
                    disabled={!!locked}
                    onChange={e => {
                      const val = e.target.value;
                      if (val === 'single_dev_mvp') {
                        setWorkflowPreset('single_dev_mvp');
                        setTemplate('fast');
                        setRequirePrdApproval(false);
                        return;
                      }
                      setWorkflowPreset('standard');
                      const next = val === 'fast' ? 'fast' : 'standard';
                      setTemplate(next);
                      setRequirePrdApproval(next === 'standard' && executionMode !== 'brownfield');
                    }}
                  >
                    <option value="standard">{locked ? '按锁定版本执行' : executionMode === 'brownfield' ? '使用流程设计器中的草稿' : '标准流程 · 先讨论需求，再分步开发'}</option>
                    {executionMode === 'greenfield' && <option value="fast">快速流程 · 直接设计与开发</option>}
                    {!locked && <option value="single_dev_mvp">单 Dev MVP 极简模式 · 跳过会议/设计评审，带自动返工与持久记忆</option>}
                  </select>
                  {isSingleDevMvp && executionMode === 'brownfield' && (
                    <label className="st-check" style={{ marginTop: 6 }}>
                      <input
                        type="checkbox"
                        checked={enableRepoE2e}
                        onChange={e => setEnableRepoE2e(e.target.checked)}
                      />
                      <span>启用端到端验收（优先跑清单 <code>commands.e2e</code>，否则运行通用 Edge 探针）</span>
                    </label>
                  )}
                  {suggestion && !selectedVersionId && executionMode === 'greenfield' && (
                    <div className="st-callout" data-testid="workflow-suggestion">
                      <strong>建议使用{suggestion.template === 'fast' ? '快速' : '标准'}流程。</strong>
                      {suggestion.reason} 实际按上方选择执行。
                    </div>
                  )}
                </div>

                <label id="automatic-prd-gate-option" className="st-check">
                  <input
                    id="automatic-require-prd-approval"
                    type="checkbox"
                    checked={humanMeeting}
                    disabled={!!locked || !standard || requireRevisionReview}
                    onChange={e => setRequirePrdApproval(e.target.checked)}
                  />
                  <span>
                    {locked && !meeting ? '此版本未启用需求会议' : standard ? (efficientPrep ? '需求基线生成后，等我确认需求文档（PRD）' : '会议结束后，等我确认需求文档（PRD）') : '快速流程跳过需求会议'}
                  </span>
                </label>

                {standard && !locked && executionMode === 'greenfield' && (
                  <label className="st-check">
                    <input
                      id="automatic-efficient-prep"
                      type="checkbox"
                      checked={efficientPrep}
                      onChange={e => setEfficientPrep(e.target.checked)}
                    />
                    <span>精简前置需求分析（跳过三席辩论，省 60%+ Token；保留规格、规划、验收与审查）</span>
                  </label>
                )}

                {standard && (!locked || meeting) && !humanMeeting && (
                  <div
                    id="automatic-prd-gate-warning"
                    data-testid="prd-gate-disabled-warning"
                    className="st-callout"
                    role="alert"
                    style={{ borderColor: '#f59e0b', background: 'rgba(245, 158, 11, 0.12)', color: '#b45309' }}
                  >
                    {executionMode === 'brownfield'
                      ? '会议后自动继续。存在争议时保留会议意见，按项目原始需求进入设计。'
                      : '警告　会议无阻塞时自动进入设计，有反对票或需求缺失时仍会暂停。'}
                  </div>
                )}
              </>
            )}

            <div id="automatic-budget" className="st-callout st-run-summary">
              {useAgentic ? <>
                <label id="automatic-agentic-option" className="st-run-engine">
                  <input
                    id="automatic-agentic-engine"
                    type="checkbox"
                    checked={useAgentic}
                    disabled={!legacyReady || !!locked}
                    onChange={e => setUseAgenticOverride(e.target.checked)}
                  />
                  <strong>Agentic 引擎</strong>
                  {legacyReady && !locked && <small>取消勾选可使用旧版流程</small>}
                </label>
                <p>{executionMode === 'brownfield' ? '在独立工作副本中开发，验收后由你决定是否合并。' : locked
                  ? '使用已锁定的节点顺序和人工确认设置。'
                  : standard
                  ? '按任务计划提交。接口与浏览器分开测试，独立审查后再解包复验。'
                  : '保留开发自测、独立接口测试、浏览器验收、代码审查和解包复验。'}</p>
                <small>{standard && executionMode !== 'brownfield'
                  ? '按每个开发任务 ' + (budget?.maxCoderTurnsPerTask ?? 48) + ' 步分配，联调可用前面剩余的步数。验收与返工另计。'
                  : '用量随实际调用和返工次数变化。'}用量按模型服务回执统计。</small>
              </> : '旧版流程按已配置的模型服务和预算执行。'}
            </div>

            {canUseStages && <StageEditor previous={previous} value={stagePolicy} change={next => { setConsented(false); setStagePolicy(next); }}/>}
            {!useAgentic && agenticReady && (
              <label id="automatic-agentic-option" className="st-check">
                <input id="automatic-agentic-engine" type="checkbox" checked={false} onChange={() => setUseAgenticOverride(true)} />
                <span>切换至 Agentic 引擎</span>
              </label>
            )}

            <label className="st-check">
              <input
                id="automatic-consent"
                type="checkbox"
                checked={consented}
                onChange={e => setConsented(e.target.checked)}
                required
              />
              <span>同意将需求和相关项目内容发送给已配置的模型服务，并授权本次运行用量。</span>
            </label>
          </div>
          <div className="st-modal-foot">
            <button type="button" className="st-btn st-btn-ghost" onClick={onClose} disabled={busy}>取消</button>
            <button type="submit" id="confirm-automatic" className="st-btn st-btn-primary" disabled={!canStart}>
              {busy ? '正在启动…' : '确认并启动'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
