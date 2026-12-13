import type { AttemptCase, AutomaticDeliveryStatus, LayerCommitRecord, NodeTrace, PlanTask, RunRecord, WorkflowNodeConfig } from '../types';
import { topologicalLayers } from '../../../lib/agentic/workflow/topology.mjs';

const GREENFIELD_ACCEPTANCE_IDS = ['api_test', 'e2e_test', 'review'] as const;

function isGraphReachable(children: Map<string, string[]>, fromId: string, targetId: string): boolean {
  if (fromId === targetId) return true;
  const seen = new Set<string>([fromId]);
  const queue: string[] = [fromId];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const nxt of children.get(cur) ?? []) {
      if (nxt === targetId) return true;
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return false;
}

function resolveTrace(run: RunRecord | null, ad: AutomaticDeliveryStatus | null, id: string): NodeTrace | undefined {
  return ad?.nodeTraces?.[id] ?? run?.automaticDelivery?.nodeTraces?.[id] ?? run?.nodeTraces?.[id];
}

function isCustomHumanGateNode(
  node: WorkflowNodeConfig | undefined,
  run: RunRecord | null,
  ad: AutomaticDeliveryStatus | null,
  id: string,
): boolean {
  if (node?.kind === 'human_gate') return true;
  const trace = resolveTrace(run, ad, id);
  if (trace?.mode === 'human_gate') return true;
  const inputKind = trace?.inputContext && typeof trace.inputContext === 'object'
    ? (trace.inputContext as { kind?: unknown }).kind
    : null;
  if (inputKind === 'human_gate') return true;
  return Boolean(run?.pendingHumanNodeId && run.pendingHumanNodeId === id);
}

function sortLayerCustomGatesFirst(
  layerIds: string[],
  byId: Map<string, WorkflowNodeConfig>,
  defaultSet: Set<string>,
  run: RunRecord | null,
  ad: AutomaticDeliveryStatus | null,
): string[] {
  return [...layerIds].sort((left, right) => {
    const leftGate = !defaultSet.has(left) && isCustomHumanGateNode(byId.get(left), run, ad, left) ? 0 : 1;
    const rightGate = !defaultSet.has(right) && isCustomHumanGateNode(byId.get(right), run, ad, right) ? 0 : 1;
    return leftGate - rightGate;
  });
}

function classifyGreenfieldGateBucket(
  id: string,
  byId: Map<string, WorkflowNodeConfig>,
  children: Map<string, string[]>,
  postCodingIds: string[],
): 'pre' | 'exec' {
  if (byId.has('coding')) {
    const beforeCoding = isGraphReachable(children, id, 'coding');
    const afterCoding = isGraphReachable(children, 'coding', id);
    if (beforeCoding && !afterCoding) return 'pre';
    if (afterCoding) return 'exec';
  }
  for (const postId of postCodingIds) {
    if (byId.has(postId) && isGraphReachable(children, postId, id)) return 'exec';
  }
  return 'pre';
}

function mergeMissingCanonical(bucket: string[], canonical: string[]): string[] {
  const result = [...bucket];
  for (let i = 0; i < canonical.length; i += 1) {
    const id = canonical[i];
    if (result.includes(id)) continue;
    let insertAt = -1;
    for (let j = i + 1; j < canonical.length; j += 1) {
      const idx = result.indexOf(canonical[j]);
      if (idx >= 0) {
        insertAt = idx;
        break;
      }
    }
    if (insertAt >= 0) result.splice(insertAt, 0, id);
    else result.push(id);
  }
  return result;
}

function insertOrphanCustomHumanGates(
  order: string[],
  run: RunRecord | null,
  ad: AutomaticDeliveryStatus | null,
): string[] {
  if (!run) return order;
  const traces = ad?.nodeTraces ?? run.automaticDelivery?.nodeTraces ?? run.nodeTraces ?? {};
  const known = new Set(order);
  const candidates: string[] = [];
  for (const [id, trace] of Object.entries(traces)) {
    if (known.has(id) || id === 'prd') continue;
    const inputKind = trace?.inputContext && typeof trace.inputContext === 'object'
      ? (trace.inputContext as { kind?: unknown }).kind
      : null;
    if (trace?.mode === 'human_gate' || inputKind === 'human_gate') {
      candidates.push(id);
    }
  }
  if (run.pendingHumanNodeId && !known.has(run.pendingHumanNodeId) && run.pendingHumanNodeId !== 'prd' && !candidates.includes(run.pendingHumanNodeId)) {
    candidates.push(run.pendingHumanNodeId);
  }
  if (!candidates.length) return order;

  const result = [...order];
  for (const id of candidates) {
    const trace = traces[id];
    const inputCtx = trace?.inputContext && typeof trace.inputContext === 'object'
      ? (trace.inputContext as { dependsOn?: unknown; nextNodeId?: unknown })
      : null;
    const deps = Array.isArray(inputCtx?.dependsOn) ? inputCtx.dependsOn.map(String) : [];
    const nextNodeId = typeof inputCtx?.nextNodeId === 'string' && inputCtx.nextNodeId.trim()
      ? inputCtx.nextNodeId.trim()
      : (trace?.handoffToNext?.toNode ?? null);
    const depIndices = deps.map(d => result.indexOf(d)).filter(i => i >= 0);
    const minIndex = depIndices.length ? Math.max(...depIndices) + 1 : -1;
    const nextIndex = nextNodeId ? result.indexOf(nextNodeId) : -1;
    const codingIdx = result.indexOf('coding');
    let insertAt: number;
    if (minIndex >= 0) {
      insertAt = minIndex;
    } else if (nextIndex >= 0) {
      insertAt = nextIndex;
    } else {
      insertAt = codingIdx >= 0 ? codingIdx : result.length;
    }
    result.splice(insertAt, 0, id);
  }
  return result;
}

export function executionOrder(
  run: RunRecord | null,
  defaults: string[],
  ad: AutomaticDeliveryStatus | null = null,
): string[] {
  const nodes = run?.workflowGraph?.nodes;
  if (!nodes?.length) return insertOrphanCustomHumanGates(defaults, run, ad);
  const byId = new Map(nodes.map(n => [n.id, n]));
  const { layers, children, cycleNodes } = topologicalLayers(byId);
  if (cycleNodes.length) return defaults;
  const ordered: string[] = layers.flat();
  if (run?.executionMode === 'brownfield' || run?.workflowGraph?.executionMode === 'brownfield') {
    return insertOrphanCustomHumanGates(ordered, run, ad);
  }

  // The greenfield scheduler reorders pre-coding stages and places custom
  // human_gate nodes at their real dependency slots (pre-coding, post-coding,
  // or pre-release), while keeping the shared acceptance segment in fixed
  // api_test -> e2e_test -> review order.
  const codingIndex = defaults.indexOf('coding');
  if (codingIndex < 0) return insertOrphanCustomHumanGates([...new Set([...ordered, ...defaults])], run, ad);

  const defaultPreCoding = defaults.slice(0, codingIndex);
  const defaultPostCoding = defaults.slice(codingIndex);
  const defaultSet = new Set(defaults);
  const preCodingSet = new Set(defaultPreCoding);
  const postCodingSet = new Set(defaultPostCoding);
  const acceptanceIds = GREENFIELD_ACCEPTANCE_IDS.filter(id => postCodingSet.has(id));
  const acceptanceSet = new Set<string>(acceptanceIds);

  const preBucket: string[] = [];
  const execBucket: string[] = [];
  let acceptanceEmitted = false;

  for (const rawLayer of layers) {
    for (const id of sortLayerCustomGatesFirst(rawLayer, byId, defaultSet, run, ad)) {
      if (preCodingSet.has(id)) {
        preBucket.push(id);
        continue;
      }
      if (acceptanceSet.has(id)) {
        if (!acceptanceEmitted) {
          acceptanceEmitted = true;
          execBucket.push(...acceptanceIds);
        }
        continue;
      }
      if (postCodingSet.has(id)) {
        execBucket.push(id);
        continue;
      }
      const node = byId.get(id);
      if (isCustomHumanGateNode(node, run, ad, id)) {
        const bucket = classifyGreenfieldGateBucket(id, byId, children, defaultPostCoding);
        if (bucket === 'pre') preBucket.push(id);
        else execBucket.push(id);
      }
    }
  }

  const mergedPre = mergeMissingCanonical(preBucket, defaultPreCoding);
  const mergedExec = mergeMissingCanonical(execBucket, defaultPostCoding);
  return insertOrphanCustomHumanGates([...new Set([...mergedPre, ...mergedExec])], run, ad);
}

export function stepStatus(run: RunRecord | null, ad: AutomaticDeliveryStatus | null, id: string) {
  const node = ad?.nodeTraces?.[id] ?? run?.nodeTraces?.[id];
  const runStatus = ad?.status ?? run?.status;
  if (id === 'release' && node?.status === 'passed' && (ad ?? run?.automaticDelivery)?.releaseVerification?.status === 'checks_failed') {
    return 'failed';
  }
  if (runStatus === 'awaiting_human' && run?.pendingHumanNodeId === id) {
    if (node?.status === 'awaiting_approval' || node?.status === 'awaiting_human' || node?.status === 'waiting_human') {
      return node.status;
    }
    return 'awaiting_human';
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
