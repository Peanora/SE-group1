// @ts-check
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './documents.mjs';
import { contentRevision } from './model-config.mjs';
import { replaceFileAtomically } from './atomic-file.mjs';
import { ArtifactBlobStore, dehydrateRunForStorage, hydrateRunFromStorage, resolveArtifactContent } from './artifact-blobs.mjs';
import { SqliteLedger } from './sqlite-store.mjs';
import { normalizeAppProfile } from '../stacks/registry.mjs';

export { replaceFileAtomically };

export const SPLIT_STORAGE_FORMAT = 'split-runs-v1';
const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,128}$/u;

/** @param {string} target @param {string} contents */
async function writeAtomically(target, contents) {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600 });
    await replaceFileAtomically(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function sourceVersion(project) {
  const revision = contentRevision(project.source);
  if (project.currentSourceRevision === undefined && project.sourceGeneration === undefined && project.sourceVersions === undefined && project.appliedChangeId === undefined) return { revision, generation: 0 };
  if (project.currentSourceRevision !== revision || !Number.isSafeInteger(project.sourceGeneration) || project.sourceGeneration < 0 || !Array.isArray(project.sourceVersions) || !project.sourceVersions.length || project.sourceVersions.length > 20 || project.sourceVersions.at(-1)?.revision !== revision || project.sourceVersions.at(-1)?.generation !== project.sourceGeneration) throw new HttpError(409, '项目输入版本记录不一致，请保留现场并核对。');
  return { revision, generation: project.sourceGeneration };
}

/**
 * @template {{storageFormat?: string, runIds?: string[]}} T
 * @param {T} manifest
 */
function projectFields(manifest) {
  const fields = { ...manifest };
  delete fields.storageFormat;
  delete fields.runIds;
  return fields;
}

/**
 * @param {{sourceSuperseded?: boolean, sourceSnapshot?: object, sourceRevision?: string, sourceSupersededAt?: string, supersededByChangeId?: string}[]} runs
 * @param {object} source
 * @param {string} now
 * @param {string} changeId
 */
function markSupersededRuns(runs, source, now, changeId) {
  for (const run of runs) {
    if (run.sourceSuperseded) continue;
    run.sourceSnapshot ??= structuredClone(source);
    run.sourceRevision ??= contentRevision(run.sourceSnapshot);
    run.sourceSuperseded = true;
    run.sourceSupersededAt = now;
    run.supersededByChangeId = changeId;
  }
}

export class ProjectStore {
  constructor(directory) {
    this.directory = path.resolve(directory);
    this.blobs = new ArtifactBlobStore(this.directory);
    this.ledger = new SqliteLedger(path.join(this.directory, 'taskflow.sqlite'));
    this.projects = new Map();
    this.queues = new Map();
    this.persisted = new Map();
    this.persistedRuns = new Map();
    this.deleted = new Set();
    this.deleting = new Set();
  }

  runPath(projectId, runId) {
    return path.join(this.directory, 'projects', projectId, 'runs', `${runId}.json`);
  }

  /** @param {string} file */
  async #loadProject(file) {
    const raw = JSON.parse(await readFile(path.join(this.directory, file), 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.id || `${raw.id}.json` !== file) {
      throw new Error(`项目存档格式无效：${file}`);
    }
    const serializedRuns = new Map();
    const project = projectFields(raw);
    // Legacy single-file format.
    if (Array.isArray(raw.runs)) return { project, serializedRuns };
    if (raw.storageFormat !== SPLIT_STORAGE_FORMAT || !Array.isArray(raw.runIds)) {
      throw new Error(`项目存档格式无效：${file}`);
    }
    const runs = [];
    for (const runId of raw.runIds) {
      if (typeof runId !== 'string' || !SAFE_RUN_ID.test(runId)) throw new Error(`项目运行编号无效：${file}`);
      const runRaw = await readFile(this.runPath(raw.id, runId), 'utf8');
      const run = JSON.parse(runRaw);
      if (!run || typeof run !== 'object' || run.id !== runId) {
        throw new Error(`项目运行存档无效：${raw.id}/${runId}`);
      }
      runs.push(run);
      serializedRuns.set(runId, runRaw);
    }
    return { project: { ...project, runs }, serializedRuns };
  }

  async init() {
    await mkdir(this.directory, { recursive: true });
    this.ledger.open();
    const jsonLoadedIds = new Set();
    for (const file of await readdir(this.directory)) {
      if (!/^[0-9a-f-]{36}\.json$/u.test(file)) continue;
      const { project, serializedRuns } = await this.#loadProject(file);
      jsonLoadedIds.add(project.id);
      if (project.deletedAt) {
        this.deleted.add(project.id);
        this.ledger.syncProjectSnapshot(project);
        continue;
      }
      this.projects.set(project.id, project);
      this.persisted.set(project.id, structuredClone(project));
      if (serializedRuns.size) this.persistedRuns.set(project.id, serializedRuns);
      this.ledger.syncProjectSnapshot(project);
    }
    const { active: sqliteProjects, deletedIds } = this.ledger.loadProjects();
    for (const id of deletedIds) this.deleted.add(id);
    for (const project of sqliteProjects) {
      if (jsonLoadedIds.has(project.id) || this.deleted.has(project.id)) continue;
      this.projects.set(project.id, project);
      this.persisted.set(project.id, structuredClone(project));
    }
    return this;
  }

  list() {
    return [...this.projects.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(p => ({
      id: p.id, name: p.name, createdAt: p.createdAt, updatedAt: p.updatedAt, filename: p.source.filename,
      appProfile: p.appProfile ?? normalizeAppProfile(null),
      lastRunStatus: p.runs.at(-1)?.status ?? null, runCount: p.runs.length,
    }));
  }

  get(id) {
    const project = this.projects.get(id);
    if (!project) throw new HttpError(404, '未找到该项目。');
    return project;
  }

  getRun(projectId, runId) {
    const project = this.get(projectId);
    const run = project.runs.find(item => item.id === runId);
    if (!run) throw new HttpError(404, '未找到该运行。');
    return { project, run };
  }

  #publishedRun(projectId, runId) {
    this.get(projectId);
    const project = this.persisted.get(projectId);
    const run = project?.runs.find(item => item.id === runId);
    if (!project || !run) throw new HttpError(409, '该规划尚未保存完成，请稍后重试。');
    return { project, run };
  }

  /** Execution admission reads only the last successful file publication. */
  getPersistedRun(projectId, runId) {
    return structuredClone(this.#publishedRun(projectId, runId));
  }

  getPersistedRunContext(projectId, runId) {
    const { project, run } = this.#publishedRun(projectId, runId);
    const context = { id: project.id, source: project.source };
    for (const key of ['currentSourceRevision', 'sourceGeneration']) {
      if (Object.hasOwn(project, key)) context[key] = project[key];
    }
    return structuredClone({ project: context, run });
  }

  /** Periodic status checks only need the selected run. */
  getPersistedRunSnapshot(projectId, runId) {
    return structuredClone(this.#publishedRun(projectId, runId).run);
  }

  getSourceVersion(projectId) {
    const project = this.get(projectId), published = this.persisted.get(projectId);
    const current = sourceVersion(project);
    if (!published || JSON.stringify(sourceVersion(published)) !== JSON.stringify(current)) throw new HttpError(409, '项目输入尚未保存完成。');
    return { ...current, source: structuredClone(project.source) };
  }

  getPersistedProject(projectId) {
    this.get(projectId);
    const project = this.persisted.get(projectId);
    if (!project) throw new HttpError(409, '项目尚未保存完成。');
    return structuredClone(project);
  }

  async create({ name, source, appProfile = null }) {
    const now = new Date().toISOString();
    let normalizedProfile;
    try {
      normalizedProfile = normalizeAppProfile(appProfile);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : '无效的应用类型或技术栈配置。');
    }
    const project = {
      id: randomUUID(),
      name,
      source,
      appProfile: normalizedProfile,
      createdAt: now,
      updatedAt: now,
      runs: [],
    };
    this.projects.set(project.id, project);
    await this.save(project);
    return project;
  }

  save(project) {
    if (this.deleted.has(project.id) || this.deleting.has(project.id)) return Promise.reject(new HttpError(409, '项目正在删除或已删除，旧结果不能恢复项目。'));
    return this.#enqueue(project);
  }

  async #writeSplit(projectId, metaSnapshot, runSnapshots) {
    const knownRuns = this.persistedRuns.get(projectId) ?? new Map();
    const publishedRuns = new Map((this.persisted.get(projectId)?.runs ?? []).map(run => [run.id, run]));
    const nextSerialized = new Map();
    const normalizedRuns = [];
    const runIds = [];
    let runsDirCreated = false;
    for (const { id, serialized } of runSnapshots) {
      if (typeof id !== 'string' || !SAFE_RUN_ID.test(id)) throw new Error('Invalid run id');
      runIds.push(id);
      nextSerialized.set(id, serialized);
      if (knownRuns.get(id) !== serialized) {
        if (!runsDirCreated) {
          await mkdir(path.join(this.directory, 'projects', projectId, 'runs'), { recursive: true });
          runsDirCreated = true;
        }
        await writeAtomically(this.runPath(projectId, id), serialized);
        normalizedRuns.push(JSON.parse(serialized));
      } else {
        normalizedRuns.push(publishedRuns.get(id) ?? JSON.parse(serialized));
      }
    }
    const manifestJson = JSON.stringify({ storageFormat: SPLIT_STORAGE_FORMAT, ...metaSnapshot, runIds }, null, 2);
    const target = path.join(this.directory, `${projectId}.json`);
    await writeAtomically(target, manifestJson);
    this.persistedRuns.set(projectId, nextSerialized);
    const normalizedMeta = projectFields(JSON.parse(manifestJson));
    return { ...normalizedMeta, runs: normalizedRuns };
  }

  async remove(id, confirmationName) {
    const project = this.get(id);
    if (confirmationName !== project.name) throw new HttpError(409, '项目名称已变化，请刷新后重新确认删除。');
    if (this.deleting.has(id)) throw new HttpError(409, '该项目正在删除。');
    this.deleting.add(id);
    try {
      await this.flush(id);
      const snapshot = structuredClone(this.persisted.get(id));
      if (!snapshot || !/^[0-9a-f-]{36}$/u.test(id)) throw new Error('Invalid deletion target');
      snapshot.deletedAt = new Date().toISOString();
      const { runs, ...meta } = snapshot;
      const dehydratedRuns = await Promise.all(runs.map(run => dehydrateRunForStorage(run, this.blobs)));
      await this.#writeSplit(id, meta, dehydratedRuns.map(run => ({ id: run?.id, serialized: JSON.stringify(run) })));
      this.ledger.markProjectDeleted(id, snapshot.deletedAt);
      this.deleted.add(id); this.projects.delete(id); this.persisted.delete(id); this.persistedRuns.delete(id);
      return { deleted:true, projectId:id, runIds: runs.map(run=>run.id) };
    } catch { throw new HttpError(503, '删除未完成，项目和恢复资料已保留，请检查本地存储后重试。'); }
    finally { this.deleting.delete(id); }
  }

  async #enqueue(project, publication = null) {
    if (this.deleted.has(project.id) || this.deleting.has(project.id)) throw new HttpError(409, '项目正在删除或已删除，旧结果不能恢复项目。');
    project.updatedAt = new Date().toISOString();
    const { runs, ...meta } = project;
    const metaSnapshot = JSON.parse(JSON.stringify(meta));
    const clonedRuns = runs.map(run => structuredClone(run));
    const projectId = project.id;
    const previous = this.queues.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const published = this.persisted.get(projectId), live = this.projects.get(projectId);
      if (publication) {
        for (const existing of [published, live]) if (!existing || sourceVersion(existing).revision !== publication.baseRevision || sourceVersion(existing).generation !== publication.generation) throw new HttpError(409, '项目输入版本已变化，旧发布不能覆盖当前版本。');
      } else {
        for (const existing of [published, live]) if (existing?.currentSourceRevision !== undefined) {
          const current = sourceVersion(existing), incoming = sourceVersion(metaSnapshot);
          if (incoming.revision !== current.revision || incoming.generation !== current.generation) throw new HttpError(409, '旧项目存档不能覆盖新的输入版本。');
        }
      }
      const dehydratedRuns = await Promise.all(clonedRuns.map(run => dehydrateRunForStorage(run, this.blobs)));
      const runSnapshots = dehydratedRuns.map(run => ({ id: run?.id, serialized: JSON.stringify(run) }));
      const persisted = await this.#writeSplit(projectId, metaSnapshot, runSnapshots);
      this.ledger.syncProjectSnapshot(persisted);
      this.persisted.set(projectId, persisted);
    });
    this.queues.set(projectId, next);
    try { await next; } finally { if (this.queues.get(projectId) === next) this.queues.delete(projectId); }
  }

  /** Trusted checkpoint-only publication: write a complete clone before changing live identities. */
  async publishSourceChange(projectId, { baseRevision, generation, changeId, source, impact, changeHash, policyHash }) {
    const project = this.get(projectId), current = this.getSourceVersion(projectId);
    if (current.revision !== baseRevision || current.generation !== generation || typeof changeId !== 'string' || !/^[0-9a-f-]{36}$/u.test(changeId)) throw new HttpError(409, '输入变更版本已失效。');
    const snapshot = structuredClone(project), now = new Date().toISOString();
    const versions = snapshot.sourceVersions ?? [{ generation: 0, revision: current.revision, source: structuredClone(snapshot.source), at: snapshot.createdAt, changeId: null, impact: null }];
    if (versions.length >= 20) throw new HttpError(409, '输入版本已达到20版上限。');
    const revision = contentRevision(source);
    if (revision === current.revision) throw new HttpError(409, '输入内容未变化。');
    snapshot.source = structuredClone(source); snapshot.currentSourceRevision = revision; snapshot.sourceGeneration = generation + 1; snapshot.appliedChangeId = changeId;
    snapshot.sourceVersions = [...versions, { generation: generation + 1, revision, source: structuredClone(source), at: now, changeId, impact: structuredClone(impact), changeHash, policyHash }];
    markSupersededRuns(snapshot.runs, project.source, now, changeId);
    await this.#enqueue(snapshot, { baseRevision, generation });
    // No await between disk publication and the live field update. Queued callbacks retain these objects.
    for (const key of ['source', 'currentSourceRevision', 'sourceGeneration', 'sourceVersions', 'appliedChangeId', 'updatedAt']) project[key] = snapshot[key];
    for (const run of project.runs) {
      const saved = snapshot.runs.find(item => item.id === run.id);
      run.sourceSnapshot ??= saved.sourceSnapshot; run.sourceRevision ??= saved.sourceRevision;
      if (!run.sourceSuperseded) for (const key of ['sourceSuperseded', 'sourceSupersededAt', 'supersededByChangeId']) run[key] = saved[key];
    }
    return { revision, generation: generation + 1, changeId };
  }

  async flush(projectId) {
    if (projectId === undefined) { await Promise.all(this.queues.values()); return; }
    while (this.queues.has(projectId)) await this.queues.get(projectId);
  }

  async updateProject(projectId, updater) {
    const project = this.get(projectId);
    await updater(project);
    await this.save(project);
    return project;
  }

  saveWorkflowDraft(projectId, draft) {
    this.get(projectId);
    return this.ledger.saveWorkflowDraft(projectId, draft);
  }

  getWorkflowDraft(projectId) {
    this.get(projectId);
    return this.ledger.getWorkflowDraft(projectId);
  }

  saveWorkflowVersion(projectId, versionRecord) {
    this.get(projectId);
    return this.ledger.saveWorkflowVersion(projectId, versionRecord);
  }

  listWorkflowVersions(projectId) {
    this.get(projectId);
    return this.ledger.listWorkflowVersions(projectId);
  }

  getWorkflowVersion(projectId, versionId) {
    this.get(projectId);
    return this.ledger.getWorkflowVersion(projectId, versionId);
  }

  recordNodeAttempt(runId, attemptRecord) {
    return this.ledger.recordNodeAttempt(runId, attemptRecord);
  }

  listNodeAttempts(runId) {
    return this.ledger.listNodeAttempts(runId);
  }

  recordCheckpoint(runId, checkpointRecord) {
    return this.ledger.recordCheckpoint(runId, checkpointRecord);
  }

  listCheckpoints(runId) {
    return this.ledger.listCheckpoints(runId);
  }

  getCheckpoint(runId, checkpointId) {
    return this.ledger.getCheckpoint(runId, checkpointId);
  }

  appendAuditEvent(input) {
    return this.ledger.appendAuditEvent(input);
  }

  queryAuditEvents(query) {
    return this.ledger.queryAuditEvents(query);
  }

  replaceRunFacts(projectId, runId, facts) {
    return this.ledger.replaceRunFacts(projectId, runId, facts);
  }

  queryRunFacts(query) {
    return this.ledger.queryRunFacts(query);
  }

  readArtifactContent(artifact, options) {
    return resolveArtifactContent(artifact, this.blobs, options);
  }

  hydrateRun(run) {
    return hydrateRunFromStorage(run, this.blobs);
  }

  getStorageStats() {
    return this.ledger.getStats();
  }

  close() {
    this.ledger.close();
  }
}
