import { randomUUID } from 'node:crypto';
import { HttpError } from '../core/documents.mjs';
import { probeMcpServer } from '../integrations/mcp-client.mjs';
import { parseMcpNaturalLanguageIntent, syncManifestMcpConfig } from '../integrations/mcp-nl-installer.mjs';
import { readJson, requireLocalExecutionRequest, respond } from './http-utils.mjs';

function toStoredMcpRow(existing) {
  return {
    id: existing.id,
    name: existing.name,
    presetId: existing.presetId || '',
    transport: existing.transport,
    enabled: existing.enabled,
    ...(existing.transport === 'http'
      ? { url: existing.url || '' }
      : { command: existing.command || '', args: [...(existing.args || [])] }),
  };
}

function makeUniqueServerName(preferred, existingList, excludeId) {
  const used = new Set(existingList.filter(s => s.id !== excludeId).map(s => String(s.name || '').trim()));
  const clean = String(preferred || 'MCP Server').trim() || 'MCP Server';
  if (!used.has(clean)) return clean;
  for (let i = 2; i <= 40; i += 1) {
    const candidate = `${clean} ${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${clean} ${Date.now() % 1000}`;
}

function buildQuickAddServerRow(rawServer, existingList) {
  const id = typeof rawServer.id === 'string' && rawServer.id.trim()
    ? rawServer.id.trim()
    : `mcp-${randomUUID().slice(0, 8)}`;
  const name = makeUniqueServerName(rawServer.name, existingList, id);
  const transport = rawServer.transport === 'stdio' ? 'stdio' : 'http';
  const httpFields = {
    url: String(rawServer.url || '').trim(),
    ...(rawServer.bearerToken ? { bearerToken: String(rawServer.bearerToken) } : {}),
  };
  const stdioFields = {
    command: String(rawServer.command || '').trim(),
    args: Array.isArray(rawServer.args) ? rawServer.args.map(String) : [],
  };
  return {
    id,
    name,
    presetId: typeof rawServer.presetId === 'string' ? rawServer.presetId : '',
    transport,
    enabled: rawServer.enabled !== false,
    ...(transport === 'http' ? httpFields : stdioFields),
  };
}

async function probeQuickAddedServer(mcpStore, id, options) {
  const target = mcpStore.resolveServer(id);
  try {
    const res = await probeMcpServer(target, {
      fetchImpl: options.mcpTestFetch ?? fetch,
      spawnImpl: options.mcpSpawnImpl,
    });
    return {
      ok: true,
      latencyMs: res.latencyMs,
      serverName: mcpStore.redact(res.serverName),
      serverVersion: mcpStore.redact(res.serverVersion),
      toolCount: res.toolCount,
      tools: res.tools.map(t => ({ name: mcpStore.redact(t.name), description: mcpStore.redact(t.description) })),
      testedAt: res.testedAt,
    };
  } catch (cause) {
    return {
      ok: false,
      latencyMs: 0,
      toolCount: 0,
      tools: [],
      error: mcpStore.redact(cause instanceof Error ? cause.message : String(cause)),
      testedAt: new Date().toISOString(),
    };
  }
}

async function executeQuickAdd(body, { mcpStore, options }) {
  const rawServer = body?.server && typeof body.server === 'object' ? body.server : null;
  if (!rawServer) throw new HttpError(400, '请提供要接入的 MCP 服务器配置。');
  const current = mcpStore.view();
  const nextRow = buildQuickAddServerRow(rawServer, current.servers);
  const exists = current.servers.some(s => s.id === nextRow.id);
  const merged = exists
    ? current.servers.map(s => (s.id === nextRow.id ? nextRow : toStoredMcpRow(s)))
    : [...current.servers.map(toStoredMcpRow), nextRow];
  let snapshot = await mcpStore.save({ revision: current.revision, servers: merged });
  let probe = null;
  if (body?.runProbe !== false) {
    probe = await probeQuickAddedServer(mcpStore, nextRow.id, options);
    snapshot = await mcpStore.recordTestResult(nextRow.id, probe);
  }
  const syncRepoPath = typeof body?.syncManifestRepoPath === 'string' ? body.syncManifestRepoPath.trim() : '';
  const manifestSynced = syncRepoPath
    ? await syncManifestMcpConfig(syncRepoPath, {
      serverId: nextRow.id,
      verifiers: Array.isArray(body?.manifestVerifiers) ? body.manifestVerifiers : [],
    })
    : null;
  return {
    ok: true,
    server: snapshot.servers.find(s => s.id === nextRow.id) || null,
    probe,
    snapshot,
    manifestSynced,
  };
}

/**
 * Router for natural-language MCP intent parsing and confirmation-gated quick-add.
 */
export function createMcpNlRouter({ server, teamAccess, mcpStore, options = {} }) {
  return {
    async handle({ request, response, segments, method }) {
      if (segments[1] !== 'mcp-servers' || segments.length !== 3) return false;
      const action = segments[2];
      if (action !== 'parse-intent' && action !== 'quick-add') return false;
      requireLocalExecutionRequest(request, server);
      if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
      if (method !== 'POST') throw new HttpError(405, '该 MCP 接口仅支持 POST 请求。');
      const body = await readJson(request);
      if (action === 'parse-intent') {
        const parsed = parseMcpNaturalLanguageIntent({
          prompt: typeof body?.prompt === 'string' ? body.prompt : '',
          repoPath: typeof body?.repoPath === 'string' ? body.repoPath : '',
          strictChatTrigger: Boolean(body?.strictChatTrigger),
        });
        respond(response, 200, parsed);
        return true;
      }
      respond(response, 200, await executeQuickAdd(body, { mcpStore, options }));
      return true;
    },
  };
}
