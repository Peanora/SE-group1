import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { matchesBinaryAssetMagic, validateBinaryAssetBuffer } from './binary-assets.mjs';

export const DEFAULT_TRIPO_API_BASE = 'https://openapi.tripo3d.ai/v3';
export const DEFAULT_TRIPO_MODEL = 'v3.5-20261108';

export function resolveTripoConfig(env = process.env) {
  const apiKey = String(env.TRIPO_API_KEY || '').trim();
  const baseUrl = String(env.TRIPO_API_BASE || DEFAULT_TRIPO_API_BASE).replace(/\/+$/u, '');
  const model = String(env.TRIPO_MODEL || DEFAULT_TRIPO_MODEL).trim() || DEFAULT_TRIPO_MODEL;
  return { configured: Boolean(apiKey), apiKey, baseUrl, model };
}

export function defaultTripoCacheDir(env = process.env) {
  if (env.TASKFLOW_TRIPO_CACHE_DIR) return path.resolve(env.TASKFLOW_TRIPO_CACHE_DIR);
  return process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'TaskflowAssetCache', 'tripo-3d')
    : path.join(os.homedir(), '.cache', 'taskflow-asset-cache', 'tripo-3d');
}

function cacheKeyFor({ mode, prompt, imageSha, model }) {
  return createHash('sha256')
    .update(JSON.stringify({ mode, prompt: String(prompt || ''), imageSha: String(imageSha || ''), model }))
    .digest('hex')
    .slice(0, 24);
}

async function parseTripoJson(res, label) {
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  if (!res.ok || (json && json.code !== undefined && json.code !== 0)) {
    throw new Error(`Tripo ${label} 失败（HTTP ${res.status}）：${json?.message || text.slice(0, 200)}`);
  }
  return json?.data || json;
}

export async function uploadTripoImage({ imagePath, config, fetchImpl = fetch, signal }) {
  const buf = await readFile(imagePath);
  validateBinaryAssetBuffer(imagePath, buf);
  const form = new FormData();
  const mime = /\.jpe?g$/iu.test(imagePath) ? 'image/jpeg' : 'image/png';
  form.append('file', new Blob([buf], { type: mime }), path.basename(imagePath));
  const res = await fetchImpl(`${config.baseUrl}/admin/upload/file`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.apiKey}` },
    body: form,
    signal,
  });
  const data = await parseTripoJson(res, 'upload');
  const token = data?.file_token || data?.image_token;
  if (!token) throw new Error('Tripo 文件上传未返回 file_token。');
  return token;
}

async function submitTripoTask({ mode, prompt, imageInput, faceLimit, config, fetchImpl, signal }) {
  const endpoint = mode === 'image_to_model' ? '/generation/image-to-model' : '/generation/text-to-model';
  const body = mode === 'image_to_model'
    ? { input: imageInput, model: config.model, texture: true, pbr: true, texture_quality: 'detailed' }
    : { prompt, model: config.model, texture: true, pbr: true, ...(faceLimit ? { face_limit: faceLimit } : {}) };
  const res = await fetchImpl(`${config.baseUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  });
  const data = await parseTripoJson(res, mode);
  if (!data?.task_id) throw new Error('Tripo 任务创建未返回 task_id。');
  return data.task_id;
}

const TERMINAL_FAIL_STATUSES = new Set(['failed', 'cancelled', 'banned', 'expired']);

function inspectTripoPollStatus(data, taskId) {
  const status = String(data?.status || '').toLowerCase();
  if (status === 'success') {
    const out = data?.output || {};
    const modelUrl = out.model_url || out.pbr_model || out.model;
    if (!modelUrl) throw new Error('Tripo 任务成功但未返回 model_url。');
    return { done: true, modelUrl, previewUrl: out.rendered_image_url || null };
  }
  if (TERMINAL_FAIL_STATUSES.has(status)) {
    throw new Error(`Tripo 生成任务终止（status=${status}）：${data?.message || taskId}`);
  }
  return { done: false };
}

async function pollTripoTask({ taskId, config, fetchImpl, signal, pollIntervalMs = 3000, timeoutMs = 240_000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const res = await fetchImpl(`${config.baseUrl}/tasks/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.apiKey}` },
      signal,
    });
    const verdict = inspectTripoPollStatus(await parseTripoJson(res, 'poll'), taskId);
    if (verdict.done) return verdict;
    await sleep(pollIntervalMs, undefined, { signal });
  }
  throw new Error(`Tripo 任务轮询超时（task_id=${taskId}）。`);
}

async function downloadValidatedAsset(url, filename, { fetchImpl, signal }) {
  const res = await fetchImpl(url, { signal });
  if (!res.ok) throw new Error(`下载 Tripo 资产失败（HTTP ${res.status}）。`);
  const buf = Buffer.from(await res.arrayBuffer());
  validateBinaryAssetBuffer(filename, buf);
  return buf;
}

async function tryReadCachedTripo(cacheGlb, cachePreview, outputPath, previewPath) {
  if (!existsSync(cacheGlb)) return null;
  const buf = await readFile(cacheGlb);
  if (!matchesBinaryAssetMagic(outputPath, buf)) return null;
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, buf);
  let savedPreview = null;
  if (previewPath && existsSync(cachePreview)) {
    const pBuf = await readFile(cachePreview);
    if (matchesBinaryAssetMagic(previewPath, pBuf)) {
      await mkdir(path.dirname(previewPath), { recursive: true });
      await writeFile(previewPath, pBuf);
      savedPreview = previewPath;
    }
  }
  return {
    ok: true,
    fromCache: true,
    outputPath,
    previewPath: savedPreview,
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

async function resolveImageHash(imagePath, imageUrl) {
  if (imagePath && existsSync(imagePath)) {
    return createHash('sha256').update(await readFile(imagePath)).digest('hex');
  }
  return imageUrl;
}

async function saveOptionalTripoPreview({ absPreview, previewUrl, cachePreview, fetchImpl, signal }) {
  if (!absPreview || !previewUrl) return null;
  const pBuf = await downloadValidatedAsset(previewUrl, absPreview, { fetchImpl, signal }).catch(() => null);
  if (!pBuf) return null;
  await writeFile(cachePreview, pBuf);
  await mkdir(path.dirname(absPreview), { recursive: true });
  await writeFile(absPreview, pBuf);
  return absPreview;
}

function normalizeTripoRequest(raw = {}) {
  const env = raw.env || process.env;
  const config = resolveTripoConfig(env);
  if (!config.configured) throw new Error('未配置 TRIPO_API_KEY，无法调用 Tripo AI 3D 生成。');
  return {
    config,
    prompt: raw.prompt || '',
    imagePath: raw.imagePath || '',
    imageUrl: raw.imageUrl || '',
    absOut: path.resolve(raw.outputPath),
    absPreview: raw.previewPath ? path.resolve(raw.previewPath) : '',
    faceLimit: raw.faceLimit ?? 15000,
    cacheDir: raw.cacheDir || defaultTripoCacheDir(env),
    fetchImpl: raw.fetchImpl || fetch,
    pollIntervalMs: raw.pollIntervalMs ?? 3000,
    timeoutMs: raw.timeoutMs ?? 240_000,
    signal: raw.signal,
  };
}

export async function generateTripo3dAsset(raw = {}) {
  const req = normalizeTripoRequest(raw);
  const mode = req.imagePath || req.imageUrl ? 'image_to_model' : 'text_to_model';
  const key = cacheKeyFor({
    mode,
    prompt: req.prompt,
    imageSha: await resolveImageHash(req.imagePath, req.imageUrl),
    model: req.config.model,
  });
  const cacheGlb = path.join(req.cacheDir, `${key}.glb`);
  const cachePreview = path.join(req.cacheDir, `${key}.png`);
  const cached = await tryReadCachedTripo(cacheGlb, cachePreview, req.absOut, req.absPreview);
  if (cached) return cached;

  const imageInput = mode === 'image_to_model'
    ? (req.imageUrl || await uploadTripoImage({ imagePath: req.imagePath, config: req.config, fetchImpl: req.fetchImpl, signal: req.signal }))
    : '';
  const taskId = await submitTripoTask({ mode, prompt: req.prompt, imageInput, faceLimit: req.faceLimit, config: req.config, fetchImpl: req.fetchImpl, signal: req.signal });
  const { modelUrl, previewUrl } = await pollTripoTask({ taskId, config: req.config, fetchImpl: req.fetchImpl, signal: req.signal, pollIntervalMs: req.pollIntervalMs, timeoutMs: req.timeoutMs });
  const glbBuf = await downloadValidatedAsset(modelUrl, req.absOut, { fetchImpl: req.fetchImpl, signal: req.signal });

  await mkdir(req.cacheDir, { recursive: true });
  await writeFile(cacheGlb, glbBuf);
  await mkdir(path.dirname(req.absOut), { recursive: true });
  await writeFile(req.absOut, glbBuf);
  const savedPreview = await saveOptionalTripoPreview({ absPreview: req.absPreview, previewUrl, cachePreview, fetchImpl: req.fetchImpl, signal: req.signal });
  return {
    ok: true,
    fromCache: false,
    taskId,
    outputPath: req.absOut,
    previewPath: savedPreview,
    bytes: glbBuf.length,
    sha256: createHash('sha256').update(glbBuf).digest('hex'),
  };
}

export function formatTripoPromptBlock(env = process.env) {
  const cfg = resolveTripoConfig(env);
  if (!cfg.configured) return '';
  return [
    '## 可用高精度 AI 3D 模型生成通道（Tripo AI v3 PBR）',
    `- 已配置 \`TRIPO_API_KEY\`（默认模型 \`${cfg.model}\`），支持 Text-to-3D 与 Image-to-3D 生成带完整 PBR 贴图的高精 \`.glb\` 模型。`,
    '- 严禁在源码、日志或提交记录中输出或硬编码 `TRIPO_API_KEY`。',
  ].join('\n');
}
