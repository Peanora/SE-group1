import { useMemo } from 'react';
import { CheckCircle2, ChevronRight, CircleDashed, XCircle } from 'lucide-react';
import { safeTrace } from '../../lib/agentic/diagnostics.mjs';
import type { AttemptCase } from './types';
import { caseIds } from './dag/flow-model';

const tag = /\[((?:REQ|PRD|NFR|TM|TC|AC)-[\w-]+)\]/giu;

export function matchesCase(item: AttemptCase, term: string) {
  if (!term || item.name.toLocaleLowerCase().includes(term)) return true;
  return item.requestLog?.some(r => [r.method, r.path, r.status].join(' ').toLocaleLowerCase().includes(term));
}

function RequestRows({ item }: { item: AttemptCase }) {
  if (item.requestLog?.length) return <>
    <ol className="tf-http-events" aria-label="接口请求明细">
      {item.requestLog.map((r, i) => <li key={i}>
        <b>{r.method}</b><code>{safeTrace(r.path)}</code><span>{r.status ?? '未完成'}</span>
        <span>{r.durationMs.toFixed(1)} ms</span>
      </li>)}
    </ol>
    {!!item.omittedRequests && <small>另有 {item.omittedRequests} 次请求未展开。</small>}
  </>;
  if (!item.requestDurationsMs?.length) return null;
  return <div className="tf-old-times">请求耗时　{item.requestDurationsMs.map((ms, i) => '#' + (i + 1) + '　' + ms.toFixed(1) + ' ms').join('　')}</div>;
}

function caseLabel(item: AttemptCase) {
  const ids = caseIds(item);
  const name = item.name.replace(tag, '').replace(/\s*\((desktop|mobile)\)\s*$/iu, '').trim();
  const meta = [];
  if (item.project) meta.push(item.project === 'desktop' ? '桌面' : item.project === 'mobile' ? '移动端' : item.project);
  const calls = item.requestLog?.length ? item.requestLog.length + (item.omittedRequests ?? 0) : item.requestDurationsMs?.length;
  if (calls) meta.push(calls + ' 次请求');
  if (item.assertions != null) meta.push(item.assertions + ' 次断言');
  if (ids.length) meta.push(ids.length > 2 ? ids[0] + ' 等 ' + ids.length + ' 个编号' : ids.join(' · '));
  return { title: safeTrace(name || item.name), meta, ids };
}

type CaseHistory = { isHistorical?: boolean; running?: boolean };

function CaseRow({ item, source, isHistorical = false, running }: { item: AttemptCase; source: string[] } & CaseHistory) {
  const skip = item.skipped || item.notRun;
  const Icon = skip ? CircleDashed : item.passed ? CheckCircle2 : XCircle;
  const { title, meta, ids } = caseLabel(item);
  const line = item.line ?? 0;
  const excerpt = line > 0 && source.length >= line && !skip ? source.slice(line - 1, line + 9).join('\n').slice(0, 1800) : '';
  return <li className={skip ? 'is-idle' : item.passed ? (isHistorical ? 'is-idle' : 'is-ok') : 'is-bad'}>
    <details>
      <summary>
        <Icon size={16} aria-label={skip ? '未执行' : item.passed ? (isHistorical ? '上轮通过' : '通过') : '失败'} />
        <span className="tf-case-name">{title}{!!meta.length && <small>{meta.join('　')}</small>}</span>
        <span className="tf-case-time">{!skip && item.durationMs != null && Math.round(item.durationMs) + ' ms'}</span>
        <ChevronRight className="tf-chevron" size={15} aria-hidden="true" />
      </summary>
      <div className="tf-case-info">
        <div>{caseResultLabel(skip, item.passed, isHistorical, running)}
          {item.caseId && '　' + item.caseId}{item.pageChecked && '　已检查页面'}
          {!!ids.length && '　' + ids.join(' · ')}
        </div>
        {item.replayPassed && <p>复跑通过，首次记录的应用异常仍待处理。</p>}
        <RequestRows item={item} />
        {excerpt && <><small>用例代码节选 · 从第 {line} 行开始</small><pre className="tf-code">{safeTrace(excerpt)}</pre></>}
      </div>
    </details>
  </li>;
}

function caseResultLabel(skip: boolean | undefined, passed: boolean, historical: boolean, running?: boolean) {
  if (skip) return historical ? '上轮未执行' : '本轮未执行';
  if (!passed) return historical ? '上轮验证失败' : '验证失败';
  if (!historical) return '验证通过';
  return running ? '上轮验证通过（等待本轮结果）' : '上轮验证通过（本轮中断未重测）';
}

export function TestCases({ cases, script, ...history }: { cases: AttemptCase[]; script?: string } & CaseHistory) {
  const source = useMemo(() => script?.split('\n') ?? [], [script]);
  return <ul className="tf-samples">
    {cases.map((item, i) => <CaseRow key={item.caseId || item.name + i} item={item} source={source} {...history} />)}
  </ul>;
}
