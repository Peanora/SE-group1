import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function firstExisting(candidates, exists) {
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return { found: true, path: candidate };
  }
  return null;
}

export function detectLocalGodot(opts = {}) {
  const exists = opts.exists || existsSync;
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const candidates = [env.GODOT_BIN, env.GODOT4_BIN].filter(Boolean);
  if (platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/godot', '/usr/local/bin/godot', '/Applications/Godot.app/Contents/MacOS/Godot');
  } else if (platform === 'win32') {
    candidates.push(path.join(env.LOCALAPPDATA || '', 'Programs', 'Godot', 'Godot.exe'), 'C:\\Program Files\\Godot\\Godot.exe');
  } else {
    candidates.push('/usr/bin/godot', '/usr/local/bin/godot', '/usr/bin/godot4');
  }
  return firstExisting(candidates, exists) ?? { found: false, path: platform === 'win32' ? 'godot.exe' : 'godot' };
}

export function detectLocalBlender(opts = {}) {
  const exists = opts.exists || existsSync;
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const candidates = [env.BLENDER_BIN].filter(Boolean);
  if (platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/blender', '/usr/local/bin/blender', '/Applications/Blender.app/Contents/MacOS/Blender');
  } else if (platform === 'win32') {
    candidates.push('C:\\Program Files\\Blender Foundation\\Blender 4.3\\blender.exe', 'C:\\Program Files\\Blender Foundation\\Blender 5.3\\blender.exe');
  } else {
    candidates.push('/usr/bin/blender', '/usr/local/bin/blender');
  }
  return firstExisting(candidates, exists) ?? { found: false, path: platform === 'win32' ? 'blender.exe' : 'blender' };
}

export function isValidGlbHeader(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 20 && buffer.toString('ascii', 0, 4) === 'glTF';
}

async function collectGlbFiles(rootDir) {
  if (!rootDir || !existsSync(rootDir)) return [];
  const results = [];
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await collectGlbFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.glb')) {
      results.push({ name: entry.name, full });
    }
  }
  return results;
}

export async function runBlenderAssetScript({
  scriptPath,
  outputDir,
  blenderPath = null,
  timeoutMs = 120_000,
  signal,
  exec = execFileAsync,
} = {}) {
  const resolvedBlender = blenderPath || detectLocalBlender().path;
  const { stdout, stderr } = await exec(
    resolvedBlender,
    ['--background', '--python', scriptPath],
    { timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  const glbs = await collectGlbFiles(outputDir);
  const verified = [];
  for (const item of glbs) {
    const bytes = await readFile(item.full);
    if (isValidGlbHeader(bytes)) verified.push({ name: item.name, path: item.full, bytes: bytes.length });
  }
  return { ok: verified.length > 0, blenderPath: resolvedBlender, models: verified, stdout, stderr };
}

const PREVIEW_PY_SCRIPT = [
  'import bpy, math, sys',
  'from mathutils import Vector',
  'argv = sys.argv[sys.argv.index("--") + 1:]',
  'glb_path, out_png = argv[0], argv[1]',
  'bpy.ops.wm.read_factory_settings(use_empty=True)',
  'bpy.ops.import_scene.gltf(filepath=glb_path)',
  'meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]',
  'min_v = Vector((1e9, 1e9, 1e9)); max_v = Vector((-1e9, -1e9, -1e9))',
  'for o in meshes:',
  '  for c in o.bound_box:',
  '    w = o.matrix_world @ Vector(c)',
  '    min_v = Vector((min(min_v.x, w.x), min(min_v.y, w.y), min(min_v.z, w.z)))',
  '    max_v = Vector((max(max_v.x, w.x), max(max_v.y, w.y), max(max_v.z, w.z)))',
  'center = (min_v + max_v) * 0.5 if meshes else Vector((0, 0, 0))',
  'radius = max((max_v - min_v).length * 0.5, 1.0) if meshes else 2.0',
  'cam_data = bpy.data.cameras.new("PreviewCam"); cam_obj = bpy.data.objects.new("PreviewCam", cam_data)',
  'bpy.context.scene.collection.objects.link(cam_obj)',
  'cam_obj.location = center + Vector((radius * 1.9, -radius * 2.1, radius * 1.15))',
  'direction = center - cam_obj.location',
  'cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()',
  'bpy.context.scene.camera = cam_obj',
  'light_data = bpy.data.lights.new("KeyLight", type="SUN"); light_data.energy = 3.0',
  'light_obj = bpy.data.objects.new("KeyLight", light_data); bpy.context.scene.collection.objects.link(light_obj)',
  'light_obj.rotation_euler = (math.radians(45), math.radians(20), math.radians(30))',
  'scene = bpy.context.scene',
  'scene.render.engine = "BLENDER_WORKBENCH"',
  'scene.render.resolution_x = 512; scene.render.resolution_y = 512',
  'scene.render.image_settings.file_format = "PNG"',
  'scene.render.filepath = out_png',
  'bpy.ops.render.render(write_still=True)',
].join('\n');

export async function renderGlbPreviews({
  modelsDir,
  previewDir,
  blenderPath = null,
  timeoutMs = 90_000,
  signal,
  exec = execFileAsync,
} = {}) {
  const glbs = await collectGlbFiles(modelsDir);
  if (!glbs.length) return { ok: true, previews: [], skipped: true };
  const resolvedBlender = blenderPath || detectLocalBlender().path;
  await mkdir(previewDir, { recursive: true });
  const previews = [];
  for (const item of glbs) {
    const outPng = path.join(previewDir, `${path.basename(item.name, '.glb')}.preview.png`);
    await exec(
      resolvedBlender,
      ['--background', '--python-expr', PREVIEW_PY_SCRIPT, '--', item.full, outPng],
      { timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    if (existsSync(outPng)) {
      const bytes = await readFile(outPng);
      previews.push({ name: item.name, glbPath: item.full, previewPath: outPng, bytes: bytes.length });
    }
  }
  return { ok: previews.length === glbs.length, previews, skipped: false };
}

const GODOT_ERROR_RE = /(?:SCRIPT ERROR:|Parse Error:|Failed to load script|ASSERTION FAILED|Cannot open file|Failed loading resource|Failed to load resource)/u;

async function runOptionalGodotBot(dir, resolvedGodot, runOpts, exec) {
  const botScript = ['tests/bot_playtest.gd', 'qa/economy_test.gd'].find(rel => existsSync(path.join(dir, rel)));
  if (!botScript) return { botScript: null, botPassed: null, botOutput: '' };
  const botRes = await exec(resolvedGodot, ['--headless', '--path', dir, '--script', `res://${botScript}`], runOpts);
  const botOutput = `${botRes.stdout || ''}\n${botRes.stderr || ''}`;
  return { botScript, botPassed: !GODOT_ERROR_RE.test(botOutput), botOutput };
}

export async function verifyGodotProjectHeadless(options = {}) {
  const dir = options.projectDir || options.projectPath;
  const resolvedGodot = options.godotPath || detectLocalGodot().path;
  const exec = options.exec || execFileAsync;
  const runOpts = { timeout: options.timeoutMs ?? 90_000, signal: options.signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
  const importRes = await exec(resolvedGodot, ['--headless', '--path', dir, '--import', '--quit'], runOpts);
  const runRes = await exec(resolvedGodot, ['--headless', '--path', dir, '--quit-after', String(options.quitAfterFrames ?? 10)], runOpts);
  const { botScript, botPassed, botOutput } = await runOptionalGodotBot(dir, resolvedGodot, runOpts, exec);
  const combined = [importRes.stdout, importRes.stderr, runRes.stdout, runRes.stderr, botOutput].filter(Boolean).join('\n');
  const errorLines = combined.split(/\r?\n/u).filter(line => GODOT_ERROR_RE.test(line));
  return {
    ok: errorLines.length === 0 && botPassed !== false,
    godotPath: resolvedGodot,
    botScript,
    botPassed,
    errorLines,
    output: combined.trim().slice(-2000),
  };
}
