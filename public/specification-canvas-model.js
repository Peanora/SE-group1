const SPECIALTIES = {
  interaction: '交互席', data: '数据席', access: '权限席', interface: '接口席', reliability: '可靠性席',
};
const ROUTES = {
  human_decision: { title: '用户裁决', waiting: '待裁决', caption: '需要裁决' },
  source_rework: { title: '按原文修订' },
  cross_requirement_conflict: { title: '协调跨条款冲突' },
  review_required: { title: '规格主笔核对' },
};
const CHECKLIST_ROUTES = {
  stage_definition: { title: '阶段清单定义问题', pending: '待平台核对', caption: '定义问题' },
  checklist_recheck: { title: '阶段清单复核', pending: '待重新核对', caption: '需要复核' },
};

const list = value => Array.isArray(value) ? value : [];
const state = (label, gateState = 'waiting') => ({ gateState, gateLabel: label });
const short = value => typeof value === 'string' && value.length ? value.slice(0, 10) : undefined;

export const specificationRouteKind = route => route.nodeId === 'checklist' && route.kind === 'review_required' ? 'checklist_recheck' : route.kind;

function bindingMatches(binding, expected) {
  if (!binding || !expected?.specRevision) return false;
  const keys = Object.keys(expected);
  return Object.keys(binding).length === keys.length && keys.every(key => binding[key] === expected[key]);
}

function fixedProposal(proposal, round) {
  return proposal?.selfTest?.passed === true && proposal.selfTest.owner === proposal.seat && bindingMatches(proposal.selfTest.binding, round.binding)
    && (![2, 3].includes(round.reviewProtocol) || !!proposal.artifactRevision && proposal.selfTest.artifactRevision === proposal.artifactRevision);
}

function reviewEvidence(proposal, round) {
  if (!fixedProposal(proposal, round)) return { expected: 0, received: 0, passed: 0, blocked: false };
  const required = list(proposal.requiredReviewers);
  const receipts = required.map(role => list(proposal.reviews).find(receipt => receipt?.role === role && receipt.nodeId === 'proposals'
    && receipt.proposalSeat === proposal.seat && receipt.artifactRevision === proposal.artifactRevision && bindingMatches(receipt.binding, round.binding)
    && typeof receipt.evidence === 'string' && !!receipt.evidence.trim() && Array.isArray(receipt.findings)));
  const passed = receipts.filter(receipt => receipt?.passed === true && !list(receipt.findings).some(finding => finding.blocking)
    && !list(receipt.resolutions).some(resolution => resolution.resolved === false)).length;
  const received = receipts.filter(Boolean).length;
  return {
    expected: required.length,
    received,
    passed,
    blocked: proposal.status === 'rejected' || list(proposal.blocking).length > 0 || passed < received,
  };
}

function proposalReviewState({ round, proposals, reviewing, topicSeats, proposalsNode }) {
  if (!round) return state('待提案固定', 'planned');
  if (![2, 3].includes(round.reviewProtocol)) return state('历史协议未记录逐席回执');
  const seats = Object.keys(round.seats ?? {}).filter(seat => seat.startsWith('business:') || Object.hasOwn(SPECIALTIES, seat));
  const evidence = new Map(seats.map(seat => [seat, reviewEvidence(proposals.get(seat), round)]));
  const relevant = topicSeats.map(seat => evidence.get(seat)).filter(Boolean);
  const counts = relevant.reduce((total, item) => ({ expected: total.expected + item.expected, received: total.received + item.received }), { expected: 0, received: 0 });
  if (relevant.some(item => item.blocked)) return state('本议题有阻塞回执', 'failed');
  if ([...evidence.values()].some(item => item.blocked) || proposalsNode?.status === 'rejected') return state('本轮有阻塞意见', 'failed');
  if (!seats.length || seats.some(seat => !fixedProposal(proposals.get(seat), round))) return state('等待全部提案固定', reviewing ? 'checking' : 'waiting');
  if (reviewing) return state('等待本次回执', 'checking');
  const allPassed = item => item.expected > 0 && item.passed === item.expected;
  if ([...evidence.values()].every(allPassed)) return state(counts.expected ? `${counts.expected} 份本议题回执通过` : '必审回执通过', 'passed');
  if (relevant.length && relevant.every(allPassed)) return state('本议题回执齐备，等待其他席位');
  return state(counts.expected ? `${counts.received} / ${counts.expected} 份本议题回执` : '等待必审回执');
}

function phaseState(id, node, { round, livePhase, canConfirm, rejected, current }) {
  if (id === 'confirmation') {
    if (current && rejected) return state('规格已退回', 'failed');
    if (current && round?.confirmation?.specRevision === round?.binding?.specRevision
      && !!round?.bundleRevision && round.confirmation?.bundleRevision === round.bundleRevision) return state('已联合确认', 'passed');
    if (current && canConfirm) return state('待用户联合确认');
    if (round?.confirmation || node?.status === 'passed') return state(current ? '等待有效联合确认' : '旧版确认记录');
  }
  if (current && livePhase === id) return state('等待本次响应', 'checking');
  if (!round) return state('待启动', 'planned');
  if (id === 'decisions' && round.status === 'awaiting_decision') return state('待用户裁决');
  if (node?.status === 'passed') return state('通过', 'passed');
  if (node?.status === 'rejected') return state('退回修订', 'failed');
  if (node?.status === 'awaiting_user') return state('待用户裁决');
  if (node?.status === 'awaiting_review') return state('等待有效回执');
  return state('等待前置');
}

/** The canvas displays saved specification evidence. Its edges never dispatch work. */
export function projectSpecificationCanvas({ round, topic, livePhase, canConfirm, rejected, current }) {
  const tasks = [], nodes = [], edges = [], byId = new Map();
  const phaseNodes = new Map(list(round?.nodes).map(node => [node.id, node]));
  const proposals = new Map(list(round?.proposals).map(proposal => [proposal.seat, proposal]));
  const topicSeats = topic?.requirementId ? [`business:${topic.requirementId}`, ...Object.keys(SPECIALTIES)] : [];
  const context = { round, livePhase, canConfirm, rejected, current };

  function add(id, title, category, dependsOn, evidence, card, details, caption) {
    tasks.push({ id, title, dependsOn, category });
    nodes.push({ id, title, label: evidence.gateLabel, ...evidence, card });
    byId.set(id, details);
    for (const source of dependsOn) edges.push({ source, target: id, ...(caption ? { caption } : {}) });
  }

  function phase(id, title, category, dependsOn) {
    add(id, title, category, dependsOn, phaseState(id, phaseNodes.get(id), context),
      { kind: 'phase', label: id === 'confirmation' ? '人工门禁' : '规格阶段' }, { kind: 'phase', phase: id });
  }

  phase('baseline', '确认需求基线', '需求基线', []);
  const proposalIds = topicSeats.map(seat => {
    const id = `proposal:${seat}`;
    const proposal = proposals.get(seat);
    const fixed = fixedProposal(proposal, round);
    const identifier = fixed ? short(proposal.authorRevision ?? proposal.artifactRevision) : undefined;
    const title = round?.seats?.[seat] ?? SPECIALTIES[seat] ?? '业务域';
    const evidence = fixed ? state('已提交提案', 'passed') : round ? state('待提交提案') : state('待启动', 'planned');
    add(id, title, '专业提案与评审', ['baseline'], evidence,
      { kind: 'proposal', label: '独立提案', ...(identifier ? { identifier } : {}) }, { kind: 'proposal', phase: 'proposals', seat });
    return id;
  });
  if (!proposalIds.length) {
    phase('proposals', '形成专业提案', '专业提案与评审', ['baseline']);
    proposalIds.push('proposals');
  }

  const reviews = proposalReviewState({ round, proposals, topicSeats, reviewing: current && livePhase === 'proposals', proposalsNode: phaseNodes.get('proposals') });
  add('reviews', '交叉 Review', '专业提案与评审', proposalIds, reviews,
    { kind: 'review', label: '同版回执' }, { kind: 'review', phase: 'proposals' });
  phase('decisions', '汇总与分流', '问题处理', ['reviews']);

  const blockingRoutes = list(round?.discussion?.routes).filter(route => route.blocking && route.status !== 'closed'
    && (!topic?.requirementId || !list(route.requirementIds).length || route.requirementIds.includes(topic.requirementId)));
  function branchRoutes(source, category, options) {
    for (const [kind, { title, waiting, pending = '待修订', caption = '退回修订' }] of Object.entries(options)) {
      const routes = blockingRoutes.filter(route => specificationRouteKind(route) === kind);
      if (!routes.length) continue;
      const route = routes.find(item => item.status === 'open') ?? routes[0];
      const evidence = route.status === 'resolved_pending_recheck' ? state('待新版复核')
        : state(`${waiting ?? pending} · ${routes.length} 项`, waiting ? 'waiting' : 'failed');
      add(`route:${kind}`, title, category, [source], evidence,
        { kind: 'decision', label: '阻塞分流' }, { kind: 'decision', phase: source, route }, caption);
    }
  }
  branchRoutes('decisions', '问题处理', ROUTES);
  phase('specification', '汇编设计规格', '规格与确认', ['decisions']);
  phase('checklist', '确定阶段 Review 要求', '规格与确认', ['specification']);
  branchRoutes('checklist', '规格与确认', CHECKLIST_ROUTES);
  phase('confirmation', '规格与清单联合确认', '规格与确认', ['checklist']);
  return { tasks, nodes, edges, byId };
}
