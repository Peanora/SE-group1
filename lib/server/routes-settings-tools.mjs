import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { HttpError } from '../core/documents.mjs';
import { getModelConfig } from '../core/model-config.mjs';
import { DEFAULT_STACK, PLATFORM_DEFAULTS } from '../core/platform-defaults.mjs';
import { callMcpTool, probeMcpServer } from '../integrations/mcp-client.mjs';
import { FACTORY_VERSION } from '../integrations/factory-release.mjs';
import { createAgenticLlm } from '../agentic/llm.mjs';
import { renderSpecMarkdown } from '../agentic/planning.mjs';
import { dataFields, readJson, requestChecks, requireLocalExecutionRequest, respond } from './http-utils.mjs';

export function createSettingsAndToolsRouter({
  server,
  store,
  teamAccess,
  agentSettings,
  mcpStore,
  factoryWorkbench,
  agenticDelivery,
  isClosing,
  factoryDeletionLocks,
  options,
}) {
  function beginTeamAudit(request, response, actor, target) {
    const requestId = randomUUID();
    response.once('finish', () => {
      if (response.statusCode >= 500) {
        teamAccess.audit({ requestId, actor, action: 'request.failed', target, status: response.statusCode });
      }
    });
    return { requestId };
  }

  function factoryHandoff(project, run) {
    if (!run?.spec || !run.specRevision) return { available: false, reason: '请先运行工作流生成设计规格后再交接 Factory。' };
    return {
      available: true,
      projectId: project.id,
      runId: run.id,
      specRevision: run.specRevision,
      specTitle: run.spec.title || project.name,
    };
  }

  return {
    async handleTeam({ request, response, url, segments, method }) {
      if (segments[1] !== 'team') return false;
      requireLocalExecutionRequest(request, server);
      if (segments.length === 3 && segments[2] === 'session' && method === 'GET') {
        respond(response, 200, {
          enabled: !!teamAccess,
          setupRequired: teamAccess?.setupRequired() ?? false,
          user: teamAccess?.identity(request.headers.cookie) ?? null,
        });
        return true;
      }
      if (!teamAccess) throw new HttpError(404, '未启用团队访问模式。');
      const auditContext = !['GET', 'HEAD'].includes(method)
        ? beginTeamAudit(request, response, teamAccess.identity(request.headers.cookie), url.pathname.slice(0, 1000))
        : {};
      if (segments.length === 3 && ['setup', 'login'].includes(segments[2]) && method === 'POST') {
        const result = segments[2] === 'setup'
          ? await teamAccess.setup(await readJson(request), auditContext)
          : await teamAccess.login(await readJson(request), auditContext);
        respond(response, segments[2] === 'setup' ? 201 : 200, { user: result.user }, 'application/json; charset=utf-8', { 'Set-Cookie': result.cookie });
        return true;
      }
      if (segments.length === 3 && segments[2] === 'logout' && method === 'POST') {
        const result = teamAccess.logout(request.headers.cookie, auditContext);
        respond(response, 200, { ok: true }, 'application/json; charset=utf-8', { 'Set-Cookie': result.cookie });
        return true;
      }
      if (segments.length === 3 && segments[2] === 'members') {
        if (method === 'GET') { respond(response, 200, { members: teamAccess.listMembers(request.headers.cookie) }); return true; }
        if (method === 'POST') { respond(response, 201, { member: await teamAccess.createMember(request.headers.cookie, await readJson(request), auditContext) }); return true; }
      }
      if (segments.length === 4 && segments[2] === 'members' && method === 'PATCH') {
        respond(response, 200, { member: teamAccess.updateMember(request.headers.cookie, segments[3], await readJson(request), auditContext) });
        return true;
      }
      if (segments.length === 3 && segments[2] === 'audit' && method === 'GET') {
        respond(response, 200, teamAccess.events(request.headers.cookie, Number(url.searchParams.get('after') ?? '0')));
        return true;
      }
      throw new HttpError(404, '未找到该账号接口。');
    },

    handleHealth({ response, segments, method }) {
      if (!(method === 'GET' && segments.length === 2 && segments[1] === 'health')) return false;
      const envConfig = getModelConfig();
      const readiness = agenticDelivery.readiness();
      let resolvedSpec = null;
      try { resolvedSpec = agentSettings.resolve('spec'); } catch { /* unconfigured */ }
      respond(response, 200, {
        ok: true,
        teamAccess: { enabled: !!teamAccess },
        platformDefaults: { ...PLATFORM_DEFAULTS, stack: { ...DEFAULT_STACK } },
        model: {
          configured: Boolean(readiness.modelConfigured || envConfig.configured),
          model: resolvedSpec?.model || envConfig.model || '',
        },
        agentSettings: { available: true, version: 1 },
        agenticDelivery: { ...readiness, default: true },
        factoryWorkbench: { available: !teamAccess, version: FACTORY_VERSION },
        supportedFormats: ['.md', '.txt', '.docx'],
      });
      return true;
    },

    enforceTeamGuard({ request, response, url, method }) {
      if (!teamAccess) return;
      requireLocalExecutionRequest(request, server);
      const actor = teamAccess.requireRole(request.headers.cookie, ['owner', 'reviewer', 'observer']);
      requestChecks.set(request, () => teamAccess.requireRole(request.headers.cookie, [actor.role]));
      if (!['GET', 'HEAD'].includes(method)) {
        const { requestId } = beginTeamAudit(request, response, actor, url.pathname.slice(0, 1000));
        if (actor.role !== 'owner') {
          teamAccess.audit({ requestId, actor, action: 'request.denied', target: url.pathname.slice(0, 1000), status: 403 });
          throw new HttpError(403, '当前角色仅可查看，项目变更与运行交付由负责人（owner）执行。');
        }
      }
    },

    async handleSettingsAndMcp({ request, response, segments, method }) {
      if (segments[1] === 'agent-settings' && segments.length === 2) {
        requireLocalExecutionRequest(request, server);
        if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
        if (method === 'GET') { respond(response, 200, agentSettings.view()); return true; }
        if (method === 'PUT') { respond(response, 200, await agentSettings.save(await readJson(request))); return true; }
        throw new HttpError(405, '该接口仅支持读取和保存配置。');
      }

      if (segments[1] === 'agent-settings' && segments[2] === 'test' && segments.length === 3) {
        requireLocalExecutionRequest(request, server);
        if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
        if (method !== 'POST') throw new HttpError(405, '连通测试仅支持 POST 请求。');
        const body = await readJson(request);
        const providerId = typeof body?.providerId === 'string' ? body.providerId.trim() : '';
        let targetConfig;
        if (providerId && !body?.baseUrl && !body?.model) {
          targetConfig = agentSettings.resolveProvider(providerId);
        } else {
          const existing = providerId ? (() => { try { return agentSettings.resolveProvider(providerId); } catch { return null; } })() : null;
          const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : existing?.baseUrl || '';
          const model = typeof body?.model === 'string' ? body.model.trim() : existing?.model || '';
          const suppliedKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
          const apiKey = body?.clearKey ? '' : (suppliedKey || existing?.apiKey || '');
          const jsonMode = body?.jsonMode === undefined ? (existing?.jsonMode ?? true) : Boolean(body.jsonMode);
          const thinking = typeof body?.thinking === 'string' ? body.thinking : (existing?.thinking || '');
          if (!baseUrl || !model) throw new HttpError(400, '请先填写 API 基础地址与模型名称再测试连通性。');
          targetConfig = { baseUrl, model, apiKey, jsonMode, thinking: thinking || undefined };
        }
        const startedAt = Date.now();
        try {
          const llm = createAgenticLlm({ config: targetConfig, fetchImpl: options.agentSettingsTestFetch ?? fetch });
          const res = await llm.chat({
            messages: [{ role: 'user', content: 'Reply with OK only.' }],
            maxOutputTokens: 16,
            temperature: 0,
            signal: AbortSignal.timeout(15_000),
            role: 'connectivity-test',
            purpose: 'connectivity_test',
          });
          const replyPreview = String(res.content || '').trim().slice(0, 60) || 'OK';
          respond(response, 200, { ok: true, model: targetConfig.model, latencyMs: Date.now() - startedAt, replyPreview: agentSettings.redact(replyPreview) });
        } catch (cause) {
          const rawMsg = cause instanceof Error ? cause.message : String(cause);
          const safeMsg = targetConfig.apiKey
            ? agentSettings.redact(rawMsg).split(targetConfig.apiKey).join('[已隐藏密钥]')
            : agentSettings.redact(rawMsg);
          respond(response, 200, { ok: false, model: targetConfig.model, latencyMs: Date.now() - startedAt, error: safeMsg || '模型服务连接失败。' });
        }
        return true;
      }

      if (segments[1] === 'mcp-servers' && segments.length === 2) {
        requireLocalExecutionRequest(request, server);
        if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
        if (method === 'GET') { respond(response, 200, mcpStore.view()); return true; }
        if (method === 'PUT') { respond(response, 200, await mcpStore.save(await readJson(request))); return true; }
        throw new HttpError(405, '该接口仅支持读取和保存 MCP 配置。');
      }

      if (segments[1] === 'mcp-servers' && segments[2] === 'test' && segments.length === 3) {
        requireLocalExecutionRequest(request, server);
        if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
        if (method !== 'POST') throw new HttpError(405, 'MCP 连通测试仅支持 POST 请求。');
        const body = await readJson(request);
        const serverId = typeof body?.serverId === 'string' ? body.serverId.trim() : '';
        let savedRow = null;
        if (serverId) { try { savedRow = mcpStore.resolveServer(serverId); } catch { savedRow = null; } }
        let target;
        if (savedRow && !body?.transport && !body?.url && !body?.command) {
          target = savedRow;
        } else {
          const transport = body?.transport === 'stdio' ? 'stdio' : body?.transport === 'http' ? 'http' : (savedRow?.transport || 'http');
          if (transport === 'http') {
            const url = typeof body?.url === 'string' && body.url.trim() ? body.url.trim() : (savedRow?.url || '');
            if (!url) throw new HttpError(400, '请先填写 MCP 服务地址。');
            const suppliedToken = typeof body?.bearerToken === 'string' ? body.bearerToken.trim() : '';
            target = { transport: 'http', url, bearerToken: body?.clearToken ? '' : (suppliedToken || savedRow?.bearerToken || '') };
          } else {
            const command = typeof body?.command === 'string' && body.command.trim() ? body.command.trim() : (savedRow?.command || '');
            if (!command) throw new HttpError(400, '请先填写 Stdio 启动命令。');
            const args = Array.isArray(body?.args) ? body.args.map(String) : (savedRow?.args || []);
            const mergedEnv = { ...(savedRow?.env || {}) };
            if (body?.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
              for (const [k, v] of Object.entries(body.env)) {
                if (typeof v === 'string' && v.trim()) mergedEnv[k] = v.trim();
              }
            }
            target = { transport: 'stdio', command, args, env: mergedEnv };
          }
        }
        const scrubLocal = msg => {
          let out = mcpStore.redact(String(msg || ''));
          if (target.bearerToken) out = out.split(target.bearerToken).join('[已隐藏密钥]');
          if (target.env) {
            for (const val of Object.values(target.env)) {
              if (val && val.length >= 4) out = out.split(val).join('[已隐藏密钥]');
            }
          }
          return out;
        };
        try {
          const probe = await probeMcpServer(target, { fetchImpl: options.mcpTestFetch ?? fetch, spawnImpl: options.mcpSpawnImpl });
          const safeProbe = {
            ok: true,
            latencyMs: probe.latencyMs,
            serverName: scrubLocal(probe.serverName),
            serverVersion: scrubLocal(probe.serverVersion),
            toolCount: probe.toolCount,
            tools: probe.tools.map(t => ({ name: scrubLocal(t.name), description: scrubLocal(t.description) })),
            testedAt: probe.testedAt,
          };
          const snapshot = savedRow ? await mcpStore.recordTestResult(savedRow.id, safeProbe) : null;
          respond(response, 200, { ...safeProbe, ...(snapshot ? { snapshot } : {}) });
        } catch (cause) {
          const failResult = { ok: false, latencyMs: 0, toolCount: 0, tools: [], error: scrubLocal(cause instanceof Error ? cause.message : String(cause)), testedAt: new Date().toISOString() };
          const snapshot = savedRow ? await mcpStore.recordTestResult(savedRow.id, failResult) : null;
          respond(response, 200, { ...failResult, ...(snapshot ? { snapshot } : {}) });
        }
        return true;
      }

      if (segments[1] === 'mcp-servers' && segments[2] === 'call' && segments.length === 3) {
        requireLocalExecutionRequest(request, server);
        if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
        if (method !== 'POST') throw new HttpError(405, '工具试运行仅支持 POST 请求。');
        const body = await readJson(request);
        const serverId = typeof body?.serverId === 'string' ? body.serverId.trim() : '';
        const toolName = typeof body?.toolName === 'string' ? body.toolName.trim() : '';
        if (!serverId || !toolName) throw new HttpError(400, '请指定 MCP 服务器与工具名称。');
        const target = mcpStore.resolveServer(serverId);
        if (!target.enabled) throw new HttpError(409, '该 MCP 服务器当前已停用，请先启用后再调用。');
        const toolArgs = body?.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments) ? body.arguments : {};
        const scrubLocal = val => {
          let out = mcpStore.redact(typeof val === 'string' ? val : JSON.stringify(val));
          if (target.bearerToken) out = out.split(target.bearerToken).join('[已隐藏密钥]');
          if (target.env) {
            for (const v of Object.values(target.env)) {
              if (v && v.length >= 4) out = out.split(v).join('[已隐藏密钥]');
            }
          }
          return out;
        };
        try {
          const result = await callMcpTool(target, { name: toolName, arguments: toolArgs }, { fetchImpl: options.mcpTestFetch ?? fetch, spawnImpl: options.mcpSpawnImpl });
          respond(response, 200, { ok: result.ok, latencyMs: result.latencyMs, isError: result.isError, content: JSON.parse(scrubLocal(result.content ?? [])) });
        } catch (cause) {
          respond(response, 200, { ok: false, isError: true, error: scrubLocal(cause instanceof Error ? cause.message : String(cause)) });
        }
        return true;
      }

      return false;
    },

    async handleFactory({ request, response, url, segments, method, projectId }) {
      if (segments[3] !== 'factory') return false;
      requireLocalExecutionRequest(request, server);
      if (teamAccess) throw new HttpError(403, 'Factory 原生工作台仅支持本机单人模式。');
      const project = store.get(projectId);
      if (segments.length === 4 && method === 'GET') {
        const runId = url.searchParams.get('run');
        const run = runId ? store.getRun(projectId, runId).run : project.runs.at(-1);
        let result;
        let resultError;
        try { result = run && await factoryWorkbench.result?.(projectId, run.id); }
        catch { resultError = '无法读取规格交接记录。可在原生 Runs 中查看工作流。'; }
        respond(response, 200, {
          project: { id: project.id, name: project.name },
          factory: factoryWorkbench.status(projectId),
          handoff: factoryHandoff(project, run),
          ...(result ? { result } : {}),
          ...(resultError ? { resultError } : {}),
        });
        return true;
      }
      if (segments.length !== 5 || method !== 'POST') throw new HttpError(404, '未找到该 Factory 操作。');
      const body = await readJson(request);
      if (segments[4] === 'start') {
        dataFields(body, Object.hasOwn(body, 'repositoryPath') ? ['confirmedLocalExecution', 'repositoryPath'] : ['confirmedLocalExecution']);
        if (body.confirmedLocalExecution !== true || (Object.hasOwn(body, 'repositoryPath')
          && (typeof body.repositoryPath !== 'string' || !path.isAbsolute(body.repositoryPath) || body.repositoryPath.length > 4096 || body.repositoryPath.includes('\0')))) {
          throw new HttpError(400, '请确认本机 CLI 权限，并填写有效的 Git 仓库绝对路径或留空。');
        }
        if (isClosing()) throw new HttpError(503, '工作台正在停止，请稍后重新连接。');
        if (factoryDeletionLocks.has(projectId)) throw new HttpError(409, '项目正在删除，无法启动 Factory。');
        store.get(projectId);
        respond(response, 200, { factory: await factoryWorkbench.start(projectId, { repositoryPath: body.repositoryPath }) });
        return true;
      }
      if (segments[4] === 'stop') {
        dataFields(body, []);
        respond(response, 200, { factory: await factoryWorkbench.stop(projectId) });
        return true;
      }
      if (['plan', 'start-workflow'].includes(segments[4])) {
        const planning = segments[4] === 'plan';
        dataFields(body, ['runId', 'specRevision', ...(planning ? ['modelUsageConfirmed'] : ['nativeRunId', 'confirmedLocalExecution'])]);
        const confirmed = planning
          ? body.modelUsageConfirmed === true
          : body.confirmedLocalExecution === true && Number.isSafeInteger(body.nativeRunId) && body.nativeRunId >= 1;
        if (typeof body.runId !== 'string' || typeof body.specRevision !== 'string' || !confirmed) {
          throw new HttpError(400, '请确认 Factory 将调用已有 Agent，并提交当前规格版本。');
        }
        const { run } = store.getRun(projectId, body.runId);
        const handoff = factoryHandoff(project, run);
        if (!handoff.available || handoff.specRevision !== body.specRevision) {
          throw new HttpError(409, '该设计规格未确认或已失效，请刷新当前版本。');
        }
        const assertCurrent = () => {
          if (isClosing()) throw new HttpError(503, '工作台正在停止，请稍后重新连接。');
          const current = store.getRun(projectId, run.id);
          if (factoryHandoff(current.project, current.run).specRevision !== body.specRevision) {
            throw new HttpError(409, '该设计规格已失效，请刷新当前版本。');
          }
        };
        assertCurrent();
        if (!planning) {
          await factoryWorkbench.startWorkflow(projectId, { runId: run.id, specRevision: handoff.specRevision, nativeRunId: body.nativeRunId, assertCurrent });
          respond(response, 202, { handoff });
          return true;
        }
        const objective = `根据以下已确认设计规格生成开发任务、依赖、角色和验收条件。\n\nTaskflow 运行 ${run.id} / 规格版本 ${handoff.specRevision}\n\n${renderSpecMarkdown(run.spec)}`;
        respond(response, 202, { run: await factoryWorkbench.plan(projectId, { objective, runId: run.id, specRevision: handoff.specRevision, assertCurrent }), handoff });
        return true;
      }
      throw new HttpError(404, '未找到该 Factory 操作。');
    },
  };
}
