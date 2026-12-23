import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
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

const GODOT_ERROR_RE = /(?:SCRIPT ERROR:|Parse Error:|Failed to load script)/u;

export async function verifyGodotProjectHeadless({
  projectDir,
  godotPath = null,
  quitAfterFrames = 10,
  timeoutMs = 90_000,
  signal,
  exec = execFileAsync,
} = {}) {
  const resolvedGodot = godotPath || detectLocalGodot().path;
  const runOpts = { timeout: timeoutMs, signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
  const importRes = await exec(resolvedGodot, ['--headless', '--path', projectDir, '--import', '--quit'], runOpts);
  const runRes = await exec(resolvedGodot, ['--headless', '--path', projectDir, '--quit-after', String(quitAfterFrames)], runOpts);
  const combined = `${importRes.stdout || ''}\n${importRes.stderr || ''}\n${runRes.stdout || ''}\n${runRes.stderr || ''}`;
  const errorLines = combined.split(/\r?\n/u).filter(line => GODOT_ERROR_RE.test(line));
  return {
    ok: errorLines.length === 0,
    godotPath: resolvedGodot,
    errorLines,
    output: combined.trim().slice(-2000),
  };
}
