import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

export const VISUAL_CRITIC_DIMENSIONS = Object.freeze([
  { id: 'lighting_atmosphere', label: '光照氛围与后处理（ACES/Bloom/阴影/雾效）', weight: 0.25 },
  { id: 'model_detail', label: '3D 资产精细度（Blender 倒角/轮廓/非方块占位）', weight: 0.25 },
  { id: 'materials_reflections', label: 'PBR 材质与表面反射（金属漆/湿滑路面/贴图质感）', weight: 0.2 },
  { id: 'composition_depth', label: '场景层次、景深与视觉焦点（前景/中景/天际线）', weight: 0.15 },
  { id: 'hud_polish', label: 'HUD 排版、可读性与无遮挡', weight: 0.15 },
]);

const DEFAULT_ACTIONS = Object.freeze([
  { name: 'initial', waitMs: 800 },
  { name: 'gameplay', keyPress: ['Enter', 'Space'], holdKey: 'KeyW', holdMs: 1200, waitMs: 400 },
  { name: 'alternate_view', keyPress: ['KeyC', 'KeyT'], waitMs: 600 },
]);

async function launchCriticBrowser(launchBrowser) {
  if (typeof launchBrowser === 'function') return launchBrowser();
  try {
    return await chromium.launch({ channel: 'msedge', headless: true });
  } catch {
    return chromium.launch({ headless: true });
  }
}

export function analyzeVisualHeuristics(pixelStats = {}) {
  const defects = [];
  const directives = [];
  const clippedWhite = Number(pixelStats.clippedWhiteRatio || 0);
  const upperVoidBlack = Number(pixelStats.upperVoidBlackRatio || 0);
  if (clippedWhite > 0.14) {
    defects.push(`画面泛光过曝（纯白裁切像素占比 ${(clippedWhite * 100).toFixed(1)}% > 14%），遮盖了模型与文字细节。`);
    directives.push('降低 UnrealBloomPass strength（<=0.35）并提高 threshold（>=0.85），将材质 emissiveIntensity 限制在 <=1.6。');
  }
  if (upperVoidBlack > 0.58) {
    defects.push(`天空区域大面积死黑（上部纯黑占比 ${(upperVoidBlack * 100).toFixed(1)}% > 58%），缺乏大气渐变与城市光晕。`);
    directives.push('添加深蓝紫渐变大气天空球（ShaderMaterial / ProceduralSky）与地平线城市光污染雾效（FogExp2）。');
  }
  return { ok: defects.length === 0, defects, directives, clippedWhiteRatio: clippedWhite, upperVoidBlackRatio: upperVoidBlack };
}

async function sampleCanvasTelemetry(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector('canvas');
    if (!canvas) return { hasCanvas: false, width: 0, height: 0, nonBlankRatio: 0, clippedWhiteRatio: 0, upperVoidBlackRatio: 0 };
    const rect = canvas.getBoundingClientRect();
    let clippedWhiteRatio = 0;
    let upperVoidBlackRatio = 0;
    try {
      const probe = document.createElement('canvas');
      probe.width = 64;
      probe.height = 40;
      const ctx2d = probe.getContext('2d');
      if (ctx2d) {
        ctx2d.drawImage(canvas, 0, 0, 64, 40);
        const data = ctx2d.getImageData(0, 0, 64, 40).data;
        let white = 0;
        let upperBlack = 0;
        const total = 64 * 40;
        const upperTotal = 64 * 12;
        for (let i = 0; i < total; i++) {
          const o = i * 4;
          const r = data[o];
          const g = data[o + 1];
          const b = data[o + 2];
          if (Math.min(r, g, b) >= 248) white += 1;
          if (i < upperTotal && Math.max(r, g, b) <= 16) upperBlack += 1;
        }
        clippedWhiteRatio = Number((white / total).toFixed(4));
        upperVoidBlackRatio = Number((upperBlack / upperTotal).toFixed(4));
      }
    } catch { /* cross-origin or preserveDrawingBuffer disabled */ }
    return {
      hasCanvas: true,
      width: Math.round(rect.width || canvas.width || 0),
      height: Math.round(rect.height || canvas.height || 0),
      nonBlankRatio: rect.width > 64 && rect.height > 64 ? 1 : 0,
      clippedWhiteRatio,
      upperVoidBlackRatio,
    };
  });
}

async function performActionStep(page, step) {
  for (const key of step.keyPress || []) {
    await page.keyboard.press(key).catch(() => {});
  }
  if (step.holdKey) {
    await page.keyboard.down(step.holdKey).catch(() => {});
    await page.waitForTimeout(step.holdMs || 800);
    await page.keyboard.up(step.holdKey).catch(() => {});
  }
  if (step.waitMs) await page.waitForTimeout(step.waitMs);
}

/**
 * Capture multi-state real browser screenshots and runtime health telemetry for visual critique.
 */
export async function captureGameScreenshots({
  url,
  outputDir,
  viewport = { width: 1280, height: 800 },
  actions = DEFAULT_ACTIONS,
  timeoutMs = 20_000,
  launchBrowser = null,
}) {
  await mkdir(outputDir, { recursive: true });
  const browser = await launchCriticBrowser(launchBrowser);
  const pageErrors = [];
  const consoleErrors = [];
  const screenshots = [];
  let telemetry = { hasCanvas: false, width: 0, height: 0, nonBlankRatio: 0 };
  try {
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.on('pageerror', err => pageErrors.push(String(err?.message || err)));
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs });
    for (let i = 0; i < actions.length; i++) {
      const step = actions[i];
      await performActionStep(page, step);
      const filePath = path.join(outputDir, `shot-${i + 1}-${step.name}.png`);
      await page.screenshot({ path: filePath, type: 'png' });
      screenshots.push({ name: step.name, path: filePath });
    }
    telemetry = await sampleCanvasTelemetry(page);
    await context.close();
  } finally {
    await browser.close().catch(() => {});
  }
  return { screenshots, telemetry, pageErrors, consoleErrors };
}

/**
 * Build a structured multimodal critique prompt for scoring rendered game frames.
 */
export function buildVisualCritiquePrompt({ requirements = '', stackId = 'web-canvas-game', screenshots = [], telemetry = {}, minScore = 7.5 }) {
  const rubricLines = VISUAL_CRITIC_DIMENSIONS.map(d => `- ${d.id} (${Math.round(d.weight * 100)}%): ${d.label}`).join('\n');
  const shotList = screenshots.map(s => `${s.name}: ${s.path}`).join('\n');
  return [
    `You are an AAA Art Director & Graphics Engineer auditing a live rendered build (${stackId}).`,
    `Target quality threshold: overallScore >= ${minScore} / 10 with 0 blocking defects.`,
    `Rubric dimensions:\n${rubricLines}`,
    `Captured frames:\n${shotList}`,
    `Canvas telemetry: ${JSON.stringify(telemetry)}`,
    requirements ? `User requirements excerpt:\n${String(requirements).slice(0, 1200)}` : '',
    'Return strict JSON ONLY with keys: overallScore (0-10 number), passed (boolean), dimensions (object of dimensionId -> { score, note }), blockingDefects (string[]), blenderDirectives (string[]), shaderDirectives (string[]), summary (string).',
  ].filter(Boolean).join('\n\n');
}

function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/iu);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Fail-closed parser for visual critique responses.
 */
export function parseVisualCritiqueResponse(rawText, { minScore = 7.5 } = {}) {
  const parsed = extractJsonObject(rawText);
  if (!parsed || typeof parsed !== 'object') {
    return {
      ok: false,
      passed: false,
      overallScore: 0,
      dimensions: {},
      blockingDefects: ['视觉评审返回非合法 JSON，已按 fail-closed 拒收。'],
      blenderDirectives: [],
      shaderDirectives: [],
      summary: 'Visual critique JSON parse failed.',
    };
  }
  const overallScore = Number.isFinite(Number(parsed.overallScore)) ? Math.max(0, Math.min(10, Number(parsed.overallScore))) : 0;
  const blockingDefects = Array.isArray(parsed.blockingDefects) ? parsed.blockingDefects.map(String).filter(Boolean) : [];
  const blenderDirectives = Array.isArray(parsed.blenderDirectives) ? parsed.blenderDirectives.map(String).filter(Boolean) : [];
  const shaderDirectives = Array.isArray(parsed.shaderDirectives) ? parsed.shaderDirectives.map(String).filter(Boolean) : [];
  const passed = overallScore >= minScore && blockingDefects.length === 0;
  return {
    ok: true,
    passed,
    overallScore,
    dimensions: parsed.dimensions && typeof parsed.dimensions === 'object' ? parsed.dimensions : {},
    blockingDefects,
    blenderDirectives,
    shaderDirectives,
    summary: String(parsed.summary || ''),
  };
}

function buildRuntimeErrorCritique(capture) {
  const errors = [...capture.pageErrors, ...capture.consoleErrors];
  return {
    ok: true,
    passed: false,
    overallScore: 0,
    dimensions: {},
    blockingDefects: errors.length ? errors : ['画布未渲染或尺寸过小（< 64px）。'],
    blenderDirectives: [],
    shaderDirectives: ['修复页面运行时报错并确保主 3D Canvas 正常渲染。'],
    summary: 'Runtime or blank-canvas failure detected before visual scoring.',
  };
}

async function evaluateVisualRound({ capture, requirements, stackId, llm, minScore, round }) {
  const hasRuntimeFailure = capture.pageErrors.length > 0 || capture.consoleErrors.length > 0 || !capture.telemetry?.hasCanvas;
  if (hasRuntimeFailure) return buildRuntimeErrorCritique(capture);
  const heuristics = analyzeVisualHeuristics(capture.telemetry);
  const prompt = buildVisualCritiquePrompt({ requirements, stackId, screenshots: capture.screenshots, telemetry: capture.telemetry, minScore });
  const reply = await llm.chat({
    messages: [{ role: 'user', content: prompt }],
    images: capture.screenshots.map(s => s.path),
    purpose: `visual_critique_round_${round}`,
  });
  const parsed = parseVisualCritiqueResponse(reply?.content ?? reply, { minScore });
  if (!heuristics.ok) {
    return {
      ...parsed,
      passed: false,
      blockingDefects: [...heuristics.defects, ...parsed.blockingDefects],
      shaderDirectives: [...heuristics.directives, ...parsed.shaderDirectives],
    };
  }
  return parsed;
}

function normalizeLoopOptions(opts = {}) {
  return {
    url: opts.url,
    requirements: opts.requirements ?? '',
    stackId: opts.stackId ?? 'web-canvas-game',
    outputDir: opts.outputDir,
    llm: opts.llm,
    minScore: opts.minScore ?? 7.5,
    maxRounds: opts.maxRounds ?? 3,
    onRefine: opts.onRefine ?? null,
    captureFn: opts.captureFn ?? captureGameScreenshots,
    launchBrowser: opts.launchBrowser ?? null,
  };
}

/**
 * Iterative Visual Critique Loop: Capture -> Critique -> Refine until passing threshold or maxRounds.
 */
export async function runVisualCritiqueLoop(options) {
  const cfg = normalizeLoopOptions(options);
  const rounds = [];
  for (let round = 1; round <= cfg.maxRounds; round++) {
    const capture = await cfg.captureFn({ url: cfg.url, outputDir: path.join(cfg.outputDir, `round-${round}`), launchBrowser: cfg.launchBrowser });
    const critique = await evaluateVisualRound({ capture, requirements: cfg.requirements, stackId: cfg.stackId, llm: cfg.llm, minScore: cfg.minScore, round });
    rounds.push({ round, screenshots: capture.screenshots, telemetry: capture.telemetry, critique });
    if (critique.passed) {
      return { passed: true, finalScore: critique.overallScore, rounds, latest: critique };
    }
    if (round < cfg.maxRounds && typeof cfg.onRefine === 'function') {
      const directives = [...critique.blockingDefects, ...critique.blenderDirectives, ...critique.shaderDirectives];
      await cfg.onRefine({ round, critique, directives });
    }
  }
  const latest = rounds[rounds.length - 1]?.critique || null;
  return { passed: false, finalScore: latest?.overallScore ?? 0, rounds, latest };
}
