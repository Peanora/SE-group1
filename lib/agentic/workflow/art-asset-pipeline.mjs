import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  decodeNativeChangePayload,
  isAllowedBinaryAssetPath,
  matchesBinaryAssetMagic,
  synthesizeProceduralPng,
  validateBinaryAssetBuffer,
} from '../../runtime/binary-assets.mjs';
import { resolveInsideWorktree } from '../../runtime/git-worktree.mjs';
import { detectLocalBlender, formatBlenderPromptBlock } from '../../runtime/blender-asset-pipeline.mjs';
import { formatTripoPromptBlock } from '../../runtime/tripo-3d-provider.mjs';
import { assembleCc03dModels, format3dModelsPromptBlock, hasPreMountedExternal3dAssets } from './asset-catalog-3d.mjs';

const OPEN_WORLD_RE = /开放世界|GTA|open[\s-]*world|城市沙盒|霓虹港|街区|警匪|通缉|载具|飙车|行人|city\s+sandbox/iu;
const VISUAL_ASSET_HINT_RE = /画图|生图|美术资产|贴图|纹理|立绘|霓虹|图标|3D|unity|three\.js|webgl|游戏|game/iu;

function hasSpecAssetManifest(spec) {
  return Array.isArray(spec?.assetManifest) && spec.assetManifest.length > 0;
}

export function shouldGenerateVisualAssets(options = {}) {
  const { requirements = '', repositoryProfile: profile = null, spec = null } = options;
  const engine = profile ? profile.engine : null;
  if (engine === 'unreal') return false;
  if (hasSpecAssetManifest(spec)) return true;
  if (hasPreMountedExternal3dAssets(options)) return false;
  if (profile && profile.productKind === 'interactive_game') return true;
  if (engine === 'unity') return true;
  return OPEN_WORLD_RE.test(requirements) || VISUAL_ASSET_HINT_RE.test(requirements);
}

function assetBaseDir(repositoryProfile) {
  if (repositoryProfile?.engine === 'unity') return 'Assets/Art/Generated';
  if (repositoryProfile?.engine === 'unreal') return 'Content/Art/Generated';
  return 'public/assets/generated';
}

function normalizeAssetPath(rawPath, baseDir, fallbackName) {
  const clean = String(rawPath || '').replace(/\\/gu, '/').replace(/^\/+/u, '').trim();
  const target = clean || `${baseDir}/${fallbackName}`;
  const withExt = /\.png$/iu.test(target) ? target : `${target.replace(/\.[^./]+$/u, '')}.png`;
  return withExt.startsWith(`${baseDir}/`) ? withExt : `${baseDir}/${path.posix.basename(withExt)}`;
}

function defaultOpenWorldAssets(baseDir) {
  return [
    {
      id: 'road_asphalt_neon',
      kind: 'road_asphalt',
      path: `${baseDir}/road_asphalt_neon.png`,
      width: 512,
      height: 512,
      prompt: 'Seamless top-down wet cyberpunk city asphalt road texture with yellow dashed center line, white curb stripes, realistic dark tarmac grain, and subtle rain sheen, game PBR albedo texture, no text.',
      usage: '街道与主干道柏油路面材质主贴图（支持 UV 平铺）',
    },
    {
      id: 'sidewalk_concrete',
      kind: 'sidewalk_concrete',
      path: `${baseDir}/sidewalk_concrete.png`,
      width: 256,
      height: 256,
      prompt: 'Seamless top-down urban sidewalk concrete slab tile texture with subtle weathering and expansion joints, game PBR albedo texture, no text.',
      usage: '人行道与中心广场地面平铺贴图',
    },
    {
      id: 'building_facade_glass',
      kind: 'building_facade',
      path: `${baseDir}/building_facade_glass.png`,
      width: 512,
      height: 512,
      prompt: 'Seamless stylized modern downtown skyscraper night facade texture with lit warm amber and cool cyan office window grid and dark steel mullions, game building albedo/emissive texture.',
      usage: '城市建筑立面玻璃幕墙与夜光窗户平铺贴图',
    },
    {
      id: 'neon_billboard_01',
      kind: 'neon_billboard',
      path: `${baseDir}/neon_billboard_01.png`,
      width: 512,
      height: 256,
      prompt: 'Vibrant stylized retro-futuristic neon city billboard graphic in magenta, cyan, and gold on deep midnight purple background, crisp glowing geometric emblem, game emissive signage texture.',
      usage: '商业街霓虹灯牌与地标广告发光贴图',
    },
    {
      id: 'hud_wanted_star',
      kind: 'hud_icon',
      path: `${baseDir}/hud_wanted_star.png`,
      width: 256,
      height: 256,
      prompt: 'Crisp minimalist glowing gold police wanted star emblem icon on dark navy circular badge with cyan rim, clean UI game icon, centered.',
      usage: 'HUD 通缉星级徽章图标',
    },
    {
      id: 'hud_mission_emblem',
      kind: 'hud_icon',
      path: `${baseDir}/hud_mission_emblem.png`,
      width: 256,
      height: 256,
      prompt: 'Crisp stylized neon cyan and crimson action mission target emblem icon on dark tactical circular badge, clean game HUD icon, centered.',
      usage: 'HUD 任务追踪与雷达标记图标',
    },
  ];
}

function defaultActionGameAssets(baseDir) {
  return [
    {
      id: 'ground_tactical_grid',
      kind: 'road_asphalt',
      path: `${baseDir}/ground_tactical_grid.png`,
      width: 512,
      height: 512,
      prompt: 'Seamless stylized sci-fi tactical battlefield ground texture with dark weathered metal plating, subtle lane markings, and glowing cyan seam accents, game PBR albedo.',
      usage: '主战场与地形表面平铺贴图',
    },
    {
      id: 'structure_facade_metal',
      kind: 'building_facade',
      path: `${baseDir}/structure_facade_metal.png`,
      width: 512,
      height: 512,
      prompt: 'Seamless stylized industrial sci-fi fortress armor panel texture with bolted plates and warm amber/cyan indicator lights, game PBR albedo.',
      usage: '建筑/防御工事/载具装甲材质贴图',
    },
    {
      id: 'neon_beacon_panel',
      kind: 'neon_billboard',
      path: `${baseDir}/neon_beacon_panel.png`,
      width: 512,
      height: 256,
      prompt: 'Crisp stylized sci-fi holographic signage banner with cyan and magenta neon accents on dark backdrop, game emissive texture.',
      usage: '地标发光标识与界面横幅贴图',
    },
    {
      id: 'hud_emblem_icon',
      kind: 'hud_icon',
      path: `${baseDir}/hud_emblem_icon.png`,
      width: 256,
      height: 256,
      prompt: 'Crisp glowing golden shield emblem icon on dark tactical badge, clean game UI icon.',
      usage: 'HUD 核心徽章图标',
    },
  ];
}

function normalizeManifestEntry(item, idx, baseDir) {
  const src = item && typeof item === 'object' ? item : {};
  const id = String(src.id || `asset_${idx + 1}`).replace(/[^\w-]/gu, '_');
  const clampDim = value => Math.max(64, Math.min(512, Number(value) || 256));
  return {
    id,
    kind: String(src.kind || src.category || id),
    path: normalizeAssetPath(src.path, baseDir, `${id}.png`),
    width: clampDim(src.width),
    height: clampDim(src.height),
    prompt: String(src.prompt || src.description || `${id} stylized game texture`).slice(0, 400),
    usage: String(src.usage || src.description || '视觉材质与界面贴图').slice(0, 200),
  };
}

export function deriveVisualAssetManifest({ requirements = '', repositoryProfile = null, spec = null } = {}) {
  const baseDir = assetBaseDir(repositoryProfile);
  const rawList = Array.isArray(spec?.assetManifest) ? spec.assetManifest : [];
  if (rawList.length > 0) {
    return rawList.slice(0, 8).map((item, idx) => normalizeManifestEntry(item, idx, baseDir));
  }
  return OPEN_WORLD_RE.test(requirements) ? defaultOpenWorldAssets(baseDir) : defaultActionGameAssets(baseDir);
}

function buildArtAgentPrompt(manifest, requirements) {
  const items = manifest.map((a, idx) => (
    `${idx + 1}. \`${a.path}\` (${a.width}x${a.height}) — ${a.prompt}`
  )).join('\n');
  return [
    'You are the Art & Visual Asset Specialist Agent inside an isolated Taskflow workspace.',
    'Use your built-in `image-generator` subagent (Nano Banana) or built-in image generation tool to generate real high-quality PNG assets for the project.',
    'For EACH item below, generate the image and save/copy the resulting PNG file directly to the EXACT workspace-relative path:',
    items,
    '',
    'Rules:',
    '- Generate real PNG files using your image-generator tool whenever available; copy each generated image into the exact workspace target path.',
    '- Do NOT edit source code or files outside the listed target paths.',
    '- If image generation hits a transient error (e.g. HTTP 503 capacity unavailable) for an item, retry once; if still unavailable, report which items succeeded and which failed in a brief JSON summary.',
    `Context summary: ${String(requirements || '').slice(0, 800)}`,
  ].join('\n');
}

async function persistValidatedBinaryChanges(worktreePath, changes, allowedSet) {
  const saved = new Map();
  for (const entry of changes || []) {
    if (!entry || entry.deleted || !allowedSet.has(entry.path)) continue;
    if (!isAllowedBinaryAssetPath(entry.path)) continue;
    const buf = decodeNativeChangePayload(entry);
    try {
      validateBinaryAssetBuffer(entry.path, buf);
    } catch {
      continue;
    }
    const abs = resolveInsideWorktree(worktreePath, entry.path);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, buf);
    saved.set(entry.path, { bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') });
  }
  return saved;
}

async function tryNativeImageGeneration({ llm, worktreePath, manifest, requirements, signal, tracer, receipts }) {
  if (!llm?.nativeAgent) return { saved: new Map(), error: '非原生执行器，直接走程序化高清 PNG 生成器。' };
  const allowedPaths = manifest.map(item => item.path);
  const allowedSet = new Set(allowedPaths);
  try {
    tracer?.log('coding', 'info', 'art_agent_start', `启动美术资产 Agent（原生生图）生成 ${manifest.length} 项视觉贴图/图标。`);
    const response = await llm.chat({
      role: 'coding',
      purpose: 'art_asset_generation',
      signal,
      messages: [
        { role: 'system', content: 'Generate requested PNG game art textures/icons using your built-in image-generator tool and place them at the exact allowed paths.' },
        { role: 'user', content: buildArtAgentPrompt(manifest, requirements) },
      ],
      nativeTask: {
        workspace: worktreePath,
        writePaths: allowedPaths,
        allowBinaryAssets: true,
        taskId: 'ART-001',
        owner: '美术资产席',
        canWrite: file => allowedSet.has(file),
        onActivity: ({ commands, files }) => tracer?.log('coding', 'info', 'art_agent_activity',
          `美术资产 Agent 已执行 ${commands} 次操作，产出 ${files.length} 个资产文件`),
      },
    });
    if (response.receipt) receipts?.push(response.receipt);
    const saved = await persistValidatedBinaryChanges(worktreePath, response.changes, allowedSet);
    return { saved, error: saved.size < manifest.length ? String(response.content || '').slice(0, 300) : null };
  } catch (err) {
    tracer?.log('coding', 'warn', 'art_agent_fallback', `原生生图未能完整产出（${err?.message || 'error'}），未生成项自动切入程序化高清 PNG 兜底。`);
    return { saved: new Map(), error: String(err?.message || 'native_art_error').slice(0, 300) };
  }
}

async function materializeSingleAsset(item, { worktreePath, nativeOut, allowProceduralFallback = true }) {
  const abs = resolveInsideWorktree(worktreePath, item.path);
  if (existsSync(abs)) {
    const existingBuf = await readFile(abs);
    if (matchesBinaryAssetMagic(item.path, existingBuf)) {
      const nativeHit = nativeOut.saved.get(item.path);
      return {
        isNative: true,
        emitFile: Boolean(nativeHit),
        record: {
          ...item,
          source: nativeHit ? 'native_image_gen' : 'existing_repo_asset',
          bytes: existingBuf.length,
          sha256: createHash('sha256').update(existingBuf).digest('hex'),
        },
      };
    }
  }
  if (!allowProceduralFallback) {
    return {
      isNative: false,
      emitFile: false,
      skipped: true,
      record: {
        ...item,
        source: 'skipped_procedural_fallback',
        fallbackReason: nativeOut.error || 'external_assets_mounted',
      },
    };
  }
  const pngBuf = synthesizeProceduralPng(item.kind, item.width, item.height, item.id);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, pngBuf);
  return {
    isNative: false,
    emitFile: true,
    record: {
      ...item,
      source: 'procedural_png_fallback',
      fallbackReason: nativeOut.error || 'image_generator_unavailable',
      bytes: pngBuf.length,
      sha256: createHash('sha256').update(pngBuf).digest('hex'),
    },
  };
}

export async function runArtAssetPipeline(options) {
  const {
    llm, worktreePath, repoPath, externalAssetCatalog, externalAssets,
    requirements, repositoryProfile, spec, signal, tracer, receipts,
    modelFetchImpl, modelCacheDir,
  } = options;
  const manifest = deriveVisualAssetManifest({ requirements, repositoryProfile, spec });
  const baseDir = assetBaseDir(repositoryProfile);
  const manifestRelPath = `${baseDir}/asset-manifest.json`;

  const missingManifest = manifest.filter(item => !existsSync(resolveInsideWorktree(worktreePath, item.path)));
  const nativeOut = missingManifest.length
    ? await tryNativeImageGeneration({ llm, worktreePath, manifest: missingManifest, requirements, signal, tracer, receipts })
    : { saved: new Map(), error: null };

  const records = [];
  const generatedFiles = [];
  let nativeCount = 0;
  let fallbackCount = 0;

  const allowProceduralFallback = !hasPreMountedExternal3dAssets(options);
  for (const item of manifest) {
    signal?.throwIfAborted();
    const out = await materializeSingleAsset(item, { worktreePath, nativeOut, allowProceduralFallback });
    if (out.isNative) nativeCount += 1;
    else if (!out.skipped) fallbackCount += 1;
    if (out.emitFile) generatedFiles.push(item.path);
    records.push(out.record);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    baseDir,
    total: records.length,
    nativeImageGenCount: nativeCount,
    proceduralFallbackCount: fallbackCount,
    assets: records,
  };
  const manifestAbs = resolveInsideWorktree(worktreePath, manifestRelPath);
  await mkdir(path.dirname(manifestAbs), { recursive: true });
  await writeFile(manifestAbs, JSON.stringify(report, null, 2) + '\n', 'utf8');
  generatedFiles.push(manifestRelPath);

  tracer?.registerArtifact({
    nodeId: 'coding',
    stageId: 'art',
    name: 'art-asset-manifest.json',
    title: '美术资产生成清单与溯源',
    kind: 'json',
    content: JSON.stringify(report, null, 2),
  });
  tracer?.log(
    'coding',
    'info',
    'art_assets_ready',
    `美术资产就绪：共 ${records.length} 项（原生生图 ${nativeCount} 项，高清程序化 PNG 兜底 ${fallbackCount} 项）→ ${manifestRelPath}`,
  );
  const models3d = await assembleCc03dModels({
    worktreePath,
    repoPath,
    externalAssetCatalog,
    externalAssets,
    requirements,
    repositoryProfile,
    signal,
    tracer,
    ...(modelFetchImpl ? { fetchImpl: modelFetchImpl } : {}),
    ...(modelCacheDir ? { cacheDir: modelCacheDir } : {}),
  });
  const allGeneratedFiles = [...generatedFiles, ...(models3d?.generatedFiles || [])];
  return {
    generatedFiles: allGeneratedFiles,
    manifestPath: manifestRelPath,
    report,
    nativeCount,
    fallbackCount,
    models3d,
  };
}

export function formatGeneratedAssetsPromptBlock(artResult, repositoryProfile = null) {
  const rawAssets = artResult?.report?.assets;
  const assets = Array.isArray(rawAssets) ? rawAssets.filter(a => a.source !== 'skipped_procedural_fallback') : [];
  const modelBlock = format3dModelsPromptBlock(artResult?.models3d, repositoryProfile);
  if (!assets.length) return modelBlock || '';
  const isUnity = repositoryProfile?.engine === 'unity';
  const isUnreal = repositoryProfile?.engine === 'unreal';
  const lines = assets.map(a => `- \`${a.path}\` (${a.width}x${a.height}, ${a.source}) — ${a.usage}`);
  const loadHint = isUnity
    ? 'Unity 加载约定：运行时通过 `Path.Combine(Application.dataPath, "Art/Generated/<name>.png")` + `Texture2D.LoadImage(File.ReadAllBytes(...))`（或 `AssetDatabase.LoadAssetAtPath`）真实绑定到道路、建筑立面、霓虹招牌和 HUD `RawImage`/材质，并保留 `File.Exists` 安全兜底；禁止把这些已生成贴图闲置成孤儿文件。'
    : isUnreal
      ? 'Unreal Engine 5 加载约定：通过 UE5 Editor Python (`unreal.AssetToolsHelpers`) 将 `Content/Art/Generated/*.png` 与 `Content/Art/Models/*.fbx|.glb` 导入 `/Game/Art/` 并绑定到 PBR MaterialInstance，严禁闲置已生成资产。'
      : '前端加载约定：通过静态路径直接引用这些已生成 PNG 贴图/图标，禁止弃用而只画纯色方块。';
  const blenderBlock = formatBlenderPromptBlock(detectLocalBlender());
  const tripoBlock = formatTripoPromptBlock();
  return [
    '## 已就绪美术资产清单（Art Agent 产出，必须真实挂载使用）',
    ...lines,
    loadHint,
    modelBlock,
    tripoBlock,
    blenderBlock,
  ].filter(Boolean).join('\n\n');
}
