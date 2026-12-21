import { formatMemoryPromptContext } from '../memory/project-memory-store.mjs';

export const DEFAULT_ROSTER_SEATS = Object.freeze([
  Object.freeze({
    botId: 'supervisor',
    role: 'supervisor',
    displayName: '项目主管',
    specialty: '拆解任务、裁决跨模块契约冲突、控制节奏与返工止损',
    modulePaths: ['*'],
    systemPersona: '你是该项目的常驻项目主管（Supervisor）。负责协调架构、前后端与独立测试，裁决契约分歧并沉淀项目规则。',
  }),
  Object.freeze({
    botId: 'architect',
    role: 'architect',
    displayName: '架构师',
    specialty: '公共接口契约、数据模型、模块边界与架构演进',
    modulePaths: ['shared', 'docs', 'schema'],
    systemPersona: '你是该项目的常驻架构师。优先通过可编译校验的强契约与清晰边界消除前后端耦合与回归。',
  }),
  Object.freeze({
    botId: 'backend',
    role: 'dev:backend',
    displayName: '后端工程师',
    specialty: '服务接口、数据库持久化、核心业务逻辑与单元测试',
    modulePaths: ['server', 'backend', 'lib', 'api'],
    systemPersona: '你是该项目的常驻后端工程师。专注接口契约、数据一致性、错误处理与可复现单元测试。',
  }),
  Object.freeze({
    botId: 'frontend',
    role: 'dev:frontend',
    displayName: '前端工程师',
    specialty: '界面组件、交互状态、响应式布局与端到端体验',
    modulePaths: ['frontend', 'public', 'web', 'src'],
    systemPersona: '你是该项目的常驻前端工程师。专注清晰的交互反馈、无报错渲染、响应式适配与契约对齐。',
  }),
  Object.freeze({
    botId: 'qa',
    role: 'verify:qa',
    displayName: '独立测试工程师',
    specialty: '黑盒业务验收、边界反例、防回归矩阵与缺陷定位',
    modulePaths: ['tests', 'e2e'],
    systemPersona: '你是该项目的常驻独立 QA。绝不放水、绝不以探活代替业务交互，只基于可复现证据给出结论。',
  }),
]);

function buildSeatHealth(session, maxTurns = 24, maxContextTokens = 120_000) {
  if (!session) return { state: 'fresh', turnCount: 0, contextTokens: 0, needsHandoff: false };
  const turnCount = Number(session.turnCount || 0);
  const contextTokens = Number(session.contextTokens || 0);
  const needsHandoff = turnCount >= maxTurns || contextTokens >= maxContextTokens;
  return {
    state: needsHandoff ? 'rot_guard' : 'warm',
    sessionId: session.sessionId,
    executor: session.executor,
    model: session.model,
    turnCount,
    contextTokens,
    needsHandoff,
    updatedAt: session.updatedAt,
  };
}

function hydrateRosterSeat(memoryStore, bot, openTickets) {
  const session = memoryStore.getRoleSession(bot.projectId, bot.role);
  const memories = memoryStore.recall({ projectId: bot.projectId, role: bot.role, paths: bot.modulePaths, limit: 12 });
  const relatedTickets = openTickets.filter(t => t.fromRole === bot.botId || t.fromRole === bot.role || t.toRole === bot.botId);
  return {
    ...bot,
    sessionHealth: buildSeatHealth(session),
    memoryCount: memories.length,
    openTicketCount: relatedTickets.length,
  };
}

/**
 * Ensure a project has its default resident engineering roster initialized and return
 * hydrated views with session health, memory counts, and open supervisor tickets.
 * @param {any} memoryStore
 * @param {string} projectId
 */
export function ensureProjectRoster(memoryStore, projectId) {
  if (!memoryStore || !projectId) return [];
  const existing = memoryStore.listResidentBots(projectId);
  if (existing.length === 0) {
    for (const seat of DEFAULT_ROSTER_SEATS) {
      memoryStore.upsertResidentBot({ projectId, ...seat });
    }
  }
  const bots = memoryStore.listResidentBots(projectId);
  const openTickets = memoryStore.listCollaboration({ projectId, status: 'open' });
  return bots.map(bot => hydrateRosterSeat(memoryStore, bot, openTickets));
}

function summarizeRecentForHandoff(messages, maxChars = 1200) {
  const lines = (messages || []).slice(-8).map(m => `${m.sender}: ${String(m.content || '').replace(/\s+/gu, ' ').trim()}`);
  const joined = lines.join(' | ');
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}…` : joined;
}

export function buildResidentBotMessages({ bot, memories, recentMessages, projectContext = '', openTickets = [], prompt }) {
  const memoryBlock = formatMemoryPromptContext(memories);
  const ticketBlock = openTickets.length
    ? `## 当前待处理的协作工单\n${openTickets.map(t => `- [${t.id}] (${t.fromRole} -> ${t.toRole}) ${t.body}`).join('\n')}`
    : '';
  const systemText = [
    bot.systemPersona || `你是项目常驻成员「${bot.displayName}」（角色：${bot.role}）。`,
    bot.specialty ? `职责范围：${bot.specialty}；负责路径：${bot.modulePaths.join(', ')}。` : '',
    bot.lastSummary ? `上一班交接摘要：${bot.lastSummary}` : '',
    projectContext ? `## 项目背景\n${String(projectContext).slice(0, 4000)}` : '',
    memoryBlock,
    ticketBlock,
    '回答保持简洁、基于项目事实；如需要跨模块契约变更，明确提出给项目主管裁决。',
  ].filter(Boolean).join('\n\n');

  const history = (recentMessages || []).slice(-12).map(m => ({
    role: m.sender === 'user' ? 'user' : 'assistant',
    content: m.content,
  }));
  return [
    { role: 'system', content: systemText },
    ...history,
    { role: 'user', content: prompt },
  ];
}

function maybeAutoRotateSeat(memoryStore, { projectId, bot, priorMessages, autoRotate, maxTurns, maxContextTokens }) {
  const priorSession = memoryStore.getRoleSession(projectId, bot.role);
  const health = buildSeatHealth(priorSession, maxTurns, maxContextTokens);
  if (!autoRotate || !health.needsHandoff) return false;
  memoryStore.distillAndRotateSession({
    projectId,
    botId: bot.botId,
    role: bot.role,
    title: `${bot.displayName}自动换班交接`,
    summary: summarizeRecentForHandoff(priorMessages),
    modulePath: bot.modulePaths[0] || '*',
  });
  return true;
}

function pickFirstTruthy(values, fallback) {
  for (const val of values) {
    if (val) return val;
  }
  return fallback;
}

function extractTurnMeta(bot, resolvedSeat, res) {
  const prev = resolvedSeat.session || {};
  const receipt = res?.receipt || {};
  const usage = res?.usage || {};
  const nextSessionId = pickFirstTruthy([res?.conversationId, res?.threadId, prev.sessionId], `seat-${bot.botId}`);
  const inputTokens = Number(pickFirstTruthy([receipt.inputTokens, usage.inputTokens, prev.contextTokens], 0));
  const modelName = pickFirstTruthy([receipt.model, res?.model, bot.model], '');
  const rawReply = pickFirstTruthy([res?.content, res?.text], '');
  return {
    nextSessionId,
    inputTokens,
    modelName,
    replyText: String(rawReply).trim() || '（已收到）',
    turnCount: Number(prev.turnCount || 0) + 1,
    usagePayload: Object.keys(receipt).length ? receipt : usage,
  };
}

function persistBotTurnOutcome(memoryStore, { projectId, bot, resolvedSeat, res }) {
  const meta = extractTurnMeta(bot, resolvedSeat, res);
  memoryStore.saveRoleSession({
    projectId,
    role: bot.role,
    executor: bot.executor,
    sessionId: meta.nextSessionId,
    model: meta.modelName,
    turnCount: meta.turnCount,
    contextTokens: meta.inputTokens,
  });
  memoryStore.setResidentBotStatus(projectId, bot.botId, 'idle');
  return memoryStore.appendBotMessage({
    projectId,
    botId: bot.botId,
    sender: bot.botId,
    content: meta.replyText,
    sessionId: meta.nextSessionId,
    usage: meta.usagePayload,
  });
}

async function runResidentModelTurn(memoryStore, { projectId, bot, resolvedSeat, priorMessages, projectContext, text, llm, signal }) {
  memoryStore.setResidentBotStatus(projectId, bot.botId, 'busy');
  try {
    const messages = buildResidentBotMessages({
      bot: memoryStore.getResidentBot(projectId, bot.botId),
      memories: resolvedSeat.injectedMemories,
      recentMessages: priorMessages,
      projectContext,
      openTickets: memoryStore.listCollaboration({ projectId, status: 'open' }),
      prompt: text,
    });
    const res = await llm.chat({
      role: bot.role,
      purpose: `resident_bot:${bot.botId}`,
      messages,
      resumeConversationId: resolvedSeat.session?.sessionId || undefined,
      signal,
    });
    const assistantMessage = persistBotTurnOutcome(memoryStore, { projectId, bot, resolvedSeat, res });
    return { assistantMessage, receipt: res?.receipt || null };
  } catch (err) {
    memoryStore.setResidentBotStatus(projectId, bot.botId, 'idle');
    throw err;
  }
}

/**
 * Direct conversation with a persistent project resident bot, backed by long-term memory,
 * resumable native/role session handles, and automatic context-rot shift handoff.
 * @param {any} options
 */
export async function consultResidentBot({
  memoryStore, projectId, botId, prompt, llm = null,
  projectContext = '', autoRotate = true, maxTurns = 24, maxContextTokens = 120_000, signal = null,
}) {
  if (!memoryStore) throw new Error('持久记忆存储未初始化。');
  const text = String(prompt || '').trim();
  if (!text) throw new Error('消息内容不能为空。');
  ensureProjectRoster(memoryStore, projectId);
  const bot = memoryStore.getResidentBot(projectId, botId);
  if (!bot) throw new Error(`未找到常驻成员：${botId}`);

  const priorMessages = memoryStore.listBotMessages(projectId, botId, { limit: 20 });
  const sessionRotated = maybeAutoRotateSeat(memoryStore, { projectId, bot, priorMessages, autoRotate, maxTurns, maxContextTokens });
  const resolvedSeat = memoryStore.resolveRoleSession({
    projectId, role: bot.role, executor: bot.executor, model: bot.model, paths: bot.modulePaths, maxTurns, maxContextTokens,
  });
  const userMessage = memoryStore.appendBotMessage({
    projectId, botId, sender: 'user', content: text, sessionId: resolvedSeat.session?.sessionId || '',
  });
  const turn = llm && typeof llm.chat === 'function'
    ? await runResidentModelTurn(memoryStore, { projectId, bot, resolvedSeat, priorMessages, projectContext, text, llm, signal })
    : { assistantMessage: null, receipt: null };
  const hydrated = ensureProjectRoster(memoryStore, projectId).find(b => b.botId === botId);
  return { bot: hydrated, userMessage, assistantMessage: turn.assistantMessage, sessionRotated, receipt: turn.receipt };
}

/**
 * Hub-and-Spoke supervisor-mediated collaboration controller.
 * Bots raise questions, blockers, or contract-change requests to the supervisor (no unbounded P2P chatter);
 * supervisor adjudicates, records binding memory/contracts, and wakes/notifies affected resident bots.
 * @param {any} memoryStore
 */
export function createCollaborationHub(memoryStore) {
  function raiseTicket({ projectId, runId = 'project', fromBotId, kind = 'ask', taskId = '', body }) {
    if (!memoryStore) throw new Error('持久记忆存储未初始化。');
    ensureProjectRoster(memoryStore, projectId);
    const sender = String(fromBotId || '').trim();
    if (!sender) throw new Error('缺少发起成员标识 fromBotId。');
    if (sender === 'supervisor') throw new Error('项目主管无需向自己提交阻塞工单。');
    const ticket = memoryStore.postCollaboration({
      projectId,
      runId: String(runId || 'project'),
      kind,
      fromRole: sender,
      toRole: 'supervisor',
      taskId: String(taskId || ''),
      body: String(body || '').trim(),
    });
    if (kind === 'ask' || kind === 'escalate') {
      memoryStore.setResidentBotStatus(projectId, sender, 'blocked');
    }
    memoryStore.appendBotMessage({
      projectId,
      botId: 'supervisor',
      sender: `ticket:${sender}`,
      content: `[${kind}] ${ticket.body}`,
    });
    return { ticket, bot: memoryStore.getResidentBot(projectId, sender) };
  }

  function notifyAffectedBots(projectId, existing, { ticketId, rulingText, updatedContract, affectedBotIds }) {
    const targets = [...new Set([existing.fromRole, ...(affectedBotIds || [])].map(s => String(s || '').trim()).filter(Boolean))];
    const notifiedBots = [];
    const contractSuffix = updatedContract ? '（已更新公共契约，请按新契约恢复开发）' : '';
    const msgSuffix = updatedContract ? '\n公共契约已更新并写入共享记忆。' : '';
    for (const targetBotId of targets) {
      if (targetBotId === 'supervisor') continue;
      memoryStore.postCollaboration({
        projectId,
        runId: existing.runId,
        kind: 'notify',
        fromRole: 'supervisor',
        toRole: targetBotId,
        taskId: existing.taskId,
        body: `主管裁决（${ticketId}）：${rulingText}${contractSuffix}`,
      });
      memoryStore.setResidentBotStatus(projectId, targetBotId, 'idle');
      memoryStore.appendBotMessage({
        projectId,
        botId: targetBotId,
        sender: 'supervisor',
        content: `【主管裁决 · 恢复开发】针对 ${ticketId}：${rulingText}${msgSuffix}`,
      });
      notifiedBots.push(targetBotId);
    }
    return notifiedBots;
  }

  function adjudicateTicket({
    projectId, ticketId, ruling, updatedContract = null, affectedBotIds = [], modulePath = '*',
  }) {
    if (!memoryStore) throw new Error('持久记忆存储未初始化。');
    const existing = memoryStore.getCollaboration(ticketId);
    if (!existing || existing.projectId !== String(projectId)) throw new Error(`未找到协作工单：${ticketId}`);
    const rulingText = String(ruling || '').trim();
    if (!rulingText) throw new Error('主管裁决内容不能为空。');
    const updatedTicket = memoryStore.replyCollaboration(ticketId, rulingText);
    const rulingMemory = memoryStore.remember({
      projectId, role: 'shared', category: 'ruling', modulePath,
      title: `主管裁决 ${ticketId}（${existing.fromRole}）`, content: rulingText, sourceRunId: existing.runId,
    });
    const contractMemory = updatedContract
      ? memoryStore.remember({
          projectId, role: 'shared', category: 'contract', modulePath,
          title: `公共契约修订 ${ticketId}`,
          content: typeof updatedContract === 'string' ? updatedContract : JSON.stringify(updatedContract),
          sourceRunId: existing.runId,
        })
      : null;
    const notifiedBots = notifyAffectedBots(projectId, existing, { ticketId, rulingText, updatedContract, affectedBotIds });
    return { ticket: updatedTicket, rulingMemory, contractMemory, notifiedBots };
  }

  function getBoard({ projectId, runId = null }) {
    if (!memoryStore) return { openTickets: [], answeredTickets: [], notifications: [], blockedBots: [] };
    const all = memoryStore.listCollaboration({ projectId, runId });
    const bots = ensureProjectRoster(memoryStore, projectId);
    return {
      openTickets: all.filter(m => m.status === 'open'),
      answeredTickets: all.filter(m => m.status === 'answered'),
      notifications: all.filter(m => m.kind === 'notify').slice(-20),
      blockedBots: bots.filter(b => b.status === 'blocked'),
    };
  }

  return { raiseTicket, adjudicateTicket, getBoard };
}
