import { useActiveRail } from './useActiveRail';
import { executionOrder, stepStatus } from './dag/flow-model';
import { BookOpenCheck, Check, CircleAlert, Clock3, CodeXml, FileInput, FileText, GitBranch, Globe2, ListChecks, Loader2, MessagesSquare, PackageCheck, SearchCheck, SkipForward, TestTube2 } from 'lucide-react';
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

// The SRS is a versioned meeting output. It has no timer, model call or retry action.
const baselineStep = { id: 'prd', label: '需求规格', icon: BookOpenCheck };
const defaults = stages.map(step => step.id);
const repositoryLabels: Record<string, string> = { api_test: '仓库测试', release: '分支交付' };
export function stepsForRun(run: RunRecord | null, ad: AutomaticDeliveryStatus | null, includeBaseline = false) {
  const config = new Map(run?.workflowGraph?.nodes?.map(n => [n.id, n]));
  const repository = (run?.executionMode ?? run?.workflowGraph?.executionMode) === 'brownfield';
  const source = (ad?.nodeTraces ?? run?.nodeTraces)?.meeting?.meetingAudit?.mode === 'source';
  return executionOrder(run, defaults).flatMap(id => {
    const standard = stages.find(s => s.id === id);
    const label = (source && id === 'meeting' ? '原文登记' : repository ? repositoryLabels[id] : null)
      ?? standard?.label ?? config.get(id)?.title ?? id;
    const step = { id, label, icon: standard?.icon ?? ListChecks, status: stepStatus(run, ad, id) };
    return includeBaseline && id === 'meeting' ? [step, { ...baselineStep, status: '' }] : [step];
  });
}
export const stageName = (code: string) => code === baselineStep.id ? baselineStep.label : stages.find(s => s.id === code)?.label || code;
export const stateName: Record<string, string> = {
  pending: '待执行', passed: '通过', running: '执行中', skipped: '已跳过', failed: '失败',
  blocked: '受阻', awaiting_approval: '待确认', awaiting_human: '待确认', paused: '已暂停', stopped: '已停止',
};

export function currentStage(run: RunRecord, ad?: AutomaticDeliveryStatus | null): string {
  const traces = ad?.nodeTraces || run.nodeTraces || {};
  if (ad?.status === 'awaiting_prd_approval') return 'meeting';
  if (run.pendingHumanNodeId && (ad?.status || run.status) === 'awaiting_human') return run.pendingHumanNodeId;
  const nodes = stepsForRun(run, ad ?? null);
  const find = (status: string) => nodes.find(s => s.status === status)?.id;
  if (ad?.status === 'completed' && ad?.delivery) return 'release';
  return find('awaiting_approval') || find('awaiting_human') || find('running') || find('failed') || run.currentNodeId ||
    nodes.reverse().find(s => traces[s.id]?.status === 'passed')?.id || 'intake';
}

export function preferredStage(view: StudioViewId, current: string, traces: Record<string, NodeTrace>) {
  if (view === 'prd') return 'prd';
  if (view === 'meeting') return 'meeting';
  if (view === 'testing') {
    const tests = ['api_test', 'e2e_test', 'review'];
    return tests.includes(current) ? current : tests.find(id => traces[id]?.status === 'failed') ?? 'api_test';
  }
  if (view === 'delivery') return 'release';
  return current;
}

export function ExecutionFlowChart({ selected, steps, onSelect, baseline }: {
  baseline: { status: string; label: string };
  selected: string;
  steps: ReturnType<typeof stepsForRun>;
  onSelect: (id: string) => void;
}) {
  const rail = useActiveRail(selected === 'prd' ? 'meeting' : selected);
  return <div className="tf-path-wrap">
    <nav className="tf-path" aria-label="交付进度" ref={rail}>
      {steps.map(({ id, label, icon: Icon, status }) => {
        const description = stateName[status] || status;
        const Symbol = ({ passed: Check, skipped: SkipForward, failed: CircleAlert, awaiting_approval: Clock3,
          awaiting_human: Clock3, running: Loader2 } as Record<string, typeof Icon>)[status] || Icon;
        return <button type="button" key={id} data-testid={'pipeline-node-' + id} aria-current={selected === id ? 'step' : undefined}
          className={'tf-waypoint is-' + status} title={label + '　' + description}
          aria-label={label + '，' + description} onClick={() => onSelect(id)}>
          <span><Symbol size={16} strokeWidth={status === 'passed' ? 2.6 : 1.8} className={status === 'running' ? 'st-spin' : undefined} /></span>
          <b>{label}</b>
        </button>;
      })}
    </nav>
    {baseline.status && baseline.status !== 'pending' && (
      <div className="tf-path-baseline-bar">
        <button
          type="button"
          className={`tf-baseline-pill is-${baseline.status}${selected === 'prd' ? ' is-current' : ''}`}
          data-testid="pipeline-prd-baseline"
          onClick={() => onSelect('prd')}
        >
          <BookOpenCheck size={13} />
          <span>需求基线（PRD）</span>
          <em>{baseline.label}</em>
        </button>
      </div>
    )}
  </div>;
}
