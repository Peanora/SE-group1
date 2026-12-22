import { useMemo } from 'react';
import { AlertTriangle, CheckCircle2, FileCode2, GitBranch, Radar, TestTube2 } from 'lucide-react';
import type { RunRecord } from './types';
import './styles/collab-panels.css';

function extractTokens(text: string): string[] {
  const raw = String(text || '').toLowerCase();
  const chinese = raw.match(/[\u4e00-\u9fa5]{2,8}/g) || [];
  const latin = raw.match(/[a-z0-9_-]{3,24}/g) || [];
  return [...new Set([...chinese, ...latin])].filter(t => t.length >= 2);
}

export function RequirementImpactRadar({
  beforeText,
  afterText,
  run,
}: {
  beforeText: string;
  afterText: string;
  run: RunRecord | null;
}) {
  const analysis = useMemo(() => {
    const oldLines = beforeText.replace(/\r\n/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
    const newLines = afterText.replace(/\r\n/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
    const oldSet = new Set(oldLines);
    const newSet = new Set(newLines);
    const changedLines = [
      ...newLines.filter(l => !oldSet.has(l)),
      ...oldLines.filter(l => !newSet.has(l)),
    ];
    if (!changedLines.length) return null;

    const changedTokens = new Set(changedLines.flatMap(extractTokens));
    const scoreText = (text: string) => {
      const tokens = extractTokens(text);
      let hits = 0;
      for (const tok of tokens) {
        if (changedTokens.has(tok)) hits += 1;
      }
      return hits;
    };

    const reqs = run?.spec?.requirements ?? [];
    const affectedReqs = reqs.filter(r => scoreText(`${r.id} ${r.title} ${r.description}`) >= 1);
    const affectedReqIds = new Set(affectedReqs.map(r => r.id));

    const tasks = run?.tasks ?? [];
    const affectedTasks = tasks.filter(t => (
      (t.requirementIds || []).some(id => affectedReqIds.has(id))
      || scoreText(`${t.title} ${t.description || ''}`) >= 1
    ));
    const affectedTaskIds = new Set(affectedTasks.map(t => t.id));
    const preservedTasks = tasks.filter(t => !affectedTaskIds.has(t.id));

    const rtmRows = run?.rtm?.rows ?? [];
    const affectedRtm = rtmRows.filter(row => (
      affectedReqIds.has(row.reqId)
      || (row.taskIds || []).some(id => affectedTaskIds.has(id))
      || scoreText(row.reqTitle) >= 1
    ));
    const preservedFiles = [...new Set(preservedTasks.flatMap(t => t.writePaths || []))];

    return {
      changedLineCount: changedLines.length,
      affectedReqs,
      affectedTasks,
      affectedRtm,
      preservedTasks,
      preservedFiles,
    };
  }, [beforeText, afterText, run]);

  if (!analysis || !run) return null;

  return (
    <section className="cb-impact-radar" data-testid="requirement-impact-radar" style={{ padding: '10px 14px', borderTop: '1px solid var(--tf-border)' }}>
      <div className="cb-section-head">
        <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <Radar size={14} /> 需求变更影响面预判（命中 {analysis.changedLineCount} 处文本变动）
        </strong>
        <span className="cb-mono">
          影响 {analysis.affectedReqs.length} 条需求 · {analysis.affectedTasks.length} 项任务 · 可保留 {analysis.preservedTasks.length} 项任务
        </span>
      </div>
      <div className="cb-impact-grid">
        <div className="cb-impact-col">
          <strong><AlertTriangle size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} />需更新规格与设计（{analysis.affectedReqs.length}）</strong>
          {analysis.affectedReqs.length === 0 ? (
            <small className="cb-mono">新增条款或未匹配到旧规格编号，建议重新运行需求会议。</small>
          ) : (
            <ul>
              {analysis.affectedReqs.slice(0, 6).map(r => (
                <li key={r.id}><code>{r.id}</code> {r.title}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="cb-impact-col">
          <strong><GitBranch size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} />需重排或返工任务（{analysis.affectedTasks.length}）</strong>
          {analysis.affectedTasks.length === 0 ? (
            <small className="cb-mono">暂无直接命中的历史任务卡。</small>
          ) : (
            <ul>
              {analysis.affectedTasks.slice(0, 6).map(t => (
                <li key={t.id}><code>{t.id}</code> {t.title}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="cb-impact-col">
          <strong><TestTube2 size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} />需撤销并重跑验证（{analysis.affectedRtm.length}）</strong>
          {analysis.affectedRtm.length === 0 ? (
            <small className="cb-mono">将在新一轮测试中补齐对应断言。</small>
          ) : (
            <ul>
              {analysis.affectedRtm.slice(0, 6).map(r => (
                <li key={r.reqId}><code>{r.reqId}</code> {r.reqTitle}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="cb-impact-col">
          <strong><CheckCircle2 size={12} style={{ verticalAlign: '-1px', marginRight: 4, color: '#059669' }} />可保留基线代码（{analysis.preservedFiles.length} 文件）</strong>
          {analysis.preservedFiles.length === 0 ? (
            <small className="cb-mono">待首次开发完成后自动标记可复用模块。</small>
          ) : (
            <ul>
              {analysis.preservedFiles.slice(0, 6).map(f => (
                <li key={f}><FileCode2 size={11} style={{ verticalAlign: '-1px', marginRight: 3 }} /><code>{f}</code></li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
