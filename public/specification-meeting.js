import { createTaskOrchestration } from './task-orchestration-view.js';
import { projectSpecificationCanvas } from './specification-canvas-model.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);

const status = {
  pending: '等待前置', passed: '通过', awaiting_review: '等待独立 Review', awaiting_user: '等待业务裁决',
  rejected: '退回修改', in_progress: '评审进行中', waiting: '等待有效证据', blocked: '有阻塞异议',
  awaiting_decision: '等待用户裁决', awaiting_confirmation: '规格和清单待联合确认',
  needs_source_revision: '需求内容待更新', superseded: '旧版本，仅保留历史',
};

const phases = [
  { id: 'baseline', label: '需求基线', title: '确认需求基线', owner: 'product', detail: '固定原文、已确认答复与本版规格，逐条核对可追溯性。' },
  { id: 'proposals', label: '专业提案', title: '形成专业提案', owner: 'facilitator', detail: '业务域和专业席提交版本化提案，自测后接受各自的独立审阅。' },
  { id: 'decisions', label: '讨论裁决', title: '讨论并决策', owner: 'facilitator', detail: '汇集关联异议，明确选择的依据、影响范围及谁来复核。' },
  { id: 'specification', label: '设计规格', title: '汇编设计规格', owner: 'author', detail: '合并已经过裁决的规则，对同一规格逐条验收和专业复核。' },
  { id: 'checklist', label: 'Review 规则', title: '确定阶段 Review 要求', owner: 'acceptance', detail: '为未来的功能、阶段和交付定义证据、放行条件及返工去向。' },
  { id: 'confirmation', label: '联合确认', title: '提交用户确认', owner: 'author', detail: '核对同一版本的设计规格、会议纪要和 Review 定义后确认。' },
];

const roleLabels = {
  facilitator: '会议主持', product: '产品需求', author: '规格主笔', acceptance: '验收设计', independent: '独立 Review',
  interaction: '交互席', data: '数据席', access: '权限席', interface: '接口席', reliability: '可靠性席',
  architect: '架构设计', pm: '任务拆解', tester: '测试与验收', developer: '开发',
  integrator: '集成验证', delivery: '交付',
};

const specialties = ['interaction', 'data', 'access', 'interface', 'reliability'];
const isModelRound = round => round?.kind === 'model_review' || round?.scenario === 'model_review';
const views = [
  { id: 'nodes', label: '节点证据' },
  { id: 'features', label: '逐条评审' },
  { id: 'gates', label: '阶段门禁' },
];
const discussionViews = [
  { id: 'discussion', label: '议题讨论' },
  { id: 'routing', label: '问题分流' },
];
const discussionPhases = { collecting: '收集独立提案', challenging: '交叉质疑', routing: '汇总并分流' };
const routeNames = {
  source_rework: '按原文修订',
  cross_requirement_conflict: '协调跨条款冲突',
  human_decision: '由用户裁决',
  review_required: '待规格主笔核对',
};
const label = (round, role) => round?.seats?.[role] ?? roleLabels[role] ?? role;
const phaseLabel = value => status[value] ?? value;
const short = value => typeof value === 'string' ? value.slice(0, 10) : '尚未形成';
const list = values => (Array.isArray(values) ? values : values ? [values] : []).filter(Boolean);
const joined = (values, separator = '、') => list(values).map(escape).join(separator);
const listMarkup = values => list(values).map(value => `<li>${escape(value)}</li>`).join('');
const textMarkup = values => list(values).map(value => `<p>${escape(value)}</p>`).join('');

function roundOf(run) {
  return run?.specReview?.rounds?.find(round => round.id === run.specReview.currentRoundId);
}

function isCurrentRound(run, round) {
  const approval = run?.approvals?.spec;
  return Boolean(round && !run.sourceSuperseded && round.binding.specRevision === run.specRevision &&
    (!round.confirmation || approval?.revision === run.specRevision && approval?.meetingRevision === round.bundleRevision));
}

function specificationRejected(run) {
  return run.decisions?.some(decision => decision.action === 'reject_spec' && decision.revision === run.specRevision);
}

export function specificationMeetingStatus(run, historical = false) {
  const round = roundOf(run);
  if (!historical && run?.status === 'awaiting_spec' && specificationRejected(run)) return '规格已退回';
  if (!round) return '';
  if (historical || !isCurrentRound(run, round)) return '旧版评审';
  return round.confirmation ? '已联合确认' : phaseLabel(round.status);
}

export function specificationMeetingBundle(run) {
  const round = roundOf(run);
  if (run?.status === 'awaiting_spec' && isCurrentRound(run, round) && !specificationRejected(run) && !round.confirmation && round.status === 'awaiting_confirmation') {
    return round.bundleRevision;
  }
}

function field(title, value) {
  return `<div><dt>${escape(title)}</dt><dd>${escape(value)}</dd></div>`;
}

function stageMap(round, active, selectedNode, pending, canConfirm, rejected, readOnlyEmpty) {
  const nodes = new Map(round?.nodes.map(node => [node.id, node]));
  return `<ol class="sm-map" aria-label="规格评审流程">
    ${phases.map((phase, index) => {
      const node = nodes.get(phase.id);
      const selected = selectedNode === phase.id;
      const live = pending && active === phase.id;
      const waitingForConfirmation = phase.id === 'confirmation' && node?.status === 'passed' && !round.confirmation;
      const visualStatus = waitingForConfirmation
        ? rejected ? 'rejected' : canConfirm ? 'awaiting_confirmation' : 'superseded'
        : node?.status ?? 'pending';
      const content = `<span class="sm-map-stop" aria-hidden="true">${visualStatus === 'passed' ? '✓' : String(index + 1).padStart(2, '0')}</span>
          <strong>${round?.discussion && phase.id === 'decisions' ? '汇总与分流' : phase.label}</strong>
          <span class="sm-map-state">${readOnlyEmpty ? '无记录' : live ? '等待本次响应' : waitingForConfirmation && canConfirm ? '待用户确认' : escape(phaseLabel(visualStatus))}</span>`;
      return `<li data-phase-state="${escape(visualStatus)}" data-phase-live="${live}">
        ${readOnlyEmpty ? `<div class="sm-map-node">${content}</div>` : `<button type="button" class="sm-map-node" data-meeting="node" data-node="${phase.id}" aria-pressed="${selected}" aria-controls="spec-meeting-content" title="${escape(node?.title ?? phase.title)}">${content}</button>`}
      </li>`;
    }).join('')}
  </ol>`;
}

function seatLanes(round) {
  const seats = Object.keys(round?.seats ?? {});
  const proposals = new Map(round?.proposals?.map(proposal => [proposal.seat, proposal]));
  const lanes = [
    { title: '业务域', roles: seats.filter(role => role.startsWith('business:')) },
    ...specialties.map(role => ({ title: label(round, role), roles: seats.includes(role) ? [role] : [] })),
  ];
  return `<div class="sm-seats" aria-label="并行专业席位">
    ${lanes.map(({ title, roles }) => {
      const entries = roles.map(role => proposals.get(role)).filter(Boolean);
      const blocked = entries.some(item => item.status === 'rejected' || item.blocking?.length);
      const approved = roles.length > 0 && roles.every(role => proposals.get(role)?.status === 'passed');
      const result = blocked ? 'blocked' : approved ? 'passed' : entries.length ? 'submitted' : 'pending';
      const text = blocked ? '退回修改' : approved ? '独立复核通过'
        : entries.length ? `${entries.length}/${roles.length} 已提交` : roles.length ? '待提交' : '待分配';
      return `<div class="sm-seat" data-seat-state="${result}">
        <span class="sm-seat-signal" aria-hidden="true"></span>
        <span><strong>${escape(title)}</strong><small>${text}</small></span>
      </div>`;
    }).join('')}
  </div>`;
}

function findingsMarkup(items, round) {
  return list(items).map(finding => `<li>
    <strong>${escape(finding.location || finding.requirementId || '需复核')}</strong>
    ${finding.role ? `<span>${escape(label(round, finding.role))}</span>` : ''}
    <p>${escape(finding.impact)}</p><p>复核条件：${escape(finding.condition)}</p>
  </li>`).join('');
}

function requestUsage(round) {
  const requests = round?.modelRequests;
  if (!requests || !Number.isInteger(requests.limit)) return '';
  const attempts = list(requests.attempts);
  const used = attempts.reduce((sum, attempt) => sum + (attempt.used ?? attempt.reserved ?? 0), 0);
  const unsettled = attempts.filter(attempt => attempt.used === null).length;
  return `<span>请求 ${escape(used)} / ${escape(requests.limit)}${unsettled ? '（包含待核对额度）' : ''}</span>`;
}

function nodeEvidence(node, phase, round) {
  const blocker = findingsMarkup(node?.blocking, round);
  const latest = node?.attempts?.at(-1);
  const artifactRevision = node?.selfTest?.artifactRevision ?? latest?.artifactRevision;
  const selfPassed = node?.selfTest?.passed;
  const reviews = list(node?.reviews);
  return `<section class="sm-evidence" aria-label="当前节点证据">
    <div class="sm-evidence-head"><div><h4>${escape(node?.title ?? phase.title)}</h4><p>${escape(phase.detail)}</p></div>
      <span class="sm-chip" data-tone="${escape(node?.status ?? 'pending')}">${escape(phaseLabel(node?.status ?? 'pending'))}</span>
    </div>
    <dl class="sm-measure">
      ${field('主责席位', label(round, node?.owner ?? phase.owner))}
      ${field('主责自测', selfPassed === true ? '通过' : selfPassed === false ? '未通过' : '待提交')}
      ${field('同版独立 Review', reviews.length ? `${reviews.filter(item => item.passed === true).length} 份通过 / ${reviews.length} 份记录` : '等待证据')}
      ${field('固定产物版本', short(artifactRevision))}
    </dl>
    ${latest?.reason ? `<p class="sm-message">${escape(latest.reason)}</p>` : ''}
    ${latest?.ignored?.length ? `<ul class="sm-line-list">${latest.ignored.map(receipt => `<li>${escape(label(round, receipt.role))}：${escape(receipt.reason)}</li>`).join('')}</ul>` : ''}
    ${blocker ? `<section class="sm-blockers"><h5>阻塞与返工</h5><ul>${blocker}</ul></section>` : ''}
    ${node?.selfTest?.evidence?.length ? `<details data-meeting-detail="self-test"><summary>查看主责自测依据</summary><ul>${listMarkup(node.selfTest.evidence)}</ul></details>` : ''}
    ${reviews.length ? `<ul class="sm-line-list sm-receipts" aria-label="同版本 Review 回执">
      ${reviews.map(review => `<li><div><strong>${escape(label(round, review.role))}</strong><span class="sm-chip" data-tone="${review.passed ? 'passed' : 'rejected'}">${review.passed ? '通过' : '退回'}</span></div>
        <p>${escape(review.evidence)}</p>${review.findings?.length ? `<ul class="sm-findings">${findingsMarkup(review.findings, round)}</ul>` : ''}</li>`).join('')}
    </ul>` : ''}
    ${node ? `<details data-meeting-detail="node-record"><summary>同版本产物、自测及角色 Review 证据</summary>
      <pre>${escape(JSON.stringify({ artifact: node.artifact, selfTest: node.selfTest, reviews, attempts: node.attempts }, null, 2))}</pre></details>` : ''}
  </section>`;
}

function proposalEvidence(round) {
  const proposals = list(round?.proposals);
  if (!proposals.length) return '';
  return `<details class="sm-secondary" data-meeting-detail="professional-evidence">
    <summary>各席提案、自测与复核（${proposals.length}）</summary>
    <ul class="sm-line-list sm-receipts">
      ${proposals.map(proposal => `<li><div><strong>${escape(label(round, proposal.seat))}</strong><span class="sm-chip" data-tone="${escape(proposal.status ?? 'pending')}">
        ${escape(proposal.status ? phaseLabel(proposal.status) : '已提交提案')}</span></div>
        <p>自测 ${proposal.selfTest?.passed === true ? '通过' : '待核对'} · 产物 ${escape(short(proposal.artifactRevision))}</p>
        ${proposal.requiredReviewers?.length ? `<p>必审 ${joined(proposal.requiredReviewers.map(role => label(round, role)))}</p>` : ''}
        ${proposal.reviews?.length ? `<ul class="sm-findings">${proposal.reviews.map(review => `<li>${escape(label(round, review.role))} ${review.passed ? '通过' : '退回'} · ${escape(review.evidence)}</li>`).join('')}</ul>` : ''}
        ${proposal.blocking?.length ? `<ul class="sm-findings">${findingsMarkup(proposal.blocking, round)}</ul>` : ''}
      </li>`).join('')}
    </ul>
  </details>`;
}

function issueEvidence(round) {
  if (!round) return '';
  const issues = list(round.issues);
  const decisions = list(round.decisions);
  const reservations = list(round.proposals).flatMap(proposal => list(proposal.reservations));
  if (!issues.length && !decisions.length && !reservations.length) return '';
  return `<details class="sm-secondary" data-meeting-detail="issue-record">
    <summary>关联议题、用户裁决和非阻塞保留意见</summary>
    <ul class="sm-line-list sm-receipts">
      ${issues.map(issue => `<li><div><strong>${escape(issue.question)}</strong><span class="sm-chip" data-tone="${issue.blocking && issue.status !== 'closed' ? 'blocked' : 'pending'}">
        ${issue.status === 'closed' ? '已裁决' : issue.blocking ? '阻塞' : '保留'}</span></div>
        <p>${joined(issue.requirementIds)} · ${joined(list(issue.roles).map(role => label(round, role)))}</p>
        <p>${escape(issue.impact)}</p></li>`).join('')}
      ${decisions.map(decision => `<li><strong>${escape(decision.question)}</strong><p>${escape(decision.answer)}</p><p>依据：${escape(decision.basis)}</p></li>`).join('')}
      ${[...new Set(reservations)].map(text => `<li><p>${escape(text)}</p></li>`).join('')}
    </ul>
  </details>`;
}

function collaborationRail(round, readOnlyEmpty) {
  if (!round?.discussion) {
    const detail = round || readOnlyEmpty ? '无记录' : '待启动';
    return `<div class="sm-collab-rail" role="group" aria-label="从提案到问题分流">
      ${['并行专业提案', '交叉质疑', '问题分流与返工'].map(title => `<div class="sm-collab-jump">
        <strong>${title}</strong><small>${detail}</small></div>`).join('')}
    </div>`;
  }
  const discussion = round.discussion;
  const proposals = list(round.proposals);
  const pendingProposals = list(discussion.awaitingProposals).length;
  const pendingReviews = list(discussion.awaitingReviews).length;
  const received = proposals.reduce((total, proposal) => total + list(proposal.reviews).length, 0);
  const routes = list(discussion.routes);
  const blockers = routes.filter(route => route.blocking && route.status !== 'closed').length;
  const reviewBlocked = proposals.some(proposal => proposal.status === 'rejected' || proposal.blocking?.length || list(proposal.reviews).some(review => review.passed === false));
  const proposalTotal = proposals.length + pendingProposals;
  const reviewTotal = received + pendingReviews;
  const routingPassed = round.nodes.find(node => node.id === 'decisions')?.status === 'passed';
  const steps = [
    { id: 'proposals', view: 'discussion', title: '并行专业提案', detail: `${proposals.length} / ${proposalTotal} 已提交`,
      tone: proposalTotal && !pendingProposals ? 'passed' : 'pending' },
    { id: 'reviews', view: 'discussion', title: '交叉质疑', detail: !pendingProposals && reviewTotal ? `${received} / ${reviewTotal} 份回执` : '等待提案固定',
      tone: reviewBlocked ? 'blocked' : received && !pendingReviews && !pendingProposals ? 'passed' : 'pending' },
    { id: 'routing', view: 'routing', title: '问题分流与返工', detail: blockers ? `${blockers} 项阻塞` : routes.length ? `${routes.length} 项记录` : routingPassed ? '无待处理问题' : '待汇总',
      tone: blockers ? 'blocked' : routingPassed ? 'passed' : 'pending' },
  ];
  return `<div class="sm-collab-rail" role="group" aria-label="从提案到问题分流">
    ${steps.map(step => `<button type="button" class="sm-collab-jump" data-meeting="view" data-view="${step.view}" data-collab-stage="${step.id}"
      data-tone="${step.tone}" aria-controls="spec-meeting-content">
      <strong>${step.title}</strong><small>${step.detail}</small></button>`).join('')}
  </div>`;
}

function roundHandoff(run, round) {
  const rounds = run.specReview?.rounds ?? [];
  const index = rounds.indexOf(round);
  const previous = index > 0 ? rounds[index - 1] : null;
  if (!previous || previous.binding.specRevision === round.binding.specRevision) return '';
  return `<div class="sm-round-handoff" data-round-handoff aria-label="换版复核">
    <span>第 ${escape(previous.number)} 轮 <code title="${escape(previous.binding.specRevision)}">${escape(short(previous.binding.specRevision))}</code></span>
    <span aria-hidden="true">→</span>
    <span>第 ${escape(round.number)} 轮 <code title="${escape(round.binding.specRevision)}">${escape(short(round.binding.specRevision))}</code></span>
    <small>规格换版，重新评审</small>
  </div>`;
}

function discussionTopic(round, selectedTopic) {
  const discussion = round.discussion;
  const topics = list(discussion.topics);
  const match = topics.find(topic => topic.id === selectedTopic);
  const related = list(discussion.routes).find(route => route.blocking && route.requirementIds?.length);
  return match ?? topics.find(item => related?.requirementIds.includes(item.requirementId)) ?? topics[0];
}

function discussionEvidence(round, topic) {
  const discussion = round.discussion;
  const headerPhase = discussion.awaitingProposals?.length ? discussionPhases.collecting
    : discussion.awaitingReviews?.length ? discussionPhases.challenging : discussionPhases[discussion.phase] ?? discussion.phase;
  return `<section class="sm-sheet sm-discussion" aria-label="同议题提案与交叉质疑">
    <div class="sm-evidence-head"><h4>同议题提案与交叉质疑</h4><span class="sm-chip">${escape(headerPhase)}</span></div>
    ${topic ? `<label class="sm-topic-picker">业务议题 <select data-meeting="topic">
      ${list(discussion.topics).map(item => `<option value="${escape(item.id)}"${item === topic ? ' selected' : ''}>${escape(item.requirementId)} · ${escape(item.title)}</option>`).join('')}
      </select></label>
    <div class="sm-topic-source"><strong>共同需求依据</strong>${topic.sourceQuote ? `<blockquote>${escape(topic.sourceQuote)}</blockquote>` : ''}</div>` : ''}
    <div data-spec-canvas-host></div>
  </section>`;
}

function proposalDetail(round, topic, seat, selectedReviewer) {
  const proposal = list(round.proposals).find(item => item.seat === seat);
  const position = list(topic?.positions).find(item => item.seat === seat);
  const reviewers = list(topic?.challenges).filter(item => item.proposalSeat === seat).map(challenge => {
    const receipt = list(proposal?.reviews).find(review => review.nodeId === 'proposals' && review.role === challenge.role &&
      review.proposalSeat === seat && review.artifactRevision === challenge.artifactRevision && review.artifactRevision === proposal.artifactRevision);
    const tone = receipt?.passed === false ? 'blocked' : receipt?.passed === true ? 'passed' : 'pending';
    return { ...challenge, tone, result: tone === 'blocked' ? '退回' : tone === 'passed' ? '通过' : '已记录' };
  });
  const review = reviewers.find(item => item.role === selectedReviewer);
  const pending = list(proposal?.requiredReviewers).filter(role => !reviewers.some(item => item.role === role));
  return `<div class="sm-canvas-receipts" role="group" aria-label="审阅 ${escape(label(round, seat))} 的席位">
    <button type="button" class="sm-collab-review" data-meeting="proposal" data-seat="${escape(seat)}" aria-pressed="${!review}">提案原文</button>
    ${reviewers.map(item => `<button type="button" class="sm-collab-review" data-meeting="challenge" data-seat="${escape(seat)}" data-reviewer="${escape(item.role)}"
      data-tone="${item.tone}" aria-label="${escape(label(round, item.role))}审阅${escape(label(round, seat))}，${item.result}" aria-pressed="${item === review}">
      <strong>${escape(label(round, item.role))}</strong><small>${item.result}</small></button>`).join('')}
    ${pending.length ? `<span>待回执 · ${joined(pending.map(role => label(round, role)))}</span>` : ''}
  </div>
  <section class="sm-collab-selection" aria-live="polite">
    ${review ? `<h5>${escape(label(round, review.role))} → ${escape(label(round, seat))}</h5>
      <p>${review.result} · 复核产物 <code title="${escape(review.artifactRevision)}">${escape(short(review.artifactRevision))}</code></p><p>${escape(review.evidence)}</p>
      ${review.findings?.length ? `<ul class="sm-findings">${findingsMarkup(review.findings, round)}</ul>` : ''}`
      : position ? `<p>提案 <code title="${escape(position.proposalRevision)}">${escape(short(position.proposalRevision))}</code></p><p>${escape(position.rule)}</p>
        ${position.exception ? `<p>${escape(position.exception)}</p>` : ''}` : '<p>本席还没有提交该议题的提案。</p>'}
  </section>`;
}

function routingEvidence(round, canRevise) {
  const routes = list(round.discussion.routes);
  const groups = Object.entries(routeNames).map(([kind, title]) => ({ kind, title, entries: routes.filter(route => route.kind === kind) }));
  return `<section class="sm-sheet sm-routing" aria-label="问题分流记录">
    <div class="sm-evidence-head"><div><h4>问题分流记录</h4><p>按依据与影响确定处理去向。阻塞项关闭后才放行规格。</p></div>
      <span class="sm-chip">${routes.length} 项</span></div>
    ${routes.length ? groups.filter(group => group.entries.length).map(group => `<section class="sm-route-group" data-route-kind="${group.kind}">
      <h5>${group.title}</h5><ul class="sm-line-list">${group.entries.map(route => {
        const clauses = list(route.requirementIds);
        const open = route.status === 'open';
        return `<li><div class="sm-route-title"><strong>${escape(route.question || route.location || clauses.join('、') || '规格层问题')}</strong>
          <span class="sm-chip" data-tone="${route.status === 'closed' ? 'passed' : open && route.blocking ? 'blocked' : 'pending'}">
            ${open ? route.blocking ? '阻塞' : '保留' : route.status === 'resolved_pending_recheck' ? '待复核' : '已关闭'}</span></div>
          ${route.impact ? `<p>${escape(route.impact)}</p>` : ''}
          ${clauses.length || route.role ? `<p>${joined(clauses)}${clauses.length && route.role ? ' · ' : ''}${escape(route.role ? label(round, route.role) : '')}</p>` : ''}
          ${route.sourceQuote ? `<blockquote>${escape(route.sourceQuote)}</blockquote>` : ''}
          ${route.condition ? `<p><strong>复核条件</strong> ${escape(route.condition)}</p>` : ''}
          ${canRevise && open && group.kind !== 'human_decision' ? `<button type="button" class="text-button" data-meeting="revise-clause"
            data-clause="${escape(clauses[0] ?? '')}">修订规格条款</button>` : ''}
        </li>`;
      }).join('')}</ul>
    </section>`).join('') : `<p class="sm-message">${round.discussion.phase === 'routing' ? '本轮没有需分流的问题。' : '交叉质疑结束后会在这里汇总。'}</p>`}
  </section>`;
}

function featureEvidence(round) {
  const features = list(round?.featureReviews);
  const coverage = list(round?.coverage);
  const proposals = new Map(list(round?.proposals).map(proposal => [proposal.seat, proposal]));
  return `<section class="sm-sheet">
    <div class="sm-evidence-head"><div><h4>按需求条款定义 Review</h4><p>由规格生成的检查标准、证据和返工去向。执行结果将在后续阶段记录。</p></div><span class="sm-chip">${features.length} 条定义</span></div>
    ${features.length ? features.map((feature, index) => {
      const proposal = proposals.get('business:' + feature.requirementId);
      return `<details class="sm-record" data-meeting-detail="feature-${index}">
      <summary>${escape(feature.specClause ?? feature.title ?? feature.requirementId)}</summary>
      <dl class="sm-meta">${field('主责席位', label(round, feature.owner))}${field('必审席位', list(feature.requiredReviewers).map(role => label(round, role)).join('、'))}</dl>
      ${feature.sourceQuote ? `<blockquote>${escape(feature.sourceQuote)}</blockquote>` : ''}
      ${proposal?.status ? `<p class="sm-message">本版业务提案：${escape(phaseLabel(proposal.status))} · 产物 ${escape(short(proposal.artifactRevision))}</p>` : ''}
      <ul class="sm-line-list">${list(feature.checks).map(check => `<li>
        <strong>${check.kind === 'format' ? '格式与规范' : '业务行为'}</strong> · ${escape(check.expected)}
        ${check.definitionStatus === 'pending' ? '<span class="sm-chip" data-tone="waiting">待补充</span>' : ''}
        <p>证据：${escape(check.evidence)}</p>
      </li>`).join('')}</ul>
      ${feature.selfTest ? `<p><strong>主责自测：</strong> ${escape(feature.selfTest)}</p>` : ''}
      ${feature.independentReview ? `<p><strong>独立复核：</strong> ${escape(feature.independentReview)}</p>` : ''}
      ${feature.rework ? `<p><strong>返工：</strong> ${escape(feature.rework)}</p>` : ''}
      </details>`;
    }).join('') : '<p class="sm-message">逐条 Review 定义将在阶段门禁节点生成。当前可查看需求覆盖和可观察条件。</p>'}
    ${coverage.length ? `<details class="sm-secondary" data-meeting-detail="coverage"><summary>需求覆盖与专业席位（${coverage.length}）</summary><ul class="sm-line-list">
      ${coverage.map(row => `<li><strong>${escape(row.clause)}</strong>
      <p>主责 ${escape(label(round, row.owner))} · 独立审阅 ${escape(label(round, row.reviewer))}</p>
      <p>专业席：${joined(list(row.specialists).map(role => label(round, role)))}</p>
      <ul>${listMarkup(row.observable)}</ul></li>`).join('')}
    </ul></details>` : ''}
  </section>`;
}

function gateEvidence(round) {
  const stages = list(round?.checklist);
  const names = new Map(stages.map(stage => [stage.id, stage.title]));
  names.set('spec_confirmation', '规格联合确认');
  const dependencies = ids => list(ids).map(id => names.get(id) ?? id).join('、') || '—';
  return `<section class="sm-sheet">
    <div class="sm-evidence-head"><div><h4>阶段验收与 Review 清单（定义，不代表已执行）</h4>
      <p>阶段 Review 核对同一版本的产物、必要证据和阻塞关闭情况。</p></div><span class="sm-chip">${stages.length} 个门禁</span></div>
    ${stages.map((row, index) => `<details class="sm-record" data-meeting-detail="gate-${index}"><summary>${escape(row.title)}</summary>
      <dl class="sm-meta">
        ${field('主责席位', label(round, row.owner))}
        ${field('必审席位', list(row.requiredReviewers).map(role => label(round, role)).join('、'))}
        ${field('依赖', dependencies(row.dependsOn))}
        ${field('下游', dependencies(row.downstream))}
      </dl>
      ${row.inputs?.length ? `<p><strong>输入：</strong> ${joined(row.inputs)}</p>` : ''}
      ${row.deliverables?.length ? `<p><strong>阶段产物：</strong> ${joined(row.deliverables)}</p>` : ''}
      <p><strong>放行条件：</strong> ${escape(row.condition)}</p>
      <p><strong>验收证据：</strong> ${escape(row.requiredEvidence)}</p>
      ${row.independentReview ? `<p><strong>独立复核：</strong> ${escape(row.independentReview)}</p>` : ''}
      ${textMarkup(row.blockingPolicy)}
      ${row.rework ? `<p><strong>返工：</strong> ${escape(row.rework)}</p>` : ''}
      <ul class="sm-line-list">${list(row.rules).map(rule => `<li><strong>${escape(rule.specClause)}</strong>
        <ul>${listMarkup(rule.observable)}</ul></li>`).join('')}</ul>
    </details>`).join('') || '<p class="sm-message">前置节点通过后生成阶段 Review 定义。</p>'}
  </section>`;
}

function reviewStart({ run, pending, busy, canEdit, modelReview, current, scenario }) {
  if (current || run.status !== 'awaiting_spec' || run.sourceSuperseded) return '';
  const disabled = busy || pending || !canEdit ? ' disabled' : '';
  const modelRequired = run.specReview?.rounds?.some(isModelRound);
  const canStartModel = modelReview?.available && Number.isInteger(modelReview.maxCalls);
  const choices = [
    ['reservation', '业务规则与裁决'],
    ['reject_review', '模拟自测通过但独立 Review 退回'],
    ['late_review', '模拟旧版本 Review 迟到'],
  ];
  return `<div class="sm-start">
    ${!modelRequired ? `<div class="sm-options">
      <label>离线场景 <select data-meeting="scenario" aria-label="规格评审离线场景"${disabled}>
        ${choices.map(([value, title]) => `<option value="${value}"${scenario === value ? ' selected' : ''}>${title}</option>`).join('')}
      </select></label>
      <button type="button" class="button button-outline" data-meeting="start"${disabled}>启动离线评审演示</button>
    </div>` : ''}
    ${canStartModel ? `<div class="sm-model-start">
      <button type="button" class="button button-primary" data-meeting="start-model"${disabled}>启用本版模型评审</button>
      <p>当前项目的需求与规格将发送至已配置的模型服务${modelReview.modelNames?.length ? `（${joined(modelReview.modelNames)}）` : ''}。每个规划运行最多 ${modelReview.maxCalls} 次请求，按服务商计费。点击即授权。</p>
    </div>` : modelRequired ? '<p class="sm-message">本项目的评审修订需使用模型评审。请在 Agent 角色中恢复模型服务配置。</p>'
      : '<p class="sm-message">可在「Agent 角色」配置模型服务，启用模型评审。</p>'}
  </div>`;
}

function reviewActions({ round, current, run, busy, pending, canEdit, modelReview }) {
  if (!round || !current || run.status !== 'awaiting_spec') return '';
  const model = isModelRound(round);
  const disabled = busy || pending || !canEdit || (model && !modelReview?.available) ? ' disabled' : '';
  let body = '';
  if (['in_progress', 'waiting'].includes(round.status)) {
    body = `<button type="button" class="button button-primary" data-meeting="continue"${disabled}>${model ? '继续模型评审' : '继续离线评审'}</button>`;
    if (model && !modelReview?.available) body += '<p>模型评审服务不可用，请在 Agent 角色中核对配置。</p>';
  } else if (round.status === 'awaiting_decision') {
    body = '<button type="button" class="button button-primary" data-meeting="issues">查看问题并裁决</button>';
  } else if (round.status === 'blocked') {
    body = '<p>按阻塞项修改相关条款并保存，在新版本重新发起评审。原意见和复核条件将随新轮次保留。</p>';
    if (round.discussion?.routes?.length) body += '<button type="button" class="button button-primary" data-meeting="view" data-view="routing">查看问题分流</button>';
  } else if (round.status === 'awaiting_confirmation') {
    body = specificationMeetingBundle(run) ? '<button type="button" class="button button-primary" data-meeting="confirm">前往联合确认</button>'
      : '<p>请核对当前规格的修订和确认状态。</p>';
  } else if (round.status === 'needs_source_revision') {
    body = '<p>先按此次裁决更新需求，再为新版本继续评审。</p>';
  }
  return body ? `<div class="sm-action-row">${body}</div>` : '';
}

export function createSpecificationMeeting({ container, getState, submit, inspectIssue, reviseClause, openConfirmation, openPlan, showArtifact }) {
  let pendingRun = '', signature = '', scenario = 'reservation', error = '', view = 'nodes', selectedNode = '';
  let contextId = '', selectedTopic = '', selectedGraphNode = 'baseline', selectedReviewer = '';
  let canvasContext;
  const canvasHost = document.createElement('div');
  canvasHost.className = 'task-orchestration-root sm-collab-canvas';
  const canvas = createTaskOrchestration(canvasHost, { escape, onLayoutChange: drawCanvas, specification: true });
  const focusKey = ({ meeting, node, view, clause, collabStage, seat, reviewer }) => JSON.stringify([meeting, node, view, clause, collabStage, seat, reviewer]);

  function focusInsideGraph(key) {
    if (!key) return;
    [...canvasHost.querySelectorAll('[data-focus-key],[data-meeting]')].find(element =>
      element.dataset.focusKey === key || (element.dataset.meeting && focusKey(element.dataset) === key))?.focus({ preventScroll: true });
  }

  function drawCanvas() {
    if (!canvasContext || !canvasHost.isConnected) return;
    const { key, scene, round, topic, canConfirm, current } = canvasContext;
    const selectedId = scene.byId.has(selectedGraphNode) ? selectedGraphNode : 'baseline';
    const active = canvasHost.contains(document.activeElement) ? document.activeElement.dataset : null;
    const focus = active?.focusKey || (active?.meeting ? focusKey(active) : null);
    const previous = canvasHost.querySelector('.task-graph-scroll');
    const scroll = previous && { key: previous.dataset.graphContext, left: previous.scrollLeft, top: previous.scrollTop };
    canvasHost.innerHTML = canvas.renderReadOnly({ ...scene, key, selectedId, renderDetail(id) {
      const entry = scene.byId.get(id);
      const title = scene.nodes.find(item => item.id === id)?.title;
      const phase = phases.find(item => item.id === entry.phase);
      const node = round.nodes.find(item => item.id === entry.phase);
      let evidence;
      if (entry.kind === 'proposal') evidence = proposalDetail(round, topic, entry.seat, selectedReviewer);
      else if (entry.kind === 'decision') {
        const route = entry.route;
        evidence = `<div class="sm-collab-selection"><p>${escape(route.question || route.impact || route.location)}</p>
          ${route.condition ? `<p>复核条件 ${escape(route.condition)}</p>` : ''}
          ${current && round.status === 'awaiting_decision' && route.kind === 'human_decision'
            ? '<button type="button" class="button button-outline" data-meeting="issues">打开业务裁决</button>'
            : '<button type="button" class="button button-outline" data-meeting="view" data-view="routing">打开问题分流</button>'}</div>`;
      } else evidence = `${nodeEvidence(node, phase, round)}${id === 'confirmation' && canConfirm
        ? '<button type="button" class="button button-outline" data-meeting="confirm">前往本版联合确认</button>' : ''}`;
      return `<section class="task-expanded-flow sm-canvas-detail" data-specification-detail aria-label="${escape(title)}的评审证据">
        <header><code>${escape(short(round.binding.specRevision))}</code><strong>${escape(title)}</strong>
          <button type="button" data-collapse-module>收起详情</button></header>
        <div class="sm-canvas-detail-body">${evidence}</div></section>`;
    } });
    canvas.sync();
    const viewport = canvasHost.querySelector('.task-graph-scroll');
    if (scroll && scroll.key === viewport.dataset.graphContext) {
      viewport.scrollLeft = scroll.left;
      viewport.scrollTop = scroll.top;
    }
    focusInsideGraph(focus);
  }

  canvasHost.addEventListener('click', event => {
    const card = event.target.closest('[data-collaboration-node]');
    if (!card) return;
    event.stopPropagation();
    const id = card.dataset.collaborationNode;
    if (!canvasContext?.scene.byId.has(id)) return;
    selectedGraphNode = id;
    selectedReviewer = '';
    canvas.showModule(id, true);
    drawCanvas();
    canvas.revealFlow();
  });

  function render() {
    const { run, busy, canEdit = true, modelReview, clarifying } = getState();
    const round = roundOf(run);
    const current = isCurrentRound(run, round);
    const draftReady = run?.stages?.some(stage => stage.id === 'spec' && stage.status === 'succeeded');
    container.hidden = !run?.spec?.requirements?.length || run?.workflowVersion !== 2 || !!run?.automaticDelivery ||
      (!round && (!draftReady || clarifying));
    if (container.hidden) return;
    const readOnlyEmpty = !round && (run.status !== 'awaiting_spec' || run.sourceSuperseded);
    const pending = pendingRun === run.id;
    const applying = Boolean(pendingRun);
    const rejected = run.status === 'awaiting_spec' && specificationRejected(run);
    const nextContext = `${run.id}/${round?.id ?? ''}`;
    if (nextContext !== contextId) {
      contextId = nextContext;
      selectedNode = '';
      selectedTopic = '';
      selectedGraphNode = 'baseline';
      selectedReviewer = '';
      view = round?.discussion ? 'discussion' : 'nodes';
      if (!pending) error = '';
    }
    const activeNode = round?.nodes.find(node => node.status !== 'passed')?.id ?? (round ? 'confirmation' : 'baseline');
    const currentNode = selectedNode || activeNode;
    const roundStatus = current ? round.confirmation ? '本版规格与阶段清单已联合确认' : specificationMeetingStatus(run) : '规格已变化，旧评审失效';
    const next = JSON.stringify([run.id, run.specRevision, run.planRevision, run.status, round, current, roundStatus, readOnlyEmpty, rejected, pending, applying, busy, canEdit, clarifying, modelReview, error, view, currentNode, selectedTopic]);
    if (signature === next) return;
    signature = next;
    const active = document.activeElement;
    const data = container.contains(active) ? active?.dataset : null;
    const inGraph = canvasHost.contains(active);
    const focused = !inGraph && data?.meeting ? focusKey(data) : null;
    const focusedGraphControl = inGraph ? data?.focusKey ?? (data?.meeting ? focusKey(data) : null) : null;
    const open = new Set([...container.querySelectorAll('[data-meeting-detail][open]')].map(element => element.dataset.meetingDetail));
    const phase = phases.find(item => item.id === currentNode) ?? phases[0];
    const node = round?.nodes.find(item => item.id === currentNode);
    const availableViews = round?.discussion ? [views[0], ...discussionViews, ...views.slice(1)] : views;
    const canRevise = current && canEdit && !busy && !pending && round.status === 'blocked';
    const topic = round?.discussion ? discussionTopic(round, selectedTopic) : null;
    const canConfirm = Boolean(specificationMeetingBundle(run));
    const phasePanel = readOnlyEmpty ? '<p class="sm-message">本次运行未进行多 Agent 评审。</p>'
      : view === 'features' ? featureEvidence(round) : view === 'gates' ? gateEvidence(round)
      : view === 'discussion' && round?.discussion ? discussionEvidence(round, topic)
      : view === 'routing' && round?.discussion ? routingEvidence(round, canRevise) : `
      <div class="sm-work"><section class="sm-professions"><h4>并行专业席位</h4>${seatLanes(round)}${proposalEvidence(round)}</section>
        ${nodeEvidence(node, phase, round)}</div>${issueEvidence(round)}`;
    const model = isModelRound(round);
    container.innerHTML = `<div class="sm-flow">
      <header class="sm-header"><div><h3>多 Agent 规格评审</h3><p>从需求条款到设计规格，保留同版本的决议、Review 与放行依据。</p></div>
        ${round ? `<div class="sm-header-state"><span class="sm-chip" data-tone="${escape(current ? round.confirmation ? 'passed' : round.status : 'superseded')}">${escape(roundStatus)}</span>
          <small>${model ? '模型评审' : '离线夹具'} · 第 ${round.number} 轮</small></div>` : ''}
      </header>
      ${readOnlyEmpty || clarifying ? '' : rejected ? '<p class="sm-message">本版规格已退回。请保存修订后评审新版本。</p>'
        : reviewStart({ run, pending: applying, busy, canEdit, modelReview, current, scenario })}
      ${!model && !readOnlyEmpty ? '<p class="sm-fixture-note">离线夹具用于核对流程和证据，业务规则仍需结合需求人工确认。</p>' : ''}
      ${stageMap(round, activeNode, currentNode, pending, canConfirm, current && rejected, readOnlyEmpty)}
      ${collaborationRail(round, readOnlyEmpty)}${roundHandoff(run, round)}
      ${clarifying || rejected && round?.status !== 'awaiting_decision' ? '' : reviewActions({ round, current, run, busy, pending: applying, canEdit, modelReview })}
      ${readOnlyEmpty ? '' : `<div class="sm-views" role="group" aria-label="评审视图">
        ${availableViews.map(option => `<button type="button" data-meeting="view" data-view="${option.id}" aria-pressed="${view === option.id}" aria-controls="spec-meeting-content">${option.label}</button>`).join('')}
      </div>`}
      <div id="spec-meeting-content" class="sm-content">${phasePanel}</div>
      ${round ? `<footer class="sm-footer">
        <p class="sm-versions"><span>规格 <code title="${escape(round.binding.specRevision)}">${escape(short(round.binding.specRevision))}</code></span>
          <span>联合包 <code title="${escape(round.bundleRevision)}">${escape(short(round.bundleRevision))}</code></span>${requestUsage(round)}
        </p>
        <div><button type="button" class="text-button" data-meeting="design-spec">查看设计规格</button>
          <button type="button" class="text-button" data-meeting="minutes">查看完整会议纪要与历史</button>
          <button type="button" class="text-button" data-meeting="checklist">查看阶段清单</button></div>
        ${round.confirmation ? `<p>联合确认时间 ${escape(round.confirmation.at)} · ${escape(round.confirmation.feedback || '用户确认当前规格、会议纪要及阶段清单')}</p>` : ''}
        ${current && round.confirmation && run.planRevision ? '<button type="button" class="text-button" data-meeting="plan">查看本版开发计划</button>' : ''}
      </footer>` : ''}
      ${error ? `<p class="inline-error" role="alert">${escape(error)}</p>` : ''}
    </div>`;

    const canvasSlot = container.querySelector('[data-spec-canvas-host]');
    if (canvasSlot) {
      const scene = projectSpecificationCanvas({ round, topic, livePhase: pending ? activeNode : undefined, canConfirm, rejected, current });
      canvasContext = { key: `${contextId}/${topic?.id ?? ''}`, scene, round, topic, canConfirm, current };
      canvasSlot.append(canvasHost);
      drawCanvas();
      focusInsideGraph(focusedGraphControl);
    } else if (canvasContext) {
      canvasContext = null;
      canvasHost.replaceChildren();
      canvas.sync();
    }
    for (const details of container.querySelectorAll('[data-meeting-detail]')) {
      if (open.has(details.dataset.meetingDetail)) details.open = true;
    }
    if (focused) [...container.querySelectorAll('[data-meeting]')].find(element => focusKey(element.dataset) === focused)?.focus({ preventScroll: true });
  }

  container.addEventListener('change', event => {
    if (event.target.dataset.meeting === 'scenario') scenario = event.target.value;
    if (event.target.dataset.meeting === 'topic') {
      selectedTopic = event.target.value;
      selectedGraphNode = 'baseline';
      selectedReviewer = '';
      render();
    }
  });

  container.addEventListener('click', async event => {
    const button = event.target.closest('button[data-meeting]');
    if (!button) return;
    const action = button.dataset.meeting;
    if (action === 'node') {
      selectedNode = button.dataset.node;
      view = 'nodes';
      render();
      return;
    }
    if (action === 'view') {
      view = button.dataset.view;
      if (button.dataset.collabStage === 'proposals' || button.dataset.collabStage === 'reviews') {
        selectedGraphNode = button.dataset.collabStage === 'reviews' ? 'reviews' : 'baseline';
        selectedReviewer = '';
      }
      render();
      if (button.dataset.collabStage) container.querySelector('#spec-meeting-content h4')?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (action === 'proposal' || action === 'challenge') {
      selectedReviewer = button.dataset.reviewer ?? '';
      const details = button.closest('.sm-canvas-detail-body');
      if (details && canvasContext) {
        const { round, topic } = canvasContext;
        const scroll = details.scrollTop;
        details.innerHTML = proposalDetail(round, topic, button.dataset.seat, selectedReviewer);
        details.scrollTop = scroll;
        focusInsideGraph(focusKey(button.dataset));
      }
      return;
    }
    if (action === 'issues') { inspectIssue(); return; }
    if (action === 'revise-clause') { reviseClause(button.dataset.clause); return; }
    if (action === 'confirm') { openConfirmation(); return; }
    if (action === 'plan') { openPlan(); return; }
    const artifact = { 'design-spec': 'spec.md', minutes: 'spec-review-minutes.json', checklist: 'stage-review-checklist.json' }[action];
    if (artifact) {
      showArtifact(artifact);
      return;
    }

    const context = getState();
    const id = context.run?.id;
    if (!id || pendingRun || context.busy || context.canEdit === false || !['start', 'start-model', 'continue'].includes(action)) return;
    if (action === 'start-model' && !context.modelReview?.available) return;
    pendingRun = id;
    error = '';
    selectedNode = '';
    render();
    try {
      if (action !== 'continue') {
        await submit('start_spec_meeting', { revision: context.run.specRevision, scenario: action === 'start-model' ? 'model_review' : scenario });
      }
      for (let step = 0; step < 18; step++) {
        const latest = getState().run;
        const current = roundOf(latest);
        if (latest?.id !== id || !current || !['in_progress', 'waiting'].includes(current.status)) break;
        await submit('advance_spec_meeting', { revision: latest.specRevision, roundId: current.id });
        if (roundOf(getState().run)?.status === 'waiting') break;
      }
    } catch (failure) {
      if (getState().run?.id === id) error = failure.message;
    } finally {
      pendingRun = '';
      render();
    }
  });

  function showDiscussion() {
    if (!roundOf(getState().run)?.discussion) return null;
    view = 'discussion';
    render();
    return container.querySelector('.sm-discussion h4');
  }

  return { render, showDiscussion };
}
