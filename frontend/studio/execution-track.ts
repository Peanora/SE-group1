import { executionOrder, stepStatus } from './dag/flow-model';
import type { AutomaticDeliveryStatus, NodeTrace, RunRecord, StudioViewId } from './types';

export type ExecutionTrackStepKind = 'baseline' | 'stage' | 'human_gate' | 'custom';

export interface ExecutionTrackStep {
  id: string;
  label: string;
  status: string;
  kind: ExecutionTrackStepKind;
  isCustom: boolean;
  stepNumber: number | null;
}

export const BASELINE_STEP_ID = 'prd';
export const BASELINE_STEP_LABEL = '需求规格';

export const BUILTIN_STAGE_LABELS: Record<string, string> = {
  intake: '原始需求',
  meeting: '需求会议',
  spec: '设计规格',
  planning: '任务拆解',
  design_review: '设计评审',
  coding: '开发自测',
  api_test: '接口测试',
  e2e_test: '端到端',
  review: '代码审查',
  release: '交付复验',
};

export const DEFAULT_STAGE_IDS = Object.keys(BUILTIN_STAGE_LABELS);

const REPOSITORY_STAGE_LABELS: Record<string, string> = {
  api_test: '仓库测试',
  release: '分支交付',
};

export const TRACK_STATE_LABELS: Record<string, string> = {
  pending: '待执行',
  passed: '通过',
  running: '执行中',
  skipped: '已跳过',
  failed: '失败',
  blocked: '受阻',
  awaiting_approval: '待确认',
  awaiting_human: '待确认',
  waiting_human: '待确认',
  paused: '已暂停',
  stopped: '已停止',
};

export function normalizeTrackStateClass(status: string): string {
  if (status === 'waiting_human') return 'awaiting_human';
  return status;
}

export function resolveTrackNodeKind(
  id: string,
  run?: RunRecord | null,
  ad?: AutomaticDeliveryStatus | null,
): ExecutionTrackStepKind {
  if (id === BASELINE_STEP_ID) return 'baseline';
  if (id in BUILTIN_STAGE_LABELS) return 'stage';
  const nodeCfg = run?.workflowGraph?.nodes?.find(n => n.id === id);
  if (nodeCfg?.kind === 'human_gate') return 'human_gate';
  const trace = ad?.nodeTraces?.[id] ?? run?.automaticDelivery?.nodeTraces?.[id] ?? run?.nodeTraces?.[id];
  if (trace?.mode === 'human_gate') return 'human_gate';
  const inputKind = trace?.inputContext && typeof trace.inputContext === 'object'
    ? (trace.inputContext as { kind?: unknown }).kind
    : null;
  if (inputKind === 'human_gate') return 'human_gate';
  if (run?.pendingHumanNodeId === id && (ad?.status ?? run?.status) === 'awaiting_human') return 'human_gate';
  return 'custom';
}

export function resolveStageLabel(
  code: string,
  run?: RunRecord | null,
  ad?: AutomaticDeliveryStatus | null,
): string {
  if (code === BASELINE_STEP_ID) return BASELINE_STEP_LABEL;
  const traces = ad?.nodeTraces ?? run?.automaticDelivery?.nodeTraces ?? run?.nodeTraces;
  const sourceMode = traces?.meeting?.meetingAudit?.mode === 'source';
  if (sourceMode && code === 'meeting') return '原文登记';
  const repository = (run?.executionMode ?? run?.workflowGraph?.executionMode) === 'brownfield';
  if (repository && REPOSITORY_STAGE_LABELS[code]) return REPOSITORY_STAGE_LABELS[code];
  if (BUILTIN_STAGE_LABELS[code]) return BUILTIN_STAGE_LABELS[code];
  const graphTitle = run?.workflowGraph?.nodes?.find(n => n.id === code)?.title?.trim();
  if (graphTitle) return graphTitle;
  const traceTitle = traces?.[code]?.title?.trim();
  if (traceTitle) return traceTitle;
  return code;
}

export function buildTrackSteps(
  run: RunRecord | null,
  ad: AutomaticDeliveryStatus | null,
  includeBaseline = false,
): ExecutionTrackStep[] {
  const orderedIds = executionOrder(run, DEFAULT_STAGE_IDS, ad);
  let stepNumber = 0;
  return orderedIds.flatMap(id => {
    stepNumber += 1;
    const kind = resolveTrackNodeKind(id, run, ad);
    const step: ExecutionTrackStep = {
      id,
      label: resolveStageLabel(id, run, ad),
      status: stepStatus(run, ad, id),
      kind,
      isCustom: kind === 'human_gate' || kind === 'custom',
      stepNumber,
    };
    if (includeBaseline && id === 'meeting') {
      return [
        step,
        {
          id: BASELINE_STEP_ID,
          label: BASELINE_STEP_LABEL,
          status: '',
          kind: 'baseline',
          isCustom: false,
          stepNumber: null,
        },
      ];
    }
    return [step];
  });
}

export function resolveCurrentStage(run: RunRecord, ad?: AutomaticDeliveryStatus | null): string {
  const traces = ad?.nodeTraces || run.nodeTraces || {};
  const runStatus = ad?.status ?? run.status;
  if (runStatus === 'awaiting_prd_approval') return 'meeting';
  if (run.pendingHumanNodeId && runStatus === 'awaiting_human') return run.pendingHumanNodeId;
  const nodes = buildTrackSteps(run, ad ?? null, false);
  const find = (status: string) => nodes.find(s => s.status === status)?.id;
  if (ad?.status === 'completed' && ad?.delivery) return 'release';
  return (
    find('awaiting_approval')
    || find('awaiting_human')
    || find('waiting_human')
    || find('running')
    || find('failed')
    || run.currentNodeId
    || [...nodes].reverse().find(s => traces[s.id]?.status === 'passed')?.id
    || 'intake'
  );
}

export function resolvePreferredStage(
  view: StudioViewId,
  current: string,
  traces: Record<string, NodeTrace>,
): string {
  if (view === 'prd') return BASELINE_STEP_ID;
  if (view === 'meeting') return 'meeting';
  if (view === 'testing') {
    const tests = ['api_test', 'e2e_test', 'review'];
    return tests.includes(current) ? current : tests.find(id => traces[id]?.status === 'failed') ?? 'api_test';
  }
  if (view === 'delivery') return 'release';
  return current;
}
