import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { matchesBinaryAssetMagic } from '../../runtime/binary-assets.mjs';

const VISUAL_QA_DIRS = [
  'visual-qa',
  'Assets/Tests/VisualQA',
  'Saved/Screenshots',
  'test-results',
  'playwright-report',
];

function parsePngChunks(buf) {
  let width = 0;
  let height = 0;
  let colorType = 2;
  const idatParts = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const start = off + 8;
    const end = start + len;
    if (end > buf.length) break;
    if (type === 'IHDR' && len >= 10) {
      width = buf.readUInt32BE(start);
      height = buf.readUInt32BE(start + 4);
      colorType = buf[start + 9];
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(start, end));
    } else if (type === 'IEND') {
      break;
    }
    off = end + 4;
  }
  return { width, height, colorType, idat: Buffer.concat(idatParts) };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilterPngScanlines(raw, width, height, bpp) {
  const rowBytes = width * bpp;
  const stride = 1 + rowBytes;
  if (raw.length < stride) return null;
  const actualRows = Math.min(height, Math.floor(raw.length / stride));
  const out = Buffer.allocUnsafe(actualRows * rowBytes);
  for (let y = 0; y < actualRows; y += 1) {
    const ftype = raw[y * stride];
    const srcOff = y * stride + 1;
    const dstOff = y * rowBytes;
    const prevOff = (y - 1) * rowBytes;
    for (let i = 0; i < rowBytes; i += 1) {
      const x = raw[srcOff + i];
      const a = i >= bpp ? out[dstOff + i - bpp] : 0;
      const b = y > 0 ? out[prevOff + i] : 0;
      const c = (y > 0 && i >= bpp) ? out[prevOff + i - bpp] : 0;
      if (ftype === 0) out[dstOff + i] = x;
      else if (ftype === 1) out[dstOff + i] = (x + a) & 0xff;
      else if (ftype === 2) out[dstOff + i] = (x + b) & 0xff;
      else if (ftype === 3) out[dstOff + i] = (x + ((a + b) >> 1)) & 0xff;
      else if (ftype === 4) out[dstOff + i] = (x + paeth(a, b, c)) & 0xff;
      else out[dstOff + i] = x;
    }
  }
  return { pixels: out, rows: actualRows, rowBytes };
}

function sampleRawScanlineLuminance(raw, width, height, bpp) {
  const decoded = unfilterPngScanlines(raw, width, height, bpp);
  if (!decoded || decoded.rows <= 0) {
    return { meanLuma: 0, lumaStdDev: 0, clippedWhiteRatio: 0, hyperSatRatio: 0, crushedBlackRatio: 0, sampled: 0 };
  }
  const { pixels, rows, rowBytes } = decoded;
  const stepY = Math.max(1, Math.floor(rows / 24));
  const stepX = Math.max(1, Math.floor(width / 24));
  const vals = [];
  let crushedBlack = 0;
  let clippedWhite = 0;
  let hyperSat = 0;
  for (let y = 0; y < rows; y += stepY) {
    const rowOff = y * rowBytes;
    for (let x = 0; x < width; x += stepX) {
      const px = rowOff + x * bpp;
      const r = pixels[px];
      const g = bpp >= 3 ? pixels[px + 1] : r;
      const b = bpp >= 3 ? pixels[px + 2] : r;
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      vals.push(luma);
      if (luma < 18) crushedBlack++;
      if (r >= 246 && g >= 246 && b >= 246) clippedWhite += 1;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
      if (sat >= 0.85 && maxC >= 190) hyperSat += 1;
    }
  }
  if (!vals.length) return { meanLuma: 0, lumaStdDev: 0, clippedWhiteRatio: 0, hyperSatRatio: 0, crushedBlackRatio: 0, sampled: 0 };
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance = vals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / vals.length;
  return {
    meanLuma: Number(mean.toFixed(1)),
    lumaStdDev: Number(Math.sqrt(variance).toFixed(1)),
    crushedBlackRatio: Number((crushedBlack / vals.length).toFixed(3)),
    clippedWhiteRatio: Number((clippedWhite / vals.length).toFixed(3)),
    hyperSatRatio: Number((hyperSat / vals.length).toFixed(3)),
    sampled: vals.length,
  };
}

export function inspectPngVisualMetrics(buf) {
  if (!matchesBinaryAssetMagic('shot.png', buf)) {
    return { valid: false, crushedBlackRatio: 0, width: 0, height: 0, meanLuma: 0, lumaStdDev: 0, isBlankOrUniform: true };
  }
  const { width, height, colorType, idat } = parsePngChunks(buf);
  const bppMap = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = bppMap[colorType] || 0;
  let stats = { meanLuma: 0, lumaStdDev: 0, crushedBlackRatio: 0, sampled: 0 };
  if (width > 0 && height > 0 && bpp > 0 && idat.length > 0) {
    try {
      const raw = inflateSync(idat);
      stats = sampleRawScanlineLuminance(raw, width, height, bpp);
    } catch {
      stats = { meanLuma: -1, lumaStdDev: -1, crushedBlackRatio: 0, sampled: 0 };
    }
  }
  const isBlankOrUniform = stats.sampled > 0 && (stats.lumaStdDev < 2.0 || stats.meanLuma < 3.0);
  return { valid: width > 0 && height > 0 && (!bpp || stats.sampled > 0), width, height, ...stats, isBlankOrUniform };
}

function walkPngFiles(dirAbs, baseRel, out, limit) {
  if (!existsSync(dirAbs) || out.length >= limit) return;
  let entries = [];
  try { entries = readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (out.length >= limit) return;
    const rel = `${baseRel}/${ent.name}`;
    const abs = path.join(dirAbs, ent.name);
    if (ent.isDirectory()) {
      walkPngFiles(abs, rel, out, limit);
    } else if (ent.isFile() && /\.png$/iu.test(ent.name)) {
      out.push({ rel, abs });
    }
  }
}

function visualFiles(worktreePath, limit) {
  const candidates = [];
  if (worktreePath) for (const dirRel of VISUAL_QA_DIRS) {
    walkPngFiles(path.join(worktreePath, dirRel), dirRel, candidates, limit);
  }
  return candidates;
}

async function fingerprint(item) {
  const buf = await readFile(item.abs);
  const modifiedAt = (await stat(item.abs)).mtimeMs;
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return {buf, modifiedAt, sha256, key:item.rel+'@'+modifiedAt+':'+sha256};
}

export async function visualFingerprints(worktreePath) {
  const files = [];
  for (const item of visualFiles(worktreePath, Infinity)) files.push((await fingerprint(item)).key);
  return files;
}

export async function collectVisualQaEvidence(worktreePath, { maxImages = 8, baseline = null } = {}) {
  const prior = new Set(baseline);
  const candidates = visualFiles(worktreePath, baseline ? Infinity : maxImages);
  if (!candidates.length) {
    return { ok: true, screenshots: [], blankCount: 0, blockingIssues: [], manifest: null };
  }
  const screenshots = [];
  const blockingIssues = [];
  let blankCount = 0;
  for (const item of candidates) {
    if (screenshots.length >= maxImages) break;
    const {buf,modifiedAt,sha256,key} = await fingerprint(item);
    if (prior.has(key)) continue;
    const metrics = inspectPngVisualMetrics(buf);
    screenshots.push({path:item.rel, modifiedAt, sha256, bytes:buf.length, ...metrics});
    if (!metrics.valid) {
      blockingIssues.push(`渲染截图损坏或非合法 PNG：${item.rel}`);
    } else if (metrics.isBlankOrUniform) {
      blankCount += 1;
      blockingIssues.push(`检测到纯黑或纯色空白渲染帧（meanLuma=${metrics.meanLuma}, std=${metrics.lumaStdDev}）：${item.rel}`);
    }
  }
  const manifest = {
    collectedAt: new Date().toISOString(),
    screenshotCount: screenshots.length,
    blankCount,
    blockingIssues,
    screenshots,
  };
  return { ok: blockingIssues.length === 0, screenshots, blankCount, blockingIssues, manifest };
}

function checkExposure(visualEvidence, polishConfig, result) {
  if (polishConfig.forbidShadowCrush !== false && polishConfig.allowDarkTheme !== true) {
    for (const shot of visualEvidence.screenshots || []) {
      if (shot.crushedBlackRatio > (polishConfig.maxCrushedBlackRatio ?? 0.62) && shot.meanLuma < (polishConfig.minMeanLuma ?? 52)) {
        result.blockingDefects.push(`画面严重欠曝，暗部死黑 (crushedBlackRatio=${shot.crushedBlackRatio}, meanLuma=${shot.meanLuma}) ${shot.path}`);
      }
    }
  }
  if (polishConfig.forbidOverexposure !== false && polishConfig.allowHighKey !== true) {
    const maxLuma = polishConfig.maxMeanLuma ?? 178;
    for (const shot of visualEvidence.screenshots || []) {
      if (shot.meanLuma > maxLuma) {
        result.blockingDefects.push(`画面整体严重过曝泛白，请降低光源/天光强度并锁定曝光范围 (meanLuma=${shot.meanLuma} > ${maxLuma}) ${shot.path}`);
      }
    }
  }
}

function checkLighting(visualEvidence, polishConfig, result) {
  checkExposure(visualEvidence, polishConfig, result);
  if (polishConfig.forbidLightPollution !== false) {
    for (const shot of visualEvidence.screenshots || []) {
      if (shot.clippedWhiteRatio > (polishConfig.maxClippedWhiteRatio ?? 0.18)) {
        result.blockingDefects.push('画面存在严重高光过曝死白，降低曝光并保留亮部细节 (' + shot.clippedWhiteRatio + ') ' + shot.path);
      }
      if (shot.hyperSatRatio > (polishConfig.maxHyperSatRatio ?? 0.22)) {
        result.blockingDefects.push('画面存在廉价高饱和光污染，降低发光材质强度与饱和度 (' + shot.hyperSatRatio + ') ' + shot.path);
      }
    }
  }
}

export async function collectRuntimePerfReport(worktreePath) {
  for (const name of ['perf-report.json', 'ue-verify-report.json']) {
    const report = await readFile(path.join(worktreePath, 'visual-qa', name), 'utf8').then(JSON.parse).catch(() => null);
    for (const value of [report?.performance, report?.perf]) {
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    }
  }
  return null;
}

function checkRuntimePerformance(report, issues) {
  if (report.ok === false) {
    const details = report.violations?.length ? report.violations : report.reason || report.violations;
    issues.push('运行时性能验收失败：' + (JSON.stringify(details) || 'performance.ok=false'));
  }
  if (Number(report.nonNaniteRawMeshCount) > 0) issues.push('原始高模未开启 Nanite/LOD：nonNaniteRawMeshCount=' + report.nonNaniteRawMeshCount);
  if (Number(report.unboundedHighPolyInstances) > 30) issues.push('非 Nanite 高模实例超过 30：unboundedHighPolyInstances=' + report.unboundedHighPolyInstances);
  if (Number(report.uncappedUltraResTextures) > 0) issues.push('4K/8K 贴图未限制 max_texture_size <= 2048：uncappedUltraResTextures=' + report.uncappedUltraResTextures);
}

export function evaluateApiTestVisualGate(visualEvidence, { polishConfig = null, perfReport = null } = {}) {
  const blockingIssues = [...(visualEvidence?.blockingIssues || [])];
  if (perfReport) checkRuntimePerformance(perfReport, blockingIssues);
  if (polishConfig?.enabled && visualEvidence) checkLighting(visualEvidence, polishConfig, {blockingDefects:blockingIssues});
  return {ok: blockingIssues.length === 0, blockingIssues};
}

function requiredPolishPasses(config) {
  return Math.min(5, config.minPasses || 0, config.maxPasses || 3);
}

export function evaluateVisualPolishGate(visualEvidence, { polishConfig = null, completedPasses = 0, reviewVerdict = 'pass' } = {}) {
  const result = { blockingDefects: [], requestPolishPass: false, polishFeedback: '', nextCompletedPasses: completedPasses };
  if (!visualEvidence?.screenshots?.length || !polishConfig?.enabled) return result;
  checkLighting(visualEvidence, polishConfig, result);
  const required = requiredPolishPasses(polishConfig);
  if (reviewVerdict === 'pass' && !result.blockingDefects.length && completedPasses + 1 < required) {
    result.requestPolishPass = true;
    result.nextCompletedPasses++;
    result.polishFeedback = '根据最新截图进行第 ' + (completedPasses + 2) + '/' + required
      + ' 轮打磨，调整光照平衡、镜头构图、街景与道具密度、PBR 材质真实感和主体资产摆放，重新截图复核。'
      + (polishConfig.targetStyle ? '目标风格 ' + polishConfig.targetStyle : '');
  }
  return result;
}

export function formatVisualQaReviewBlock(visualEvidence, repositoryProfile = null) {
  if (!visualEvidence?.screenshots?.length) return '';
  const is3d = ['unity', 'unreal', 'webgl'].includes(repositoryProfile?.engine) || repositoryProfile?.productKind === 'interactive_game';
  const lines = visualEvidence.screenshots.map(s => (
    `- \`${s.path}\` (${s.width}x${s.height}, luma=${s.meanLuma}, std=${s.lumaStdDev}, blackCrush=${s.crushedBlackRatio ?? 0}, whiteClip=${s.clippedWhiteRatio ?? 0}, hyperSat=${s.hyperSatRatio ?? 0}${s.isBlankOrUniform ? ', BLANK/BLACK_FRAME!' : ''})`
  ));
  const checklist = is3d
    ? [
      '多模态视觉验收硬条款（请直接读取并肉眼检查上述工作区 PNG 实机渲染截图）：',
      '1) 严禁黑屏、纯灰屏或相机穿入建筑内部遮挡主画面；',
      '2) 检查建筑、地标、车辆、街灯与地面之间是否存在明显穿模重叠、浮空或比例失调；',
      '3) 严禁廉价过饱和霓虹光污染（如大面积品红/青色聚光灯把人行道或墙面照成过曝死白、或用刺眼自发光灯条替代真实建筑细节）；',
      '4) 检查主要表面（路面、人行道、建筑外墙、植被/载具）是否具备真实 PBR 材质纹理与自然光影层次，而非单色塑料方块，且主视角中核心载具/街景构图清晰自然；存在明显穿模或视觉硬伤必须判为 blocking 并指出对应代码文件。',
      '5) 检查运行时性能底线：超过 15MB 的原始高模（如 Raw FBX）是否启用 Nanite/LOD/合批与距离剔除，超分贴图（4K/8K）是否限制流送最大尺寸（<=2048px）或启用 VT，避免 8GB 显存主流显卡爆显存掉帧；存在明显性能违规必须判为 blocking 并指出对应文件。',
    ]
    : [
      '多模态视觉验收硬条款（请直接读取并检查上述渲染截图）：',
      '1) 严禁白屏/黑屏、元素严重重叠遮挡、文字溢出截断或对比度不可读；',
      '2) 若截图中存在明显视觉布局缺陷，必须判为 blocking 并指出对应样式/组件文件。',
    ];
  const blockers = visualEvidence.blockingIssues.length
    ? ['确定性图像预检阻断项：', ...visualEvidence.blockingIssues.map(b => `- ${b}`)]
    : [];
  return [
    '## 实机渲染截图视觉验收证据（Visual QA）',
    ...lines,
    ...blockers,
    ...checklist,
  ].join('\n');
}
