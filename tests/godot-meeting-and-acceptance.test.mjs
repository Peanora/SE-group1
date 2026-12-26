import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveProjectProfile } from '../lib/stacks/registry.mjs';
import { MEETING_SEATS, buildMeetingModeratorMessages, buildMeetingSeatMessages } from '../lib/agentic/prompts/meeting.mjs';
import { runRequirementsMeeting } from '../lib/agentic/meeting.mjs';
import { meetingBlockers } from '../lib/agentic/requirements-context.mjs';
import { incrementalCoderBudget } from '../lib/agentic/coder.mjs';

describe('Godot 4 meeting stack awareness, brief-prompt consensus, and coder budget', () => {
  const godotProfile = resolveProjectProfile({ archetypeId: 'web-game', stackId: 'godot4-3d-game' });
  const legacyProfile = resolveProjectProfile({ archetypeId: 'web-fullstack', stackId: 'node-zero-dep-web' });

  it('uses Godot 4 contract instead of Node.js 22 Web contract in meeting prompts', () => {
    const req = '帮我用 Godot 4 纯代码做一款黄昏遗迹风格的 2D 横版平台跳跃小游戏，重点打磨跳跃和蹬墙手感，不要第三方素材。';
    const seatMsgs = buildMeetingSeatMessages({
      seat: MEETING_SEATS[1],
      requirements: req,
      stackProfile: godotProfile,
      sourceSegments: [{ id: 'SRC-01', text: req }],
    });
    assert.match(seatMsgs[0].content, /godot4-3d-game/u);
    assert.match(seatMsgs[0].content, /Vertical-Slice Game Convergence Rule/u);
    assert.doesNotMatch(seatMsgs[0].content, /Node\.js >= 22\.21/u);

    const modMsgs = buildMeetingModeratorMessages({
      requirements: req,
      stackProfile: godotProfile,
      sourceSegments: [{ id: 'SRC-01', text: req }],
      seatOutputs: [],
    });
    assert.match(modMsgs[0].content, /godot4-3d-game/u);
    assert.doesNotMatch(modMsgs[0].content, /Node\.js >= 22\.21/u);

    const legacyMsgs = buildMeetingSeatMessages({
      seat: MEETING_SEATS[1],
      requirements: '做一个活动报名系统',
      stackProfile: legacyProfile,
      sourceSegments: [{ id: 'SRC-01', text: '做一个活动报名系统' }],
    });
    assert.match(legacyMsgs[0].content, /Node\.js >= 22\.21/u);
  });

  it('promotes unanimous brief-prompt elaborations without blocking, while still blocking extraneous additions', async () => {
    const req = '帮我用 Godot 4 纯代码做一款黄昏遗迹风格的 2D 横版平台跳跃小游戏，重点打磨跳跃和蹬墙手感，不要第三方素材。';
    const fakeLlm = {
      model: 'mock-neon',
      baseUrl: 'http://mock.local',
      async chat({ purpose }) {
        if (purpose.startsWith('meeting_seat_')) {
          return {
            content: JSON.stringify({
              stanceSummary: '聚焦黄昏遗迹 2D 跳跃与蹬墙手感单关卡垂直切片。',
              proposals: [{ topic: '跳跃与蹬墙手感', detail: '土狼时间、输入缓冲与贴墙缓滑蹬墙反跳', sourceBasis: 'SRC-01', sourceIds: ['SRC-01'] }],
              risksAndQuestions: [],
              nonGoals: ['不引入第三方素材'],
            }),
            finishReason: 'stop',
          };
        }
        if (purpose === 'meeting_moderator_converge') {
          return {
            content: JSON.stringify({
              projectTitle: '黄昏遗迹平台跳跃',
              executiveSummary: '纯代码 Godot 4 黄昏遗迹 2D 跳跃与蹬墙试炼房。',
              roles: ['单人玩家'],
              nabcd: { need: '精准跳跃手感', approach: 'Godot 4 纯代码', benefit: '丝滑可控', competitors: '垂直切片聚焦', delivery: 'Godot 4 工程' },
              personas: [{ id: 'PER-001', name: '玩家', role: '单人玩家', background: '动作玩家', painPoints: ['手感僵硬'], goals: ['流畅通关'] }],
              scenarios: [{ id: 'SCN-001', personaId: 'PER-001', title: '跳跃与蹬墙试炼', context: '黄昏遗迹', steps: ['起跳', '蹬墙登顶'], expectedOutcome: '顺利通关', relatedPrdIds: ['PRD-001'] }],
              inScope: [
                {
                  id: 'PRD-001',
                  title: '2D 跳跃与蹬墙物理手感',
                  priority: 'P0',
                  personaIds: ['PER-001'],
                  requirement: '实现土狼时间离地容错、落地预输入缓冲、短按/长按可变跳高以及贴墙缓滑与交替蹬墙反跳。',
                  sourceBasis: 'SRC-01',
                  sourceIds: ['SRC-01'],
                },
              ],
              nonFunctionalRequirements: [{ id: 'NFR-001', category: 'performance', requirement: '稳定 60 FPS', metric: '60 FPS', testableClause: '无头自测 0 Error', relatedPrdIds: ['PRD-001'] }],
              outOfScope: ['多关卡养成系统'],
              decisions: [{ topic: '技术栈', resolution: '采用 Godot 4 纯代码', rationale: '与选中栈一致' }],
              critiqueResolutions: [],
              acceptanceCriteria: [{ id: 'AC-001', given: '玩家站在平台边缘', when: '离台 0.08s 内按跳', then: '成功起跳', relatedPrdIds: ['PRD-001'] }],
            }),
            finishReason: 'stop',
          };
        }
        if (purpose.startsWith('meeting_vote_')) {
          return {
            content: JSON.stringify({
              votes: [{ prdId: 'PRD-001', vote: 'agree', reason: '符合垂直切片手感打磨目标' }],
            }),
            finishReason: 'stop',
          };
        }
        return { content: JSON.stringify({ critiques: [] }), finishReason: 'stop' };
      },
    };

    const result = await runRequirementsMeeting({
      llm: fakeLlm,
      requirements: req,
      stackProfile: godotProfile,
      enableCritiqueRound: false,
      enableConsensusVote: true,
    });
    assert.equal(result.prd.inScope[0].evidenceStatus, 'elaborated');
    assert.equal(result.prd.inScope[0].evidenceVerified, true);
    assert.deepEqual(meetingBlockers(result), []);
  });

  it('allocates at least 30 minutes for godot4-3d-game incremental coding and rework', () => {
    const reworkBudget = incrementalCoderBudget(1, { stackProfile: godotProfile });
    assert.ok(reworkBudget.timeoutMs >= 1_800_000, `expected >= 1800000ms, got ${reworkBudget.timeoutMs}`);
    const fullBudget = incrementalCoderBudget(3, { stackProfile: godotProfile });
    assert.ok(fullBudget.timeoutMs >= 2_400_000, `expected >= 2400000ms, got ${fullBudget.timeoutMs}`);
  });
});
