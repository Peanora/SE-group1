import { useEffect, useRef } from 'react';
import { Check, CircleAlert, Clock3, CodeXml, FileInput, FileText, GitBranch, Globe2, ListChecks, Loader2, MessagesSquare, PackageCheck, SearchCheck, SkipForward, TestTube2 } from 'lucide-react';
import type { AutomaticDeliveryStatus, NodeTrace, RunRecord, StudioViewId } from './types';

export const stages = [
  { id: 'intake', label: '原始需求', icon: FileInput },
  { id: 'meeting', label: '需求会议', icon: MessagesSquare },
  { id: 'spec', label: '设计规格', icon: FileText },
  { id: 'planning', label: '任务拆解', icon: GitBranch },
  { id: 'design_review', label: '设计评审', icon: ListChecks },
  { id: 'coding', label: '开发自测', icon: CodeXml },
  { id: 'api_test', label: '接口测试', icon: TestTube2 },
  { id: 'e2e_test', label: '端到端', icon: Globe2 },
  { id: 'review', label: '代码审查', icon: SearchCheck },
  { id: 'release', label: '交付复验', icon: PackageCheck },
];

export const stageName = (code: string) => stages.find(s => s.id === code)?.label || code;
export const stateName: Record<string, string> = {
  pending: '待执行', passed: '通过', running: '执行中', skipped: '已跳过', failed: '失败',
  blocked: '受阻', awaiting_approval: '待确认', awaiting_human: '待确认', paused: '已暂停', stopped: '已停止',
};

export function currentStage(run: RunRecord, ad?: AutomaticDeliveryStatus | null): string {
  const traces = ad?.nodeTraces || run.nodeTraces || {};
  if (ad?.status === 'awaiting_prd_approval') return 'meeting';
  if (run.pendingHumanNodeId && (ad?.status || run.status) === 'awaiting_human') return run.pendingHumanNodeId;
  const find = (status: string) => stages.find(s => traces[s.id]?.status === status)?.id;
  if (ad?.status === 'completed' && ad?.delivery) return 'release';
  return find('awaiting_approval') || find('awaiting_human') || find('running') || find('failed') || run.currentNodeId ||
    [...stages].reverse().find(s => traces[s.id]?.status === 'passed')?.id || 'intake';
}

export function preferredStage(view: StudioViewId, current: string, traces: Record<string, NodeTrace>) {
  if (view === 'meeting') return 'meeting';
  if (view === 'testing') {
    const tests = ['api_test', 'e2e_test', 'review'];
    return tests.includes(current) ? current : tests.find(id => traces[id]?.status === 'failed') ?? 'api_test';
  }
  if (view === 'delivery') return 'release';
  return current;
}

export function ExecutionFlowChart({ selected, traces, onSelect }: {
  selected: string;
  traces: Record<string, NodeTrace>;
  onSelect: (id: string) => void;
}) {
  const rail = useRef<HTMLElement>(null);
  useEffect(() => {
    const parent = rail.current;
    const item = parent?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!parent || !item) return;
    const center = () => {
      if (parent.scrollWidth > parent.clientWidth) {
        parent.scrollLeft = item.offsetLeft - (parent.clientWidth - item.offsetWidth) / 2;
      }
    };
    center();
    const observer = new ResizeObserver(center);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [selected]);
  return <nav className="tf-path" aria-label="交付进度" ref={rail}>
    {stages.map(({ id, label, icon: Icon }) => {
      const status = traces[id]?.status || 'pending';
      const Symbol = ({ passed: Check, skipped: SkipForward, failed: CircleAlert, awaiting_approval: Clock3,
        awaiting_human: Clock3, running: Loader2 } as Record<string, typeof Icon>)[status] || Icon;
      return <button type="button" key={id} data-testid={'pipeline-node-' + id} aria-current={selected === id ? 'step' : undefined}
        className={'tf-waypoint is-' + status} title={label + '　' + (stateName[status] || status)}
        aria-label={label + '，' + (stateName[status] || status)} onClick={() => onSelect(id)}>
        <span><Symbol size={16} strokeWidth={status === 'passed' ? 2.6 : 1.8} className={status === 'running' ? 'st-spin' : undefined} /></span>
        {label}
      </button>;
    })}
  </nav>;
}
