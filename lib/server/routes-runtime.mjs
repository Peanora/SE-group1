import { HttpError } from '../core/documents.mjs';
import { getCatalogSnapshot, normalizeAppProfile } from '../stacks/registry.mjs';
import {
  probeRuntimeEnvironment,
  setupDockerBaseImages,
  triggerDockerDesktopInstall,
} from '../runtime/docker-environment.mjs';
import { readJson, requireLocalExecutionRequest, respond } from './http-utils.mjs';

function parseOptionalProfile(body) {
  if (!body || typeof body !== 'object') return null;
  if (body.appProfile && typeof body.appProfile === 'object') return body.appProfile;
  if (body.archetypeId || body.stackId || body.runtimeMode) {
    return {
      archetypeId: body.archetypeId,
      stackId: body.stackId,
      runtimeMode: body.runtimeMode,
    };
  }
  return null;
}

export function extractAppProfile(body) {
  const raw = parseOptionalProfile(body);
  if (!raw) return null;
  try {
    return normalizeAppProfile(raw);
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : '应用类型或技术栈无效。');
  }
}

async function handleRuntimeSetup({ request, response, server, store, teamAccess, setupImages, triggerInstall }) {
  requireLocalExecutionRequest(request, server);
  if (teamAccess) teamAccess.requireRole(request.headers.cookie, ['owner']);
  const body = await readJson(request);
  const action = typeof body?.action === 'string' ? body.action.trim() : 'build-images';
  if (action === 'install-docker') {
    respond(response, 200, await triggerInstall({ dryRun: body?.dryRun !== false }));
    return true;
  }
  if (action === 'build-images') {
    const baseIds = Array.isArray(body?.baseIds) ? body.baseIds.map(String) : null;
    respond(response, 200, await setupImages({ dataDir: store.directory, baseIds }));
    return true;
  }
  throw new HttpError(400, `不支持的环境初始化操作：${action}`);
}

/**
 * @param {{ server: any, store: any, teamAccess?: any, options?: Record<string, any> }} deps
 */
export function createRuntimeAndStacksRouter({ server, store, teamAccess, options = {} }) {
  const probeEnv = options.probeRuntimeEnvironment ?? probeRuntimeEnvironment;
  const setupImages = options.setupDockerBaseImages ?? setupDockerBaseImages;
  const triggerInstall = options.triggerDockerDesktopInstall ?? triggerDockerDesktopInstall;

  return {
    async handle({ request, response, segments, method }) {
      if (segments[1] === 'stacks' && segments.length === 2) {
        if (method !== 'GET') throw new HttpError(405, '技术栈目录仅支持 GET 请求。');
        respond(response, 200, getCatalogSnapshot());
        return true;
      }
      if (segments[1] !== 'runtime' || segments.length !== 3) return false;
      if (segments[2] === 'environment') {
        if (method !== 'GET') throw new HttpError(405, '运行环境检测仅支持 GET 请求。');
        respond(response, 200, { environment: await probeEnv() });
        return true;
      }
      if (segments[2] === 'setup') {
        if (method !== 'POST') throw new HttpError(405, '环境初始化仅支持 POST 请求。');
        return handleRuntimeSetup({ request, response, server, store, teamAccess, setupImages, triggerInstall });
      }
      return false;
    },
  };
}
