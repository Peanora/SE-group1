import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ProjectStore } from './lib/core/store.mjs';
import { HttpError } from './lib/core/documents.mjs';
import { createAgentSettings } from './lib/core/agent-settings.mjs';
import { createSourceChangeService } from './lib/core/source-change-service.mjs';
import { createTeamAccess } from './lib/core/team-access.mjs';
import { createMcpStore } from './lib/integrations/mcp-store.mjs';
import { createFactoryWorkbench } from './lib/integrations/factory-workbench.mjs';
import { factoryBinaryPath } from './lib/integrations/factory-release.mjs';
import { createAgenticDeliveryService } from './lib/agentic/delivery.mjs';
import { createAgenticLlm } from './lib/agentic/llm.mjs';
import { openProjectMemoryStore } from './lib/agentic/memory/project-memory-store.mjs';
import { openCommandTrustStore } from './lib/runtime/command-trust.mjs';
import { openMergeQueueStore } from './lib/agentic/workflow/merge-queue.mjs';
import { openAutomationHub } from './lib/integrations/automation-hub.mjs';
import { createMicroIterationService } from './lib/agentic/workflow/micro-iterate.mjs';
import { createWorkflowEngine } from './lib/agentic/workflow-engine.mjs';
import { loadEnv as loadEnvFile, respond, responseRedactors, serveStatic } from './lib/server/http-utils.mjs';
import { createSettingsAndToolsRouter } from './lib/server/routes-settings-tools.mjs';
import { createMcpNlRouter } from './lib/server/routes-mcp-nl.mjs';
import { createRuntimeAndStacksRouter } from './lib/server/routes-runtime.mjs';
import { createProjectsRouter } from './lib/server/routes-projects.mjs';
import { createAgenticRouter } from './lib/server/routes-agentic.mjs';
import { createRosterRouter } from './lib/server/routes-roster.mjs';
import { createAutomationRouter } from './lib/server/routes-automation.mjs';
import { createWorkbenchRouter } from './lib/server/routes-workbench.mjs';
import { createSseBroker } from './lib/server/sse-broker.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const AGENTIC_OPTION_MAP = [
  ['agenticLlmForRole', 'llmForRole'],
  ['agenticExecutable', 'executable'],
  ['agenticUseSandbox', 'useSandbox'],
  ['agenticStartRuntime', 'startRuntime'],
  ['agenticLaunchBrowser', 'launchBrowser'],
  ['agenticRunTests', 'runTests'],
  ['agenticRunBrowser', 'runBrowser'],
  ['agenticVerifyArchive', 'verifyArchive'],
  ['agenticColdStartCheck', 'coldStartCheck'],
  ['agenticBudget', 'budget'],
];

export async function loadEnv(filename = path.join(ROOT, '.env')) {
  return loadEnvFile(filename);
}

function buildAgenticServiceOptions(options, store, agentSettings, sseBroker) {
  const config = { store, dataDir: store.directory, agentSettings, sseBroker };
  for (const [optKey, targetKey] of AGENTIC_OPTION_MAP) {
    if (options[optKey] !== undefined) config[targetKey] = options[optKey];
  }
  return config;
}

function parseApiSegments(pathname) {
  try {
    return pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new HttpError(400, '接口路径编码无效。');
  }
}

async function routeApiRequest(ctx, routers) {
  const { request, response, url, method } = ctx;
  const segments = parseApiSegments(url.pathname);
  const reqCtx = { request, response, url, segments, method };
  if (await routers.settingsTools.handleTeam(reqCtx)) return;
  if (routers.settingsTools.handleHealth({ response, segments, method })) return;
  routers.settingsTools.enforceTeamGuard({ request, response, url, method });
  if (await routers.mcpNl.handle(reqCtx)) return;
  if (await routers.settingsTools.handleSettingsAndMcp(reqCtx)) return;
  if (await routers.runtimeStacks.handle(reqCtx)) return;
  if (segments[1] === 'projects' && segments[2] && segments[3] === 'factory') {
    if (await routers.settingsTools.handleFactory({ ...reqCtx, projectId: segments[2] })) return;
  }
  if (await routers.projects.handle({ request, response, segments, method })) return;
  if (await routers.workbench.handle(reqCtx)) return;
  if (await routers.roster.handle(reqCtx)) return;
  if (await routers.automation.handle(reqCtx)) return;
  if (await routers.agentic.handle(reqCtx)) return;
  throw new HttpError(404, '未找到该接口。');
}

function writeErrorResponse(response, error) {
  if (response.headersSent) {
    response.end();
    return;
  }
  const status = Number.isInteger(error?.status) ? error.status : 500;
  if (status >= 500) console.error('[server]', error?.message);
  const body = { error: status >= 500 ? '服务处理失败，请查看服务端终端后重试。' : error.message };
  if (error?.validation && status < 500) body.validation = error.validation;
  respond(response, status, body);
}

function createRequestHandler({ publicDir, mcpStore, agentSettings, getRouters, desktopToken }) {
  return async (request, response) => {
    if (desktopToken && request.headers['x-taskflow-desktop'] !== desktopToken) {
      response.writeHead(403);
      return response.end();
    }
    const method = request.method ?? 'GET';
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    responseRedactors.set(response, body => mcpStore.redact(agentSettings.redact(body)));
    try {
      if (url.pathname.startsWith('/api/')) {
        await routeApiRequest({ request, response, url, method }, getRouters());
        return;
      }
      await serveStatic({ request, response, url, publicDir });
    } catch (error) {
      writeErrorResponse(response, error);
    }
  };
}

function isLoopbackHost(host) {
  return ['127.0.0.1', 'localhost', '::1'].includes(host);
}

function resolveDesktopCli(options, host, teamEnabled) {
  const allowed = Boolean(options.desktopToken) || (Boolean(options.allowLocalCli) && !teamEnabled && isLoopbackHost(host));
  return allowed ? options.desktopCli ?? null : null;
}

function resolveDesktopWorkflowModels(options, agentSettings, teamAccess) {
  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  const allowed = !teamAccess && (Boolean(options.desktopToken) || (Boolean(options.allowLocalCli) && isLoopbackHost(host)));
  return allowed ? options.desktopWorkflowModels?.(agentSettings) ?? null : null;
}

async function initCoreServices(options) {
  const store = options.store ?? await new ProjectStore(options.dataDir ?? process.env.DATA_DIR ?? path.join(ROOT, 'data')).init();
  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  const teamEnabled = options.teamEnabled ?? process.env.TASKFLOW_TEAM_MODE === '1';
  const agentSettings = await createAgentSettings({
    directory: path.join(store.directory, 'agent-settings'),
    desktopCli: resolveDesktopCli(options, host, teamEnabled),
    disableCodex: teamEnabled || !isLoopbackHost(host),
    ...(options.agentEnvironment === undefined ? {} : { environment: options.agentEnvironment }),
  });
  const mcpStore = await createMcpStore({ directory: path.join(store.directory, 'mcp-servers') });
  const teamAccess = teamEnabled
    ? await createTeamAccess({ rootDir: path.resolve(options.teamRootDir ?? path.join(store.directory, 'team-access')) })
    : null;
  const sourceChangeService = options.sourceChangeService === null
    ? null
    : options.sourceChangeService ?? await createSourceChangeService({
      rootDir: path.resolve(options.sourceChangeRootDir ?? path.join(store.directory, 'source-changes')),
      store,
      withCheckpoint: (_projectId, work) => work(),
    });
  return { store, agentSettings, mcpStore, teamAccess, sourceChangeService };
}

function resolveMemoryStore(options, store) {
  if (options.memoryStore !== undefined) {
    return { memoryStore: options.memoryStore, ownedMemoryStore: null };
  }
  const owned = openProjectMemoryStore(path.join(store.directory, 'project-memory.sqlite'));
  return { memoryStore: owned, ownedMemoryStore: owned };
}

export async function createApp(options = {}) {
  const { store, agentSettings, mcpStore, teamAccess, sourceChangeService } = await initCoreServices(options);
  const { memoryStore, ownedMemoryStore } = resolveMemoryStore(options, store);
  const commandTrustStore = options.commandTrustStore ?? openCommandTrustStore(path.join(store.directory, 'command-trust.json'));
  const ownedMergeQueue = options.mergeQueue === undefined ? openMergeQueueStore(path.join(store.directory, 'merge-queue.sqlite')) : null;
  const mergeQueue = options.mergeQueue ?? ownedMergeQueue;
  const ownedAutomationHub = options.automationHub === undefined ? openAutomationHub(path.join(store.directory, 'automation.sqlite')) : null;
  const automationHub = options.automationHub ?? ownedAutomationHub;
  const microIteration = options.microIteration ?? createMicroIterationService();
  const sseBroker = createSseBroker({ store });
  const desktopModels = resolveDesktopWorkflowModels(options, agentSettings, teamAccess);
  const deliveryOptions = {
    ...buildAgenticServiceOptions(options, store, agentSettings, sseBroker),
    ...(desktopModels ? { desktopModels } : {}),
    ...(memoryStore ? { memoryStore } : {}),
  };
  const agenticDelivery = createAgenticDeliveryService(deliveryOptions);
  await agenticDelivery.init();

  const resolveWorkflowLlm = (role, run, scope) => {
    const mapped = role === 'planning' ? 'engineering' : role;
    if (run?.modelSelection) {
      if (!desktopModels) throw new Error('请使用桌面端继续这次运行。');
      return desktopModels.resolve(mapped, run.modelSelection, run, scope);
    }
    return options.agenticLlmForRole ? options.agenticLlmForRole(role) : createAgenticLlm({ config: agentSettings.resolve(mapped) });
  };
  const workflowEngine = createWorkflowEngine({
    store,
    sseBroker,
    worktreesRoot: path.join(store.directory, 'worktrees'),
    memoryStore,
    commandTrustStore,
    mcpStore,
    resolveLlm: resolveWorkflowLlm,
    agenticDelivery,
  });
  const factoryWorkbench = options.factoryWorkbench ?? createFactoryWorkbench({
    binaryPath: options.factoryBinaryPath ?? process.env.TASKFLOW_FACTORY_EXE ?? factoryBinaryPath(ROOT),
    dataDir: store.directory,
    handoffDir: path.join(store.directory, 'factory-handoffs'),
  });

  const factoryDeletionLocks = new Set();
  const publicDir = path.join(ROOT, 'public');
  let closing = null;
  const projectSourceVersion = projectId => {
    const { revision, generation } = store.getSourceVersion(projectId);
    return { sourceVersion: { revision, generation } };
  };

  let routers = null;
  const server = http.createServer(createRequestHandler({ publicDir, mcpStore, agentSettings, desktopToken: options.desktopToken, getRouters: () => routers }));
  routers = {
    settingsTools: createSettingsAndToolsRouter({
      server, store, teamAccess, agentSettings, mcpStore, factoryWorkbench, agenticDelivery,
      isClosing: () => Boolean(closing), factoryDeletionLocks, options,
    }),
    mcpNl: createMcpNlRouter({ server, teamAccess, mcpStore, options }),
    runtimeStacks: createRuntimeAndStacksRouter({ server, store, teamAccess, options }),
    projects: createProjectsRouter({
      store, sourceChangeService, factoryWorkbench, factoryDeletionLocks, projectSourceVersion,
    }),
    agentic: createAgenticRouter({ server, store, teamAccess, agenticDelivery, sseBroker, workflowEngine, desktopModels, memoryStore, commandTrustStore }),
    roster: createRosterRouter({ server, store, memoryStore, resolveWorkflowLlm }),
    automation: createAutomationRouter({ server, store, mergeQueue, automationHub, microIteration, options }),
    workbench: createWorkbenchRouter({ server, store, memoryStore, mergeQueue }),
  };

  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;

  const close = () => {
    if (!closing) {
      closing = (async () => {
        await Promise.allSettled([
          workflowEngine.shutdown(),
          agenticDelivery.shutdown(),
          sourceChangeService?.shutdown(),
          factoryWorkbench.close(),
        ]);
        sseBroker.close();
        if (server.listening) {
          await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
        }
        teamAccess?.close();
        ownedMemoryStore?.close?.();
        ownedMergeQueue?.close?.();
        ownedAutomationHub?.close?.();
        store.close?.();
      })();
    }
    return closing;
  };

  return { server, store, memoryStore, commandTrustStore, sseBroker, workflowEngine, sourceChangeService, teamAccess, agentSettings, mcpStore, agenticDelivery, close };
}

export async function startServer(options = {}) {
  if (options.loadEnv !== false) await loadEnv();
  const app = await createApp(options);
  const port = options.port ?? Number(process.env.PORT || 4317);
  const host = options.host ?? process.env.HOST ?? '127.0.0.1';
  try {
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(port, host, resolve);
    });
  } catch (cause) {
    try { await app.close(); } catch { cause.executionCleanupFailed = true; }
    throw cause;
  }
  const address = app.server.address();
  return { ...app, url: `http://${host}:${address.port}` };
}

async function buildLocalCliOptions() {
  const host = process.env.HOST ?? '127.0.0.1';
  if (process.env.TASKFLOW_TEAM_MODE === '1' || process.env.TASKFLOW_DISABLE_LOCAL_CLI === '1') return {};
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return {};
  try {
    const [{ createRegistry }, { createDesktopWorkflows }, { createNativeSessions }] = await Promise.all([
      import('./desktop/cli/catalog.mjs'),
      import('./desktop/cli/workflow.mjs'),
      import('./desktop/cli/native-coder.mjs'),
    ]);
    const registry = createRegistry();
    await registry.refresh();
    const nativeSessions = createNativeSessions();
    return {
      allowLocalCli: true,
      desktopCli: registry,
      desktopWorkflowModels: settings => createDesktopWorkflows(registry, settings, nativeSessions),
    };
  } catch (error) {
    console.warn('[server] local CLI discovery skipped:', error?.message || error);
    return {};
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildLocalCliOptions().then(localCli => startServer(localCli)).then(app => {
    console.log(`\n  Taskflow SE 研发工作台  ${app.url}\n  默认工作流：三席需求会议 → 设计规格 → PM DAG → 增量编码自测 → 独立 HTTP & Edge E2E → 独立代码审查 → 1+3 交付摘要与 ZIP 冷启复验\n  本地数据保存在 data/；按 Ctrl+C 停止。\n`);
    let stopping = false;
    const stop = async () => { if (stopping) return; stopping = true; await app.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch(error => {
    console.error(`启动失败：${error.code === 'EADDRINUSE' ? '端口已被占用，请调整 .env 中的 PORT。' : error.message}`);
    process.exitCode = 1;
  });
}
