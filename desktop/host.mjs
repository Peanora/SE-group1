import { startServer } from '../server.mjs';
import { createWorkspaceHub } from '../lib/agentic/workspace/hub.mjs';
import { createAgentDesk } from '../lib/agentic/assistant/hub.mjs';
import { createDevelopmentAccess } from './development.mjs';
import { createLeadModels } from './cli/lead.mjs';
import { modelTimeoutMs } from '../lib/agentic/llm.mjs';
import { repositoryDefaultsForRetry } from '../lib/agentic/workflow/repository-defaults.mjs';
import { buildContextSnapshot, consult, contextFor, nextAction, retryImpact } from './supervisor.mjs';
import { createJournal } from './journal.mjs';
import path from 'node:path';

import { createRegistry } from './cli/catalog.mjs';
import { createSessions } from './cli/sessions.mjs';
import { createDesktopWorkflows } from './cli/workflow.mjs';
import { createNativeSessions } from './cli/native-coder.mjs';
import { openProjectMemoryStore } from '../lib/agentic/memory/project-memory-store.mjs';
import { knownContextWindowForModel, normalizeEffort } from './cli/discovery-meta.mjs';

let app;
let workflows;
let workroom;
let assistant;
let leadModels;
const active = new Map();
const send = (data) => {
  if (process.connected) process.send(data);
};

const registry = createRegistry();
let memoryStore = null;
let nativeSessions = createNativeSessions();
const sessions = createSessions(registry, (terminal) => send({ terminal }));

function initDesktopMemory(dataDir) {
  memoryStore?.close?.();
  memoryStore = openProjectMemoryStore(path.join(dataDir, 'project-memory.sqlite'));
  nativeSessions = createNativeSessions({ memoryStore });
  return memoryStore;
}
function terminalRequest(p) {
  if (p.op === 'running') return sessions.running();
  if (p.op === 'list') return { agents: registry.view(), sessions: sessions.list(p.owner) };
  if (p.op === 'refresh') return registry.refresh();
  if (p.op === 'inherit') return sessions.inherit(p.owner);
  if (p.op === 'open') return sessions.open(p);
  return sessions.access(p.owner, p.id, p.op, p);
}

function modelCatalogView() {
  const settings = app.agentSettings.view();
  const localClis = registry.view();
  const providers = settings.providers.map((p) => ({
    ...p,
    contextWindow: knownContextWindowForModel(p.model),
  }));
  const env = {
    ...settings.environment,
    contextWindow: settings.environment.configured ? knownContextWindowForModel(settings.environment.model) : null,
  };
  return {
    specRoleBinding: settings.roles?.spec ?? 'env',
    roles: settings.roles ?? {},
    environment: env,
    providers,
    localClis,
  };
}

function pickTargetId(selection, fallbackId) {
  const raw = typeof selection?.targetId === 'string' ? selection.targetId.trim() : '';
  return raw && raw !== 'spec' ? raw : fallbackId;
}

function describeCliTarget(cli, requestedModel) {
  const modelId = requestedModel || cli.defaultModel || cli.model;
  const matched = cli.models?.find((m) => m.id === modelId);
  const contextWindow = matched?.contextK ? matched.contextK * 1000 : knownContextWindowForModel(modelId);
  return { targetId: cli.id, modelId, providerName: cli.name, contextWindow };
}

function describeTarget(selection) {
  const catalog = modelCatalogView();
  const targetId = pickTargetId(selection, catalog.specRoleBinding);
  const requestedModel = typeof selection?.model === 'string' ? selection.model.trim() : '';
  const cli = catalog.localClis.find((item) => item.id === targetId);
  if (cli) return describeCliTarget(cli, requestedModel);
  if (targetId === 'env') {
    return { targetId: 'env', modelId: catalog.environment.model || '', providerName: '环境默认', contextWindow: catalog.environment.contextWindow };
  }
  const prov = catalog.providers.find((p) => p.id === targetId);
  if (prov) return { targetId: prov.id, modelId: prov.model, providerName: prov.name, contextWindow: prov.contextWindow };
  return { targetId, modelId: requestedModel, providerName: '', contextWindow: knownContextWindowForModel(requestedModel) };
}

function withEffort(base, reasoningEffort) {
  return reasoningEffort ? Object.freeze({ ...base, reasoningEffort }) : base;
}

function resolveAskConfig(selection) {
  const settings = app.agentSettings.view();
  const rawTarget = typeof selection?.targetId === 'string' ? selection.targetId.trim() : '';
  const targetId = pickTargetId(selection, settings.roles?.spec ?? 'env');
  const requestedModel = typeof selection?.model === 'string' ? selection.model.trim() : '';
  const reasoningEffort = normalizeEffort(selection?.reasoningEffort);

  const cliEntry = registry.view().find((item) => item.id === targetId);
  if (cliEntry) {
    return { config: registry.resolve(targetId, { model: requestedModel, reasoningEffort }), providerName: cliEntry.name, reasoningEffort };
  }
  if (targetId === 'env') {
    return { config: withEffort(app.agentSettings.resolveProvider('env'), reasoningEffort), providerName: '环境默认', reasoningEffort };
  }
  const prov = settings.providers.find((p) => p.id === targetId);
  const base = rawTarget && rawTarget !== 'spec' ? app.agentSettings.resolveProvider(targetId) : app.agentSettings.resolve('spec');
  return { config: withEffort(base, reasoningEffort), providerName: prov?.name ?? '需求分析默认', reasoningEffort };
}

async function handleContextRequest({ projectId, runId, selection }, journal, redact) {
  const project = projectId ? app.store.get(projectId) : null;
  const run = project && runId ? app.store.getRun(projectId, runId).run : null;
  const history = project ? (await journal.list(projectId)).filter((m) => !m.runId || m.runId === runId) : [];
  const target = describeTarget(selection);
  return redact(buildContextSnapshot({ project, run, history, modelId: target.modelId, providerName: target.providerName, contextWindow: target.contextWindow }));
}

async function handle(input, seq) {
  const { op } = input;
  if (op === 'models') return modelCatalogView();
  if (op === 'modelPlan' && input.assistant) return leadModels.preview(input.selection);
  if (op === 'modelPlan') return createDesktopWorkflows(registry, app.agentSettings, nativeSessions).select(input.selection);
  const journal = createHistory();
  const redact = (value) => app.mcpStore.redact(app.agentSettings.redact(value));
  if (op === 'context') return handleContextRequest(input, journal, redact);
  if (op === 'modelActivity') {
    const { projectId, runId } = input;
    app.store.getRun(projectId, runId);
    return {
      current: workflows.activity(projectId, runId),
      sessions: redact(nativeSessions.list(projectId, runId)),
    };
  }
  return handleProject(input, seq, journal, redact);
}

function impact(run, input) {
  const graph = repositoryDefaultsForRetry(app.store, run);
  if (input.checkDefaults) return Boolean(graph);
  return retryImpact(input.useRepositoryDefaults && graph ? { ...run, workflowGraph: graph } : run, input.target);
}

async function handleProject(input, seq, journal, redact) {
  const { projectId, runId, op } = input;
  const project = app.store.get(projectId);
  const run = runId ? app.store.getRun(projectId, runId).run : null;
  if (op === 'history') return journal.list(projectId);
  if (op === 'nativeState') return redact(nativeSessions.list(projectId, runId));
  if (op === 'nativeSteer' && run) {
    const extra = redact(messageText(input.text));
    await nativeSessions.steer(projectId, runId, input.sessionId, extra);
    return journal.append(projectId, { role: 'user', text: '追加给 Codex · ' + extra, runId });
  }
  if (op === 'cancel') return void active.get(projectId)?.abort();
  if (op === 'impact' && run) return impact(run, input);
  if (op === 'route') return chooseAction(project, run);
  const text = messageText(input.text);
  if (op === 'note') return journal.append(projectId, { role: input.system ? 'event' : 'user', text: redact(text), runId });
  if (op !== 'ask' || input.confirmed !== true) throw Error('未授权的操作');
  return ask({ projectId, runId, project, run, text, selection: input.selection, journal, redact, seq });
}
async function chooseAction(project, run) {
  if (!run) return nextAction(null);
  const state = run.automaticDelivery ? await app.agenticDelivery.status(project, run) : run;
  return nextAction(state);
}
function messageText(input) {
  const value = String(input ?? '').trim();
  if (!value || value.length > 16000) throw Error('请填写 1 到 16000 字');
  return value;
}
async function ask({ projectId, runId, project, run, text, selection, journal, redact, seq }) {
  if (active.has(projectId)) throw Error('主管仍在回复');
  const abort = new AbortController();
  active.set(projectId, abort);
  try {
    const { config, providerName, reasoningEffort } = resolveAskConfig(selection);
    const history = (await journal.list(projectId)).filter((message) => !message.runId || message.runId === runId);
    await journal.append(projectId, { role: 'user', text: redact(text), runId });
    const result = await consult({
      confirmed: true,
      config,
      history,
      text: redact(text),
      context: redact(contextFor(project, run)),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(modelTimeoutMs(config))]),
      onChunk: (delta) => send({ seq, delta: redact(delta) }),
    });
    return await journal.append(projectId, {
      role: 'assistant',
      text: redact(result.text),
      usage: result.usage,
      model: config.model,
      providerName,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      runId,
    });
  } catch (err) {
    const reason = abort.signal.aborted
      ? '已取消主管回复'
      : '主管未完成回复，请检查模型设置。' + redact(err.message);
    await journal.append(projectId, { role: 'event', text: reason, runId });
    throw Error(reason);
  } finally {
    active.delete(projectId);
  }
}
let journal;
function createHistory() {
  return (journal ??= createJournal(path.join(app.store.directory, 'desktop-chats')));
}

let closing = false;
async function stop() {
  if (closing) return;
  closing = true;
  sessions.shutdown();
  nativeSessions.shutdown();
  for (const abort of active.values()) abort.abort();
  await assistant?.close();
  await workroom?.close();
  if (app) {
    app.server.closeAllConnections();
    await app.close();
  }
  memoryStore?.close?.();
  process.exit(0);
}
function historyBusy(owner) {
  const activeRun=owner!=='_new' && app.store.get(owner).runs?.some(run=>run.status==='running');
  return Boolean(activeRun || assistant.running(owner));
}

process.on('disconnect', stop);
process.on('message', async (message) => {
  const { seq, input } = message;
  try {
    if (message.stop) return await stop();
    if (message.start && !app) {
      await registry.refresh();
      const desktopMemory = initDesktopMemory(message.start.dataDir);
      app = await startServer({
        desktopCli: registry,
        memoryStore: desktopMemory,
        desktopWorkflowModels: settings => {
          workflows = createDesktopWorkflows(registry, settings, nativeSessions);
          return { ...workflows, claimDevelopment: (...args) => assistant.claimDevelopment(...args) };
        },
        host: '127.0.0.1',
        port: 0,
        teamEnabled: false,
        loadEnv: false,
        dataDir: message.start.dataDir,
        desktopToken: message.start.token,
      });
      workroom = createWorkspaceHub({
        base: path.join(path.dirname(message.start.dataDir), 'materials'),
        workflows,
        redact: value => app.mcpStore.redact(app.agentSettings.redact(value)),
      });
      const clean = value => app.mcpStore.redact(app.agentSettings.redact(value));
      leadModels = createLeadModels({ workflows, registry });
      assistant = createAgentDesk({
        base: path.join(path.dirname(message.start.dataDir), 'assistant'),
        ...leadModels, workroom, mcpStore: app.mcpStore, redact: clean,
        development: createDevelopmentAccess(app, clean),
        async context(owner,runId) {
          const project=app.store.get(owner);
          const run=runId?app.store.getRun(owner,runId).run:null;
          const notes=(await createHistory().list(owner))
            .filter((note) => !note.runId || note.runId === runId)
            .slice(-5).map((note) => ({ role: note.role, text: note.text.slice(0, 1200) }));
          return clean({...(run||project.source?.filename!=='会话.md'?contextFor(project,run):{}),notes});
        },
      });
      return send({ seq, result: app.url });
    }
    if(message.lifecycle)return send({seq,result:assistant.running()||sessions.running()});
    if(message.historyBusy)return send({seq,result:historyBusy(message.historyBusy)});
    if(message.assistant){
      const {root,action}=message.assistant;
      if (action.verb !== 'brief' || action.projectId !== '_new') app.store.get(action.projectId);
      if(action.verb==='link')app.store.getRun(action.projectId,action.runId);
      return send({seq,result:await assistant.dispatch(root,action)});
    }
    if (message.workspace) {
      const { root, action } = message.workspace;
      return send({ seq, result: await workroom.dispatch(root, action) });
    }
    if (message.cli) return send({ seq, result: await terminalRequest(message.cli) });
    send({ seq, result: await handle(input, seq) });
  } catch (error) {
    send({ seq, error: error.message });
  }
});
