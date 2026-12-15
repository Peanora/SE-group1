import { useState } from 'react';
import { CheckCircle2, ChevronDown, CircleDashed, CircleX, RotateCcw, Search, X } from 'lucide-react';
import {
  attemptTests, compareTests, currentTests, testLayers,
  type TestChange, type TestLayer, type TestRow, type TestSnapshot,
} from '../../../lib/agentic/reports/test-results.mjs';
import { stepsForRun, stageNameForRun } from '../ExecutionFlowChart';
import { isRetryableNodeForRun } from '../failure-diagnosis';
import { useNodeTrace } from '../useNodeTrace';
import type { ConfirmOptions } from '../ConfirmModal';
import type { RetryNodeRequest } from '../contracts';
import type { AutomaticDeliveryStatus, RunRecord } from '../types';
import './test-report.css';

export type ReportRetry = (node: string, feedback: string, selection?: RetryNodeRequest['reportSelection']) => Promise<void>;
type Baseline = { label: string; before: TestSnapshot; keys: string[]; note?: string; target?: string; at?: string };
type Props = {
  run: RunRecord & { testReworks?: Omit<Baseline, 'label'>[] };
  automatic: AutomaticDeliveryStatus | null;
  busy: boolean;
  onConfirm?: (opts: ConfirmOptions) => Promise<boolean>;
  onRetryNode: ReportRetry;
};

const statusLabels: Record<string, string> = { passed: '通过', failed: '失败', skipped: '未执行', absent: '无记录' };
const changeLabels: Record<string, string> = {
  fixed: '已修复', stillFailing: '仍失败', unverified: '未复测', regression: '回归失败', newFailure: '新增失败',
  added: '新增', missing: '本轮未见', unchanged: '',
};
const targets = ['meeting', 'spec', 'planning', 'design_review', 'coding', 'api_test', 'e2e_test'];
const rowFor = (d: TestChange) => (d.after ?? d.before)!;
const total = (l: TestLayer) => l.passed + l.failed + l.skipped;
const rank = (d: TestChange) => d.after?.status === 'failed' ? 0 : d.before?.status === 'failed' ? 1 : d.after ? 2 : 3;

function useSuite(run: RunRecord, id: string) {
  const t = run.nodeTraces?.[id];
  const version = [run.controlMetrics?.retries, t?.startedAt, t?.finishedAt, t?.attempt, t?.status].join(':');
  return useNodeTrace(run.projectId, run.id, id, t, version, Boolean(t?.testSuite && t.status !== 'running'));
}

export function TestReportPanel(props: Props) {
  const { run } = props;
  const unit = useSuite(run, 'coding');
  const api = useSuite(run, 'api_test');
  const browser = useSuite(run, 'e2e_test');
  const sources = [unit, api, browser];
  const error = sources.find(item => item.error)?.error;
  if (error || sources.some(item => item.loading)) {
    return <section className="st-card tr-loading" role="status">{error ? '测试明细加载失败，请刷新重试。' + error : '正在读取测试用例…'}</section>;
  }
  const traces = { ...run.nodeTraces };
  for (const source of sources) if (source.trace) traces[source.trace.nodeId] = source.trace;
  const report = currentTests({ ...run, nodeTraces: traces });
  const baselines: Baseline[] = (run.testReworks ?? []).map((entry, i) => ({
    ...entry, label: '第 ' + (i + 1) + ' 次手动返工前',
  })).reverse();
  const attempts = run.automaticDelivery?.attempts ?? [];
  const round = traces.coding?.attempt || attempts.length;
  attempts.forEach((attempt, i) => {
    if (i + 1 < round) baselines.push({
      label: '第 ' + (i + 1) + ' 轮测试', before: attemptTests(attempt), keys: [],
    });
  });
  const history = baselines.filter(item => item.before.rows.length);
  if (!report.rows.length && !history.length) {
    return <section className="st-card tr-loading"><h3>测试报告</h3>还没有本轮测试结果。用例执行后会在这里显示。</section>;
  }
  return <Results key={report.revision} {...props} report={report} history={history} />;
}

function ResultMark({ item }: { item: TestRow | null }) {
  const status = item?.status ?? 'absent';
  const Icon = status === 'passed' ? CheckCircle2 : status === 'failed' ? CircleX : CircleDashed;
  return <span className={'tr-mark is-' + status}><Icon size={14} />{statusLabels[status]}</span>;
}

function LayerStrip({ layer, active, choose }: { layer: TestLayer; active: boolean; choose: () => void }) {
  const n = total(layer);
  return <button type="button" className="tr-layer" aria-pressed={active} onClick={choose}>
    <span><strong>{layer.name}</strong><span>{n ? layer.passed + ' / ' + n : layer.omitted ? '已跳过' : '待测试'}</span></span>
    <span className="tr-bar">
      {n > 0 && <><i style={{ flex: layer.passed }} /><i style={{ flex: layer.failed }} /><i style={{ flex: layer.skipped }} /></>}
    </span>
    <small>{n ? <>{layer.passed} 通过{layer.failed > 0 && <b>　{layer.failed} 失败</b>}{layer.skipped > 0 && '　' + layer.skipped + ' 未执行'}</> : '暂无结果'}</small>
  </button>;
}

function Evidence({ title, item }: { title: string; item: TestRow | null }) {
  if (!item) return null;
  const detail = [item.line ? '脚本第 ' + item.line + ' 行' : '', item.assertions ? item.assertions + ' 次断言' : '',
    item.durationMs != null ? Math.round(item.durationMs) + ' ms' : ''].filter(Boolean);
  return <div>
    <strong>{title}</strong> <ResultMark item={item} />
    {detail.length > 0 && <small>{detail.join(' · ')}</small>}
    {item.detail && <pre>{item.detail}</pre>}
    {item.aggregate && <p>只记录了数量，无法逐条判断修复情况。</p>}
  </div>;
}

function briefError(message: string) {
  const difference = message.match(/Expected values to be strictly equal:\s*([\d.-]+) !== ([\d.-]+)/);
  if (difference) return '预期 ' + difference[2] + '，实际 ' + difference[1];
  return message.split('\n').filter(Boolean).slice(0, 2).join(' · ');
}

function CaseRow({ diff, name, comparing, marked, selected, toggle }: {
  diff: TestChange; name: string; comparing: boolean; marked: boolean; selected: boolean; toggle?: () => void;
}) {
  const item = rowFor(diff);
  const [open, setOpen] = useState(false);
  const message = diff.after?.detail || diff.before?.detail;
  return <div className={'tr-case' + (selected ? ' is-selected' : '')}>
    <div className="tr-line">
      {toggle ? <input type="checkbox" aria-label={'选择失败项 ' + name + ' ' + item.name} checked={selected} onChange={toggle} /> : <span />}
      <button type="button" className="tr-details" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="tr-title"><small>{name}{marked && ' · 返工项'}</small>
          <strong>{item.name}{item.count > 1 && ' × ' + item.count}</strong>
          {!open && message && diff.after?.status === 'failed' && <span className="tr-error">{briefError(message)}</span>}
        </span>
        <span className="tr-results">
          {comparing && <><ResultMark item={diff.before} /><span>→</span></>}
          <ResultMark item={diff.after} />
          {comparing && <b data-change={diff.change}>{changeLabels[diff.change]}</b>}
        </span>
        <ChevronDown size={15} />
      </button>
    </div>
    {open && <div className="tr-evidence">
      {comparing && <Evidence title="返工前" item={diff.before} />}
      <Evidence title="本轮" item={diff.after} />
      {comparing && diff.change === 'unverified' && <p>本轮没有匹配到唯一、已执行的同名用例，暂不能判定修复。</p>}
    </div>}
  </div>;
}

function ReworkForm({ run, automatic, busy, onConfirm, onRetryNode, items, revision, clear }: Props & {
  items: TestRow[]; revision: string; clear: () => void;
}) {
  const [note, setNote] = useState('');
  const [chosen, setChosen] = useState('coding');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const steps = stepsForRun(run, automatic);
  const earliest = Math.min(...items.map(row => testLayers.indexOf(row.id)));
  const options = steps.filter(s => targets.includes(s.id) && testLayers.indexOf(s.id) <= earliest &&
    isRetryableNodeForRun(s.id, run, automatic));
  const target = options.find(s => s.id === chosen) ?? options.at(-1);
  const impact = target ? steps.slice(steps.indexOf(target)).filter(s => s.status !== 'skipped').map(s => s.label) : [];
  async function submit() {
    if (!target || !note.trim() || pending || busy || !onConfirm) return;
    setPending(true);
    setError('');
    try {
      const accepted = await onConfirm({
        title: '确认回退到「' + target.label + '」？',
        message: '将处理 ' + items.length + ' 个失败项，保留返工前快照，重跑所选节点及下游并撤销相关审批。本次操作可能产生模型费用。',
        confirmLabel: '授权用量并开始返工', tone: 'primary',
      });
      if (!accepted) return;
      await onRetryNode(target.id, note.trim(), { revision, keys: items.map(i => i.key) });
      clear();
    } catch (e) {
      setError(e instanceof Error ? e.message : '返工请求失败，请重试。');
    } finally { setPending(false); }
  }
  return <form className="tr-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <div className="tr-head"><h3>返工 {items.length} 项</h3>
      <button type="button" className="tr-link" onClick={clear}><X size={14} />取消选择</button></div>
    <ul>{items.map(i => <li key={i.key}>{i.name}</li>)}</ul>
    <label>回退到<select value={target?.id ?? ''} onChange={e => setChosen(e.target.value)}>
      {options.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
    </select></label>
    <p>{target ? '重新执行 ' + impact.join(' → ') : '没有可覆盖所选用例的节点，请核对检查点。'}</p>
    {target && testLayers.indexOf(target.id) > 0 && <p>此节点保留当前源码。需要修改代码时，请选择开发自测。</p>}
    <label>修改意见<textarea value={note} required rows={4} maxLength={4000} placeholder="说明预期结果或需要修改的行为" onChange={e => setNote(e.target.value)} /></label>
    {error && <p className="tr-error" role="alert">{error}</p>}
    <button type="submit" className="st-btn st-btn-primary" disabled={busy || pending || !note.trim() || !target || !onConfirm}>
      <RotateCcw size={15} />回退并返工
    </button>
  </form>;
}

function Results(props: Props & { report: TestSnapshot; history: Baseline[] }) {
  const { report, run, automatic, history } = props;
  const [keys, setKeys] = useState<string[]>([]);
  const [layer, setLayer] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(10);
  const [index, setIndex] = useState(history.length && !run.testReworks?.length ? history.length - 1 : 0);
  const base = history[index];
  const diff = compareTests(base?.before ?? null, report);
  const failures = report.rows.filter(r => r.status === 'failed');
  const [filter, setFilter] = useState(failures.length ? 'failed' : base ? 'changes' : 'all');
  const layers = report.layers.map(l => run.executionMode === 'brownfield' && l.id === 'api_test' ? { ...l, name: '仓库测试' } : l);
  const count = (status: 'failed' | 'passed' | 'skipped') => layers.reduce((n, l) => n + l[status], 0);
  const changes = diff.filter(d => rank(d) < 2);
  const sum = (change: string) => changes.filter(d => d.change === change).reduce((n, d) => n + rowFor(d).count, 0);
  const chosen = report.rows.filter(r => keys.includes(r.key));
  const canRetry = targets.some(id => isRetryableNodeForRun(id, run, automatic));
  const options = [['all', '全部'], ['failed', '失败 ' + count('failed')], ['skipped', '未执行 ' + count('skipped')]];
  if (base) options.push(['changes', '返工对比']);
  const matches = diff.filter(d => {
    const row = rowFor(d);
    if (layer && row.id !== layer) return false;
    if (filter === 'changes' ? rank(d) > 1 : filter === 'all' ? !d.after : d.after?.status !== filter) return false;
    return [row.name, d.before?.detail, d.after?.detail].join(' ').toLowerCase().includes(query.trim().toLowerCase());
  }).sort((a, b) => rank(a) - rank(b));
  const toggle = (k: string) => setKeys(prev => prev.includes(k) ? prev.filter(v => v !== k) : [...prev, k]);
  return <section className="tr-report st-card" data-testid="test-report" aria-label="测试报告">
    <header className="tr-head">
      <h3>测试报告</h3>
      <div className="tr-totals"><span>{count('passed')} 通过</span><span>{count('failed')} 失败</span><span>{count('skipped')} 未执行</span></div>
      {report.commit && <small>当前版本 {report.commit.slice(0, 8)}</small>}
    </header>
    <div className="tr-layers">
      {layers.filter(l => run.executionMode !== 'brownfield' || l.id === 'api_test' || total(l)).map(l =>
        <LayerStrip key={l.id} layer={l} active={layer === l.id} choose={() => {
          setLayer(l.id === layer ? '' : l.id); setFilter('all'); setLimit(10);
        }} />)}
    </div>
    {base && <div className="tr-comparison" data-testid="report-comparison">
      <div className="tr-head">
        <select aria-label="选择对比基准" value={index} onChange={e => { setIndex(Number(e.target.value)); setFilter('changes'); setLayer(''); }}>
          {history.map((entry, i) => <option key={i} value={i}>{entry.label}{entry.before.commit && ' · ' + entry.before.commit.slice(0, 8)}</option>)}
        </select>
        <span>→ 本轮</span>
        <strong>{sum('fixed')} 已修复</strong><span>{sum('stillFailing')} 仍失败</span>
        <span>{sum('regression') + sum('newFailure')} 新失败</span><span>{sum('unverified')} 未复测</span>
      </div>
      {base.note && <p>回退到{stageNameForRun(base.target!, run, automatic)} · {base.note}</p>}
    </div>}
    <div className="tr-tools">
      {options.map(([id, label]) => <button key={id} type="button" aria-pressed={filter === id} onClick={() => {
        setFilter(id); setLimit(10); setLayer('');
      }}>{label}</button>)}
      <label><Search size={15} /><input type="search" aria-label="搜索用例或错误" placeholder="搜索用例或错误" value={query} onChange={e => { setQuery(e.target.value); setLimit(10); }} /></label>
    </div>
    {failures.length > 0 && <p className="tr-guide">{canRetry ? '勾选失败项，填写修改意见后可回退返工。' : '当前状态仅可查看。暂停或失败后，可从可用节点发起返工。'}</p>}
    <div className={'tr-content' + (chosen.length ? ' with-form' : '')}>
      <div className="tr-cases">
        {matches.slice(0, limit).map(d => {
          const row = rowFor(d);
          const selectable = canRetry && d.after?.status === 'failed';
          return <CaseRow key={(d.after ? 'new' : 'old') + row.key} diff={d}
            name={layers.find(l => l.id === row.id)!.name} comparing={Boolean(base)}
            marked={Boolean(d.before && base?.keys.includes(d.before.key))}
            selected={keys.includes(row.key)} toggle={selectable ? () => toggle(row.key) : undefined} />;
        })}
        {!matches.length && <p className="tr-empty">{report.rows.length ? '没有符合筛选条件的用例' : '等待本轮复测结果'}</p>}
        {matches.length > limit && <button type="button" className="tr-link" onClick={() => setLimit(limit + 20)}>查看更多（剩余 {matches.length - limit} 项）</button>}
      </div>
      {chosen.length > 0 && <ReworkForm {...props} items={chosen} revision={report.revision} clear={() => setKeys([])} />}
    </div>
  </section>;
}
