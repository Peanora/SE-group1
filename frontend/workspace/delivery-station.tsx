import { useEffect, useState } from 'react';
import {
  ArrowRight, Check, CheckCircle2, ClipboardCheck, Clock, Code2, Copy, Download,
  FileArchive, FileText, FlaskConical, GitCommitHorizontal, GitFork, Layers3,
  ListChecks, Lock, PackageCheck, ShieldCheck, XCircle,
} from 'lucide-react';
import { Button } from '../components/button';
import {
  deliveryColdStartCommand,
  GATE_LABELS,
  renderDeliveryReportHtml,
  renderDeliveryReportMarkdown,
} from '../../lib/delivery-gates.mjs';

export const deliverySurfaces = [
  { id: 'overview', label: '交付总览', icon: Layers3 },
  { id: 'checklist', label: '验收清单', icon: ClipboardCheck },
  { id: 'candidates', label: '候选与证据', icon: Code2 },
  { id: 'releases', label: '本机版本', icon: GitFork },
  { id: 'reference', label: '参考实验', icon: FlaskConical },
] as const;

export function DeliveryStationTabs() {
  return (
    <nav id="delivery-station-tabs" className="delivery-station-tabs" role="tablist" aria-label="交付工作面">
      {deliverySurfaces.map(({ id, label, icon: Icon }, index) => (
        <button key={id} type="button" role="tab" id={'delivery-tab-' + id}
          data-delivery-surface={id} aria-controls={'delivery-pane-' + id} aria-selected={index === 0}
          tabIndex={index === 0 ? 0 : -1}>
          <Icon aria-hidden="true" />{label}
        </button>
      ))}
    </nav>
  );
}

interface Version {
  kind: string;
  reference: string;
  status: string;
}
interface Detail {
  label: string;
  value: string;
}
export interface DeliveryGateItem {
  id: string;
  label: string;
  status: 'passed' | 'failed' | 'waiting' | 'blocked';
  detail: string;
  targetStage: string;
}
export interface DeliveryGateEvaluation {
  readyForDelivery: boolean;
  allChecksPassed: boolean;
  passedCount: number;
  totalCount: number;
  gates: DeliveryGateItem[];
}
interface ArchiveManifestFile {
  path: string;
  bytes: number;
  sha256: string;
  category: 'source' | 'runtime' | 'delivery';
}
interface ArchiveManifest {
  archiveHash: string;
  sourceHash: string;
  totalFiles: number;
  totalBytes: number;
  counts: { source: number; runtime: number; delivery: number };
  files: ArchiveManifestFile[];
  verifyCommand: string;
}

export interface DeliveryOverviewProps {
  projectName?: string;
  runId?: string;
  state: string;
  status: string;
  title: string;
  note: string;
  action: { label: string; stage: string } | null;
  versions: Version[];
  evidence: Detail[];
  evaluation?: DeliveryGateEvaluation;
  manifestUrl?: string | null;
  candidate?: boolean;
  downloadUrl?: string | null;
  busy: boolean;
}

const CATEGORY_LABELS: Record<ArchiveManifestFile['category'], string> = {
  source: '业务源码',
  runtime: '可信运行时',
  delivery: '交付元数据',
};

function GateStatusIcon({ status }: { status: DeliveryGateItem['status'] }) {
  if (status === 'passed') return <CheckCircle2 size={16} aria-hidden="true" />;
  if (status === 'failed') return <XCircle size={16} aria-hidden="true" />;
  if (status === 'waiting') return <Clock size={16} aria-hidden="true" />;
  return <Lock size={15} aria-hidden="true" />;
}

function downloadTextFile(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function DeliveryOverview({
  projectName = '当前项目',
  runId = '',
  state,
  status,
  title,
  note,
  action,
  versions,
  evidence,
  evaluation,
  manifestUrl = null,
  candidate = false,
  downloadUrl = null,
  busy,
}: DeliveryOverviewProps) {
  const [copiedKey, setCopiedKey] = useState<string>('');
  const [manifestState, setManifestState] = useState<{
    url: string;
    loading: boolean;
    error: string;
    manifest: ArchiveManifest | null;
  }>({ url: '', loading: false, error: '', manifest: null });
  const [categoryFilter, setCategoryFilter] = useState<'all' | 'source' | 'runtime' | 'delivery'>('all');

  useEffect(() => {
    if (manifestState.url && manifestState.url !== (manifestUrl || '')) {
      setManifestState({ url: '', loading: false, error: '', manifest: null });
    }
  }, [manifestUrl, manifestState.url]);

  async function copyText(key: string, value: string) {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(prev => (prev === key ? '' : prev)), 1800);
    } catch {
      /* Clipboard unavailable in restricted context. */
    }
  }

  async function loadManifest() {
    if (!manifestUrl || manifestState.loading) return;
    setManifestState({ url: manifestUrl, loading: true, error: '', manifest: null });
    try {
      const response = await fetch(manifestUrl, { headers: { Accept: 'application/json' } });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.error || '读取交付包清单失败。');
      setManifestState({
        url: manifestUrl,
        loading: false,
        error: '',
        manifest: payload.manifest ?? null,
      });
    } catch (error) {
      setManifestState({
        url: manifestUrl,
        loading: false,
        error: error instanceof Error ? error.message : '读取交付包清单失败。',
        manifest: null,
      });
    }
  }

  const activeManifest = manifestState.url === (manifestUrl || '') ? manifestState.manifest : null;

  function exportReport(format: 'md' | 'html') {
    const safeName = (projectName || 'taskflow').replace(/[^\w\u4e00-\u9fa5-]+/gu, '-').slice(0, 40) || 'taskflow';
    const snapshot = {
      projectName,
      runId: runId || '—',
      generatedAt: new Date().toISOString(),
      evaluation,
      versions,
      evidence,
      manifest: activeManifest,
    };
    if (format === 'md') {
      downloadTextFile(`${safeName}-delivery-report.md`, renderDeliveryReportMarkdown(snapshot), 'text/markdown;charset=utf-8');
    } else {
      downloadTextFile(`${safeName}-delivery-report.html`, renderDeliveryReportHtml(snapshot), 'text/html;charset=utf-8');
    }
  }

  const visibleFiles = activeManifest
    ? activeManifest.files.filter(file => categoryFilter === 'all' || file.category === categoryFilter)
    : [];
  const verifyCmd = activeManifest?.verifyCommand ?? deliveryColdStartCommand();

  return (
    <div className="studio-delivery-overview">
      <section className="studio-delivery-decision" aria-labelledby="delivery-now-title">
        <PackageCheck aria-hidden="true" />
        <div>
          <div className="delivery-decision-badges">
            <span className="studio-decision-status" data-state={state} role="status">{status}</span>
            {evaluation && (
              <span className="delivery-gate-score" data-ready={evaluation.readyForDelivery}>
                <ShieldCheck size={13} aria-hidden="true" />
                交付门禁 {evaluation.passedCount} / {evaluation.totalCount}
              </span>
            )}
          </div>
          <h3 id="delivery-now-title">{title}</h3>
          <p>{note}</p>
        </div>
        <div className="delivery-decision-actions">
          {action && (
            <Button type="button" data-delivery-jump={action.stage} disabled={busy}>
              {action.label}<ArrowRight aria-hidden="true" />
            </Button>
          )}
          {downloadUrl && <Button asChild><a href={downloadUrl}><Download aria-hidden="true" />下载已验收源码</a></Button>}
          {!candidate && <div className="delivery-export-group">
            <button type="button" className="delivery-export-btn" onClick={() => exportReport('md')} disabled={busy}
              title="导出 Markdown 格式软件交付验收报告">
              <FileText size={14} aria-hidden="true" />导出报告 (.md)
            </button>
            <button type="button" className="delivery-export-btn" onClick={() => exportReport('html')} disabled={busy}
              title="导出可离线双击查看的 HTML 验收报告">
              <Download size={14} aria-hidden="true" />离线报告 (.html)
            </button>
          </div>}
        </div>
      </section>

      {evaluation && (
        <section className="delivery-gates-section" aria-label="交付质量门禁清单">
          <div className="delivery-section-bar">
            <h4><ShieldCheck size={16} aria-hidden="true" />发布质量门禁（6 项硬条件）</h4>
            <span className="delivery-section-hint">全部 6 项均由真实后端证据驱动，未满足时自动阻止预览与源码交付</span>
          </div>
          <div className="delivery-gates-grid">
            {evaluation.gates.map(gate => (
              <button
                key={gate.id}
                type="button"
                className="delivery-gate-card"
                data-gate-status={gate.status}
                data-delivery-jump={gate.targetStage}
                disabled={busy}
              >
                <div className="delivery-gate-top">
                  <span className="delivery-gate-icon"><GateStatusIcon status={gate.status} /></span>
                  <strong>{gate.label}</strong>
                  <span className="delivery-gate-pill">{GATE_LABELS[gate.status] || gate.status}</span>
                </div>
                <p className="delivery-gate-detail">{gate.detail}</p>
              </button>
            ))}
          </div>
        </section>
      )}

      {(evidence.length > 0 || versions.length > 0) && <div className="studio-delivery-evidence">
        {evidence.length > 0 && <section aria-label="检查概览">
          <h4><ListChecks aria-hidden="true" />候选验收证据</h4>
          <dl className="studio-checks-list">
            {evidence.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}
          </dl>
        </section>}
        {versions.length > 0 && <aside aria-label="运行版本链">
          <h4><GitCommitHorizontal aria-hidden="true" />本次运行的版本</h4>
          <table className="studio-version-table">
            <thead><tr><th scope="col">产物</th><th scope="col">状态</th><th scope="col">版本</th></tr></thead>
            <tbody>{versions.map(version => (
              <tr key={version.kind}>
                <th scope="row">{version.kind}</th>
                <td>{version.status}</td>
                <td>
                  {version.reference ? (
                    <span className="delivery-hash-cell">
                      <code title={version.reference}>{version.reference.slice(0, 12)}</code>
                      <button
                        type="button"
                        className="delivery-copy-btn"
                        aria-label={`复制${version.kind}完整哈希`}
                        onClick={() => void copyText(version.kind, version.reference)}
                      >
                        {copiedKey === version.kind ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                      </button>
                    </span>
                  ) : '—'}
                </td>
              </tr>
            ))}</tbody>
          </table>
        </aside>}
      </div>}

      {!candidate && <section className="delivery-manifest-card" aria-label="源码交付包验签清单">
        <div className="delivery-section-bar">
          <h4><FileArchive size={16} aria-hidden="true" />交付包清单与 SHA-256 验签</h4>
          {manifestUrl ? (
            <button type="button" className="delivery-export-btn" onClick={() => void loadManifest()} disabled={manifestState.loading || busy}>
              {manifestState.loading ? '正在核验 ZIP 清单…' : activeManifest ? '重新读取 ZIP 清单' : '读取交付包清单与 SHA-256'}
            </button>
          ) : (
            <span className="delivery-section-hint">通过全部门禁并验收交付后解锁在线验签</span>
          )}
        </div>

        {manifestState.error && <p className="delivery-manifest-error" role="alert">{manifestState.error}</p>}

        {activeManifest ? (
          <div className="delivery-manifest-body">
            <div className="delivery-manifest-meta">
              <div><span>Archive SHA-256</span><code title={activeManifest.archiveHash}>{activeManifest.archiveHash.slice(0, 20)}…</code></div>
              <div><span>文件总数</span><strong>{activeManifest.totalFiles} 个（{formatBytes(activeManifest.totalBytes)}）</strong></div>
              <div><span>组成</span><strong>源码 {activeManifest.counts.source} · 运行时 {activeManifest.counts.runtime} · 元数据 {activeManifest.counts.delivery}</strong></div>
            </div>
            <div className="delivery-manifest-filters" role="group" aria-label="按文件类别筛选">
              {(['all', 'source', 'runtime', 'delivery'] as const).map(cat => (
                <button
                  key={cat}
                  type="button"
                  className="delivery-filter-pill"
                  aria-pressed={categoryFilter === cat}
                  onClick={() => setCategoryFilter(cat)}
                >
                  {cat === 'all' ? `全部 (${activeManifest.totalFiles})` : `${CATEGORY_LABELS[cat]} (${activeManifest.counts[cat]})`}
                </button>
              ))}
            </div>
            <div className="delivery-manifest-table-wrap">
              <table className="delivery-manifest-table">
                <thead><tr><th>文件路径</th><th>分类</th><th>大小</th><th>SHA-256</th></tr></thead>
                <tbody>
                  {visibleFiles.map(file => (
                    <tr key={file.path}>
                      <td><code>{file.path}</code></td>
                      <td>{CATEGORY_LABELS[file.category]}</td>
                      <td>{formatBytes(file.bytes)}</td>
                      <td><code title={file.sha256}>{file.sha256.slice(0, 16)}…</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <p className="delivery-manifest-placeholder">
            下载 ZIP 后，在 Taskflow 仓库根目录运行下方命令，将双引号内的文件名替换为 ZIP 的本地路径。
          </p>
        )}

        <div className="delivery-coldstart-bar">
          <span>冷启动独立复验命令：</span>
          <code>{verifyCmd}</code>
          <button
            type="button"
            className="delivery-copy-btn"
            aria-label="复制冷启动复验命令"
            onClick={() => void copyText('verify-cmd', verifyCmd)}
          >
            {copiedKey === 'verify-cmd' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          </button>
        </div>
      </section>}
    </div>
  );
}
