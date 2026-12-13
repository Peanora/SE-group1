import { useActiveRail } from './useActiveRail';
import {
  buildTrackSteps,
  normalizeTrackStateClass,
  resolveCurrentStage,
  resolvePreferredStage,
  resolveStageLabel,
  TRACK_STATE_LABELS,
  type ExecutionTrackStep,
} from './execution-track';
import {
  BookOpenCheck,
  Check,
  CircleAlert,
  Clock3,
  CodeXml,
  FileInput,
  FileText,
  GitBranch,
  Globe2,
  ListChecks,
  Loader2,
  MessagesSquare,
  PackageCheck,
  SearchCheck,
  ShieldCheck,
  SkipForward,
  TestTube2,
} from 'lucide-react';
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

type StageIcon = (typeof stages)[number]['icon'];
export type ExecutionFlowStep = ExecutionTrackStep & { icon: StageIcon };

const STAGE_ICON_BY_ID = new Map<string, StageIcon>(stages.map(s => [s.id, s.icon]));

function iconForTrackStep(step: ExecutionTrackStep): StageIcon {
  if (step.kind === 'baseline') return BookOpenCheck;
  const builtin = STAGE_ICON_BY_ID.get(step.id);
  if (builtin) return builtin;
  if (step.kind === 'human_gate') return ShieldCheck;
  return ListChecks;
}

export function stepsForRun(
  run: RunRecord | null,
  ad: AutomaticDeliveryStatus | null,
  includeBaseline = false,
): ExecutionFlowStep[] {
  return buildTrackSteps(run, ad, includeBaseline).map(step => ({
    ...step,
    icon: iconForTrackStep(step),
  }));
}

export const stageName = (code: string) => resolveStageLabel(code);

export const stageNameForRun = (
  code: string,
  run?: RunRecord | null,
  ad?: AutomaticDeliveryStatus | null,
) => resolveStageLabel(code, run, ad);

export const stateName: Record<string, string> = TRACK_STATE_LABELS;

export function currentStage(run: RunRecord, ad?: AutomaticDeliveryStatus | null): string {
  return resolveCurrentStage(run, ad);
}

export function preferredStage(view: StudioViewId, current: string, traces: Record<string, NodeTrace>) {
  return resolvePreferredStage(view, current, traces);
}

export function ExecutionFlowChart({ selected, steps, onSelect, baseline }: {
  baseline: { status: string; label: string };
  selected: string;
  steps: ExecutionFlowStep[];
  onSelect: (id: string) => void;
}) {
  const rail = useActiveRail(`${selected === 'prd' ? 'meeting' : selected}:${steps.length}`);
  return <div className="tf-path-wrap">
    <nav className="tf-path" aria-label="交付进度" ref={rail}>
      {steps.map(({ id, label, icon: Icon, status, kind, stepNumber }) => {
        const description = stateName[status] || status;
        const statusClass = normalizeTrackStateClass(status);
        const Symbol = ({
          passed: Check,
          skipped: SkipForward,
          failed: CircleAlert,
          awaiting_approval: Clock3,
          awaiting_human: Clock3,
          waiting_human: Clock3,
          running: Loader2,
        } as Record<string, typeof Icon>)[status] || Icon;
        return <button type="button" key={id} data-testid={'pipeline-node-' + id} data-node-kind={kind}
          data-step-index={stepNumber ?? undefined} aria-current={selected === id ? 'step' : undefined}
          className={'tf-waypoint is-' + statusClass} title={label + '　' + description}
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
