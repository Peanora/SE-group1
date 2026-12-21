import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../../core/documents.mjs';
import { ensureProjectRoster } from '../roster/resident-bots.mjs';
import {
  logicalEntryKey,
  parseMemoryMarkdown,
  parseSoulMarkdown,
  serializeMemoryMarkdown,
  serializeSoulMarkdown,
  sha256Text,
} from './bot-markdown-codec.mjs';

const VALID_BOT_ID_RE = /^[a-z0-9_-]{2,32}$/u;
const MAX_BOT_MD_BYTES = 256 * 1024;

async function assertNoSymlinkChain(rootDir, targetFile) {
  const canonicalRoot = await realpath(rootDir);
  const resolvedTarget = path.resolve(canonicalRoot, targetFile);
  const rel = path.relative(canonicalRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new HttpError(403, 'Bot 记忆文件路径越界，已拒绝访问。');
  }
  let cursor = canonicalRoot;
  for (const part of rel.split(path.sep)) {
    cursor = path.join(cursor, part);
    if (!existsSync(cursor)) break;
    const st = await lstat(cursor);
    if (st.isSymbolicLink()) {
      throw new HttpError(403, `拒绝通过符号链接或挂载点读写 Bot 记忆文件：${part}`);
    }
  }
  return resolvedTarget;
}

async function atomicWriteUtf8(rootDir, relPath, content) {
  const target = await assertNoSymlinkChain(rootDir, relPath);
  await mkdir(path.dirname(target), { recursive: true });
  await assertNoSymlinkChain(rootDir, relPath);
  const tmp = `${target}.tf-${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, target);
  return target;
}

async function safeReadUtf8(rootDir, relPath) {
  const target = await assertNoSymlinkChain(rootDir, relPath);
  if (!existsSync(target)) return { exists: false, text: null, hash: null, target };
  const st = await lstat(target);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new HttpError(403, `Bot 记忆文件不是普通文件：${relPath}`);
  }
  if (st.size > MAX_BOT_MD_BYTES) {
    throw new HttpError(413, `Bot 记忆文件超过 ${MAX_BOT_MD_BYTES} 字节上限：${relPath}`);
  }
  const text = await readFile(target, 'utf8');
  return { exists: true, text, hash: sha256Text(text), target };
}

function resolveBotScopedMemories(memoryStore, projectId, bot) {
  // Isolate per-bot memories strictly by botId tag or exact role without leaking shared entries across bots.
  const all = memoryStore.recall({ projectId, role: bot.role, paths: [], limit: 200 });
  return all.filter(entry => entry.role === bot.role && (!entry.botId || entry.botId === bot.botId));
}

function entryFingerprint(entry) {
  return sha256Text(JSON.stringify({
    category: entry.category,
    modulePath: entry.modulePath,
    title: entry.title,
    content: entry.content,
  }));
}

function toEntryMap(entries) {
  const map = new Map();
  for (const item of entries || []) {
    map.set(logicalEntryKey(item), {
      entryKey: logicalEntryKey(item),
      id: item.id || null,
      category: item.category || 'adr',
      modulePath: item.modulePath || '*',
      title: String(item.title || '').trim(),
      content: String(item.content || '').trim(),
    });
  }
  return map;
}

function mergeMemoryThreeWay(baseList, dbList, diskList) {
  const baseMap = toEntryMap(baseList);
  const dbMap = toEntryMap(dbList);
  const diskMap = toEntryMap(diskList);
  const allKeys = new Set([...baseMap.keys(), ...dbMap.keys(), ...diskMap.keys()]);
  const merged = [];
  const conflicts = [];

  for (const key of allKeys) {
    const base = baseMap.get(key) || null;
    const db = dbMap.get(key) || null;
    const disk = diskMap.get(key) || null;
    const baseFp = base ? entryFingerprint(base) : null;
    const dbFp = db ? entryFingerprint(db) : null;
    const diskFp = disk ? entryFingerprint(disk) : null;

    if (dbFp === diskFp) {
      if (db) merged.push(db);
      continue;
    }
    if (dbFp === baseFp) {
      if (disk) merged.push(disk);
      continue;
    }
    if (diskFp === baseFp) {
      if (db) merged.push(db);
      continue;
    }
    conflicts.push({
      entryKey: key,
      reason: 'both_modified',
      dbEntry: db,
      diskEntry: disk,
    });
    if (db) merged.push(db);
  }

  return { merged, conflicts };
}

function applyMemoriesToStore(memoryStore, projectId, bot, desiredEntries) {
  const current = resolveBotScopedMemories(memoryStore, projectId, bot);
  const currentByKey = new Map(current.map(e => [logicalEntryKey(e), e]));
  const desiredByKey = toEntryMap(desiredEntries);
  let created = 0;
  let updated = 0;
  let removed = 0;

  for (const [key, desired] of desiredByKey) {
    const existing = currentByKey.get(key);
    if (!existing) {
      memoryStore.remember({
        projectId,
        role: bot.role,
        botId: bot.botId,
        entryKey: key,
        category: desired.category,
        modulePath: desired.modulePath,
        title: desired.title,
        content: desired.content,
      });
      created += 1;
    } else if (entryFingerprint(existing) !== entryFingerprint(desired)) {
      memoryStore.supersede(existing.id, {
        projectId,
        role: bot.role,
        botId: bot.botId,
        entryKey: key,
        category: desired.category,
        modulePath: desired.modulePath,
        title: desired.title,
        content: desired.content,
      });
      updated += 1;
    }
  }

  for (const [key, existing] of currentByKey) {
    if (!desiredByKey.has(key)) {
      memoryStore.retireMemory?.(existing.id);
      removed += 1;
    }
  }

  return { created, updated, removed };
}

async function exportSoulToDisk(memoryStore, projectId, repoRoot, bot, relPath, dbText, dbHash) {
  await atomicWriteUtf8(repoRoot, relPath, dbText);
  memoryStore.saveBotSyncState?.({
    projectId, botId: bot.botId, fileKind: 'soul',
    baseDiskHash: dbHash, baseDbHash: dbHash, baseSnapshot: parseSoulMarkdown(dbText),
  });
  return { botId: bot.botId, fileKind: 'soul', action: 'exported', path: relPath.replace(/\\/gu, '/') };
}

function importSoulFromDisk(memoryStore, projectId, bot, relPath, disk) {
  const parsed = parseSoulMarkdown(disk.text);
  const updatedBot = memoryStore.upsertResidentBot({
    ...bot,
    ...(parsed.displayName ? { displayName: parsed.displayName } : {}),
    ...(parsed.specialty !== null ? { specialty: parsed.specialty } : {}),
    modulePaths: parsed.modulePaths,
    systemPersona: parsed.systemPersona || bot.systemPersona,
    lastSummary: parsed.lastSummary || bot.lastSummary,
  });
  const nextDbHash = sha256Text(serializeSoulMarkdown(updatedBot));
  memoryStore.saveBotSyncState?.({
    projectId, botId: bot.botId, fileKind: 'soul',
    baseDiskHash: disk.hash, baseDbHash: nextDbHash, baseSnapshot: parsed,
  });
  return {
    botId: bot.botId, fileKind: 'soul', action: 'imported',
    path: relPath.replace(/\\/gu, '/'), ignoredForbiddenKeys: parsed.ignoredForbiddenKeys,
  };
}

function computeSyncDiff(state, dbHash, diskHash) {
  return {
    dbChanged: !state || state.baseDbHash !== dbHash,
    diskChanged: !state || state.baseDiskHash !== diskHash,
  };
}

function makeDeletionConflict(botId, fileKind, relPath, message) {
  return { botId, fileKind, action: 'deletion_conflict', path: relPath.replace(/\\/gu, '/'), message };
}

function classifySyncAction({ direction, diskExists, forceDelete, state, dbHash, diskHash }) {
  if (direction === 'export' || (!diskExists && !state)) return 'export';
  if (!diskExists && !forceDelete) return 'deletion_conflict';
  const { dbChanged, diskChanged } = computeSyncDiff(state, dbHash, diskHash);
  if (direction === 'import' || (!dbChanged && diskChanged)) return 'import';
  if (dbChanged && !diskChanged) return 'export';
  if (!dbChanged && !diskChanged) return 'no_op';
  return 'conflict_or_merge';
}

async function syncOneSoul({ memoryStore, projectId, repoRoot, bot, direction, forceDelete = false }) {
  const relPath = path.join('.taskflow', 'bots', `${bot.botId}.SOUL.md`);
  const dbText = serializeSoulMarkdown(bot);
  const dbHash = sha256Text(dbText);
  const disk = await safeReadUtf8(repoRoot, relPath);
  const state = memoryStore.getBotSyncState?.(projectId, bot.botId, 'soul') || null;
  const action = classifySyncAction({ direction, diskExists: disk.exists, forceDelete, state, dbHash, diskHash: disk.hash });

  if (action === 'export') return exportSoulToDisk(memoryStore, projectId, repoRoot, bot, relPath, dbText, dbHash);
  if (action === 'deletion_conflict') {
    return makeDeletionConflict(bot.botId, 'soul', relPath, '磁盘 SOUL.md 已被删除，已阻止自动清空数据库人格配置；请手动恢复或执行导出。');
  }
  if (action === 'import') return importSoulFromDisk(memoryStore, projectId, bot, relPath, disk);
  if (action === 'no_op') return { botId: bot.botId, fileKind: 'soul', action: 'no_op', path: relPath.replace(/\\/gu, '/') };
  return {
    botId: bot.botId, fileKind: 'soul', action: 'conflict', path: relPath.replace(/\\/gu, '/'),
    message: 'SQLite 与磁盘 SOUL.md 同时发生修改，已保留双方内容并等待显式选择导出或导入。',
  };
}

async function exportMemoryToDisk(memoryStore, projectId, repoRoot, bot, relPath, dbEntries, dbText, dbHash) {
  await atomicWriteUtf8(repoRoot, relPath, dbText);
  memoryStore.saveBotSyncState?.({
    projectId, botId: bot.botId, fileKind: 'memory',
    baseDiskHash: dbHash, baseDbHash: dbHash, baseSnapshot: [...toEntryMap(dbEntries).values()],
  });
  return { botId: bot.botId, fileKind: 'memory', action: 'exported', path: relPath.replace(/\\/gu, '/'), entryCount: dbEntries.length };
}

function importMemoryFromDisk(memoryStore, projectId, bot, relPath, disk) {
  const parsedEntries = parseMemoryMarkdown(disk.text);
  const applied = applyMemoriesToStore(memoryStore, projectId, bot, parsedEntries);
  const refreshed = resolveBotScopedMemories(memoryStore, projectId, bot);
  const nextDbHash = sha256Text(serializeMemoryMarkdown(bot, refreshed));
  memoryStore.saveBotSyncState?.({
    projectId, botId: bot.botId, fileKind: 'memory',
    baseDiskHash: disk.hash, baseDbHash: nextDbHash, baseSnapshot: [...toEntryMap(refreshed).values()],
  });
  return { botId: bot.botId, fileKind: 'memory', action: 'imported', path: relPath.replace(/\\/gu, '/'), ...applied };
}

async function resolveThreeWayMemorySync({ memoryStore, projectId, repoRoot, bot, relPath, state, dbEntries, disk }) {
  const baseSnapshot = Array.isArray(state?.baseSnapshot) ? state.baseSnapshot : [];
  const { merged, conflicts } = mergeMemoryThreeWay(baseSnapshot, dbEntries, parseMemoryMarkdown(disk.text));
  if (conflicts.length) {
    return {
      botId: bot.botId, fileKind: 'memory', action: 'conflict', path: relPath.replace(/\\/gu, '/'), conflicts,
      message: `检测到 ${conflicts.length} 条记忆在 SQLite 与磁盘同时被修改，已保留双方版本拒绝静默覆盖。`,
    };
  }
  const applied = applyMemoriesToStore(memoryStore, projectId, bot, merged);
  const refreshed = resolveBotScopedMemories(memoryStore, projectId, bot);
  const mergedText = serializeMemoryMarkdown(bot, refreshed);
  const mergedHash = sha256Text(mergedText);
  await atomicWriteUtf8(repoRoot, relPath, mergedText);
  memoryStore.saveBotSyncState?.({
    projectId, botId: bot.botId, fileKind: 'memory',
    baseDiskHash: mergedHash, baseDbHash: mergedHash, baseSnapshot: [...toEntryMap(refreshed).values()],
  });
  return { botId: bot.botId, fileKind: 'memory', action: 'merged', path: relPath.replace(/\\/gu, '/'), ...applied };
}

async function syncOneMemory({ memoryStore, projectId, repoRoot, bot, direction, forceDelete = false }) {
  const relPath = path.join('.taskflow', 'bots', `${bot.botId}.MEMORY.md`);
  const dbEntries = resolveBotScopedMemories(memoryStore, projectId, bot);
  const dbText = serializeMemoryMarkdown(bot, dbEntries);
  const dbHash = sha256Text(dbText);
  const disk = await safeReadUtf8(repoRoot, relPath);
  const state = memoryStore.getBotSyncState?.(projectId, bot.botId, 'memory') || null;
  const action = classifySyncAction({ direction, diskExists: disk.exists, forceDelete, state, dbHash, diskHash: disk.hash });

  if (action === 'export') return exportMemoryToDisk(memoryStore, projectId, repoRoot, bot, relPath, dbEntries, dbText, dbHash);
  if (action === 'deletion_conflict') {
    return makeDeletionConflict(bot.botId, 'memory', relPath, '磁盘 MEMORY.md 已被删除，已阻止自动清空数据库记忆；请手动确认恢复或重新导出。');
  }
  if (action === 'no_op') {
    return { botId: bot.botId, fileKind: 'memory', action: 'no_op', path: relPath.replace(/\\/gu, '/'), entryCount: dbEntries.length };
  }
  if (action === 'import') return importMemoryFromDisk(memoryStore, projectId, bot, relPath, disk);
  return resolveThreeWayMemorySync({ memoryStore, projectId, repoRoot, bot, relPath, state, dbEntries, disk });
}

/**
 * Bidirectional 3-way sync between SQLite resident bots/memories and `.taskflow/bots/*.md` (C06 / R8).
 * @param {any} options
 */
export async function syncProjectBotsMarkdown({
  memoryStore,
  projectId,
  repoRoot,
  direction = 'bidirectional',
  botIds = null,
}) {
  if (!memoryStore || !projectId || !repoRoot) {
    throw new HttpError(400, '同步常驻 Bot 记忆需要有效的项目与本地目录。');
  }
  if (!['bidirectional', 'export', 'import'].includes(direction)) {
    throw new HttpError(400, `无效的同步方向：${direction}`);
  }
  ensureProjectRoster(memoryStore, projectId);
  const allBots = memoryStore.listResidentBots(projectId);
  const filterSet = Array.isArray(botIds) && botIds.length ? new Set(botIds) : null;
  const targetBots = allBots.filter(b => VALID_BOT_ID_RE.test(b.botId) && (!filterSet || filterSet.has(b.botId)));
  const results = [];
  for (const bot of targetBots) {
    results.push(await syncOneSoul({ memoryStore, projectId, repoRoot, bot, direction }));
    results.push(await syncOneMemory({ memoryStore, projectId, repoRoot, bot, direction }));
  }
  return {
    direction,
    syncedAt: new Date().toISOString(),
    results,
    conflicts: results.filter(r => r.action === 'conflict' || r.action === 'deletion_conflict'),
  };
}

/**
 * Read current `.SOUL.md` and `.MEMORY.md` representation for a single resident bot.
 * @param {any} options
 */
export async function readBotMarkdownBundle({ memoryStore, projectId, botId, repoRoot = null }) {
  if (!VALID_BOT_ID_RE.test(String(botId || ''))) {
    throw new HttpError(400, '无效的常驻成员 ID。');
  }
  ensureProjectRoster(memoryStore, projectId);
  const bot = memoryStore.getResidentBot(projectId, botId);
  if (!bot) throw new HttpError(404, `未找到常驻成员：${botId}`);
  const entries = resolveBotScopedMemories(memoryStore, projectId, bot);
  const dbSoul = serializeSoulMarkdown(bot);
  const dbMemory = serializeMemoryMarkdown(bot, entries);
  let diskSoul = null;
  let diskMemory = null;
  if (repoRoot && existsSync(repoRoot)) {
    const s = await safeReadUtf8(repoRoot, path.join('.taskflow', 'bots', `${botId}.SOUL.md`)).catch(() => null);
    const m = await safeReadUtf8(repoRoot, path.join('.taskflow', 'bots', `${botId}.MEMORY.md`)).catch(() => null);
    diskSoul = s?.exists ? s.text : null;
    diskMemory = m?.exists ? m.text : null;
  }
  return {
    botId,
    soulMarkdown: diskSoul ?? dbSoul,
    memoryMarkdown: diskMemory ?? dbMemory,
    hasDiskFiles: Boolean(diskSoul || diskMemory),
    paths: {
      soul: `.taskflow/bots/${botId}.SOUL.md`,
      memory: `.taskflow/bots/${botId}.MEMORY.md`,
    },
  };
}

async function saveSoulBundle(memoryStore, projectId, bot, repoRoot, soulMarkdown) {
  const parsed = parseSoulMarkdown(soulMarkdown);
  const updatedBot = memoryStore.upsertResidentBot({
    ...bot,
    ...(parsed.displayName ? { displayName: parsed.displayName } : {}),
    ...(parsed.specialty !== null ? { specialty: parsed.specialty } : {}),
    modulePaths: parsed.modulePaths,
    systemPersona: parsed.systemPersona || bot.systemPersona,
    lastSummary: parsed.lastSummary || bot.lastSummary,
  });
  if (repoRoot && existsSync(repoRoot)) {
    const canonicalSoul = serializeSoulMarkdown(updatedBot);
    const hash = sha256Text(canonicalSoul);
    await atomicWriteUtf8(repoRoot, path.join('.taskflow', 'bots', `${bot.botId}.SOUL.md`), canonicalSoul);
    memoryStore.saveBotSyncState?.({
      projectId, botId: bot.botId, fileKind: 'soul', baseDiskHash: hash, baseDbHash: hash, baseSnapshot: parsed,
    });
  }
  return { updatedBot, ignoredForbiddenKeys: parsed.ignoredForbiddenKeys };
}

async function saveMemoryBundle(memoryStore, projectId, bot, repoRoot, memoryMarkdown) {
  const memoryStats = applyMemoriesToStore(memoryStore, projectId, bot, parseMemoryMarkdown(memoryMarkdown));
  const refreshed = resolveBotScopedMemories(memoryStore, projectId, bot);
  if (repoRoot && existsSync(repoRoot)) {
    const canonicalMem = serializeMemoryMarkdown(bot, refreshed);
    const hash = sha256Text(canonicalMem);
    await atomicWriteUtf8(repoRoot, path.join('.taskflow', 'bots', `${bot.botId}.MEMORY.md`), canonicalMem);
    memoryStore.saveBotSyncState?.({
      projectId, botId: bot.botId, fileKind: 'memory',
      baseDiskHash: hash, baseDbHash: hash, baseSnapshot: [...toEntryMap(refreshed).values()],
    });
  }
  return memoryStats;
}

export async function writeBotMarkdownBundle({
  memoryStore, projectId, botId, repoRoot = null, soulMarkdown = null, memoryMarkdown = null,
}) {
  if (!VALID_BOT_ID_RE.test(String(botId || ''))) throw new HttpError(400, '无效的常驻成员 ID。');
  ensureProjectRoster(memoryStore, projectId);
  const bot = memoryStore.getResidentBot(projectId, botId);
  if (!bot) throw new HttpError(404, `未找到常驻成员：${botId}`);

  let updatedBot = bot;
  let ignoredForbiddenKeys = [];
  if (typeof soulMarkdown === 'string') {
    ({ updatedBot, ignoredForbiddenKeys } = await saveSoulBundle(memoryStore, projectId, bot, repoRoot, soulMarkdown));
  }
  const memoryStats = typeof memoryMarkdown === 'string'
    ? await saveMemoryBundle(memoryStore, projectId, updatedBot, repoRoot, memoryMarkdown)
    : null;
  return {
    bot: updatedBot, ignoredForbiddenKeys, memoryStats,
    bundle: await readBotMarkdownBundle({ memoryStore, projectId, botId, repoRoot }),
  };
}
