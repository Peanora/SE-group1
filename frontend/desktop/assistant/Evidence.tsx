import { useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronRight,
  Circle,
  GitFork,
  LoaderCircle,
  Terminal,
} from 'lucide-react';
import type { AgentTurn, ProgramRun, Route } from './session';
import './evidence.css';

const states: Record<string, string> = {
  passed: '通过',
  failed: '未通过',
  queued: '待执行',
  blocked: '等待依赖',
  running: '执行中',
  interrupted: '已中断',
  stale: '需复核',
  approval: '待确认开发',
  waiting: '等待研发验收',
};
const role: Record<string, string> = { spec: '研究', planning: '分析', review: '复核' };
const origin: Record<string, string> = {
  user: '指定验收',
  original: '原测试',
  agent: '补充检查',
  platform: '自动检查',
  workflow: '研发验收',
};
const label = (state: string) => states[state] || state;
const displayPath = (path: string) => path.replace(/^@\//u, '').replace(/^attachment:/u, '附件 · ');
const issue = (s: string) => ['failed', 'stale', 'blocked', 'interrupted'].includes(s);
function Indicator({ status }: { status: string }) {
  const Icon =
    status === 'passed' ? Check : status === 'running' ? LoaderCircle : issue(status) ? AlertCircle : Circle;
  return <Icon aria-label={label(status)} className={status === 'running' ? 'agentSpin' : ''} />;
}
function Node({ item, newer }: { item: Route; newer: boolean }) {
  const worker = item.role
    ? [role[item.role], item.executor === 'native' ? '原生' : '托管', item.model].join(' · ')
    : '等待分配';
  return (
    <details className="recordLine" data-state={item.status}>
      <summary>
        <Indicator status={item.status} />
        <span>
          <b>{item.id}</b>
          {item.goal !== item.id ? '　' + item.goal : ''}
        </span>
        <small>
          {item.attempt > 1 ? '第 ' + item.attempt + ' 次 · ' : ''}
          {label(item.status)}
          {newer ? ' · 后续通过' : ''}
        </small>
      </summary>
      <div>
        <p>
          {item.kind === 'local' ? '本地工具' : item.kind === 'development' ? '软件工作流' : worker}
          {item.wave !== undefined && ' · 第 ' + (item.wave + 1) + ' 层'}
          {item.needs.length ? '　' + item.needs.join(' / ') : ''}
        </p>
        {item.reason && <p>{item.reason}</p>}
        {item.after.length > 0 && <p>依赖　{item.after.join('、')}</p>}
        {!!item.files?.length && <p>已纳入　{item.files.join('、')}</p>}
        {item.detail && <pre>{item.detail}</pre>}
        {item.evidence && <code title={item.evidence}>记录　{item.evidence.slice(0, 16)}</code>}
      </div>
    </details>
  );
}
type Inspect = (hash: string) => void;
function Observation({ item }: { item: ProgramRun }) {
  return (
    <div className="programContext">
      {item.args && (
        <p>
          参数　<code>{item.args}</code>
        </p>
      )}
      {item.stdin && (
        <p>
          输入　<code>{item.stdin}</code>
        </p>
      )}
      {item.expect !== undefined && (
        <p>
          预期　<code>{item.expect || '空输出'}</code>
        </p>
      )}
    </div>
  );
}
function Run({ item, inspect, repaired }: { item: ProgramRun; inspect: Inspect; repaired?: ProgramRun }) {
  const runner = item.phase === 'gate' ? '独立核对' : item.agent;
  return (
    <details className="recordLine programLine" data-state={item.status}>
      <summary>
        <Indicator status={item.status} />
        <span>
          <b>{item.command}</b>　{displayPath(item.path)}
          <small>　{runner}</small>
        </span>
        <small>
          {item.phase === 'gate' ? '复验' : '试跑'} · {label(item.status)}
          {repaired ? ' · 已复测' : item.supersededBy ? ' · 已替换' : ''}
        </small>
      </summary>
      <div>
        <p>
          {[
            runner,
            item.isolation,
            item.durationMs != null ? item.durationMs + ' ms' : '',
            item.exitCode != null ? '退出码 ' + item.exitCode : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </p>
        {item.temporary && (
          <button type="button" className="viewProgram" onClick={() => inspect(item.codeHash)}>
            查看临时程序
          </button>
        )}
        <Observation item={item} />
        {item.error && <p className="runError">{item.error}</p>}
        {item.stdout && <pre aria-label="标准输出">{item.stdout}</pre>}
        {item.stderr && <pre aria-label="错误输出">{item.stderr}</pre>}
        {item.inputs.map((f) => (
          <p key={f.path}>
            文件　{displayPath(f.path)}　<code title={f.hash}>{f.hash.slice(0, 12)}</code>
          </p>
        ))}
        {item.produced?.map((f) => (
          <p key={f.path}>
            产物　{f.path}　<code title={f.hash}>{f.hash.slice(0, 12)}</code>
          </p>
        ))}
      </div>
    </details>
  );
}

function summaryOutput(row: ProgramRun) {
  if (row.command.endsWith('-test')) return label(row.status);
  return (row.stdout?.trim() || row.error || '退出码 ' + row.exitCode).slice(0, 95);
}
function Comparison({ before, after }: { before: ProgramRun; after: ProgramRun }) {
  return (
    <div className="runComparison">
      <div>
        <Check />
        <b>同一用例已复测通过</b>
        <small>{displayPath(before.path)}</small>
      </div>
      <div>
        <span title={before.codeHash}>
          此前 <code>{summaryOutput(before)}</code>
        </span>
        <ArrowRight />
        <span title={after.codeHash}>
          最终 <code>{summaryOutput(after)}</code>
        </span>
      </div>
    </div>
  );
}

export function Evidence({ turn, inspect }: { turn: AgentTurn; inspect: Inspect }) {
  const [errors, filter] = useState(false);
  const nodes = [...(turn.routes ?? [])].sort((a, b) =>
    (a.started ?? a.created).localeCompare(b.started ?? b.created),
  );
  const runs = [...(turn.runs ?? []), ...turn.workersLog.flatMap((w) => w.runs ?? [])].sort((a, b) =>
    a.started.localeCompare(b.started),
  );
  const proofs = turn.verification?.proofs ?? [];
  if (!runs.length && !nodes.length && !proofs.length) return null;
  const accepted = new Set(proofs.map((p) => p.runId).filter(Boolean));
  const passed = new Map(
    runs.filter((r) => r.caseId && r.status === 'passed' && accepted.has(r.id)).map((r) => [r.caseId, r]),
  );
  const previous = new Map(
    runs.filter((r) => r.status === 'failed' && r.caseId && passed.has(r.caseId)).map((r) => [r.caseId, r]),
  );
  const passedNodes = new Set(nodes.filter((n) => n.status === 'passed').map((n) => n.id));
  const nodeCount = new Set(nodes.map((n) => n.id)).size;
  const failures = [...runs, ...nodes].filter((x) => issue(x.status)).length;
  const visible = (x: Route | ProgramRun) => !errors || !failures || issue(x.status);
  const Icon = nodes.length ? GitFork : Terminal;
  const summary = [
    nodeCount ? nodeCount + ' 个任务' : '',
    runs.length ? runs.length + ' 次运行' : '',
    proofs.length ? proofs.length + ' 项核对' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <details className="agentEvidence">
      <summary>
        <ChevronRight />
        <Icon />
        <span>执行与验收</span>
        <small>{summary}</small>
      </summary>
      <section>
        {[...previous.values()].map((item) => (
          <Comparison key={item.id} before={item} after={passed.get(item.caseId)!} />
        ))}
        {failures > 0 && (
          <button type="button" aria-pressed={errors} onClick={() => filter(!errors)}>
            {errors ? '显示全部' : '只看异常记录（' + failures + '）'}
          </button>
        )}
        {nodes.some(visible) && <div className="recordType">任务与分工</div>}
        {nodes.filter(visible).map((item) => (
          <Node
            key={item.id + '-' + item.attempt}
            item={item}
            newer={issue(item.status) && passedNodes.has(item.id)}
          />
        ))}
        {runs.some(visible) && <div className="recordType">程序运行</div>}
        {runs.filter(visible).map((item) => (
          <Run
            key={item.id}
            item={item}
            inspect={inspect}
            repaired={issue(item.status) ? passed.get(item.caseId) : undefined}
          />
        ))}
        {(!errors || !failures) && proofs.length > 0 && (
          <div className="recordProofs">
            <b>最终版本</b>
            {proofs.map((p, i) => (
              <p key={i}>
                <Check />
                <span>{origin[p.source ?? ''] ?? '核对'}</span>
                <span>
                  {displayPath(p.path)}　{p.checks.join('，') || '已回读文件'}
                </span>
              </p>
            ))}
          </div>
        )}
      </section>
    </details>
  );
}
