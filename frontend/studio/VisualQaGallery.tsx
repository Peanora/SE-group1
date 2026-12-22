import { useEffect, useState } from 'react';
import { AlertTriangle, Camera, CheckCircle2, RefreshCw, X } from 'lucide-react';
import { studioApi } from './api';
import type { VisualQaResponse, VisualQaScreenshot } from './types';
import './styles/collab-panels.css';

export function VisualQaGallery({ projectId, runId }: { projectId: string; runId: string }) {
  const [data, setData] = useState<VisualQaResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [zoomed, setZoomed] = useState<VisualQaScreenshot | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      setData(await studioApi.getVisualQa(projectId, runId));
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [projectId, runId]);

  if (loading || !data || !data.available) return null;

  return (
    <section className="st-card cb-visual-qa" data-testid="visual-qa-gallery">
      <header className="st-card-head">
        <h3>
          <Camera size={15} style={{ verticalAlign: '-2px', marginRight: 6 }} />
          实机渲染截图视觉验收（Visual QA · {data.screenshots.length} 张）
        </h3>
        <div className="st-btn-row">
          <span className={`cb-state-pill ${data.ok ? 'is-passed' : 'is-failed'}`}>
            {data.ok ? <CheckCircle2 size={11} /> : <AlertTriangle size={11} />}
            {data.ok ? '图像预检通过' : `发现 ${data.blockingIssues.length} 项阻断`}
          </span>
          <button type="button" className="cb-icon-btn" title="刷新截图" onClick={() => void load()}>
            <RefreshCw size={12} />
          </button>
        </div>
      </header>

      {data.blockingIssues.length > 0 && (
        <div className="cb-alert is-fail">
          <AlertTriangle size={13} />
          <span>{data.blockingIssues.join('；')}</span>
        </div>
      )}

      <div className="cb-visual-grid">
        {data.screenshots.map(shot => (
          <div key={shot.path} className={`cb-shot-card${shot.isBlankOrUniform || !shot.valid ? ' is-blank' : ''}`}>
            {shot.dataUrl ? (
              <img
                src={shot.dataUrl}
                alt={shot.path}
                style={{ cursor: 'zoom-in' }}
                onClick={() => setZoomed(shot)}
              />
            ) : (
              <div style={{ height: 120, display: 'grid', placeItems: 'center', fontSize: 12 }}>无图像预览</div>
            )}
            <div className="cb-shot-meta">
              <strong className="mono" title={shot.path}>{shot.path}</strong>
              <span className="cb-mono">
                {shot.width}×{shot.height} · 亮度 {shot.meanLuma} · 标准差 {shot.lumaStdDev}
              </span>
              {shot.isBlankOrUniform && <span className="cb-state-pill is-failed">检测到黑屏 / 纯色帧</span>}
            </div>
          </div>
        ))}
      </div>

      {zoomed?.dataUrl && (
        <div className="st-modal-backdrop" role="presentation" onClick={() => setZoomed(null)}>
          <div className="st-modal st-modal-xl" role="dialog" aria-modal="true" onClick={e => e.stopPropagation()}>
            <div className="st-modal-head">
              <strong className="mono">{zoomed.path} ({zoomed.width}×{zoomed.height})</strong>
              <button type="button" className="st-icon-btn" onClick={() => setZoomed(null)} aria-label="关闭大图">
                <X size={16} />
              </button>
            </div>
            <div style={{ padding: 12, textAlign: 'center', maxHeight: '76vh', overflow: 'auto' }}>
              <img src={zoomed.dataUrl} alt={zoomed.path} style={{ maxWidth: '100%', borderRadius: 10 }} />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
