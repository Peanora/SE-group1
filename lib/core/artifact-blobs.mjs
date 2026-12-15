// @ts-check
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { replaceFileAtomically } from './atomic-file.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/u;
const MAX_CACHE_ENTRIES = 128;

export function sha256Utf8(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function isValidHash(hash) {
  return typeof hash === 'string' && SHA256_RE.test(hash);
}

/**
 * Content-addressed UTF-8 blob store for run artifacts so identical reports,
 * logs, and appendices are stored once on disk instead of duplicated across
 * run JSON snapshots, SQLite rows, and revision histories.
 */
export class ArtifactBlobStore {
  /** @param {string} rootDirectory */
  constructor(rootDirectory) {
    this.blobsDir = path.join(path.resolve(rootDirectory), 'blobs');
    /** @type {Map<string, string>} */
    this.cache = new Map();
  }

  /** @param {string} hash */
  blobPath(hash) {
    if (!isValidHash(hash)) throw new Error(`Invalid blob hash: ${String(hash)}`);
    return path.join(this.blobsDir, hash.slice(0, 2), `${hash}.blob`);
  }

  #remember(hash, text) {
    if (this.cache.has(hash)) this.cache.delete(hash);
    this.cache.set(hash, text);
    if (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  /**
   * Persist UTF-8 content idempotently under its SHA-256 digest.
   * @param {string} content
   * @returns {Promise<{ sha256: string, bytes: number }>}
   */
  async put(content) {
    const text = typeof content === 'string' ? content : String(content ?? '');
    const sha256 = sha256Utf8(text);
    const bytes = Buffer.byteLength(text, 'utf8');
    const target = this.blobPath(sha256);
    this.#remember(sha256, text);
    try {
      await access(target);
      return { sha256, bytes };
    } catch {
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const tmp = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
        await replaceFileAtomically(tmp, target);
      } catch (err) {
        await unlink(tmp).catch(() => { /* ignore cleanup error */ });
        // Concurrent writer may have already placed the immutable content-addressed file.
        try {
          await access(target);
        } catch {
          throw err;
        }
      }
      return { sha256, bytes };
    }
  }

  /**
   * Read UTF-8 content by SHA-256 digest. Returns null when missing.
   * @param {string} hash
   * @param {{verify?: boolean}} [options] Check the persisted bytes, bypassing cached text.
   * @returns {Promise<string|null>}
   */
  async get(hash, { verify = false } = {}) {
    if (!isValidHash(hash)) return null;
    if (verify) this.cache.delete(hash);
    if (this.cache.has(hash)) {
      const hit = this.cache.get(hash) ?? null;
      if (hit !== null) this.#remember(hash, hit);
      return hit;
    }
    try {
      const bytes = await readFile(this.blobPath(hash));
      if (verify && createHash('sha256').update(bytes).digest('hex') !== hash) return null;
      const text = bytes.toString('utf8');
      this.#remember(hash, text);
      return text;
    } catch (err) {
      if (err && typeof err === 'object' && /** @type {{ code?: string }} */ (err).code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }
}

async function dehydrateArtifactsList(artifacts, blobStore) {
  if (!Array.isArray(artifacts) || !artifacts.length) return { list: artifacts, byName: new Map() };
  const byName = new Map();
  const list = [];
  for (const item of artifacts) {
    if (!item || typeof item !== 'object') {
      list.push(item);
      continue;
    }
    if (typeof item.content === 'string') {
      const { sha256, bytes } = await blobStore.put(item.content);
      const dehydrated = { ...item, sha256, bytes, blobRef: sha256 };
      delete dehydrated.content;
      list.push(dehydrated);
      if (typeof item.name === 'string') byName.set(item.name, dehydrated);
    } else {
      list.push(item);
      if (typeof item.name === 'string') byName.set(item.name, item);
    }
  }
  return { list, byName };
}

function stripDuplicateTraceLogs(nodeTraces, artifactByName) {
  if (!nodeTraces || typeof nodeTraces !== 'object') return nodeTraces;
  let mutated = false;
  const next = {};
  for (const [nodeId, trace] of Object.entries(nodeTraces)) {
    const suite = trace?.testSuite;
    if (suite && typeof suite.rawLog === 'string' && suite.logArtifact && artifactByName.has(suite.logArtifact)) {
      const { rawLog, ...restSuite } = suite;
      next[nodeId] = {
        ...trace,
        testSuite: {
          ...restSuite,
          rawLogRef: suite.logArtifact,
          rawLogBytes: Buffer.byteLength(rawLog, 'utf8'),
        },
      };
      mutated = true;
    } else {
      next[nodeId] = trace;
    }
  }
  return mutated ? next : nodeTraces;
}

function stripDuplicateMeetingMarkdown(meeting, artifactByName) {
  if (!meeting || typeof meeting !== 'object') return meeting;
  let copy = null;
  if (typeof meeting.minutesMarkdown === 'string' && artifactByName.has('meeting-minutes.md')) {
    copy = copy || { ...meeting };
    delete copy.minutesMarkdown;
    copy.minutesArtifactRef = 'meeting-minutes.md';
  }
  if (typeof meeting.prdMarkdown === 'string' && artifactByName.has('prd.md')) {
    copy = copy || { ...meeting };
    delete copy.prdMarkdown;
    copy.prdArtifactRef = 'prd.md';
  }
  return copy ?? meeting;
}

/**
 * Produce a storage-optimized shallow copy of a run record: artifact bodies are
 * moved into the content-addressed blob store and duplicated trace/meeting text
 * is replaced by artifact references. Never mutates the input run object.
 * @param {any} run
 * @param {ArtifactBlobStore} blobStore
 */
export async function dehydrateRunForStorage(run, blobStore) {
  if (!run || typeof run !== 'object' || !blobStore) return run;
  const { list: artifacts, byName } = await dehydrateArtifactsList(run.artifacts, blobStore);
  const nodeTraces = stripDuplicateTraceLogs(run.nodeTraces, byName);
  const ad = run.automaticDelivery && typeof run.automaticDelivery === 'object'
    ? {
      ...run.automaticDelivery,
      ...(run.automaticDelivery.meeting
        ? { meeting: stripDuplicateMeetingMarkdown(run.automaticDelivery.meeting, byName) }
        : {}),
    }
    : run.automaticDelivery;
  return {
    ...run,
    ...(Array.isArray(artifacts) ? { artifacts } : {}),
    ...(nodeTraces !== undefined ? { nodeTraces } : {}),
    ...(ad !== undefined ? { automaticDelivery: ad } : {}),
  };
}

/**
 * Resolve a single artifact's content either inline or from its content-addressed blob.
 * @param {any} artifact
 * @param {ArtifactBlobStore|null} blobStore
 * @param {{verify?: boolean}} [options]
 * @returns {Promise<string|null>}
 */
export async function resolveArtifactContent(artifact, blobStore, options) {
  if (!artifact || typeof artifact !== 'object') return null;
  if (typeof artifact.content === 'string' && !(options?.verify && artifact.blobRef)) return artifact.content;
  const ref = artifact.blobRef || artifact.sha256;
  if (!ref || !blobStore) return null;
  return blobStore.get(ref, options);
}

async function hydrateArtifactEntries(artifacts, blobStore) {
  const contentByName = new Map();
  const hydratedArtifacts = [];
  for (const item of artifacts) {
    if (!item || typeof item !== 'object') {
      hydratedArtifacts.push(item);
      continue;
    }
    const content = await resolveArtifactContent(item, blobStore);
    const hydrated = content !== null && typeof item.content !== 'string' ? { ...item, content } : item;
    hydratedArtifacts.push(hydrated);
    if (typeof item.name === 'string' && content !== null) contentByName.set(item.name, content);
  }
  return { hydratedArtifacts, contentByName };
}

function hydrateTraceRawLogs(nodeTraces, contentByName) {
  if (!nodeTraces || typeof nodeTraces !== 'object') return nodeTraces;
  const nextTraces = {};
  for (const [nodeId, trace] of Object.entries(nodeTraces)) {
    const suite = trace?.testSuite;
    const ref = suite && typeof suite.rawLog !== 'string' ? suite.rawLogRef : null;
    if (ref && contentByName.has(ref)) {
      nextTraces[nodeId] = { ...trace, testSuite: { ...suite, rawLog: contentByName.get(ref) } };
    } else {
      nextTraces[nodeId] = trace;
    }
  }
  return nextTraces;
}

function hydrateMeetingMarkdown(automaticDelivery, contentByName) {
  const meeting = automaticDelivery?.meeting;
  if (!meeting || typeof meeting !== 'object') return automaticDelivery;
  const minRef = meeting.minutesArtifactRef;
  const prdRef = meeting.prdArtifactRef;
  if (!minRef && !prdRef) return automaticDelivery;
  const nextMeeting = { ...meeting };
  if (minRef && !nextMeeting.minutesMarkdown && contentByName.has(minRef)) {
    nextMeeting.minutesMarkdown = contentByName.get(minRef);
  }
  if (prdRef && !nextMeeting.prdMarkdown && contentByName.has(prdRef)) {
    nextMeeting.prdMarkdown = contentByName.get(prdRef);
  }
  return { ...automaticDelivery, meeting: nextMeeting };
}

/**
 * Hydrate dehydrated artifact bodies and duplicate references for legacy API callers
 * that expect inline content in a run snapshot.
 * @param {any} run
 * @param {ArtifactBlobStore|null} blobStore
 */
export async function hydrateRunFromStorage(run, blobStore) {
  if (!run || typeof run !== 'object' || !blobStore || !Array.isArray(run.artifacts)) return run;
  const { hydratedArtifacts, contentByName } = await hydrateArtifactEntries(run.artifacts, blobStore);
  const nodeTraces = hydrateTraceRawLogs(run.nodeTraces, contentByName);
  const automaticDelivery = hydrateMeetingMarkdown(run.automaticDelivery, contentByName);
  return { ...run, artifacts: hydratedArtifacts, nodeTraces, automaticDelivery };
}
