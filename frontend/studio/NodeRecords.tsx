import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import { useEffect, useState } from 'react';
import { ArrowRight, Download, History } from 'lucide-react';
import { studioApi, formatDuration, formatTime, renderMarkdownHtml } from './api';
import { useArtifactContent } from './useArtifactContent';
import type { NodePromptEntry, NodeHandoffContract, NodeTrace, RunArtifact, RunRecord } from './types';
import { stageName } from './ExecutionFlowChart';

const pretty = (value: unknown) => safeTrace(JSON.stringify(value, null, 2));

function Handoff({ data, select }: { data: NodeHandoffContract; select: (id: string) => void }) {
  return <section className="tf-handoff">
    <div className="tf-transfer"><button type="button" onClick={() => select(data.fromNode)}>{stageName(data.fromNode)}</button>
      <ArrowRight size={16} /><button type="button" onClick={() => select(data.toNode)}>{stageName(data.toNode)}</button></div>
    <p>{safeTrace(data.summary)}</p>
    {!!data.keyDecisions?.length && <details><summary>关键决定（{data.keyDecisions.length}）</summary>
      <ul>{data.keyDecisions.map((d, i) => <li key={i}>{safeTrace(d)}</li>)}</ul></details>}
    {!!data.constraints?.length && <details><summary>限制条件（{data.constraints.length}）</summary>
      <ul>{data.constraints.map((item, i) => <li key={i}>
        {safeTrace(typeof item === 'string' ? item : item?.criterion || item?.key)}
      </li>)}</ul></details>}
    {data.artifactHashes && Object.keys(data.artifactHashes).length > 0 && <details><summary>交接文件指纹</summary>
      <pre className="tf-code">{pretty(data.artifactHashes)}</pre></details>}
    {data.nextPromptPreview && <details><summary>预计传给下游的提示词</summary><pre className="tf-code">{safeTrace(data.nextPromptPreview)}</pre></details>}
  </section>;
}

function PromptBody({ current }: { current: NodePromptEntry }) {
  return <>
      <div className="tf-meta">
        <span>{current.role}</span><span>{formatTime(current.time)}</span>
        {current.durationMs != null && <span>{formatDuration(current.durationMs)}</span>}
        {current.inputTokens != null && <span>输入 {current.inputTokens.toLocaleString()} tokens</span>}
        {current.outputTokens != null && <span>输出 {current.outputTokens.toLocaleString()} tokens</span>}
      </div>
      {current.error && <div className="tf-failure">{safeTrace(current.error)}</div>}
      <details open><summary>任务与上下文（User）</summary><pre className="tf-code">{safeTrace(current.userPrompt) || '无用户消息'}</pre></details>
      <details><summary>角色指令（System）</summary><pre className="tf-code">{safeTrace(current.systemPrompt) || '无系统消息'}</pre></details>
      {!!current.exchanges?.length && <details><summary>工具与对话片段</summary>
        {current.exchanges.map((x, i) => <div key={i}><b>{x.name || x.role}</b>　{x.chars} 字符<pre className="tf-code">{safeTrace(x.preview)}</pre></div>)}
      </details>}
      {current.responsePreview && <details><summary>模型输出与工具调用摘要</summary><pre className="tf-code">{safeTrace(current.responsePreview)}</pre></details>}
  </>;
}

function SavedPrompts({ node, run }: { node: NodeTrace; run: RunRecord }) {
  const previews = node.promptsSent ?? [];
  const saved = node.promptIndex ?? [];
  const catalog = new Map<number, Pick<NodePromptEntry, 'callIndex' | 'purpose' | 'model'>>(previews.map(p => [p.callIndex, p]));
  for (const p of saved) catalog.set(p.callIndex, p);
  const entries = [...catalog.values()].sort((a, b) => b.callIndex - a.callIndex);
  const [call, setCall] = useState(0);
  const [loaded, setLoaded] = useState<NodePromptEntry | null>(null);
  const [error, setError] = useState('');
  const index = call || entries[0]?.callIndex;
  const canLoad = saved.some(p => p.callIndex === index);
  const current = loaded?.callIndex === index ? loaded : previews.find(p => p.callIndex === index);
  useEffect(() => {
    setError('');
    if (!call || !canLoad) return;
    const controller = new AbortController();
    studioApi.getPrompt(run.projectId, run.id, node.nodeId, call, controller.signal)
      .then(({ prompt }) => { if (!controller.signal.aborted) setLoaded(prompt); })
      .catch(() => { if (!controller.signal.aborted) setError('本次完整提示词读取失败，可重新选择记录。'); });
    return () => controller.abort();
  }, [run.projectId, run.id, node.nodeId, call, canLoad]);

  return <>
    <div className="tf-heading-line"><h3>实际调用的提示词</h3>
      <small>共 {node.promptCount ?? entries.length} 次{(node.promptCount ?? 0) > entries.length ? ' · 可查看 ' + entries.length + ' 次' : ''}</small>
    </div>
    {entries.length > 0 ? <section className="tf-prompt">
      <select aria-label="选择模型调用" value={call} onChange={e => setCall(Number(e.target.value))}>
        <option value={0}>最新调用 · #{entries[0].callIndex}　{entries[0].purpose}</option>
        {entries.map(p => <option key={p.callIndex} value={p.callIndex}>#{p.callIndex}　{p.purpose}　{p.model}</option>)}
      </select>
      {error && <p role="alert" className="tf-note">{error}</p>}
      {current ? <>
        {current.truncated && !current.fullPrompt && canLoad && !call && <button type="button" className="tf-load-full"
          onClick={() => setCall(index)}>展开完整提示词</button>}
        {current.fullPrompt && <p className="tf-note">已读取本次 System 和 User 全文。敏感值已遮盖，工具交互与输出保留摘要。</p>}
        {current.truncated && !current.fullPrompt && <p className="tf-note">当前为摘要，原请求含 {current.messageCount} 条消息。{!canLoad && '此记录未保存全文。'}</p>}
        <PromptBody current={current} />
      </> : !error && <p role="status" className="tf-note">正在读取本次调用…</p>}
    </section> : <p className="tf-note">此节点暂无可查看的模型请求。</p>}
  </>;
}

export function ContextPane({ run, node, traces, select }: { run: RunRecord; node: NodeTrace; traces: Record<string, NodeTrace>; select: (id: string) => void }) {
  const incoming = Object.values(traces).filter(t => t.handoffToNext?.toNode === node.nodeId);
  return <div data-testid="inspector-context-pane" className="tf-context">
    <h3>上游输入</h3>
    {incoming.map(t => <Handoff key={t.nodeId} data={t.handoffToNext!} select={select} />)}
    {node.inputContext ? <details className="tf-fold"><summary>本节点输入数据</summary><pre className="tf-code">{pretty(node.inputContext)}</pre></details>
      : !incoming.length && <p>没有保存上游交接数据。</p>}
    <SavedPrompts run={run} node={node} />
    {node.handoffToNext && <><h3>下游交接</h3><Handoff data={node.handoffToNext} select={select} /></>}
  </div>;
}

export function NodeLogs({ node }: { node: NodeTrace }) {
  return <div data-testid="inspector-logs-pane" className="tf-log">
    {!node.logs?.length && (
      <p className="tf-note">
        {node.status === 'failed'
          ? '此节点未记录过程日志；请展开上方失败诊断中的原始报错，或查看「交接与提示词」排查。'
          : '此节点还没有日志。'}
      </p>
    )}
    {[...(node.logs ?? [])].reverse().map((entry, i) => <div key={i}>
      <time>{formatTime(entry.time, true)}</time><span className={'is-' + entry.level}>{entry.category}</span>
      <div>{safeTrace(entry.message)}{entry.detail && <details><summary>详情</summary><pre className="tf-code">{safeTrace(entry.detail)}</pre></details>}</div>
    </div>)}
  </div>;
}

function classify(files: RunArtifact[]) {
  const seen = new Set<string>();
  const previous: RunArtifact[] = [];
  const latest: RunArtifact[] = [];
  const version = (name: string) => Number(name.match(/-r(\d+)\./u)?.[1] ?? 0);
  for (const file of [...files].sort((a, b) => version(b.name) - version(a.name))) {
    const family = file.name.replace(/-r\d+\./u, '.');
    if (file.versionOf || /\.v\d+\.[^.]+$/u.test(file.name) || seen.has(family)) {
      previous.push(file);
    } else {
      latest.push(file);
      seen.add(family);
    }
  }
  return { previous, latest };
}

export function Documents({ run, files, chosen, onChoose }: {
  run: RunRecord; files: RunArtifact[]; chosen: string; onChoose: (name: string) => void;
}) {
  const { latest, previous } = classify(files);
  const file = files.find(f => f.name === chosen) ?? latest.find(f => f.name.endsWith('.md')) ?? latest[0] ?? previous[0];
  const body = useArtifactContent(run.projectId, run.id, file, Boolean(file));
  if (!file) return <p className="tf-note" data-testid="inspector-artifacts-pane">此节点尚未提交文件。</p>;
  const option = (f: RunArtifact) => <option key={f.name} value={f.name}>{f.title || f.name}</option>;
  return <div className="tf-files" data-testid="inspector-artifacts-pane">
    <div className="tf-file-tools">
      <select aria-label="选择节点文件" value={file.name} onChange={e => onChoose(e.target.value)}>
        <optgroup label="当前版本">{latest.map(option)}</optgroup>
        {previous.length > 0 && <optgroup label="此前轮次">{previous.map(option)}</optgroup>}
      </select>
      <a className="st-btn st-btn-ghost st-btn-sm" download={file.name}
        href={'/api/projects/' + encodeURIComponent(run.projectId) + '/runs/' + encodeURIComponent(run.id) + '/artifacts/' + encodeURIComponent(file.name) + '?download=1'}>
        <Download size={14} />下载文件
      </a>
    </div>
    <div className="tf-meta"><span>{file.name}</span>{file.sha256 && <span title={file.sha256}>SHA-256　{file.sha256.slice(0, 12)}</span>}
      {previous.includes(file) && <span><History size={13} /> 历史版本</span>}</div>
    {body.loading ? <p className="tf-note">正在按需加载文件内容…</p> :
      body.error ? <p className="tf-note" role="alert">{body.error}</p> :
      file.name.endsWith('.md') ? <article className="st-md tf-document" dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(body.content || '') }} />
      : <pre className="tf-code tf-source">{body.content || '该文件没有可预览的内容。'}</pre>}
  </div>;
}
