import { useEffect, useRef, useState } from 'react';
import { CloudUpload, FolderGit2, FolderPlus, Play, X } from 'lucide-react';
import { studioApi } from './api';
import type {
  ComplexityAssessment,
  ComplexityTrackOption,
  ExecutionMode,
  GitRepoInspection,
  HealthInfo,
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
  onCreate,
}: {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  onCreate: (payload: { name?: string; filename: string; content?: string; fileBase64?: string }) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const [filename, setFilename] = useState('requirements.md');
  const [fileBase64, setFileBase64] = useState<string | null>(null);
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) setError('');
  }, [open]);

  if (!open) return null;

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
    try {
      await onCreate({
        name: name.trim() || undefined,
        filename,
        ...(fileBase64 ? { fileBase64 } : { content }),
      });
      setName('');
      setContent('');
      setFileBase64(null);
      setFilename('requirements.md');
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建项目失败');
    }
  };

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
            <label className="st-field">
              <span>项目名称 <small>选填</small></span>
              <input
                id="project-name-input"
                type="text"
                maxLength={100}
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="例如：实验室设备预约系统"
              />
            </label>
            <div className="st-field">
              <div className="st-field-row">
                <span>需求描述</span>
                <div className="st-field-actions">
                  <button type="button" className="st-link-btn" onClick={() => { setFileBase64(null); setFilename('requirements.md'); setContent(SAMPLE_REQUIREMENT); if (!name.trim()) setName('个人任务管理系统'); }}>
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
                  rows={8}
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

export function StartDeliveryModal({
  open,
  busy,
  health,
  projectId,
  onClose,
  onStart,
}: {
  open: boolean;
  busy: boolean;
  health: HealthInfo | null;
  projectId?: string;
  onClose: () => void;
  onStart: (opts: {
    engine: 'agentic' | 'legacy';
    workflowTemplate: 'standard' | 'fast';
    complexityTrack?: ComplexityTrackOption;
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
  const [repoError, setRepoError] = useState('');
  const [template, setTemplate] = useState<'standard' | 'fast'>('standard');
  const incremental = executionMode === 'greenfield' && template === 'standard';
  const complexStrategy = incremental ? '单 Dev 增量开发' : '按项目计划编排';
  const [complexityTrack, setComplexityTrack] = useState<ComplexityTrackOption>('auto');
  const [assessment, setAssessment] = useState<ComplexityAssessment | null>(null);
  const [assessmentLoading, setAssessmentLoading] = useState(false);
  const [requirePrdApproval, setRequirePrdApproval] = useState(true);
  const sourceBaseline = incremental && assessment?.selectedTier === 'complex' && !requirePrdApproval;
  const [lockedVersions, setLockedVersions] = useState<WorkflowVersionRecord[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState('');
  const [consented, setConsented] = useState(false);

  useEffect(() => {
    if (open) {
      setUseAgenticOverride(null);
      setExecutionMode('greenfield');
      setTargetRepoPath('');
      setRepoInfo(null);
      setRepoError('');
      setTemplate('standard');
      setComplexityTrack('auto');
      setAssessment(null);
      setRequirePrdApproval(true);
      setSelectedVersionId('');
      setConsented(false);
      if (projectId) {
        studioApi
          .getWorkflowDraft(projectId)
          .then(res => setLockedVersions(res.versions || []))
          .catch(() => setLockedVersions([]));
      } else {
        setLockedVersions([]);
      }
    }
  }, [open, projectId, agenticReady, agenticDefault, legacyReady]);

  useEffect(() => {
    if (!open || !projectId || !useAgentic) return;
    let cancelled = false;
    setAssessmentLoading(true);
    studioApi
      .assessComplexity(projectId, {
        executionMode,
        workflowTemplate: template,
        complexityTrack,
      })
      .then(res => {
        if (!cancelled) setAssessment(res.assessment);
      })
      .catch(() => {
        if (!cancelled) setAssessment(null);
      })
      .finally(() => {
        if (!cancelled) setAssessmentLoading(false);
      });
    return () => { cancelled = true; };
  }, [open, projectId, useAgentic, executionMode, template, complexityTrack]);

  if (!open) return null;

  const budget = assessment?.budget ?? health?.agenticDelivery?.budget;

  const handleInspect = async () => {
    if (!targetRepoPath.trim()) {
      setRepoError('请先填写本地 Git 仓库路径');
      return;
    }
    setRepoError('');
    try {
      const { repo } = await studioApi.inspectGitRepo(targetRepoPath.trim());
      setRepoInfo(repo);
      setTargetRepoPath(repo.repoPath);
    } catch (err) {
      setRepoInfo(null);
      setRepoError(err instanceof Error ? err.message : 'Git 仓库检测失败');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!consented) return;
    if (useAgentic && executionMode === 'brownfield' && !selectedVersionId && !targetRepoPath.trim()) {
      setRepoError('已有仓库增量改造模式必须填写本地 Git 仓库路径');
      return;
    }
    await onStart({
      engine: useAgentic ? 'agentic' : 'legacy',
      workflowTemplate: template,
      ...(useAgentic ? { complexityTrack } : {}),
      requirePrdApproval: useAgentic ? requirePrdApproval : false,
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
            <h2 id="automatic-delivery-title">启动自动交付</h2>
          </div>
          <button type="button" className="st-icon-btn" onClick={onClose} aria-label="关闭" disabled={busy}><X size={16} /></button>
        </div>
        <form id="automatic-delivery-form" onSubmit={handleSubmit}>
          <div className="st-modal-body">
            {useAgentic && (
              <>
                {lockedVersions.length > 0 && (
                  <div className="st-field">
                    <span>使用已锁定工作流版本（可选）</span>
                    <select
                      id="automatic-workflow-version"
                      data-testid="start-modal-workflow-version"
                      value={selectedVersionId}
                      onChange={e => {
                        const vid = e.target.value;
                        setSelectedVersionId(vid);
                        const found = lockedVersions.find(v => v.id === vid);
                        if (found) {
                          setExecutionMode(found.graph.executionMode);
                          if (found.graph.targetRepoPath) setTargetRepoPath(found.graph.targetRepoPath);
                        }
                      }}
                    >
                      <option value="">不绑定锁版（使用下方默认配置启动）</option>
                      {lockedVersions.map(v => (
                        <option key={v.id} value={v.id}>
                          {v.versionTag} · {v.label}（{v.graph.executionMode} · {v.graph.nodes.filter(n => n.enabled).length}/{v.graph.nodes.length} 节点）
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="st-field">
                  <span>选择研发执行模式</span>
                  <select
                    id="automatic-execution-mode"
                    value={executionMode}
                    onChange={e => setExecutionMode(e.target.value === 'brownfield' ? 'brownfield' : 'greenfield')}
                  >
                    <option value="greenfield">0→1 全栈 Web 新建（绿地模式 · 独立 API + 真 Edge E2E + ZIP 冷启复验）</option>
                    <option value="brownfield">1→N 已有本地 Git 仓库增量改造（Git Worktree 隔离 · 零污染宿主主分支）</option>
                  </select>
                </div>

                {executionMode === 'brownfield' && (
                  <div className="st-field">
                    <span>本地 Git 仓库路径</span>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        id="automatic-target-repo-path"
                        type="text"
                        placeholder="例如：E:\workspace\my-node-app"
                        value={targetRepoPath}
                        onChange={e => setTargetRepoPath(e.target.value)}
                      />
                      <button type="button" className="st-btn st-btn-ghost st-btn-sm" onClick={() => void handleInspect()} disabled={busy}>
                        <FolderGit2 size={13} /> 检测仓库
                      </button>
                    </div>
                    {repoError && <span style={{ color: '#dc2626', fontSize: 12 }}>{repoError}</span>}
                    {repoInfo && (
                      <div className="st-callout" style={{ marginTop: 6 }}>
                        分支 <code>{repoInfo.defaultBranch}</code> · 提交 <code>{repoInfo.sourceCommit.slice(0, 10)}</code> · {repoInfo.existingPaths.length} 个文件 · 测试命令 <code>{repoInfo.testCommands[0]?.command || 'npm test'}</code>
                      </div>
                    )}
                  </div>
                )}

                <div id="automatic-workflow-template-field" className="st-field">
                  <span>选择工作流模板</span>
                  <select
                    id="automatic-workflow-template"
                    value={template}
                    onChange={e => {
                      const next = e.target.value === 'fast' ? 'fast' : 'standard';
                      setTemplate(next);
                      setRequirePrdApproval(next === 'standard');
                    }}
                  >
                    <option value="standard">标准 SE 工作流（需求基线 → 规格和任务 → 设计评审 → 开发与测试 → 独立评审 → ZIP 复验）</option>
                    <option value="fast">轻量快速工作流（跳过需求会议与 PM 模型调用，保留独立测试、四席审查与白盒追踪）</option>
                  </select>
                </div>

                <div className="st-field">
                  <span>复杂度评估与执行轨道</span>
                  <select
                    id="automatic-complexity-track"
                    data-testid="start-modal-complexity-track"
                    value={complexityTrack}
                    onChange={e => {
                      const next = e.target.value;
                      setComplexityTrack(next === 'simple' || next === 'complex' ? next : 'auto');
                    }}
                  >
                    <option value="auto">
                      {assessment
                        ? `自动判别（当前推荐：${assessment.assessedTier === 'complex' ? '复杂任务 · ' + complexStrategy : '简单任务 · 单 Dev 精简流'} · ${assessment.score}/100）`
                        : `自动判别（启动前评估，简单任务直连，复杂任务${complexStrategy}）`}
                    </option>
                    <option value="simple">手动指定：简单轨道（三席会议 + 单 Dev 直连编码 · 80 调用预算）</option>
                    <option value="complex">手动指定：复杂轨道（{complexStrategy} · 260–600 调用预算）</option>
                  </select>
                </div>

                <div
                  className={`st-complexity-card ${assessment?.selectedTier === 'complex' ? 'is-complex' : 'is-simple'}`}
                  data-testid="complexity-assessment-panel"
                >
                  <div className="st-complexity-head">
                    <div className="st-complexity-badges">
                      <span
                        className={`st-track-badge ${assessment?.selectedTier === 'complex' ? 'is-complex' : 'is-simple'}`}
                        data-testid="complexity-selected-tier"
                      >
                        {assessmentLoading && !assessment
                          ? '正在评估复杂度…'
                          : (assessment?.selectedTier === 'complex' ? '复杂任务 · ' + complexStrategy : assessment?.label || '等待复杂度评估')}
                      </span>
                      {assessment && (
                        <span className="st-complexity-score" data-testid="complexity-score-pill">
                          复杂度 {assessment.score} / 100（阈值 {assessment.threshold}）
                        </span>
                      )}
                      {assessment?.mode === 'manual_override' && (
                        <span className="st-track-override" data-testid="complexity-override-badge">
                          人工覆盖（评估为{assessment.assessedTier === 'complex' ? '复杂' : '简单'}）
                        </span>
                      )}
                    </div>
                  </div>

                  {assessment && (
                    <>
                      <div className="st-complexity-contract">
                        <div>
                          <span>编码策略</span>
                          <strong>
                            {assessment.selectedTier === 'complex'
                              ? complexStrategy
                              : '单 Dev 直连编码'}
                          </strong>
                        </div>
                        <div>
                          <span>总调用上限</span>
                          <strong>
                            {assessment.selectedTier === 'complex'
                              ? `${assessment.budget.maxTotalCalls} 起（扩容至 600）`
                              : `${assessment.budget.maxTotalCalls} 次`}
                          </strong>
                        </div>
                        <div>
                          <span>单轮步数 / 返工</span>
                          <strong>
                            {assessment.budget.maxCoderTurnsPerAttempt} Turn · 最多 {assessment.budget.maxCodeAttempts} 轮
                          </strong>
                        </div>
                        <div>
                          <span>需求基线</span>
                          <strong>{sourceBaseline ? '直接登记原文' : template === 'fast' && !requirePrdApproval ? '直接进入规格' : '三席需求会议'}</strong>
                        </div>
                      </div>

                      <div className="st-signal-grid">
                        {assessment.signals.map(sig => (
                          <div key={sig.key} className={`st-signal-item${sig.matched ? ' is-hit' : ''}`}>
                            <span>{sig.label}</span>
                            <strong>{sig.score}/{sig.maxScore}</strong>
                          </div>
                        ))}
                      </div>

                      {assessment.forceComplexReasons.length > 0 && (
                        <div className="st-complexity-note">
                          强制复杂触发：{assessment.forceComplexReasons.join(' ')}
                        </div>
                      )}

                      {assessment.downgradedWarning && (
                        <div
                          className="st-callout"
                          role="alert"
                          data-testid="complexity-downgrade-warning"
                          style={{ marginTop: 8, borderColor: '#f59e0b', background: 'rgba(245, 158, 11, 0.12)', color: '#b45309' }}
                        >
                          ⚠ 当前需求评估为复杂任务（{assessment.score}/100），但已手动降级为简单轨道（单 Dev · 80 调用上限），存在预算不足或未并发拆分的风险，运行记录将如实标记为 manual_override。
                        </div>
                      )}
                    </>
                  )}
                </div>

                <label id="automatic-prd-gate-option" className="st-check">
                  <input
                    id="automatic-require-prd-approval"
                    type="checkbox"
                    checked={requirePrdApproval}
                    onChange={e => setRequirePrdApproval(e.target.checked)}
                  />
                  <span>
                    需求讨论会后暂停，等待人工确认 PRD（标准模板默认开启；可批准进入规格或提出修订意见重开讨论会）
                  </span>
                </label>

                {template === 'standard' && !requirePrdApproval && (
                  <div
                    id="automatic-prd-gate-warning"
                    data-testid="prd-gate-disabled-warning"
                    className="st-callout"
                    role="alert"
                    style={{ borderColor: '#f59e0b', background: 'rgba(245, 158, 11, 0.12)', color: '#b45309' }}
                  >
                    <strong>⚠ 警告</strong> {sourceBaseline
                      ? '已关闭 PRD 人工确认。增量流程将登记原文并直接生成共享概要，保留设计评审和逐片验证。'
                      : '已关闭 PRD 人工确认。会议收敛后将直接进入设计与编码，请留意需求遗漏和理解偏差。'}
                  </div>
                )}
              </>
            )}

            <div id="automatic-budget" className="st-callout">
              {assessment?.selectedTier === 'complex'
                ? `Agentic 白盒 SE 引擎 · 复杂轨道（${assessment.profileId}）：基础上限 ${budget?.maxTotalCalls ?? 260} 次模型调用（按任务数动态扩容最高 600 次，单轮编码 ${budget?.maxCoderTurnsPerAttempt ?? 56}–120 步，最多 ${budget?.maxCodeAttempts ?? 5}–8 轮），${incremental ? '按业务逐片设计、验证和评审，' : ''}按真实回执计费，未知用量不补零。`
                : `Agentic 白盒 SE 引擎 · 简单轨道（${assessment?.profileId ?? 'small-zero-dep'}）：单 Dev 直连编码，最多 ${budget?.maxTotalCalls ?? 80} 次模型调用（每轮编码最多 ${budget?.maxCoderTurnsPerAttempt ?? 26} 步，最多 ${budget?.maxCodeAttempts ?? 3} 轮，保留三席会议与四席并行审查），按真实回执计费，未知用量不补零。`}
            </div>

            {agenticReady && (
              <label id="automatic-agentic-option" className="st-check">
                <input
                  id="automatic-agentic-engine"
                  type="checkbox"
                  checked={useAgentic}
                  onChange={e => setUseAgenticOverride(e.target.checked)}
                />
                <span>使用 Agentic 工具循环执行引擎（默认推荐，取消可切回旧流程）</span>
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
              <span>我确认将当前需求发送至已配置的模型服务并按所示上限产生用量。</span>
            </label>
          </div>
          <div className="st-modal-foot">
            <button type="button" className="st-btn st-btn-ghost" onClick={onClose} disabled={busy}>取消</button>
            <button type="submit" id="confirm-automatic" className="st-btn st-btn-primary" disabled={!consented || busy}>
              {busy ? '正在启动…' : '确认并启动'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
