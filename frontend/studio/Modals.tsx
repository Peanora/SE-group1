import { useEffect, useRef, useState } from 'react';
import { CloudUpload, FolderPlus, Play, X } from 'lucide-react';
import type { HealthInfo } from './types';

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
  onClose,
  onStart,
}: {
  open: boolean;
  busy: boolean;
  health: HealthInfo | null;
  onClose: () => void;
  onStart: (opts: { engine: 'agentic' | 'legacy'; workflowTemplate: 'standard' | 'fast' }) => Promise<void>;
}) {
  const agenticReady = health?.agenticDelivery?.ready === true;
  const agenticDefault = health?.agenticDelivery?.default !== false;
  const legacyReady = health?.automaticDelivery?.ready === true && health?.automaticDelivery?.available === true;
  const [useAgentic, setUseAgentic] = useState(agenticReady && (agenticDefault || !legacyReady));
  const [template, setTemplate] = useState<'standard' | 'fast'>('standard');
  const [consented, setConsented] = useState(false);

  useEffect(() => {
    if (open) {
      setUseAgentic(agenticReady && (agenticDefault || !legacyReady));
      setTemplate('standard');
      setConsented(false);
    }
  }, [open, agenticReady, agenticDefault, legacyReady]);

  if (!open) return null;

  const budget = health?.agenticDelivery?.budget;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!consented) return;
    await onStart({
      engine: useAgentic ? 'agentic' : 'legacy',
      workflowTemplate: template,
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
              <div id="automatic-workflow-template-field" className="st-field">
                <span>选择工作流模板</span>
                <select
                  id="automatic-workflow-template"
                  value={template}
                  onChange={e => setTemplate(e.target.value === 'fast' ? 'fast' : 'standard')}
                >
                  <option value="standard">完整 SE 工作流（设计规格 → PM 任务编排图 → 编码验收与复盘）</option>
                  <option value="fast">轻量快速工作流（精简规格 → 编码与独立验收）</option>
                </select>
              </div>
            )}

            <div id="automatic-budget" className="st-callout">
              {useAgentic
                ? `Agentic 引擎最多 ${budget?.maxTotalCalls ?? 45} 次模型调用（每轮编码最多 ${budget?.maxCoderTurnsPerAttempt ?? 18} 步，最多 ${budget?.maxCodeAttempts ?? 3} 轮），按真实回执计费，未知用量不补零。`
                : '旧版多阶段自动交付流程（规格评审 → 工程规划 → 验收清单 → 分任务开发）。'}
            </div>

            {agenticReady && (
              <label id="automatic-agentic-option" className="st-check">
                <input
                  id="automatic-agentic-engine"
                  type="checkbox"
                  checked={useAgentic}
                  onChange={e => setUseAgentic(e.target.checked)}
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
