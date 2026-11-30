import test from 'node:test';
import assert from 'node:assert/strict';
import { projectSpecificationCanvas } from '../public/specification-canvas-model.js';

const binding = { projectId: 'P', runId: 'RUN', sourceRevision: 'source', sourceGeneration: 2, specRevision: 'spec', answersRevision: 'answers' };
const topic = { requirementId: 'R-CANCEL' };
const seats = ['business:R-CANCEL', 'business:R-UNIQUE', 'interaction', 'data', 'access', 'interface', 'reliability'];

function finishedRound() {
  return {
    binding, reviewProtocol: 3, status: 'awaiting_confirmation', bundleRevision: 'bundle',
    nodes: ['baseline', 'proposals', 'decisions', 'specification', 'checklist', 'confirmation'].map(id => ({ id, status: 'passed' })),
    seats: Object.fromEntries(seats.map(seat => [seat, seat])),
    proposals: seats.map(seat => {
      const artifactRevision = `review:${seat}`, requiredReviewers = ['peer', 'independent'];
      return { seat, artifactRevision, authorRevision: `author:${seat}`, status: 'passed', blocking: [], requiredReviewers,
        selfTest: { passed: true, owner: seat, artifactRevision, binding },
        reviews: requiredReviewers.map(role => ({ role, nodeId: 'proposals', proposalSeat: seat, artifactRevision, binding,
          passed: true, evidence: '逐项核对本版提案', findings: [], resolutions: [] })),
      };
    }),
    discussion: { routes: [] },
  };
}

function build(overrides = {}) {
  const model = projectSpecificationCanvas({ topic, current: true, ...overrides });
  return { ...model, node: id => model.nodes.find(node => node.id === id) };
}

test('草案画布从一份基线扇出所选议题的六席，再汇入同版 Review，未提交证据均等待', () => {
  const graph = build();
  const proposals = graph.tasks.filter(task => task.id.startsWith('proposal:'));
  assert.equal(proposals.length, 6);
  assert.ok(proposals.every(task => task.dependsOn.length === 1 && task.dependsOn[0] === 'baseline'));
  assert.deepEqual(graph.tasks.find(task => task.id === 'reviews').dependsOn, proposals.map(task => task.id));
  assert.deepEqual(graph.byId.get('proposal:business:R-CANCEL'), { kind: 'proposal', phase: 'proposals', seat: 'business:R-CANCEL' });
  assert.ok(!graph.byId.has('proposal:business:R-UNIQUE'));
  assert.ok(graph.nodes.every(node => node.gateState === 'planned'));
  const order = new Map(graph.tasks.map((task, index) => [task.id, index]));
  assert.ok(graph.edges.every(edge => order.get(edge.source) < order.get(edge.target)));

  const beforeReview = build({ topic: undefined });
  assert.equal(beforeReview.node('proposals').gateState, 'planned');
  assert.deepEqual(beforeReview.tasks.find(task => task.id === 'reviews').dependsOn, ['proposals']);
  assert.ok(!beforeReview.tasks.some(task => task.id.startsWith('proposal:')));
});

test('交叉 Review 忽略旧版回执，等待其他议题的必审，并识别同版阻塞', () => {
  const round = finishedRound();
  const other = round.proposals[1];
  other.reviews[0] = { ...other.reviews[0], binding: { ...binding, specRevision: 'old' } };
  assert.equal(build({ round }).node('reviews').gateState, 'waiting');
  assert.match(build({ round }).node('reviews').gateLabel, /等待其他席位/u);
  other.reviews[0].binding = binding;
  assert.equal(build({ round }).node('reviews').gateState, 'passed');
  assert.equal(build({ round }).node('reviews').gateLabel, '12 份本议题回执通过');

  const proposal = round.proposals[0];
  proposal.reviews[0].artifactRevision = 'another-proposal';
  assert.equal(build({ round }).node('reviews').gateLabel, '11 / 12 份本议题回执');
  proposal.reviews[0].artifactRevision = proposal.artifactRevision;
  proposal.reviews[0].evidence = '';
  assert.equal(build({ round }).node('reviews').gateState, 'waiting');
  proposal.reviews[0].evidence = '核对复核条件';
  proposal.reviews[0].resolutions.push({ id: 'old-issue', resolved: false });
  assert.equal(build({ round }).node('reviews').gateState, 'failed');
  assert.equal(build({ round }).node('proposal:business:R-CANCEL').gateLabel, '已提交提案');
});

test('问题分流只展示所选议题的真实阻塞，节点完成不表示用户已联合确认', () => {
  const round = finishedRound();
  const human = { id: 'H1', kind: 'human_decision', blocking: true, status: 'open', requirementIds: [topic.requirementId] };
  const rework = { id: 'R1', kind: 'source_rework', blocking: true, status: 'resolved_pending_recheck', requirementIds: [topic.requirementId] };
  round.discussion.routes = [human, rework, { id: 'X1', kind: 'cross_requirement_conflict', blocking: true, status: 'open', requirementIds: ['R-OTHER'] },
    { id: 'N1', kind: 'review_required', blocking: false, status: 'open' }];
  round.status = 'awaiting_decision';
  const graph = build({ round, canConfirm: true });
  assert.equal(graph.node('decisions').gateLabel, '待用户裁决');
  assert.equal(graph.byId.get('route:human_decision').route, human);
  assert.equal(graph.node('route:source_rework').gateLabel, '待新版复核');
  assert.ok(graph.edges.some(edge => edge.source === 'decisions' && edge.target === 'route:source_rework'));
  assert.ok(!graph.byId.has('route:cross_requirement_conflict') && !graph.byId.has('route:review_required'));
  assert.equal(graph.node('confirmation').gateState, 'waiting');

  round.status = 'awaiting_confirmation';
  round.confirmation = { specRevision: 'spec', bundleRevision: 'old-bundle' };
  assert.equal(build({ round }).node('confirmation').gateState, 'waiting');
  round.confirmation.bundleRevision = 'bundle';
  assert.equal(build({ round }).node('confirmation').gateState, 'passed');
  assert.equal(build({ round, current: false }).node('confirmation').gateLabel, '旧版确认记录');
  assert.equal(build({ round, rejected: true }).node('confirmation').gateState, 'failed');
});

test('缺席提案不显示回执总数，旧协议不推断逐席交叉 Review 结果', () => {
  const round = finishedRound();
  round.proposals.pop();
  const active = build({ round, livePhase: 'proposals' });
  assert.equal(active.node('reviews').gateLabel, '等待全部提案固定');
  assert.equal(active.node('reviews').gateState, 'checking');
  assert.equal(active.node('proposal:reliability').gateLabel, '待提交提案');
  delete round.reviewProtocol;
  const old = build({ round });
  assert.equal(old.node('reviews').gateLabel, '历史协议未记录逐席回执');
  assert.equal(old.node('reviews').gateState, 'waiting');
});

test('阶段清单定义缺陷及旧回执待复核从清单节点分流', () => {
  const round = finishedRound();
  const legacy = { id: 'legacy', nodeId: 'checklist', kind: 'review_required', blocking: true, status: 'open' };
  const defect = { id: 'defect', nodeId: 'checklist', kind: 'stage_definition', blocking: true, status: 'open' };
  round.discussion.routes = [legacy, defect];
  const graph = build({ round });
  assert.equal(graph.node('route:checklist_recheck').gateLabel, '待重新核对 · 1 项');
  assert.equal(graph.node('route:stage_definition').gateLabel, '待平台核对 · 1 项');
  assert.ok(!graph.byId.has('route:review_required'));
  assert.deepEqual(graph.edges.filter(edge => edge.target.startsWith('route:')).map(({ source, target }) => [source, target]),
    [['checklist', 'route:stage_definition'], ['checklist', 'route:checklist_recheck']]);
});
