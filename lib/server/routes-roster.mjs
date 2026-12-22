import { HttpError } from '../core/documents.mjs';
import { readJson, requireLocalExecutionRequest, respond } from './http-utils.mjs';
import {
  consultResidentBot,
  createCollaborationHub,
  ensureProjectRoster,
} from '../agentic/roster/resident-bots.mjs';
import {
  readBotMarkdownBundle,
  syncProjectBotsMarkdown,
  writeBotMarkdownBundle,
} from '../agentic/memory/bot-markdown-sync.mjs';

function mapBotRoleToLlmRole(botRole) {
  if (botRole === 'supervisor' || botRole === 'architect') return 'spec';
  if (botRole === 'verify:qa' || botRole === 'qa') return 'verification';
  return 'coding';
}

function buildProjectContextSnippet(project) {
  const name = project?.name || '未命名项目';
  const source = String(project?.source?.content || '').trim().slice(0, 3000);
  return `项目名称：${name}\n需求摘要：\n${source || '（暂无需求原文）'}`;
}

function handleGetRoster({ response, store, memoryStore, projectId }) {
  store.get(projectId);
  if (!memoryStore) {
    respond(response, 200, { bots: [], board: { openTickets: [], answeredTickets: [], notifications: [], blockedBots: [] } });
    return true;
  }
  const bots = ensureProjectRoster(memoryStore, projectId);
  const board = createCollaborationHub(memoryStore).getBoard({ projectId });
  respond(response, 200, { bots, board });
  return true;
}

async function handleUpsertRoster({ request, response, server, store, memoryStore, projectId }) {
  store.get(projectId);
  requireLocalExecutionRequest(request, server);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const body = await readJson(request);
  const botId = String(body.botId || '').trim();
  if (!botId || !/^[a-z0-9_-]{2,32}$/u.test(botId)) {
    throw new HttpError(400, '请提供有效的常驻成员 ID（2–32 位小写字母、数字、下划线或短横线）。');
  }
  ensureProjectRoster(memoryStore, projectId);
  const bot = memoryStore.upsertResidentBot({
    projectId,
    botId,
    role: String(body.role || `bot:${botId}`).trim(),
    displayName: String(body.displayName || botId).trim(),
    specialty: String(body.specialty || '').trim(),
    modulePaths: Array.isArray(body.modulePaths) ? body.modulePaths : ['*'],
    executor: String(body.executor || 'codex').trim(),
    model: String(body.model || '').trim(),
    systemPersona: String(body.systemPersona || '').trim(),
    status: String(body.status || 'idle').trim(),
  });
  respond(response, 200, { bot, bots: ensureProjectRoster(memoryStore, projectId) });
  return true;
}

function handleGetBotMessages({ response, store, memoryStore, projectId, botId }) {
  store.get(projectId);
  if (!memoryStore) {
    respond(response, 200, { bot: null, messages: [], memories: [] });
    return true;
  }
  const bots = ensureProjectRoster(memoryStore, projectId);
  const bot = bots.find(b => b.botId === botId) || null;
  if (!bot) throw new HttpError(404, `未找到常驻成员：${botId}`);
  const messages = memoryStore.listBotMessages(projectId, botId, { limit: 60 });
  const memories = memoryStore.recall({ projectId, role: bot.role, paths: bot.modulePaths, limit: 20 });
  respond(response, 200, { bot, messages, memories });
  return true;
}

async function handleBotChat({ request, response, server, store, memoryStore, resolveWorkflowLlm, projectId, botId }) {
  const project = store.get(projectId);
  requireLocalExecutionRequest(request, server);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const body = await readJson(request);
  const prompt = String(body.prompt || body.text || '').trim();
  if (!prompt) throw new HttpError(400, '消息内容不能为空。');

  const recordOnly = body.recordOnly === true;
  if (!recordOnly && body.confirmed !== true) {
    throw new HttpError(400, '调用模型与常驻成员对话需要明确确认（confirmed: true），或设置 recordOnly: true 仅记录指令。');
  }
  ensureProjectRoster(memoryStore, projectId);
  const bot = memoryStore.getResidentBot(projectId, botId);
  if (!bot) throw new HttpError(404, `未找到常驻成员：${botId}`);

  let llm = null;
  if (!recordOnly) {
    const llmRole = mapBotRoleToLlmRole(bot.role);
    const pseudoRun = body.modelSelection ? { projectId, id: `roster-${botId}`, modelSelection: body.modelSelection } : null;
    llm = resolveWorkflowLlm(llmRole, pseudoRun, { nodeId: `roster_${botId}` });
  }
  const result = await consultResidentBot({
    memoryStore,
    projectId,
    botId,
    prompt,
    llm,
    projectContext: buildProjectContextSnippet(project),
    autoRotate: body.autoRotate !== false,
  });
  respond(response, 200, result);
  return true;
}

async function handleBotHandoff({ request, response, server, store, memoryStore, projectId, botId }) {
  store.get(projectId);
  requireLocalExecutionRequest(request, server);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const body = await readJson(request);
  ensureProjectRoster(memoryStore, projectId);
  const bot = memoryStore.getResidentBot(projectId, botId);
  if (!bot) throw new HttpError(404, `未找到常驻成员：${botId}`);
  const summary = String(body.summary || '').trim() || `手动触发 ${bot.displayName} 换班交接并清理上下文线程。`;
  const rotated = memoryStore.distillAndRotateSession({
    projectId,
    botId,
    role: bot.role,
    title: String(body.title || `${bot.displayName}换班交接摘要`).trim(),
    summary,
    category: body.category || 'adr',
    modulePath: bot.modulePaths[0] || '*',
  });
  respond(response, 200, { ...rotated, bots: ensureProjectRoster(memoryStore, projectId) });
  return true;
}

function handleGetCollaboration({ response, store, memoryStore, projectId, url }) {
  store.get(projectId);
  if (!memoryStore) {
    respond(response, 200, { openTickets: [], answeredTickets: [], notifications: [], blockedBots: [] });
    return true;
  }
  const runId = url?.searchParams?.get('runId') || null;
  const board = createCollaborationHub(memoryStore).getBoard({ projectId, runId });
  respond(response, 200, board);
  return true;
}

async function handleRaiseTicket({ request, response, server, store, memoryStore, projectId }) {
  store.get(projectId);
  requireLocalExecutionRequest(request, server);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const body = await readJson(request);
  const hub = createCollaborationHub(memoryStore);
  const out = hub.raiseTicket({
    projectId,
    runId: body.runId || 'project',
    fromBotId: body.fromBotId || body.fromRole,
    kind: body.kind || 'ask',
    taskId: body.taskId || '',
    body: body.body || '',
  });
  respond(response, 201, { ...out, board: hub.getBoard({ projectId }) });
  return true;
}

async function handleAdjudicateTicket({ request, response, server, store, memoryStore, projectId, ticketId }) {
  store.get(projectId);
  requireLocalExecutionRequest(request, server);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const body = await readJson(request);
  const hub = createCollaborationHub(memoryStore);
  const out = hub.adjudicateTicket({
    projectId,
    ticketId,
    ruling: body.ruling || '',
    updatedContract: body.updatedContract || null,
    affectedBotIds: Array.isArray(body.affectedBotIds) ? body.affectedBotIds : [],
    modulePath: body.modulePath || '*',
  });
  respond(response, 200, { ...out, board: hub.getBoard({ projectId }) });
  return true;
}

async function handleSyncRosterMarkdown({ request, response, server, store, memoryStore, projectId }) {
  const project = store.get(projectId);
  requireLocalExecutionRequest(request, server);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const body = await readJson(request);
  const repoRoot = String(body.repoRoot || project?.targetRepoPath || '').trim();
  if (!repoRoot) throw new HttpError(400, '同步 .taskflow/bots/*.md 需要提供项目本地目录（repoRoot）。');
  const out = await syncProjectBotsMarkdown({
    memoryStore,
    projectId,
    repoRoot,
    direction: String(body.direction || 'bidirectional'),
    botIds: Array.isArray(body.botIds) ? body.botIds : null,
  });
  respond(response, 200, { ...out, bots: ensureProjectRoster(memoryStore, projectId) });
  return true;
}

async function handleGetBotMarkdown({ response, store, memoryStore, projectId, botId, url }) {
  const project = store.get(projectId);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const repoRoot = String(url?.searchParams?.get('repoRoot') || project?.targetRepoPath || '').trim() || null;
  const bundle = await readBotMarkdownBundle({ memoryStore, projectId, botId, repoRoot });
  respond(response, 200, bundle);
  return true;
}

async function handlePutBotMarkdown({ request, response, server, store, memoryStore, projectId, botId }) {
  const project = store.get(projectId);
  requireLocalExecutionRequest(request, server);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const body = await readJson(request);
  const repoRoot = String(body.repoRoot || project?.targetRepoPath || '').trim() || null;
  const out = await writeBotMarkdownBundle({
    memoryStore,
    projectId,
    botId,
    repoRoot,
    soulMarkdown: typeof body.soulMarkdown === 'string' ? body.soulMarkdown : null,
    memoryMarkdown: typeof body.memoryMarkdown === 'string' ? body.memoryMarkdown : null,
  });
  respond(response, 200, { ...out, bots: ensureProjectRoster(memoryStore, projectId) });
  return true;
}

const BOT_SUBROUTE_HANDLERS = {
  'GET:messages': handleGetBotMessages,
  'POST:chat': handleBotChat,
  'POST:handoff': handleBotHandoff,
  'GET:markdown': handleGetBotMarkdown,
  'PUT:markdown': handlePutBotMarkdown,
};

function parseMentionedBotIds(prompt, explicitMentions, bots) {
  const validIds = new Set(bots.map(b => b.botId));
  const picked = [];
  const addId = id => { if (validIds.has(id) && !picked.includes(id)) picked.push(id); };
  if (Array.isArray(explicitMentions)) {
    for (const raw of explicitMentions) {
      const token = String(raw || '').trim();
      if (token === 'all' || token === '全体') bots.forEach(b => addId(b.botId));
      else addId(token);
    }
  }
  const text = String(prompt || '');
  if (/@(?:all|全体|所有人)(?:\s|$|[，。！？,:：])/iu.test(text)) {
    bots.forEach(b => addId(b.botId));
  }
  for (const bot of bots) {
    if (text.includes(`@${bot.botId}`) || text.includes(`@${bot.displayName}`)) addId(bot.botId);
  }
  return picked.length ? picked : (bots.some(b => b.botId === 'supervisor') ? ['supervisor'] : bots.slice(0, 1).map(b => b.botId));
}

function handleGetGroupRoom({ response, store, memoryStore, projectId, url }) {
  store.get(projectId);
  const roomId = String(url?.searchParams?.get('roomId') || 'default').trim() || 'default';
  if (!memoryStore) {
    respond(response, 200, { roomId, bots: [], messages: [] });
    return true;
  }
  const bots = ensureProjectRoster(memoryStore, projectId);
  const messages = memoryStore.listGroupMessages(projectId, { roomId, limit: 120 });
  respond(response, 200, { roomId, bots, messages });
  return true;
}

function formatGroupHistoryContext(messages, relayReplies) {
  const recent = [...messages.slice(-8), ...relayReplies];
  if (!recent.length) return '';
  return [
    '## 群聊近期讨论记录（请结合其他成员观点，聚焦你的职责简洁回应）',
    ...recent.map(m => `- ${m.senderName}（${m.senderId}）：${String(m.content || '').slice(0, 600)}`),
  ].join('\n');
}

async function dispatchGroupReplies({
  memoryStore, resolveWorkflowLlm, project, projectId, roomId, prompt, body, bots, targetIds, history, userMessage,
}) {
  const replies = [];
  const projectSnippet = buildProjectContextSnippet(project);
  for (const botId of targetIds) {
    const bot = bots.find(b => b.botId === botId);
    if (!bot) continue;
    const llmRole = mapBotRoleToLlmRole(bot.role);
    const pseudoRun = body.modelSelection ? { projectId, id: `group-${roomId}-${botId}`, modelSelection: body.modelSelection } : null;
    const llm = resolveWorkflowLlm(llmRole, pseudoRun, { nodeId: `group_${botId}` });
    const groupContext = `${projectSnippet}\n\n${formatGroupHistoryContext(history, replies)}`;
    const res = await consultResidentBot({
      memoryStore, projectId, botId, prompt, llm, projectContext: groupContext, autoRotate: true,
    });
    if (res.assistantMessage?.content) {
      replies.push(memoryStore.appendGroupMessage({
        projectId, roomId, senderType: 'bot', senderId: bot.botId, senderName: bot.displayName,
        content: res.assistantMessage.content, mentions: [], replyToId: userMessage.id,
        usage: res.assistantMessage.usage || {},
      }));
    }
  }
  return replies;
}

async function handleGroupChat({ request, response, server, store, memoryStore, resolveWorkflowLlm, projectId }) {
  const project = store.get(projectId);
  requireLocalExecutionRequest(request, server);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const body = await readJson(request);
  const prompt = String(body.prompt || body.text || '').trim();
  if (!prompt) throw new HttpError(400, '群聊消息不能为空。');
  const roomId = String(body.roomId || 'default').trim() || 'default';
  const recordOnly = body.recordOnly === true;
  if (!recordOnly && body.confirmed !== true) {
    throw new HttpError(400, '群聊调用模型接力回复需要明确确认（confirmed: true），或启用 recordOnly 仅记录讨论。');
  }
  const bots = ensureProjectRoster(memoryStore, projectId);
  const targetIds = parseMentionedBotIds(prompt, body.mentions, bots);
  const history = memoryStore.listGroupMessages(projectId, { roomId, limit: 40 });
  const userMessage = memoryStore.appendGroupMessage({
    projectId, roomId, senderType: 'user', senderId: 'user', senderName: '你',
    content: prompt, mentions: targetIds,
  });
  const replies = recordOnly
    ? []
    : await dispatchGroupReplies({
      memoryStore, resolveWorkflowLlm, project, projectId, roomId, prompt, body, bots, targetIds, history, userMessage,
    });
  respond(response, 200, {
    roomId,
    userMessage,
    replies,
    messages: memoryStore.listGroupMessages(projectId, { roomId, limit: 120 }),
    bots: ensureProjectRoster(memoryStore, projectId),
  });
  return true;
}

async function handleGroupDistill({ request, response, server, store, memoryStore, projectId }) {
  store.get(projectId);
  requireLocalExecutionRequest(request, server);
  if (!memoryStore) throw new HttpError(503, '持久记忆存储未初始化。');
  const body = await readJson(request);
  const roomId = String(body.roomId || 'default').trim() || 'default';
  const title = String(body.title || '群聊协作决议摘要').trim();
  const category = ['adr', 'contract', 'pitfall', 'convention', 'ruling'].includes(body.category) ? body.category : 'adr';
  const messages = memoryStore.listGroupMessages(projectId, { roomId, limit: 20 });
  const summary = String(body.summary || '').trim()
    || messages.slice(-8).map(m => `${m.senderName}: ${m.content.slice(0, 200)}`).join('\n');
  if (!summary) throw new HttpError(400, '当前群聊没有可沉淀的讨论内容。');
  const memory = memoryStore.remember({
    projectId, role: 'shared', category, modulePath: String(body.modulePath || '*'), title, content: summary,
  });
  respond(response, 201, { memory });
  return true;
}

function routeGroupSubpath(ctx, segments, method) {
  if (segments.length === 5 && method === 'GET') return handleGetGroupRoom(ctx);
  if (segments.length === 6 && method === 'POST') {
    if (segments[5] === 'chat') return handleGroupChat(ctx);
    if (segments[5] === 'distill') return handleGroupDistill(ctx);
  }
  return false;
}

function routeRosterSubpath(ctx, segments, method) {
  if (segments.length === 4) {
    if (method === 'GET') return handleGetRoster(ctx);
    return method === 'POST' ? handleUpsertRoster(ctx) : false;
  }
  if (segments.length === 5 && segments[4] === 'sync' && method === 'POST') {
    return handleSyncRosterMarkdown(ctx);
  }
  if (segments[4] === 'group') return routeGroupSubpath(ctx, segments, method);
  const botId = segments[4];
  const handler = segments.length === 6 && botId ? BOT_SUBROUTE_HANDLERS[`${method}:${segments[5]}`] : null;
  return handler ? handler({ ...ctx, botId }) : false;
}

function routeCollaborationSubpath(ctx, segments, method) {
  if (segments.length === 4 && method === 'GET') return handleGetCollaboration(ctx);
  if (segments.length === 5 && segments[4] === 'tickets' && method === 'POST') return handleRaiseTicket(ctx);
  if (segments.length === 7 && segments[4] === 'tickets' && segments[6] === 'adjudicate' && method === 'POST') {
    return handleAdjudicateTicket({ ...ctx, ticketId: segments[5] });
  }
  return false;
}

export function createRosterRouter(services) {
  return {
    async handle(input) {
      const { segments, method } = input;
      if (segments[1] !== 'projects' || !segments[2]) return false;
      const ctx = { ...services, ...input, projectId: segments[2] };
      if (segments[3] === 'roster') return routeRosterSubpath(ctx, segments, method);
      if (segments[3] === 'collaboration') return routeCollaborationSubpath(ctx, segments, method);
      return false;
    },
  };
}
