import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { matchesBinaryAssetMagic, validateBinaryAssetBuffer } from '../../runtime/binary-assets.mjs';
import { resolveInsideWorktree } from '../../runtime/git-worktree.mjs';
import { generateTripo3dAsset, resolveTripoConfig } from '../../runtime/tripo-3d-provider.mjs';

export const UNITY_GLTFAST_PACKAGE = 'com.unity.cloud.gltfast';
export const UNITY_GLTFAST_VERSION = '6.22.0';

const KENNEY_CC0_RAW_BASE = 'https://raw.githubusercontent.com/shorepine/kenney/main/3d';
const OPEN_WORLD_3D_RE = /开放世界|GTA|open[\s-]*world|城市沙盒|霓虹港|街区|警匪|通缉|载具|飙车|行人|city|urban|car|vehicle/iu;
const TD_SCIFI_3D_RE = /塔防|机甲|科幻|炮台|堡垒|防线|space|mech|turret|tower|bastion/iu;
const FORBID_LOWPOLY_RE = /严禁使用低模卡通|禁止低模|禁用低模|不要低模|不要卡通|no\s+low[- ]?poly|no\s+cartoon/iu;
const REALISTIC_STYLE_RE = /现代写实|写实风格|写实美术|照片级写实|photorealistic|realistic\s+(?:3d|art|assets|style|city)/iu;
const EXTERNAL_ASSET_MOUNT_RE = /(?:Assets|Content)\/ExternalAssets\//iu;
const EXTERNAL_ASSET_DIRS = ['Assets/ExternalAssets', 'Assets/Art/Realistic', 'Content/ExternalAssets'];

const EXTERNAL_3D_ASSET_FILE_RE = /\.(?:fbx|glb|gltf|obj|uasset|umap|prefab|mat|exr|hdr|blend)$/iu;

function hasExternal3dAssetFiles(dir, depth = 4) {
  if (!existsSync(dir)) return false;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.endsWith('.meta')) continue;
    if (entry.isFile() && EXTERNAL_3D_ASSET_FILE_RE.test(entry.name)) return true;
    if (depth > 0 && (entry.isDirectory() || entry.isSymbolicLink())) {
      if (hasExternal3dAssetFiles(path.join(dir, entry.name), depth - 1)) return true;
    }
  }
  return false;
}

function rootHasExternal3dDir(root) {
  return Boolean(root) && EXTERNAL_ASSET_DIRS.some(rel => hasExternal3dAssetFiles(path.join(root, rel)));
}

export function hasPreMountedExternal3dAssets(options = {}) {
  const { requirements, worktreePath, repoPath, externalAssetCatalog, externalAssets } = options;
  if (Number(externalAssetCatalog?.totalAssets || 0) > 0) return true;
  if (Array.isArray(externalAssets) && externalAssets.length > 0) return true;
  if (rootHasExternal3dDir(worktreePath) || rootHasExternal3dDir(repoPath)) return true;
  return EXTERNAL_ASSET_MOUNT_RE.test(String(requirements || ''));
}

const OPEN_WORLD_CATALOG = [
  { id: 'car_sports', pack: 'car', file: 'sedan-sports.glb', category: 'vehicle', role: 'player_sports_car', targetMeters: 4.4 },
  { id: 'car_future', pack: 'car', file: 'race-future.glb', category: 'vehicle', role: 'neon_supercar', targetMeters: 4.6 },
  { id: 'car_police', pack: 'car', file: 'police.glb', category: 'vehicle', role: 'police_car', targetMeters: 4.5 },
  { id: 'car_truck', pack: 'car', file: 'truck.glb', category: 'vehicle', role: 'heavy_truck', targetMeters: 5.8 },
  { id: 'car_taxi', pack: 'car', file: 'taxi.glb', category: 'vehicle', role: 'npc_taxi', targetMeters: 4.3 },
  { id: 'car_sedan', pack: 'car', file: 'sedan.glb', category: 'vehicle', role: 'npc_sedan', targetMeters: 4.3 },
  { id: 'car_suv', pack: 'car', file: 'suv.glb', category: 'vehicle', role: 'npc_suv', targetMeters: 4.6 },
  { id: 'car_van', pack: 'car', file: 'van.glb', category: 'vehicle', role: 'npc_van', targetMeters: 4.9 },
  { id: 'bldg_skyscraper_a', pack: 'city-commercial', file: 'building-skyscraper-a.glb', category: 'building', role: 'downtown_skyscraper', targetMeters: 28 },
  { id: 'bldg_skyscraper_b', pack: 'city-commercial', file: 'building-skyscraper-b.glb', category: 'building', role: 'downtown_skyscraper', targetMeters: 32 },
  { id: 'bldg_skyscraper_c', pack: 'city-commercial', file: 'building-skyscraper-c.glb', category: 'building', role: 'downtown_skyscraper', targetMeters: 26 },
  { id: 'bldg_skyscraper_d', pack: 'city-commercial', file: 'building-skyscraper-d.glb', category: 'building', role: 'downtown_skyscraper', targetMeters: 30 },
  { id: 'bldg_commercial_a', pack: 'city-commercial', file: 'building-a.glb', category: 'building', role: 'commercial_midrise', targetMeters: 16 },
  { id: 'bldg_commercial_f', pack: 'city-commercial', file: 'building-f.glb', category: 'building', role: 'commercial_midrise', targetMeters: 18 },
  { id: 'bldg_commercial_i', pack: 'city-commercial', file: 'building-i.glb', category: 'building', role: 'commercial_landmark', targetMeters: 22 },
  { id: 'bldg_industrial_a', pack: 'city-industrial', file: 'building-a.glb', category: 'industrial', role: 'dock_warehouse', targetMeters: 14 },
  { id: 'bldg_industrial_c', pack: 'city-industrial', file: 'building-c.glb', category: 'industrial', role: 'dock_factory', targetMeters: 16 },
  { id: 'prop_lamp_curved', pack: 'city-roads', file: 'light-curved.glb', category: 'prop', role: 'street_lamp', targetMeters: 6.5 },
  { id: 'prop_lamp_double', pack: 'city-roads', file: 'light-curved-double.glb', category: 'prop', role: 'avenue_lamp', targetMeters: 7.0 },
  { id: 'prop_barrier', pack: 'city-roads', file: 'construction-barrier.glb', category: 'prop', role: 'roadblock_barrier', targetMeters: 1.3 },
  { id: 'prop_cone', pack: 'city-roads', file: 'construction-cone.glb', category: 'prop', role: 'traffic_cone', targetMeters: 0.9 },
  { id: 'char_player', pack: 'mini-characters', file: 'character-male-a.glb', category: 'character', role: 'player_character', targetMeters: 1.8 },
  { id: 'char_officer', pack: 'mini-characters', file: 'character-male-c.glb', category: 'character', role: 'police_officer', targetMeters: 1.8 },
  { id: 'char_ped_a', pack: 'mini-characters', file: 'character-female-a.glb', category: 'character', role: 'pedestrian_a', targetMeters: 1.75 },
  { id: 'char_ped_b', pack: 'mini-characters', file: 'character-female-b.glb', category: 'character', role: 'pedestrian_b', targetMeters: 1.75 },
];

const SCIFI_TD_CATALOG = [
  { id: 'scifi_turret_a', pack: 'tower-defense', file: 'weapon-turret.glb', category: 'turret', role: 'primary_turret', targetMeters: 3.0 },
  { id: 'scifi_turret_b', pack: 'tower-defense', file: 'weapon-cannon.glb', category: 'turret', role: 'heavy_turret', targetMeters: 3.2 },
  { id: 'scifi_enemy_a', pack: 'tower-defense', file: 'enemy-ufo-a.glb', category: 'enemy', role: 'fast_enemy', targetMeters: 2.2 },
  { id: 'scifi_enemy_b', pack: 'tower-defense', file: 'enemy-ufo-b.glb', category: 'enemy', role: 'heavy_enemy', targetMeters: 2.8 },
];

export function default3dAssetCacheDir() {
  if (process.env.TASKFLOW_ASSET_CACHE_DIR) return path.resolve(process.env.TASKFLOW_ASSET_CACHE_DIR);
  return process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'TaskflowAssetCache', 'kenney-cc0')
    : path.join(os.homedir(), '.cache', 'taskflow-asset-cache', 'kenney-cc0');
}

export function select3dCatalogEntries(options = {}) {
  const requirements = String(options.requirements || '');
  const engine = options.repositoryProfile?.engine;
  if (!['unity', 'unreal'].includes(engine) && !/three\.js|webgl|3d/iu.test(requirements)) return [];
  if (FORBID_LOWPOLY_RE.test(requirements) || REALISTIC_STYLE_RE.test(requirements)) return [];
  if (hasPreMountedExternal3dAssets(options)) return [];
  if (OPEN_WORLD_3D_RE.test(requirements)) return OPEN_WORLD_CATALOG;
  if (TD_SCIFI_3D_RE.test(requirements)) return SCIFI_TD_CATALOG;
  return [];
}

function padBuffer4(buf, padByte) {
  const rem = buf.length % 4;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(4 - rem, padByte)]);
}

function parseGlbChunks(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 28 || buf.toString('ascii', 0, 4) !== 'glTF') return null;
  const jsonLen = buf.readUInt32LE(12);
  if (buf.readUInt32LE(16) !== 0x4e4f534a || 20 + jsonLen > buf.length) return null;
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  const binHeaderPos = 20 + jsonLen;
  const hasBin = binHeaderPos + 8 <= buf.length && buf.readUInt32LE(binHeaderPos + 4) === 0x004e4942;
  const binLen = hasBin ? buf.readUInt32LE(binHeaderPos) : 0;
  const bin = hasBin ? buf.subarray(binHeaderPos + 8, binHeaderPos + 8 + binLen) : Buffer.alloc(0);
  return { gltf, bin };
}

function packGlbChunks(gltf, bin) {
  const jsonBuf = padBuffer4(Buffer.from(JSON.stringify(gltf), 'utf8'), 0x20);
  const binBuf = padBuffer4(bin, 0x00);
  const totalLen = 12 + 8 + jsonBuf.length + 8 + binBuf.length;
  const out = Buffer.alloc(totalLen);
  out.write('glTF', 0, 'ascii');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLen, 8);
  out.writeUInt32LE(jsonBuf.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonBuf.copy(out, 20);
  const binOff = 20 + jsonBuf.length;
  out.writeUInt32LE(binBuf.length, binOff);
  out.writeUInt32LE(0x004e4942, binOff + 4);
  binBuf.copy(out, binOff + 8);
  return out;
}

export async function embedExternalGlbTextures(glbBuf, loadUriBuffer) {
  const parsed = parseGlbChunks(glbBuf);
  if (!parsed || !Array.isArray(parsed.gltf.images)) return glbBuf;
  const externalImgs = parsed.gltf.images.filter(img => typeof img?.uri === 'string' && !img.uri.startsWith('data:'));
  if (!externalImgs.length) return glbBuf;

  const { gltf } = parsed;
  gltf.buffers = Array.isArray(gltf.buffers) && gltf.buffers.length ? gltf.buffers : [{ byteLength: parsed.bin.length }];
  gltf.bufferViews = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : [];
  const binParts = [padBuffer4(parsed.bin, 0x00)];
  let cursor = binParts[0].length;

  for (const img of externalImgs) {
    const texBuf = await loadUriBuffer(img.uri);
    if (!texBuf || !texBuf.length) continue;
    const viewIndex = gltf.bufferViews.length;
    gltf.bufferViews.push({ buffer: 0, byteOffset: cursor, byteLength: texBuf.length });
    const padded = padBuffer4(texBuf, 0x00);
    binParts.push(padded);
    cursor += padded.length;
    delete img.uri;
    img.bufferView = viewIndex;
    img.mimeType = /.jpe?g$/iu.test(String(img.name || '')) ? 'image/jpeg' : 'image/png';
  }
  const mergedBin = Buffer.concat(binParts);
  gltf.buffers[0].byteLength = mergedBin.length;
  return packGlbChunks(gltf, mergedBin);
}

async function fetchPackFile(pack, relFile, { cacheDir, fetchImpl, signal }) {
  const safeRel = String(relFile || '').replace(/\\/gu, '/').replace(/^\/+|\.\./gu, '');
  const cachePath = path.join(cacheDir, pack, safeRel);
  if (existsSync(cachePath)) {
    const cached = await readFile(cachePath);
    if (matchesBinaryAssetMagic(safeRel, cached)) return { buf: cached, fromCache: true };
  }
  const url = `${KENNEY_CC0_RAW_BASE}/${pack}/${safeRel}`;
  const res = await fetchImpl(url, {
    headers: { 'user-agent': 'Taskflow-Asset-Assembler/1.0' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  const buf = Buffer.from(await res.arrayBuffer());
  validateBinaryAssetBuffer(safeRel, buf);
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, buf);
  return { buf, fromCache: false };
}

async function fetchOrReadCachedGlb(entry, { cacheDir, fetchImpl, signal }) {
  const embeddedCachePath = path.join(cacheDir, entry.pack, `_selfcontained_${entry.file}`);
  if (existsSync(embeddedCachePath)) {
    const cached = await readFile(embeddedCachePath);
    if (matchesBinaryAssetMagic(entry.file, cached)) return { buf: cached, fromCache: true };
  }
  const raw = await fetchPackFile(entry.pack, entry.file, { cacheDir, fetchImpl, signal });
  const packed = await embedExternalGlbTextures(raw.buf, async uri => {
    const tex = await fetchPackFile(entry.pack, uri, { cacheDir, fetchImpl, signal }).catch(() => null);
    return tex?.buf || null;
  });
  await mkdir(path.dirname(embeddedCachePath), { recursive: true });
  await writeFile(embeddedCachePath, packed);
  return { buf: packed, fromCache: raw.fromCache };
}

export async function ensureUnityGltfastPackage(worktreePath) {
  const manifestRel = 'Packages/manifest.json';
  const manifestAbs = resolveInsideWorktree(worktreePath, manifestRel);
  if (!existsSync(manifestAbs)) return false;
  const raw = await readFile(manifestAbs, 'utf8');
  const parsed = JSON.parse(raw);
  parsed.dependencies = parsed.dependencies || {};
  if (parsed.dependencies[UNITY_GLTFAST_PACKAGE]) return false;
  parsed.dependencies[UNITY_GLTFAST_PACKAGE] = UNITY_GLTFAST_VERSION;
  await writeFile(manifestAbs, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  return true;
}

function modelBaseDir(repositoryProfile) {
  if (repositoryProfile?.engine === 'unity') return 'Assets/Resources/Art/Models';
  if (repositoryProfile?.engine === 'unreal') return 'Content/Art/Models';
  return 'public/assets/models';
}

function resourceKeyFor(relPath, isUnity) {
  if (!isUnity) return relPath;
  return relPath.replace(/^Assets\/Resources\//iu, '').replace(/\.glb$/iu, '');
}

const TRIPO_HERO_ROLES = new Set(['player_sports_car', 'neon_supercar', 'police_car', 'player_character', 'downtown_skyscraper']);

function tripoPromptForEntry(entry) {
  const map = {
    player_sports_car: 'Sleek futuristic cyberpunk neon sports car coupe, low-slung aerodynamic body, glossy metallic cyan and dark carbon paint, glowing LED headlights, detailed alloy wheels, PBR game-ready 3D asset',
    neon_supercar: 'Exotic hypercar with scissor-door silhouette, magenta and obsidian metallic paint, glowing rear light bar, PBR game-ready 3D asset',
    police_car: 'Futuristic cyber city police interceptor cruiser, black and white metallic body, roof red-blue LED lightbar, bullbar bumper, PBR game-ready 3D asset',
    player_character: 'Stylized cyberpunk street protagonist in dark tactical neon-trimmed jacket, standing neutral A-pose, clean game-ready PBR 3D character',
    downtown_skyscraper: 'Modern cyberpunk downtown glass skyscraper tower with glowing warm and cyan office windows, dark steel frame, rooftop antenna, PBR game-ready 3D building',
  };
  return map[entry.role] || `Stylized cyberpunk game-ready PBR 3D ${entry.role.replace(/_/gu, ' ')}`;
}

async function tryStageTripoHero(entry, abs, { worktreePath, fetchImpl, signal }) {
  const cfg = resolveTripoConfig();
  if (!cfg.configured || !TRIPO_HERO_ROLES.has(entry.role)) return null;
  const previewRel = `visual-qa/assets/${entry.id}_tripo_preview.png`;
  const previewAbs = resolveInsideWorktree(worktreePath, previewRel);
  const out = await generateTripo3dAsset({
    prompt: tripoPromptForEntry(entry),
    outputPath: abs,
    previewPath: previewAbs,
    fetchImpl,
    signal,
  }).catch(() => null);
  if (!out?.ok) return null;
  return {
    buf: await readFile(abs),
    fromCache: out.fromCache,
    source: `Tripo AI v3 PBR (${cfg.model})`,
    license: 'Generated-Tripo-AI',
  };
}

async function stageSingleModel(entry, { worktreePath, baseDir, isUnity, cacheDir, fetchImpl, signal }) {
  const relPath = `${baseDir}/${entry.id}.glb`;
  const abs = resolveInsideWorktree(worktreePath, relPath);
  try {
    const tripo = await tryStageTripoHero(entry, abs, { worktreePath, fetchImpl, signal });
    const staged = tripo || await fetchOrReadCachedGlb(entry, { cacheDir, fetchImpl, signal });
    if (!tripo) {
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, staged.buf);
    }
    return {
      ok: true,
      relPath,
      record: {
        ...entry,
        path: relPath,
        resourcePath: resourceKeyFor(relPath, isUnity),
        license: staged.license || 'CC0-1.0',
        source: staged.source || `Kenney CC0 (${entry.pack}/${entry.file})`,
        fromCache: staged.fromCache,
        bytes: staged.buf.length,
        sha256: createHash('sha256').update(staged.buf).digest('hex'),
      },
    };
  } catch (err) {
    return { ok: false, id: entry.id, error: String(err?.message || 'download_failed') };
  }
}

async function writeModelCatalogReport({ worktreePath, baseDir, isUnity, entries, staged, failed, manifestUpdated, tracer }) {
  const generatedFiles = staged.map(r => r.relPath);
  if (manifestUpdated) generatedFiles.push('Packages/manifest.json');
  const catalogRel = `${baseDir}/model-catalog.json`;
  const report = {
    generatedAt: new Date().toISOString(),
    license: 'CC0-1.0 (Kenney Public Domain 3D Kits)',
    unityGltfastVersion: isUnity ? UNITY_GLTFAST_VERSION : null,
    totalRequested: entries.length,
    stagedCount: staged.length,
    failedCount: failed.length,
    models: staged.map(r => r.record),
    failed: failed.map(({ id, error }) => ({ id, error })),
  };
  const catalogAbs = resolveInsideWorktree(worktreePath, catalogRel);
  await mkdir(path.dirname(catalogAbs), { recursive: true });
  await writeFile(catalogAbs, JSON.stringify(report, null, 2) + '\n', 'utf8');
  generatedFiles.push(catalogRel);

  tracer?.registerArtifact({
    nodeId: 'coding',
    stageId: 'art',
    name: 'art-3d-model-catalog.json',
    title: 'CC0 3D 模型资产装配清单',
    kind: 'json',
    content: JSON.stringify(report, null, 2),
  });
  tracer?.log(
    'coding',
    'success',
    'art_3d_catalog_ready',
    `CC0 3D 模型装配完成：已导入 ${staged.length}/${entries.length} 个真实 .glb 模型至 ${baseDir}${manifestUpdated ? '（已自动注入 com.unity.cloud.gltfast）' : ''}`,
  );
  return { generatedFiles, catalogPath: catalogRel, report, manifestUpdated };
}

export async function assembleCc03dModels(options) {
  const {
    worktreePath,
    repositoryProfile = null,
    cacheDir = default3dAssetCacheDir(),
    fetchImpl = fetch,
    signal,
    tracer = null,
  } = options;
  const entries = select3dCatalogEntries(options);
  if (!entries.length) return null;
  const isUnity = repositoryProfile?.engine === 'unity';
  const baseDir = modelBaseDir(repositoryProfile);

  tracer?.log('coding', 'info', 'art_3d_catalog_start', `启动 CC0 3D 模型资产装配：拉取并校验 ${entries.length} 个 Kenney 真实 .glb 模型。`);
  const results = await Promise.all(
    entries.map(entry => stageSingleModel(entry, { worktreePath, baseDir, isUnity, cacheDir, fetchImpl, signal })),
  );
  const staged = results.filter(r => r.ok);
  const failed = results.filter(r => !r.ok);
  if (!staged.length) {
    tracer?.log('coding', 'warn', 'art_3d_catalog_empty', `CC0 3D 模型拉取全部失败（${failed[0]?.error || 'network'}），回退纯程序化建模。`);
    return null;
  }
  const manifestUpdated = isUnity ? await ensureUnityGltfastPackage(worktreePath) : false;
  return writeModelCatalogReport({ worktreePath, baseDir, isUnity, entries, staged, failed, manifestUpdated, tracer });
}

export function format3dModelsPromptBlock(modelResult, repositoryProfile = null) {
  const models = modelResult?.report?.models;
  if (!Array.isArray(models) || !models.length) return '';
  const isUnity = repositoryProfile?.engine === 'unity';
  const lines = models.map(m => (
    `- [${m.category}/${m.role}] \`${isUnity ? m.resourcePath : m.path}\` (target ~${m.targetMeters}m)`
  ));
  const hint = isUnity
    ? [
      'Unity 6 CC0 3D 模型强制挂载规则（严禁继续用 Cube/Capsule 替代已有真实 .glb 模型）：',
      '1) Packages/manifest.json 已注入 `com.unity.cloud.gltfast`，所有 .glb 位于 `Assets/Resources/Art/Models/`，运行时直接 `Resources.Load<GameObject>("Art/Models/<id>")` 并 `Object.Instantiate`（若为 null 再回退程序化网格）。',
      '2) 实例化后必须计算所有子 `Renderer` 的合并 `Bounds`：按目标尺寸 `targetMeters` 均匀缩放，并调整 `localPosition.y` 使模型底部严丝合缝落在 `y = 0`（不浮空、不陷地）；若车辆模型长轴在 X 轴则旋转 90° 对齐车头 `+Z`。',
      '3) 必须给所有车辆（跑车/警车/卡车/NPC车流）、摩天楼与商业/码头建筑、路灯/路障、以及玩家/警员/行人真实挂载上述对应 .glb 模型，同时保留 URP 灯光、车灯聚光灯、霓虹发光牌与雨夜 Bloom 氛围。',
    ].join('\n')
    : '前端 3D 加载约定：使用 GLTFLoader 加载上述 `public/assets/models/*.glb` 真实模型，避免退化为基础立方体。';
  return [
    '## 已就绪 CC0 真实 3D 模型清单（Kenney .glb，必须真实实例化替换积木）',
    ...lines,
    hint,
  ].join('\n');
}
