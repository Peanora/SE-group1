import type { AttemptCase, AutomaticDeliveryStatus, LayerCommitRecord, NodeTrace, PlanTask, RunRecord } from '../types';
import { topologicalLayers } from '../../../lib/agentic/workflow/topology.mjs';

export function executionOrder(run: RunRecord | null, defaults: string[]): string[] {
  const nodes = run?.workflowGraph?.nodes;
  if (!nodes?.length) return defaults;
  const { layers, cycleNodes } = topologicalLayers(new Map(nodes.map(n => [n.id, n])));
  if (cycleNodes.length) return defaults;
  const ordered: string[] = layers.flat();
  if (run?.executionMode === 'brownfield' || run?.workflowGraph?.executionMode === 'brownfield') return ordered;
  // The greenfield scheduler only reorders pre-coding stages. Its acceptance
  // handler always executes HTTP, browser and review in that order.
  const beforeCoding = new Set(defaults.slice(0, defaults.indexOf('coding')));
  return [...new Set([...ordered.filter(id => beforeCoding.has(id)), ...defaults])];
}

export function stepStatus(run: RunRecord | null, ad: AutomaticDeliveryStatus | null, id: string) {
  const node = ad?.nodeTraces?.[id] ?? run?.nodeTraces?.[id];
  if (id === 'release' && node?.status === 'passed' && (ad ?? run?.automaticDelivery)?.releaseVerification?.status === 'checks_failed') {
    return 'failed';
  }
  if (node && node.status !== 'pending') return node.status;
  if (run?.workflowGraph?.nodes?.some(n => n.id === id && n.enabled === false)) return 'skipped';
  return 'pending';
}

export function baselineState(run: RunRecord | null, automatic?: AutomaticDeliveryStatus | null) {
  const ad = automatic ?? run?.automaticDelivery;
  const meeting = ad?.nodeTraces?.meeting ?? run?.nodeTraces?.meeting;
  const audit = meeting?.meetingAudit;
  const approval = ad?.prdApproval ?? run?.prdApproval;
  const file = run?.artifacts?.find(a => a.name === 'srs.json');
  const prd = audit?.prd ?? ad?.meeting?.prd;
  const hash = audit?.baseline?.sha256 ?? ad?.meeting?.prdHash;
  const fields = { audit, prd, file, hash, round: audit?.round ?? ad?.meeting?.round ?? approval?.round ?? 1 };
  if (stepStatus(run, ad ?? null, 'meeting') === 'skipped') return { ...fields, status: 'skipped', label: '已跳过' };
  if (approval?.status === 'revising' || meeting?.status === 'running') return { ...fields, status: 'running', label: '整理中' };
  if (!prd && !file) return { ...fields, status: 'pending', label: '待生成' };
  if (ad?.status === 'awaiting_prd_approval' || meeting?.status === 'awaiting_approval' || approval?.status === 'pending') {
    return { ...fields, status: 'awaiting_approval', label: '待确认' };
  }
  const confirmed = approval?.status === 'approved' && (!hash || !approval.prdHash || approval.prdHash === hash);
  return { ...fields, status: 'passed', label: confirmed ? '已确认' : '已生成' };
}

export function incrementOrder(tasks: PlanTask[], commits: LayerCommitRecord[] = []) {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const ordered = new Set([...commits.flatMap(c => c.taskIds), ...byId.keys()]);
  return [...ordered].map(id => byId.get(id)).filter((t): t is PlanTask => Boolean(t));
}

export function caseIds(item: AttemptCase) {
  const tags = [...item.name.matchAll(/\[((?:REQ|PRD|NFR|TM|TC|AC)-[\w-]+)\]/giu)].map(m => m[1]);
  return [...new Set(tags.concat(item.reqIds ?? []))];
}

export function linkedChecks(ids: string[], traces: Record<string, NodeTrace>) {
  const target = new Set(ids.map(id => id.toUpperCase()));
  return ['api_test', 'e2e_test'].flatMap(id => {
    const cases = traces[id]?.testSuite?.cases?.filter(item => caseIds(item).some(key => target.has(key.toUpperCase()))) ?? [];
    if (!cases.length) return [];
    const executed = cases.filter(c => !c.notRun && !c.skipped && c.status !== 'skipped' && c.status !== 'not_run');
    const passed = executed.filter(c => c.passed).length;
    return [{ id, cases, passed, failed: executed.length - passed, notRun: cases.length - executed.length }];
  });
}

export type ReturnPath = { from: string | null; to: string; label: string };

export function flowReturns(run: RunRecord | null, automatic?: AutomaticDeliveryStatus | null) {
  const ad = automatic ?? run?.automaticDelivery;
  const paths: ReturnPath[] = [];
  for (const row of (ad?.prdApproval ?? run?.prdApproval)?.history ?? []) {
    if (row.action === 'revise') paths.push({ from: 'prd', to: 'meeting', label: '第 ' + row.round + ' 轮修订' });
  }
  const attempts = ad?.attempts ?? [];
  const coding = ad?.nodeTraces?.coding ?? run?.nodeTraces?.coding;
  attempts.forEach((attempt, index) => {
    const resumed = coding?.inputContext?.fromNode === 'review' && coding.attempt > index + 1;
    if (attempt.routing === 'rework_code' && (attempts[index + 1] || resumed)) {
      paths.push({ from: 'review', to: 'coding', label: '第 ' + (index + 1) + ' 轮代码返工' });
    }
  });
  for (const event of run?.events ?? []) {
    if (event.stageId && ('retryFrom' in event || event.message === '从所选节点继续执行，已清除下游结论。')) {
      paths.push({ from: event.retryFrom ?? null, to: event.stageId, label: '指定节点重试' });
    }
  }
  return paths;
}
