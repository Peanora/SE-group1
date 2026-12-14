import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Container, Copy, Cpu, Download, RefreshCw, Terminal, X } from 'lucide-react';
import { studioApi } from './api';
import type { RuntimeEnvironmentInfo } from './types';

export function RuntimeEnvModal({
  open,
  onClose,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  onToast?: (msg: string) => void;
}) {
  const [env, setEnv] = useState<RuntimeEnvironmentInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { environment } = await studioApi.getRuntimeEnvironment();
      setEnv(environment);
    } catch (err) {
      setError(err instanceof Error ? err.message : '检测运行环境失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      setStatusMsg('');
      void refresh();
    }
  }, [open, refresh]);

  if (!open) return null;

  const docker = env?.dockerMode;

  const handleCopyCommand = async () => {
    if (!docker?.installPlan.command) return;
    try {
      await navigator.clipboard.writeText(docker.installPlan.command);
      onToast?.('已复制 Docker 安装命令');
    } catch {
      setStatusMsg(`请手动复制：${docker.installPlan.command}`);
    }
  };

  const handleInstallDocker = async () => {
    setWorking(true);
    setError('');
    setStatusMsg('正在触发系统包管理器安装 Docker Desktop（请留意管理员授权弹窗）…');
    try {
      const res = await studioApi.setupRuntime({ action: 'install-docker', dryRun: false });
      setStatusMsg(res.message || (res.ok ? '安装命令已完成。' : '安装未完成，请按提示手动执行。'));
      if (!res.ok) setError(res.error || res.message || '安装未成功');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '触发安装失败');
    } finally {
      setWorking(false);
    }
  };

  const handleBuildImages = async (baseIds?: string[]) => {
    setWorking(true);
    setError('');
    setStatusMsg(baseIds?.length ? `正在构建基础镜像（${baseIds.join(', ')}）…` : '正在一键拉齐全部多语言基础镜像（Node / Python / Go / Java）…');
    try {
      const res = await studioApi.setupRuntime({ action: 'build-images', baseIds });
      if (res.environment) setEnv(res.environment);
      if (res.ok) {
        setStatusMsg('所选多语言基础镜像已全部就绪。');
        onToast?.('Docker 基础镜像已就绪');
      } else {
        setError(res.error || '部分镜像构建失败，请检查网络或 Docker 状态。');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '构建基础镜像失败');
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="st-modal-backdrop" role="presentation" onClick={e => { if (e.target === e.currentTarget && !working) onClose(); }}>
      <div className="st-modal st-modal-lg" role="dialog" aria-modal="true" aria-labelledby="runtime-env-title">
        <div className="st-modal-head">
          <div className="st-modal-title">
            <Container size={18} />
            <h2 id="runtime-env-title">双模式运行环境</h2>
          </div>
          <div className="st-field-actions">
            <button type="button" className="st-icon-btn" onClick={() => void refresh()} disabled={loading || working} aria-label="重新检测">
              <RefreshCw size={15} />
            </button>
            <button type="button" className="st-icon-btn" onClick={onClose} disabled={working} aria-label="关闭">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="st-modal-body st-env-body">
          <div className="st-env-card">
            <div className="st-env-card-head">
              <div className="st-env-title"><Cpu size={15} /> <strong>模式一：本机轻量模式（免 Docker）</strong></div>
              <span className="st-mode-badge is-native"><CheckCircle2 size={12} /> 已就绪</span>
            </div>
            <p className="st-env-desc">
              {env?.nativeMode.description || '零 Docker 开箱即用，支持零依赖 Node Web、Node CLI、npm SDK、Edge 插件与 Canvas 小游戏。'}
            </p>
            {env && (
              <div className="st-env-meta">
                <span>Node {env.nodeVersion}</span>
                <span>系统 {env.platform}</span>
                <span>本机沙盒：{env.nativeMode.sandboxConfigured ? '已配置' : '未配置'}</span>
              </div>
            )}
          </div>

          <div className="st-env-card">
            <div className="st-env-card-head">
              <div className="st-env-title"><Container size={15} /> <strong>模式二：Docker 容器沙盒（多语言全开放）</strong></div>
              {docker?.daemonRunning ? (
                <span className="st-mode-badge is-docker-ready">已就绪 · {docker.readyImageCount}/{docker.totalImageCount} 镜像</span>
              ) : docker?.installed ? (
                <span className="st-mode-badge is-warn">已安装 · 服务未启动</span>
              ) : (
                <span className="st-mode-badge is-warn">未安装 Docker</span>
              )}
            </div>
            <p className="st-env-desc">
              解锁 React/Vue + Express、Python FastAPI / CLI / 包、Go API / CLI、Java Spring Boot 等全部多技术栈与隔离构建能力。
            </p>

            {docker && !docker.installed && (
              <div className="st-env-install-box">
                <div className="st-env-cmd-row">
                  <code><Terminal size={12} /> {docker.installPlan.command}</code>
                  <button type="button" className="st-btn st-btn-ghost st-btn-sm" onClick={() => void handleCopyCommand()}>
                    <Copy size={12} /> 复制
                  </button>
                </div>
                <ul className="st-env-notes">
                  {docker.installPlan.notes.map(note => <li key={note}>{note}</li>)}
                </ul>
                {docker.wingetAvailable && (
                  <button type="button" className="st-btn st-btn-primary st-btn-sm" disabled={working} onClick={() => void handleInstallDocker()}>
                    <Download size={13} /> 触发 winget 一键安装 Docker Desktop
                  </button>
                )}
              </div>
            )}

            {docker && docker.installed && !docker.daemonRunning && (
              <p className="st-env-warn-note">
                检测到 {docker.version}，但 Docker 引擎未运行。请先打开 Docker Desktop 等待就绪，再点击右上角刷新。
              </p>
            )}

            {docker && docker.baseImages.length > 0 && (
              <div className="st-env-img-list">
                {docker.baseImages.map(img => (
                  <div key={img.id} className="st-env-img-row">
                    <div>
                      <strong>{img.label}</strong>
                      <small>{img.tag}</small>
                    </div>
                    <div className="st-env-img-actions">
                      <span className={`st-mode-badge ${img.ready ? 'is-native' : 'is-muted'}`}>
                        {img.ready ? '已就绪' : '未拉取'}
                      </span>
                      {docker.daemonRunning && !img.ready && (
                        <button type="button" className="st-link-btn" disabled={working} onClick={() => void handleBuildImages([img.id])}>
                          单独构建
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {docker?.daemonRunning && (
              <div className="st-env-actions-row">
                <button type="button" className="st-btn st-btn-primary st-btn-sm" disabled={working} onClick={() => void handleBuildImages()}>
                  <Download size={13} /> {working ? '正在准备镜像…' : '一键拉齐全部基础镜像'}
                </button>
                <span className="st-env-cli-hint">或终端执行：<code>npm run runtime:setup -- --build-images</code></span>
              </div>
            )}
          </div>

          {statusMsg && <p className="st-env-status">{statusMsg}</p>}
          {error && <p className="st-inline-error" role="alert">{error}</p>}
        </div>

        <div className="st-modal-foot">
          <button type="button" className="st-btn st-btn-ghost" onClick={onClose} disabled={working}>关闭</button>
        </div>
      </div>
    </div>
  );
}
