import { HttpError, parseDocument } from '../core/documents.mjs';
import { projectDetailForApi } from '../core/run-projection.mjs';
import { inferAppProfile } from '../stacks/infer-profile.mjs';
import { normalizeAppProfile } from '../stacks/registry.mjs';
import { dataFields, readJson, respond } from './http-utils.mjs';
import { extractAppProfile } from './routes-runtime.mjs';

async function handleProjectsCollection({ request, response, method, store, projectSourceVersion }) {
  if (method === 'GET') {
    respond(response, 200, { projects: store.list() });
    return true;
  }
  if (method === 'POST') {
    const body = await readJson(request);
    const parsed = parseDocument(body);
    const appProfile = extractAppProfile(body) ?? inferAppProfile(parsed.source.content);
    const project = await store.create({ ...parsed, ...(appProfile ? { appProfile } : {}) });
    respond(response, 201, { project: { ...project, ...projectSourceVersion(project.id) } });
    return true;
  }
  throw new HttpError(405, '该接口不支持此请求方法。');
}

async function handleProjectDelete({ request, response, projectId, store, factoryWorkbench, factoryDeletionLocks }) {
  const body = await readJson(request);
  const expectedName = typeof body?.name === 'string' ? body.name.trim() : '';
  const project = store.get(projectId);
  if (expectedName && expectedName !== project.name) {
    throw new HttpError(400, '输入的项目名称与当前项目不一致。');
  }
  if (factoryWorkbench.status(projectId)?.running) {
    throw new HttpError(409, '请先停止当前项目的本地 Factory 后再删除项目。');
  }
  factoryDeletionLocks.add(projectId);
  try {
    await store.delete(projectId, expectedName || project.name);
  } finally {
    factoryDeletionLocks.delete(projectId);
  }
  respond(response, 200, { deleted: true, projectId });
  return true;
}

async function handleProjectChanges({ request, response, segments, method, projectId, sourceChangeService }) {
  if (!sourceChangeService) throw new HttpError(503, '需求变更服务暂不可用。');
  if (segments.length === 4 && method === 'GET') {
    respond(response, 200, await sourceChangeService.list({ projectId }));
    return true;
  }
  if (segments.length === 4 && method === 'POST') {
    const body = await readJson(request);
    const created = await sourceChangeService.request({ ...body, projectId });
    respond(response, 201, { change: created });
    return true;
  }
  if (segments.length === 5 && segments[4] === 'parse' && method === 'POST') {
    const input = await readJson(request);
    const body = dataFields(input, Object.hasOwn(input, 'fileBase64') ? ['filename', 'fileBase64'] : ['filename', 'content']);
    respond(response, 200, { source: parseDocument(body).source });
    return true;
  }
  if (segments.length === 6 && segments[5] === 'apply' && method === 'POST') {
    const body = dataFields(await readJson(request), ['baseRevision', 'generation']);
    respond(response, 200, { change: await sourceChangeService.apply({ ...body, projectId, changeId: segments[4] }) });
    return true;
  }
  throw new HttpError(['GET', 'POST'].includes(method) ? 404 : 405, '未找到该变更接口或请求方法不受支持。');
}

export function createProjectsRouter({
  store,
  sourceChangeService,
  factoryWorkbench,
  factoryDeletionLocks,
  projectSourceVersion,
}) {
  return {
    async handle({ request, response, segments, method }) {
      if (segments[1] !== 'projects') return false;
      if (segments.length === 2) {
        return handleProjectsCollection({ request, response, method, store, projectSourceVersion });
      }
      const projectId = segments[2];
      if (segments.length === 3 && method === 'GET') {
        const project = store.get(projectId);
        const searchParams = new URL(request.url || '/', 'http://localhost').searchParams;
        const projected = projectDetailForApi(project, {
          compact: searchParams.get('compact') === '1',
          full: searchParams.get('full') === '1',
        });
        const appProfile = projected.appProfile ?? normalizeAppProfile(null);
        respond(response, 200, { project: { ...projected, appProfile, ...projectSourceVersion(projectId) } });
        return true;
      }
      if (segments.length === 3 && method === 'DELETE') {
        return handleProjectDelete({ request, response, projectId, store, factoryWorkbench, factoryDeletionLocks });
      }
      if (segments[3] === 'changes') {
        return handleProjectChanges({ request, response, segments, method, projectId, sourceChangeService });
      }

      return false;
    },
  };
}
