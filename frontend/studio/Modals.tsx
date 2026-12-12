import { useEffect, useRef, useState } from 'react';
import { CloudUpload, FolderGit2, FolderPlus, Play, X } from 'lucide-react';
import { studioApi } from './api';
import type { ExecutionMode, GitRepoInspection, HealthInfo, WorkflowVersionRecord } from './types';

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
  const [requirePrdApproval, setRequirePrdApproval] = useState(true);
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

  if (!open) return null;

  const budget = health?.agenticDelivery?.budget;
  const standard = template === 'standard';
  const locked = lockedVersions.find(v => v.id === selectedVersionId);
  const humanMeeting = locked ? locked.graph.nodes.some(n => n.id === 'meeting' && n.enabled !== false && n.requireHumanApproval) : requirePrdApproval;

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
      requirePrdApproval: useAgentic && humanMeeting,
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
                    <option value="standard">标准流程　先讨论需求，再分步开发</option>
                    <option value="fast">快速流程　直接设计与开发</option>
                  </select>
                </div>

                <label id="automatic-prd-gate-option" className="st-check">
                  <input
                    id="automatic-require-prd-approval"
                    type="checkbox"
                    checked={humanMeeting}
                    disabled={!!locked || !standard}
                    onChange={e => setRequirePrdApproval(e.target.checked)}
                  />
                  <span>
                    {locked ? '按已锁定的会议设置执行' : standard ? '会议结束后暂停，等我确认需求文档（PRD）' : '快速流程跳过需求会议。如需讨论，请选择标准流程。'}
                  </span>
                </label>

                {standard && !humanMeeting && (
                  <div
                    id="automatic-prd-gate-warning"
                    data-testid="prd-gate-disabled-warning"
                    className="st-callout"
                    role="alert"
                    style={{ borderColor: '#f59e0b', background: 'rgba(245, 158, 11, 0.12)', color: '#b45309' }}
                  >
                    警告　未开启人工确认。会议无阻塞时会自动进入设计，有反对票或缺少需求条款时仍会暂停。
                  </div>
                )}
              </>
            )}

            <div id="automatic-budget" className="st-callout">
              {useAgentic ? <>
                <strong>Agentic 引擎</strong>
                <p>{executionMode === 'brownfield' ? '将在独立工作副本中修改已有仓库。' : standard
                  ? '一个开发 Agent 按任务逐项提交。接口与浏览器分开测试，独立审查后再解包复验。'
                  : '保留开发自测、独立接口测试、浏览器验收、代码审查和解包复验。'}</p>
                <small>{standard && executionMode !== 'brownfield'
                  ? '用量随任务数量变化。多任务开发每项最多 ' + (budget?.maxCoderTurnsPerTask ?? 48) + ' 步，验收与返工另计。'
                  : '用量随实际调用和返工次数变化。'}按模型服务的实际回执统计。</small>
              </> : '旧版流程按已配置的模型服务和预算执行。'}
            </div>

            {agenticReady && (
              <label id="automatic-agentic-option" className="st-check">
                <input
                  id="automatic-agentic-engine"
                  type="checkbox"
                  checked={useAgentic}
                  disabled={!legacyReady}
                  onChange={e => setUseAgenticOverride(e.target.checked)}
                />
                <span>使用 Agentic 引擎{legacyReady ? '（取消后使用旧版流程）' : ''}</span>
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
              <span>我同意将本次需求及相关项目内容发送给已配置的模型服务，并授权本次运行产生的用量。</span>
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
