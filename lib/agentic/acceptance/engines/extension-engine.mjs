import { access, readFile } from 'node:fs/promises';
import path from 'node:path';

const INLINE_SCRIPT_RE = /<script\b(?![^>]*\bsrc\s*=)[^>]*>[\s\S]*?<\/script>/iu;
const INLINE_HANDLER_RE = /\son[a-z]+\s*=\s*["']/iu;

async function fileExists(absPath) {
  try {
    await access(absPath);
    return true;
  } catch {
    return false;
  }
}

function collectDeclaredFiles(manifest) {
  const topFiles = [manifest?.action?.default_popup, manifest?.background?.service_worker].filter(Boolean);
  const contentFiles = (manifest?.content_scripts ?? []).flatMap(cs => [...(cs?.js ?? []), ...(cs?.css ?? [])]);
  return [...topFiles, ...contentFiles];
}

function validateManifestFields(manifest, errors) {
  if (manifest?.manifest_version !== 3) {
    errors.push(`manifest_version 必须为 3，当前为 ${String(manifest?.manifest_version)}。`);
  }
  if (!manifest?.name || typeof manifest.name !== 'string') errors.push('manifest.json 缺少有效的 name 字段。');
  if (!manifest?.version || typeof manifest.version !== 'string') errors.push('manifest.json 缺少有效的 version 字段。');
}

async function validateDeclaredFile(workspace, rel, errors) {
  const abs = path.resolve(workspace, rel);
  if (path.relative(workspace, abs).startsWith('..')) {
    errors.push(`manifest.json 引用了越界路径：${rel}`);
    return;
  }
  if (!await fileExists(abs)) {
    errors.push(`manifest.json 声明的文件不存在：${rel}`);
    return;
  }
  if (/\.html?$/iu.test(rel)) {
    const html = await readFile(abs, 'utf8');
    if (INLINE_SCRIPT_RE.test(html) || INLINE_HANDLER_RE.test(html)) {
      errors.push(`MV3 扩展页面 ${rel} 包含内联脚本或内联事件属性，违反 MV3 CSP。`);
    }
  }
}

/**
 * Validate a Chrome / Edge Manifest V3 browser extension workspace statically
 * before loading it into Edge via Playwright.
 */
export async function validateBrowserExtensionWorkspace(workspace) {
  const errors = [];
  let manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(workspace, 'manifest.json'), 'utf8'));
  } catch {
    return { ok: false, manifest: null, errors: ['根目录缺少有效的 manifest.json 文件。'] };
  }

  validateManifestFields(manifest, errors);
  for (const rel of collectDeclaredFiles(manifest)) {
    await validateDeclaredFile(workspace, rel, errors);
  }
  return { ok: errors.length === 0, manifest, errors };
}

/**
 * Build Playwright Edge launch options that load an unpacked MV3 extension.
 */
export function buildExtensionEdgeLaunchOptions(workspace) {
  const abs = path.resolve(workspace);
  return {
    channel: process.platform === 'win32' ? 'msedge' : undefined,
    headless: true,
    args: [
      `--disable-extensions-except=${abs}`,
      `--load-extension=${abs}`,
      '--headless=new',
    ],
  };
}
