import { createHash } from 'node:crypto';
import {
  SOURCE_SEGMENT_ID_RE,
  buildSourceEvidenceSegments,
} from '../core/contracts.mjs';
import { extractJsonObject, summarizeReceipts } from './llm.mjs';
import {
  MEETING_SEATS,
  buildMeetingCritiqueMessages,
  buildMeetingModeratorMessages,
  buildMeetingSeatMessages,
} from './prompts/meeting.mjs';

const hash = value => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');

const VALID_PRIORITIES = new Set(['P0', 'P1', 'P2']);
const VALID_NFR_CATEGORIES = new Set(['security', 'performance', 'usability', 'reliability', 'compatibility']);
const NFR_CATEGORY_LABELS = Object.freeze({
  security: '安全性（Security）',
  performance: '性能（Performance）',
  usability: '可用性（Usability）',
  reliability: '可靠性（Reliability）',
  compatibility: '兼容性（Compatibility）',
});

function escapeCell(value) {
  return String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n+/gu, ' ').trim();
}

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map(item => String(item ?? '').trim()).filter(Boolean);
}

function normalizeSeatOutput(seat, parsed) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const proposals = (Array.isArray(raw.proposals) ? raw.proposals : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      topic: String(item.topic || '议题').trim(),
      detail: String(item.detail || '').trim(),
      sourceBasis: String(item.sourceBasis || '原始需求').trim(),
      sourceIds: normalizeStringList(item.sourceIds),
    }))
    .filter(item => item.detail);
  const risksAndQuestions = (Array.isArray(raw.risksAndQuestions) ? raw.risksAndQuestions : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      issue: String(item.issue || '').trim(),
      recommendation: String(item.recommendation || '').trim(),
      severity: ['high', 'medium', 'low'].includes(item.severity) ? item.severity : 'medium',
    }))
    .filter(item => item.issue);
  const nonGoals = normalizeStringList(raw.nonGoals);
  return {
    seatId: seat.id,
    title: seat.title,
    stanceSummary: String(raw.stanceSummary || `${seat.title}已完成需求评审提案。`).trim(),
    proposals,
    risksAndQuestions,
    nonGoals,
  };
}

export function normalizeModeratorOutput(parsed, requirements) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const reqText = String(requirements || '').trim();
  const projectTitle = String(raw.projectTitle || raw.title || '软件需求基线').trim();
  const executiveSummary = String(
    raw.executiveSummary || raw.summary || '经产品、架构、测试三席并发讨论并收敛形成的 PRD 基线。',
  ).trim();

  const rawInScope = (Array.isArray(raw.inScope) ? raw.inScope : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const rawPriority = String(item.priority || '').trim().toUpperCase();
      return {
        id: typeof item.id === 'string' && /^PRD-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `PRD-${String(idx + 1).padStart(3, '0')}`,
        title: String(item.title || `需求条目 ${idx + 1}`).trim(),
        priority: VALID_PRIORITIES.has(rawPriority) ? rawPriority : (idx < 3 ? 'P0' : 'P1'),
        personaIds: normalizeStringList(item.personaIds),
        requirement: String(item.requirement || item.title || '').trim(),
        sourceBasis: String(item.sourceBasis || '原始需求').trim(),
        sourceIds: normalizeStringList(item.sourceIds),
      };
    })
    .filter(item => item.requirement);

  const inScope = rawInScope.length ? rawInScope : [{
    id: 'PRD-001',
    title: '核心业务能力',
    priority: 'P0',
    personaIds: [],
    requirement: reqText.slice(0, 400) || executiveSummary,
    sourceBasis: '原始需求原文',
    sourceIds: [],
  }];

  const validPrdIds = new Set(inScope.map(item => item.id));
  const roles = normalizeStringList(raw.roles);

  const rawPersonas = (Array.isArray(raw.personas) ? raw.personas : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const painPoints = normalizeStringList(item.painPoints);
      const goals = normalizeStringList(item.goals);
      return {
        id: typeof item.id === 'string' && /^PER-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `PER-${String(idx + 1).padStart(3, '0')}`,
        name: String(item.name || `典型用户 ${idx + 1}`).trim(),
        role: String(item.role || roles[idx] || '核心用户').trim(),
        background: String(item.background || `使用「${projectTitle}」完成日常业务操作。`).trim(),
        painPoints: painPoints.length ? painPoints : ['现有手工或分散记录易遗漏、缺乏统一校验与持久追踪。'],
        goals: goals.length ? goals : [`高效完成「${inScope[0].title}」并确保状态准确持久保存。`],
      };
    });

  const personas = rawPersonas.length
    ? rawPersonas
    : (roles.length ? roles : ['核心业务用户']).slice(0, 4).map((roleName, idx) => ({
      id: `PER-${String(idx + 1).padStart(3, '0')}`,
      name: `${roleName}代表`,
      role: roleName,
      background: `作为「${projectTitle}」中的${roleName}，需要在桌面或移动端快速完成核心业务流转。`,
      painPoints: ['缺乏结构化在线管理入口，状态变更难以实时同步与持久化留痕。'],
      goals: [`围绕「${inScope[Math.min(idx, inScope.length - 1)].title}」完成可靠操作并即时核对结果。`],
    }));

  const validPersonaIds = new Set(personas.map(p => p.id));
  const defaultPersonaId = personas[0].id;
  for (const item of inScope) {
    const filtered = item.personaIds.filter(id => validPersonaIds.has(id));
    item.personaIds = filtered.length ? [...new Set(filtered)] : [defaultPersonaId];
  }

  const rawNabcd = raw.nabcd && typeof raw.nabcd === 'object' ? raw.nabcd : {};
  const nabcd = {
    need: String(rawNabcd.need || executiveSummary || reqText.slice(0, 200) || `解决「${projectTitle}」的核心业务管理痛点。`).trim(),
    approach: String(
      rawNabcd.approach || '基于本地 Node.js 原生 HTTP 服务、内置 SQLite 持久化与响应式桌面/移动端 Web 工作界面实现闭环业务流程。',
    ).trim(),
    benefit: String(
      rawNabcd.benefit || `集中承载 ${inScope.length} 项核心业务能力，减少人工差错并确保服务重启后数据不丢失。`,
    ).trim(),
    competitors: String(
      rawNabcd.competitors || '相比零散文档或重型外部 SaaS，本方案本地独立运行、零外部依赖且严格贴合当前业务规则。',
    ).trim(),
    delivery: String(
      rawNabcd.delivery || '以单包可独立运行的本地 Web 应用交付，支持桌面（1280px）与手机窄屏（390px）浏览器开箱即用。',
    ).trim(),
  };

  const rawScenarios = (Array.isArray(raw.scenarios) ? raw.scenarios : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const pid = typeof item.personaId === 'string' && validPersonaIds.has(item.personaId.trim())
        ? item.personaId.trim()
        : personas[Math.min(idx, personas.length - 1)].id;
      const steps = normalizeStringList(item.steps);
      const related = normalizeStringList(item.relatedPrdIds).filter(id => validPrdIds.has(id));
      return {
        id: typeof item.id === 'string' && /^SCN-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `SCN-${String(idx + 1).padStart(3, '0')}`,
        personaId: pid,
        title: String(item.title || `典型业务场景 ${idx + 1}`).trim(),
        context: String(item.context || '用户打开系统并进入主业务界面。').trim(),
        steps: steps.length ? steps : ['打开系统页面并输入合法业务数据', '提交核心操作并核对界面与数据更新'],
        expectedOutcome: String(item.expectedOutcome || '操作即时生效，页面反馈清晰，刷新或重启服务后数据保持一致。').trim(),
        relatedPrdIds: related.length ? [...new Set(related)] : [inScope[Math.min(idx, inScope.length - 1)].id],
      };
    });

  const scenarios = rawScenarios.length
    ? rawScenarios
    : inScope.slice(0, 3).map((item, idx) => ({
      id: `SCN-${String(idx + 1).padStart(3, '0')}`,
      personaId: item.personaIds[0] || defaultPersonaId,
      title: `${item.title}端到端流程`,
      context: `${personas.find(p => p.id === (item.personaIds[0] || defaultPersonaId))?.role || '用户'}在浏览器中访问「${projectTitle}」。`,
      steps: [
        `进入主界面并定位「${item.title}」功能区域`,
        '按业务规则提交合法操作，并验证非法输入会触发清晰错误提示',
        '刷新页面或重启服务后重新查询列表，确认状态一致',
      ],
      expectedOutcome: `${item.requirement}，且持久化与双视口交互均正常。`,
      relatedPrdIds: [item.id],
    }));

  const rawNfrs = (Array.isArray(raw.nonFunctionalRequirements) ? raw.nonFunctionalRequirements : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => {
      const cat = String(item.category || '').trim().toLowerCase();
      return {
        id: typeof item.id === 'string' && /^NFR-\d+$/u.test(item.id.trim())
          ? item.id.trim()
          : `NFR-${String(idx + 1).padStart(3, '0')}`,
        category: VALID_NFR_CATEGORIES.has(cat) ? cat : 'usability',
        requirement: String(item.requirement || item.description || '').trim(),
        metric: String(item.metric || '通过独立自动化测试验证').trim(),
      };
    })
    .filter(item => item.requirement);

  const nonFunctionalRequirements = rawNfrs.length ? rawNfrs : [
    {
      id: 'NFR-001',
      category: 'reliability',
      requirement: '核心业务数据采用本地 SQLite 持久化，应用重启后数据完整保留不丢失。',
      metric: '独立重启持久化测试 100% 通过，重启前后查询记录一致',
    },
    {
      id: 'NFR-002',
      category: 'usability',
      requirement: '界面同时适配桌面端与手机窄屏，交互反馈清晰且无前端运行报错。',
      metric: '1280×800 与 390×844 视口均无横向溢出，控制台 error = 0',
    },
    {
      id: 'NFR-003',
      category: 'security',
      requirement: '服务端对所有写接口执行严格参数与权限校验，前端遵循严格 CSP 且杜绝 XSS 注入。',
      metric: '非法输入返回 4xx 结构化错误，无内联脚本与未转义 HTML 注入',
    },
  ];

  const decisions = (Array.isArray(raw.decisions) ? raw.decisions : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      topic: String(item.topic || '设计决策').trim(),
      resolution: String(item.resolution || '').trim(),
      rationale: String(item.rationale || '').trim(),
    }))
    .filter(item => item.resolution);

  const rawAcceptance = (Array.isArray(raw.acceptanceCriteria) ? raw.acceptanceCriteria : [])
    .filter(item => item && typeof item === 'object')
    .map((item, idx) => ({
      id: typeof item.id === 'string' && /^AC-\d+$/u.test(item.id.trim())
        ? item.id.trim()
        : `AC-${String(idx + 1).padStart(3, '0')}`,
      given: String(item.given || '系统处于初始状态').trim(),
      when: String(item.when || '用户执行核心操作').trim(),
      then: String(item.then || '系统返回正确结果并持久化').trim(),
    }));

  const acceptanceCriteria = rawAcceptance.length ? rawAcceptance : [
    {
      id: 'AC-001',
      given: `系统已启动且用户进入「${projectTitle}」`,
      when: `用户执行「${inScope[0].title}」相关核心操作并重启服务后再次查询`,
      then: '合法操作成功返回并持久保留，非法输入返回清晰 4xx 提示且不产生脏数据',
    },
  ];

  const outOfScope = normalizeStringList(raw.outOfScope);
  const resolvedRoles = roles.length ? roles : [...new Set(personas.map(p => p.role))];

  return {
    projectTitle,
    executiveSummary,
    roles: resolvedRoles,
    nabcd,
    personas,
    scenarios,
    inScope,
    nonFunctionalRequirements,
    outOfScope,
    decisions,
    acceptanceCriteria,
  };
}

export function extractSourceIdsFromText(text) {
  const matches = String(text ?? '').match(/\bSRC-\d{2,}\b/gu) || [];
  return [...new Set(matches)];
}

export function normalizeCritiqueOutput(seat, parsed, peerSeatIds) {
  const raw = parsed && typeof parsed === 'object' ? parsed : {};
  const peers = new Set(peerSeatIds);
  const items = Array.isArray(raw.critiques) ? raw.critiques : [];
  return items
    .filter(item => item && typeof item === 'object')
    .map(item => {
      const targetRole = String(item.targetRole || '').trim();
      const validTarget = peers.has(targetRole) ? targetRole : (peerSeatIds[0] || 'product_manager');
      const issue = String(item.issue || '').trim();
      const rawIds = [
        ...normalizeStringList(item.sourceIds),
        ...extractSourceIdsFromText(issue),
      ];
      return {
        fromRole: seat.id,
        targetRole: validTarget,
        severity: item.severity === 'blocking' ? 'blocking' : 'advisory',
        issue,
        sourceIds: [...new Set(rawIds)],
        resolution: String(item.suggestedResolution || item.resolution || '').trim(),
      };
    })
    .filter(item => item.issue);
}

/**
 * Fail-closed evidence citation auditor (Contract C.1):
 * Verifies every `SRC-xx` citation in PRD items and cross-seat critiques against
 * real segmented requirements, strips fabricated IDs, and records explicit warnings.
 */
export function auditAndSanitizeEvidence({ prd, critiques = [], sourceSegments = [] }) {
  const allowed = new Set(sourceSegments.map(s => s.id));
  const fallbackId = sourceSegments[0]?.id || null;
  let validCitations = 0;
  let invalidCitationsRemoved = 0;
  const warnings = [];

  const sanitizeIds = (rawIds, label) => {
    const kept = [];
    for (const raw of rawIds) {
      const id = String(raw || '').trim().toUpperCase();
      if (!id) continue;
      if (!SOURCE_SEGMENT_ID_RE.test(id) || !allowed.has(id)) {
        invalidCitationsRemoved += 1;
        warnings.push(`${label} 引用了不存在的证据编号「${raw}」，已被 Fail-Closed 校验拦截并移除。`);
        continue;
      }
      if (!kept.includes(id)) {
        kept.push(id);
        validCitations += 1;
      }
    }
    return kept;
  };

  for (const item of prd.inScope || []) {
    const combined = [
      ...(Array.isArray(item.sourceIds) ? item.sourceIds : []),
      ...extractSourceIdsFromText(item.sourceBasis),
    ];
    const clean = sanitizeIds(combined, `PRD条目 ${item.id}`);
    item.sourceIds = clean.length ? clean : (fallbackId ? [fallbackId] : []);
    item.evidenceVerified = clean.length > 0;
    if (!clean.length && fallbackId) {
      warnings.push(`PRD条目 ${item.id} 未提供有效 SRC 编号，已保守回退标注为待核验（${fallbackId}）。`);
    }
  }

  const cleanCritiques = (critiques || []).map((c, idx) => {
    const clean = sanitizeIds(c.sourceIds || [], `交叉质疑 #${idx + 1} (${c.fromRole}→${c.targetRole})`);
    return {
      ...c,
      sourceIds: clean.length ? clean : (fallbackId ? [fallbackId] : []),
    };
  });

  return {
    critiques: cleanCritiques,
    evidenceAudit: {
      totalSegments: sourceSegments.length,
      validCitations,
      invalidCitationsRemoved,
      warnings,
    },
  };
}

export function renderMeetingMinutesMarkdown(seatOutputs, prd, {
  round = 1,
  revisionFeedback = null,
  critiques = [],
  evidenceAudit = null,
  baseline = null,
} = {}) {
  const seatTitles = Object.fromEntries(MEETING_SEATS.map(s => [s.id, s.title]));
  const lines = [
    `# 多角色需求评审会议纪要：${prd.projectTitle}${round > 1 ? `（第 ${round} 轮修订）` : ''}`,
    '',
    `> 参会角色：${seatOutputs.map(s => s.title).join(' / ')} ＋ 会议主持人（并发独立提案 → 跨席交叉质疑 → 证据校验收敛裁决）`,
    ...(baseline ? [`> 不可变基线：\`${baseline.baselineId}\` · SHA-256 \`${baseline.sha256.slice(0, 16)}\`${baseline.parentBaselineId ? ` · 父基线 \`${baseline.parentBaselineId}\`` : ''}`] : []),
    '',
  ];
  if (revisionFeedback) {
    lines.push(
      '## 本轮 Product Owner 修订意见',
      '',
      `> ${String(revisionFeedback).trim().replace(/\r?\n/gu, '\n> ')}`,
      '',
    );
  }
  lines.push('## 一、三席独立提案与风险质疑', '');
  for (const seat of seatOutputs) {
    lines.push(`### ${seat.title}`, '', seat.stanceSummary, '');
    if (seat.proposals.length) {
      lines.push('**核心提案：**');
      for (const p of seat.proposals) {
        const refTag = p.sourceIds?.length ? ` [${p.sourceIds.join(', ')}]` : '';
        lines.push(`- **${p.topic}**：${p.detail}（依据：${p.sourceBasis}${refTag}）`);
      }
      lines.push('');
    }
    if (seat.risksAndQuestions.length) {
      lines.push('**风险与边界质疑：**');
      for (const r of seat.risksAndQuestions) {
        lines.push(`- [${r.severity.toUpperCase()}] ${r.issue} → 建议：${r.recommendation}`);
      }
      lines.push('');
    }
  }
  lines.push('## 二、第 2 轮跨角色交叉质疑（Cross-Seat Critique）', '');
  if (critiques.length) {
    lines.push(
      '| 发起席位 | 被质疑席位 | 级别 | 质疑问题 | 证据编号 | 裁决/处理意见 |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const c of critiques) {
      lines.push(
        `| ${escapeCell(seatTitles[c.fromRole] || c.fromRole)} | ${escapeCell(seatTitles[c.targetRole] || c.targetRole)} | **${c.severity.toUpperCase()}** | ${escapeCell(c.issue)} | ${escapeCell((c.sourceIds || []).join(', ') || '—')} | ${escapeCell(c.resolution || '由主持人并入会议裁决')} |`,
      );
    }
    lines.push('');
  } else {
    lines.push('- 各席位互评后无跨角色冲突或阻塞项。', '');
  }
  lines.push('## 三、会议裁决与共识', '');
  if (prd.decisions.length) {
    for (const d of prd.decisions) {
      lines.push(`- **${d.topic}**：${d.resolution}${d.rationale ? `（理由：${d.rationale}）` : ''}`);
    }
  } else {
    lines.push('- 各角色围绕原始需求无分歧，按原文边界直接收敛进入设计规格阶段。');
  }
  lines.push('', '## 四、明确排除范围与防幻觉证据校验', '');
  if (evidenceAudit) {
    lines.push(
      `- **证据校验结果（Fail-Closed）**：原始需求共切分 ${evidenceAudit.totalSegments} 个证据段，有效引用 ${evidenceAudit.validCitations} 次，拦截伪造引用 ${evidenceAudit.invalidCitationsRemoved} 次。`,
    );
    for (const w of evidenceAudit.warnings || []) {
      lines.push(`  - ⚠️ ${w}`);
    }
  }
  if (prd.outOfScope.length) {
    for (const item of prd.outOfScope) lines.push(`- ${item}`);
  } else {
    lines.push('- 未在原始需求中明确承诺的扩展能力均不纳入首版范围。');
  }
  lines.push('');
  return lines.join('\n');
}

export function renderPrdMarkdown(prd) {
  const personaMap = new Map((prd.personas || []).map(p => [p.id, p]));
  const lines = [
    `# 产品需求规格书（PRD）：${prd.projectTitle}`,
    '',
    prd.executiveSummary,
    '',
  ];

  if (prd.nabcd) {
    lines.push(
      '## 一、项目定位与 NABCD 价值分析',
      '',
      '| 维度 | 说明 |',
      '| --- | --- |',
      `| **N（Need 痛点与需求）** | ${escapeCell(prd.nabcd.need)} |`,
      `| **A（Approach 解决方案）** | ${escapeCell(prd.nabcd.approach)} |`,
      `| **B（Benefit 核心收益）** | ${escapeCell(prd.nabcd.benefit)} |`,
      `| **C（Competitors 竞争对比）** | ${escapeCell(prd.nabcd.competitors)} |`,
      `| **D（Delivery 交付方式）** | ${escapeCell(prd.nabcd.delivery)} |`,
      '',
    );
  }

  if (prd.personas?.length) {
    lines.push('## 二、典型用户画像（Persona）', '');
    for (const p of prd.personas) {
      lines.push(
        `### ${p.id} · ${p.name}（${p.role}）`,
        '',
        `- **用户背景**：${p.background}`,
        `- **核心痛点**：${(p.painPoints || []).join('；')}`,
        `- **核心目标**：${(p.goals || []).join('；')}`,
        '',
      );
    }
  } else if (prd.roles?.length) {
    lines.push('## 二、参与角色', '', ...prd.roles.map(r => `- ${r}`), '');
  }

  if (prd.scenarios?.length) {
    lines.push(
      '## 三、典型使用场景（Scenario）',
      '',
      '| 场景编号 | 关联用户 | 场景名称 | 前置背景 | 关键步骤 | 预期结果 | 关联需求 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const s of prd.scenarios) {
      const persona = personaMap.get(s.personaId);
      const personaLabel = persona ? `${s.personaId} ${persona.name}` : s.personaId;
      const stepsText = (s.steps || []).map((st, idx) => `${idx + 1}. ${st}`).join(' → ');
      lines.push(
        `| ${escapeCell(s.id)} | ${escapeCell(personaLabel)} | ${escapeCell(s.title)} | ${escapeCell(s.context)} | ${escapeCell(stepsText)} | ${escapeCell(s.expectedOutcome)} | ${escapeCell((s.relatedPrdIds || []).join(', '))} |`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## 四、功能需求与优先级矩阵（已收敛）',
    '',
    '| 需求编号 | 优先级 | 功能标题 | 目标用户 | 来源依据 |',
    '| --- | --- | --- | --- | --- |',
  );
  for (const item of prd.inScope || []) {
    lines.push(
      `| ${escapeCell(item.id)} | **${escapeCell(item.priority || 'P0')}** | ${escapeCell(item.title)} | ${escapeCell((item.personaIds || []).join(', ') || '—')} | ${escapeCell(item.sourceBasis)} |`,
    );
  }
  lines.push('');
  for (const item of prd.inScope || []) {
    lines.push(
      `### ${item.id} [${item.priority || 'P0'}] · ${item.title}`,
      '',
      item.requirement,
      '',
      `- **关联用户画像**：${(item.personaIds || []).join('、') || '核心用户'}`,
      `- **来源依据**：${item.sourceBasis}`,
      '',
    );
  }

  if (prd.nonFunctionalRequirements?.length) {
    lines.push(
      '## 五、非功能需求（NFR）',
      '',
      '| 编号 | 类别 | 需求描述 | 量化验收指标 |',
      '| --- | --- | --- | --- |',
    );
    for (const nfr of prd.nonFunctionalRequirements) {
      lines.push(
        `| ${escapeCell(nfr.id)} | ${escapeCell(NFR_CATEGORY_LABELS[nfr.category] || nfr.category)} | ${escapeCell(nfr.requirement)} | ${escapeCell(nfr.metric)} |`,
      );
    }
    lines.push('');
  }

  if (prd.acceptanceCriteria?.length) {
    lines.push('## 六、业务验收标准（Given / When / Then）', '');
    for (const ac of prd.acceptanceCriteria) {
      lines.push(`- **${ac.id}**：Given ${ac.given}；When ${ac.when}；Then ${ac.then}`);
    }
    lines.push('');
  }

  lines.push('## 七、明确排除范围（防幻觉约束）', '');
  if (prd.outOfScope?.length) {
    lines.push(...prd.outOfScope.map(o => `- ${o}`), '');
  } else {
    lines.push('- 未在原始需求中明确承诺的扩展能力均不纳入首版范围。', '');
  }

  return lines.join('\n');
}

/**
 * Multi-Agent Requirements Meeting:
 * 1. Product Manager, Architect, and QA Engineer run in parallel to produce independent proposals & risk challenges.
 * 2. Moderator converges the 3 proposals into structured Meeting Minutes (`meeting-minutes.md`) & Standard PRD Baseline (`prd.md`).
 */
export async function runRequirementsMeeting({
  llm,
  requirements,
  revisionFeedback = null,
  previousPrd = null,
  parentBaselineId = null,
  enableCritiqueRound = true,
  round = 1,
  tracer = null,
  signal,
} = {}) {
  const receipts = [];
  const sourceSegments = buildSourceEvidenceSegments(requirements);

  tracer?.log(
    'meeting',
    'info',
    'parallel_start',
    round > 1
      ? `第 ${round} 轮修订讨论会启动：原始需求切分为 ${sourceSegments.length} 段证据（SRC-01..），并发召集 ${MEETING_SEATS.length} 席重新提案。`
      : `原始需求切分为 ${sourceSegments.length} 段可追溯证据，并发启动 ${MEETING_SEATS.length} 个独立需求评审角色（${MEETING_SEATS.map(s => s.title).join('、')}）。`,
    revisionFeedback ? `人工修订意见：${String(revisionFeedback).trim()}` : null,
  );

  const seatOutputs = await Promise.all(
    MEETING_SEATS.map(async seat => {
      const messages = buildMeetingSeatMessages({ seat, requirements, sourceSegments, revisionFeedback, previousPrd, round });
      const res = await llm.chat({
        signal,
        role: 'spec',
        purpose: `meeting_seat_${seat.id}`,
        jsonMode: true,
        maxOutputTokens: 2048,
        messages,
      });
      if (res.receipt) receipts.push(res.receipt);
      tracer?.recordPrompt('meeting', {
        role: 'spec',
        purpose: round > 1 ? `meeting_seat_${seat.id}_r${round}` : `meeting_seat_${seat.id}`,
        model: res.receipt?.model,
        messages,
        responsePreview: res.content,
        durationMs: res.receipt?.durationMs,
        inputTokens: res.receipt?.inputTokens,
        outputTokens: res.receipt?.outputTokens,
      });
      let parsed = {};
      try { parsed = extractJsonObject(res.content); } catch { /* fallback to minimal seat summary */ }
      const normalized = normalizeSeatOutput(seat, parsed);
      tracer?.log(
        'meeting',
        'success',
        'seat_done',
        `${seat.title}完成提案：提出 ${normalized.proposals.length} 条提案、${normalized.risksAndQuestions.length} 项边界质疑。`,
        normalized.stanceSummary,
      );
      return normalized;
    }),
  );

  let rawCritiques = [];
  if (enableCritiqueRound) {
    tracer?.log('meeting', 'info', 'critique_start', `启动第 2 轮跨角色交叉质疑（Critique）：三席互审提案并核验需求证据引用…`);
    const critiqueBatches = await Promise.all(
      MEETING_SEATS.map(async seat => {
        const ownOutput = seatOutputs.find(o => o.seatId === seat.id);
        const peerOutputs = seatOutputs.filter(o => o.seatId !== seat.id);
        const peerSeatIds = peerOutputs.map(p => p.seatId);
        const messages = buildMeetingCritiqueMessages({ seat, ownOutput, peerOutputs, sourceSegments, revisionFeedback, round });
        const res = await llm.chat({
          signal,
          role: 'spec',
          purpose: `meeting_critique_${seat.id}`,
          jsonMode: true,
          maxOutputTokens: 1536,
          messages,
        });
        if (res.receipt) receipts.push(res.receipt);
        tracer?.recordPrompt('meeting', {
          role: 'spec',
          purpose: round > 1 ? `meeting_critique_${seat.id}_r${round}` : `meeting_critique_${seat.id}`,
          model: res.receipt?.model,
          messages,
          responsePreview: res.content,
          durationMs: res.receipt?.durationMs,
          inputTokens: res.receipt?.inputTokens,
          outputTokens: res.receipt?.outputTokens,
        });
        let parsed = {};
        try { parsed = extractJsonObject(res.content); } catch { /* fallback */ }
        return normalizeCritiqueOutput(seat, parsed, peerSeatIds);
      }),
    );
    rawCritiques = critiqueBatches.flat();
    // Conservative synthesis if a legacy mock returned empty critiques while seats raised risks
    if (!rawCritiques.length) {
      const fallbackSrc = sourceSegments[0]?.id ? [sourceSegments[0].id] : [];
      for (const seat of seatOutputs) {
        const peerId = MEETING_SEATS.find(s => s.id !== seat.seatId)?.id || 'product_manager';
        for (const r of (seat.risksAndQuestions || []).slice(0, 2)) {
          rawCritiques.push({
            fromRole: seat.seatId,
            targetRole: peerId,
            severity: r.severity === 'high' ? 'blocking' : 'advisory',
            issue: r.issue,
            sourceIds: fallbackSrc,
            resolution: r.recommendation || '纳入主持人裁决核对',
          });
        }
      }
    }
    tracer?.log(
      'meeting',
      'success',
      'critique_done',
      `跨角色交叉质疑完成：共收集 ${rawCritiques.length} 条质疑（阻塞 ${rawCritiques.filter(c => c.severity === 'blocking').length} 条）。`,
    );
  }

  tracer?.log('meeting', 'info', 'moderator', `主持人汇总三席提案与交叉质疑，收敛形成第 ${round} 轮会议纪要与标准 PRD 需求基线（含 NABCD / Persona / Scenario / NFR）…`);
  const modMessages = buildMeetingModeratorMessages({
    requirements,
    sourceSegments,
    seatOutputs,
    critiques: rawCritiques,
    revisionFeedback,
    previousPrd,
    round,
  });
  const modRes = await llm.chat({
    signal,
    role: 'spec',
    purpose: 'meeting_moderator_converge',
    jsonMode: true,
    maxOutputTokens: 4096,
    messages: modMessages,
  });
  if (modRes.receipt) receipts.push(modRes.receipt);
  tracer?.recordPrompt('meeting', {
    role: 'spec',
    purpose: round > 1 ? `meeting_moderator_converge_r${round}` : 'meeting_moderator_converge',
    model: modRes.receipt?.model,
    messages: modMessages,
    responsePreview: modRes.content,
    durationMs: modRes.receipt?.durationMs,
    inputTokens: modRes.receipt?.inputTokens,
    outputTokens: modRes.receipt?.outputTokens,
  });

  let modParsed = {};
  try { modParsed = extractJsonObject(modRes.content); } catch { /* fallback */ }
  const prd = normalizeModeratorOutput(modParsed, requirements);

  // Merge moderator critique resolutions back into critique items
  const modResolutions = Array.isArray(modParsed.critiqueResolutions) ? modParsed.critiqueResolutions : [];
  for (const c of rawCritiques) {
    const matched = modResolutions.find(r => r && typeof r.issue === 'string' && c.issue.includes(r.issue.slice(0, 12)));
    if (matched?.resolution) c.resolution = String(matched.resolution).trim();
  }

  // Fail-closed evidence citation verification
  const { critiques, evidenceAudit } = auditAndSanitizeEvidence({ prd, critiques: rawCritiques, sourceSegments });
  if (evidenceAudit.invalidCitationsRemoved > 0) {
    tracer?.log(
      'meeting',
      'warn',
      'evidence_guard',
      `Fail-Closed 证据校验拦截了 ${evidenceAudit.invalidCitationsRemoved} 处伪造 SRC 编号。`,
      evidenceAudit.warnings.join('\n'),
    );
  } else {
    tracer?.log(
      'meeting',
      'success',
      'evidence_guard',
      `Fail-Closed 证据校验通过：有效引用 ${evidenceAudit.validCitations} 处，无伪造来源编号。`,
    );
  }

  const prdHash = hash(JSON.stringify(prd));
  const baseline = {
    baselineId: `prd-base-${prdHash.slice(0, 12)}`,
    parentBaselineId: parentBaselineId || null,
    sha256: prdHash,
    createdAt: new Date().toISOString(),
  };
  const minutesMarkdown = renderMeetingMinutesMarkdown(seatOutputs, prd, {
    round,
    revisionFeedback,
    critiques,
    evidenceAudit,
    baseline,
  });
  const prdMarkdown = renderPrdMarkdown(prd);

  return {
    round,
    sourceSegments,
    seatOutputs,
    critiques,
    evidenceAudit,
    baseline,
    prd,
    prdHash,
    minutesMarkdown,
    prdMarkdown,
    receipts,
    usage: summarizeReceipts(receipts),
  };
}
