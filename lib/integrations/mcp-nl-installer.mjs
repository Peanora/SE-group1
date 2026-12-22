import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { fileURLToPath } from 'node:url';
import { detectLocalUnreal } from '../runtime/unreal-adapter.mjs';

const UNREAL_MCP_SCRIPT = fileURLToPath(new URL('../../scripts/unreal-mcp-server.mjs', import.meta.url));
const UNSAFE_SHELL_RE = /[;&|<>`$\r\n]/u;
const MCP_CHAT_ACTION_RE = /(?:接上|接入|加上|添加|安装|配置|连接|挂载|绑定|启用|新增|加个|接个|接一下|配一下|装一下|add|connect|install|setup|config(?:ure)?|register|enable)/iu;

/**
 * Determine whether a free-form main-chat message is directly asking to connect/add an MCP server.
 * Keeps long coding specifications untouched so normal AI turns pass straight through.
 * @param {string} text
 */
export function isDirectMcpInstallPrompt(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed || trimmed.length > 420) return false;
  if (!/\bmcp\b|mcp/iu.test(trimmed)) return false;
  return MCP_CHAT_ACTION_RE.test(trimmed);
}

export const UNITY_DEFAULT_VERIFIERS = Object.freeze([
  { id: 'unity-editor-ready', serverId: 'unity-mcp', tool: 'editor.status', level: 'L2_ENGINEERING' },
  { id: 'unity-compile-clean', serverId: 'unity-mcp', tool: 'script.recompile_status', level: 'L2_ENGINEERING' },
  { id: 'unity-console-clean', serverId: 'unity-mcp', tool: 'console.status', level: 'L2_ENGINEERING' },
]);

export const UNREAL_DEFAULT_VERIFIERS = Object.freeze([
  { id: 'unreal-editor-ready', serverId: 'unreal-mcp', tool: 'unreal.status', level: 'L2_ENGINEERING' },
  { id: 'unreal-level-clean', serverId: 'unreal-mcp', tool: 'unreal.inspect_level', level: 'L2_ENGINEERING' },
  { id: 'unreal-visual-capture', serverId: 'unreal-mcp', tool: 'unreal.capture_views', level: 'L2_ENGINEERING' },
]);

function stripTrailingPunctuation(raw) {
  return String(raw || '').trim().replace(/[，。；、,.;!！?？"'`)\]}】》]+$/gu, '').replace(/^["'`(\[{【《]+/gu, '');
}

/**
 * Locate the official Unity CLI binary on the local machine.
 * @param {{ exists?: (p: string) => boolean, env?: Record<string, string | undefined>, platform?: string }} [opts]
 */
export function detectLocalUnityCli(opts = {}) {
  const exists = opts.exists || existsSync;
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const candidates = [];
  if (env.UNITY_CLI_PATH) candidates.push(env.UNITY_CLI_PATH);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'Unity', 'bin', 'unity.exe'));
  } else {
    candidates.push(
      path.join(os.homedir(), '.unity', 'bin', 'unity'),
      '/usr/local/bin/unity',
      path.join(os.homedir(), '.local', 'bin', 'unity'),
    );
  }
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) {
      return { found: true, path: candidate };
    }
  }
  return { found: false, path: platform === 'win32' ? 'unity.exe' : 'unity' };
}

/**
 * Extract a local filesystem path mentioned in a natural-language prompt (Windows or POSIX).
 * @param {string} text
 */
export function extractLocalRepoPath(text) {
  const src = String(text || '');
  const winMatch = /([A-Za-z]:[\\/][^\s"'`<>|?*，。；]+)/u.exec(src);
  if (winMatch) return stripTrailingPunctuation(winMatch[1]);
  const posixMatch = /(?:^|[\s：:（(])(\/(?:Users|home|workspace|opt|var|tmp|mnt|srv)[^\s"'`<>|?*，。；]*)/u.exec(src);
  if (posixMatch) return stripTrailingPunctuation(posixMatch[1]);
  return '';
}

function tokenizeSimpleCommand(raw) {
  const tokens = [];
  const re = /"([^"]+)"|'([^']+)'|(\S+)/gu;
  let match = re.exec(raw);
  while (match) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
    match = re.exec(raw);
  }
  return tokens;
}

function buildUnityDraft({ unityCli, repoPath }) {
  const args = ['mcp'];
  if (repoPath) args.push('--project-path', repoPath);
  args.push('--no-banner');
  const warnings = [];
  if (!unityCli.found) {
    warnings.push('未在默认路径检测到本机 unity CLI，已填入默认命令名，请确认 PATH 可用或手动修改为绝对路径。');
  }
  if (!repoPath) {
    warnings.push('未在对话中指定 Unity 工程路径，将自动连接当前唯一打开的 Unity 编辑器（多开时建议补充 --project-path）。');
  }
  return {
    ok: true,
    summary: repoPath
      ? `已解析为本机 Unity 6 MCP（绑定工程 ${repoPath}）`
      : '已解析为本机 Unity 6 MCP（自动连接当前打开的编辑器）',
    draft: {
      id: 'unity-mcp',
      name: 'Unity 6 Live Editor MCP',
      presetId: 'unity-mcp',
      transport: 'stdio',
      enabled: true,
      command: unityCli.path,
      args,
    },
    warnings,
    suggestedManifestVerifiers: UNITY_DEFAULT_VERIFIERS.map(v => ({ ...v })),
    syncRepoPath: repoPath || '',
    requiresConfirmation: true,
  };
}

function buildUnrealDraft({ unrealInfo, repoPath }) {
  const args = [UNREAL_MCP_SCRIPT];
  if (repoPath) args.push('--project-path', repoPath);
  const warnings = [];
  if (!unrealInfo.found) {
    warnings.push('未在常见目录检测到本机 Unreal Engine 5，请安装 UE5 或配置 UE_EDITOR_PATH。');
  }
  if (!repoPath) {
    warnings.push('未在对话中指定 UE5 工程路径，调用工具时可按需传入 projectPath 参数。');
  }
  return {
    ok: true,
    summary: repoPath
      ? `已解析为本机 Unreal Engine 5 MCP（绑定工程 ${repoPath}）`
      : `已解析为本机 Unreal Engine 5 MCP${unrealInfo.version ? `（UE ${unrealInfo.version}）` : ''}`,
    draft: {
      id: 'unreal-mcp',
      name: 'Unreal Engine 5 MCP',
      presetId: 'unreal-mcp',
      transport: 'stdio',
      enabled: true,
      command: process.execPath,
      args,
    },
    warnings,
    suggestedManifestVerifiers: UNREAL_DEFAULT_VERIFIERS.map(v => ({ ...v })),
    syncRepoPath: repoPath || '',
    requiresConfirmation: true,
  };
}

function tryParseUrlIntent(text) {
  const urlMatch = /(https?:\/\/[^\s"'`<>，。；]+)/iu.exec(text);
  if (!urlMatch) return null;
  const rawUrl = stripTrailingPunctuation(urlMatch[1]);
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const hostSlug = parsed.hostname.replace(/[^a-zA-Z0-9]+/gu, '-').replace(/^-|-$/gu, '').toLowerCase() || 'http';
  const isGithub = /github/iu.test(parsed.hostname);
  const isContext7 = /context7/iu.test(parsed.hostname);
  const id = isGithub ? 'github-http' : isContext7 ? 'context7' : `mcp-${hostSlug.slice(0, 32)}`;
  const name = isGithub ? 'GitHub MCP' : isContext7 ? 'Context7 Docs' : `${parsed.hostname} MCP`;
  return {
    ok: true,
    summary: `已解析为 Streamable HTTP MCP（${parsed.href}）`,
    draft: {
      id,
      name,
      presetId: isGithub ? 'github-http' : isContext7 ? 'context7' : '',
      transport: 'http',
      enabled: true,
      url: parsed.href,
    },
    warnings: isGithub ? ['GitHub 远程 MCP 需要 PAT 令牌，可在接入后点击「编辑」补充 Bearer Token。'] : [],
    suggestedManifestVerifiers: [],
    syncRepoPath: '',
    requiresConfirmation: true,
  };
}

function tryParseDirectStdioIntent(text) {
  const cmdMatch = /\b((?:npx|uvx|node|python|python3|unity(?:\.exe)?)\s+[^\n\r]+)/iu.exec(text);
  if (!cmdMatch) return null;
  const rawCmd = stripTrailingPunctuation(cmdMatch[1]);
  if (UNSAFE_SHELL_RE.test(rawCmd)) {
    return {
      ok: false,
      error: '检测到不安全的 Shell 管道/拼接符号，已拒绝自动解析，请仅提供单条 MCP 启动命令。',
      requiresConfirmation: true,
    };
  }
  const tokens = tokenizeSimpleCommand(rawCmd);
  if (tokens.length < 2) return null;
  const [command, ...args] = tokens;
  const slug = args.find(a => !a.startsWith('-'))?.replace(/[^a-zA-Z0-9]+/gu, '-').replace(/^-|-$/gu, '').toLowerCase() || 'custom';
  return {
    ok: true,
    summary: `已解析为本地 Stdio MCP 命令：${command} ${args.join(' ')}`,
    draft: {
      id: `mcp-${slug.slice(0, 32) || 'stdio'}`,
      name: `${command} MCP (${slug.slice(0, 24) || 'stdio'})`,
      presetId: '',
      transport: 'stdio',
      enabled: true,
      command,
      args,
    },
    warnings: ['请确认该本机命令来源可信后再点击接入。'],
    suggestedManifestVerifiers: [],
    syncRepoPath: '',
    requiresConfirmation: true,
  };
}

const KEYWORD_PRESETS = [
  {
    match: /playwright|浏览器/iu,
    summary: '已解析为 Playwright 浏览器 MCP（本机 Stdio）',
    draft: { id: 'playwright-mcp', name: 'Playwright MCP', presetId: 'playwright', transport: 'stdio', enabled: true, command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
  },
  {
    match: /github/iu,
    summary: '已解析为 GitHub 官方远程 MCP（HTTP）',
    draft: { id: 'github-http', name: 'GitHub MCP', presetId: 'github-http', transport: 'http', enabled: true, url: 'https://api.githubcopilot.com/mcp/' },
    warnings: ['接入后需点击「编辑」填写 GitHub PAT 令牌。'],
  },
  {
    match: /context7|文档/iu,
    summary: '已解析为 Context7 实时文档 MCP（HTTP）',
    draft: { id: 'context7-mcp', name: 'Context7 Docs', presetId: 'context7', transport: 'http', enabled: true, url: 'https://mcp.context7.com/mcp' },
  },
  {
    match: /postgres|数据库/iu,
    summary: '已解析为 PostgreSQL MCP（本机 Stdio）',
    draft: { id: 'postgres-mcp', name: 'PostgreSQL MCP', presetId: 'postgres', transport: 'stdio', enabled: true, command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://user:pass@localhost:5432/mydb'] },
    warnings: ['请将示例数据库连接串替换为你的实际 PostgreSQL 地址。'],
  },
  {
    match: /filesystem|文件系统|目录/iu,
    summary: '已解析为 Filesystem 目录 MCP（本机 Stdio）',
    draft: { id: 'filesystem-mcp', name: 'Filesystem MCP', presetId: 'filesystem', transport: 'stdio', enabled: true, command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
  },
  {
    match: /\bfetch\b|抓取/iu,
    summary: '已解析为 Fetch 网页抓取 MCP（本机 Stdio）',
    draft: { id: 'fetch-mcp', name: 'Fetch MCP', presetId: 'fetch', transport: 'stdio', enabled: true, command: 'npx', args: ['-y', '@modelcontextprotocol/server-fetch'] },
  },
  {
    match: /memory|记忆/iu,
    summary: '已解析为 Memory 知识图谱 MCP（本机 Stdio）',
    draft: { id: 'memory-mcp', name: 'Memory MCP', presetId: 'memory', transport: 'stdio', enabled: true, command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
  },
];

function tryMatchKeywordPreset(text, extractedRepoPath) {
  for (const entry of KEYWORD_PRESETS) {
    if (!entry.match.test(text)) continue;
    const draft = { ...entry.draft, ...(entry.draft.args ? { args: [...entry.draft.args] } : {}) };
    if (draft.presetId === 'filesystem' && extractedRepoPath) {
      draft.args[draft.args.length - 1] = extractedRepoPath;
    }
    return {
      ok: true,
      summary: entry.summary,
      draft,
      warnings: entry.warnings ? [...entry.warnings] : [],
      suggestedManifestVerifiers: [],
      syncRepoPath: '',
      requiresConfirmation: true,
    };
  }
  return null;
}

/**
 * Parse a natural-language user request into a structured, confirmation-gated MCP server draft.
 * @param {{ prompt?: string, repoPath?: string, strictChatTrigger?: boolean, detectUnityCli?: () => { found: boolean, path: string } }} [options]
 */
export function parseMcpNaturalLanguageIntent(options = {}) {
  const prompt = String(options.prompt || '').trim();
  const unityCli = (options.detectUnityCli || detectLocalUnityCli)();
  const extractedRepoPath = String(options.repoPath || '').trim() || extractLocalRepoPath(prompt);
  const detectedHost = {
    unityCliFound: Boolean(unityCli.found),
    unityCliPath: unityCli.path,
    extractedRepoPath,
  };
  if (!prompt) {
    return { ok: false, error: '请输入想要接入的 MCP 描述、URL 或启动命令。', detectedHost, requiresConfirmation: true };
  }
  if (options.strictChatTrigger && !isDirectMcpInstallPrompt(prompt)) {
    return { ok: false, skipped: true, detectedHost, requiresConfirmation: true };
  }
  if (/unity/iu.test(prompt)) {
    return { ...buildUnityDraft({ unityCli, repoPath: extractedRepoPath }), detectedHost };
  }
  if (/unreal|ue5|虚幻/iu.test(prompt)) {
    const unrealInfo = detectLocalUnreal();
    return {
      ...buildUnrealDraft({ unrealInfo, repoPath: extractedRepoPath }),
      detectedHost: { ...detectedHost, unrealFound: Boolean(unrealInfo.found), unrealVersion: unrealInfo.version },
    };
  }
  const fromUrl = tryParseUrlIntent(prompt);
  if (fromUrl) return { ...fromUrl, detectedHost };
  const fromCmd = tryParseDirectStdioIntent(prompt);
  if (fromCmd) return { ...fromCmd, detectedHost };
  const fromPreset = tryMatchKeywordPreset(prompt, extractedRepoPath);
  if (fromPreset) return { ...fromPreset, detectedHost };
  return {
    ok: false,
    error: '未能识别出具体的 MCP 服务。你可以说“接本机 Unity MCP，项目在 E:\\GameDev\\MyGame”，或直接粘贴 HTTP URL / npx 启动命令。',
    detectedHost,
    requiresConfirmation: true,
  };
}

async function loadManifestObject(filePath, fallbackName) {
  const fallback = { version: 1, name: fallbackName };
  if (!existsSync(filePath)) return fallback;
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function mergeManifestVerifiers(existing, incoming, defaultServerId) {
  const merged = Array.isArray(existing) ? [...existing] : [];
  for (const item of incoming) {
    if (!item || typeof item !== 'object' || !item.id || !item.tool) continue;
    const entry = {
      id: String(item.id),
      serverId: String(item.serverId || defaultServerId || 'unity-mcp'),
      tool: String(item.tool),
      level: item.level === 'L3_DOMAIN_ACCEPTANCE' ? 'L3_DOMAIN_ACCEPTANCE' : 'L2_ENGINEERING',
    };
    const idx = merged.findIndex(row => row?.id === entry.id);
    if (idx >= 0) merged[idx] = entry;
    else merged.push(entry);
  }
  return merged;
}

/**
 * Merge MCP serverId and verifiers into a target repository's `.taskflow/project.json`.
 * @param {string} repoPath
 * @param {{ serverId?: string, verifiers?: Array<Record<string, unknown>> }} [config]
 */
export async function syncManifestMcpConfig(repoPath, { serverId, verifiers = [] } = {}) {
  const resolved = path.resolve(String(repoPath || '').trim());
  const info = await stat(resolved).catch(() => null);
  if (!info || !info.isDirectory()) {
    throw Object.assign(new Error(`目标仓库目录不存在：${resolved}`), { status: 404 });
  }
  const tfDir = path.join(resolved, '.taskflow');
  const filePath = path.join(tfDir, 'project.json');
  const manifest = await loadManifestObject(filePath, path.basename(resolved));
  const existingTools = Array.isArray(manifest.mcpTools) ? manifest.mcpTools.map(String) : [];
  if (serverId && !existingTools.includes(serverId)) existingTools.push(serverId);
  manifest.mcpTools = existingTools;
  if (Array.isArray(verifiers) && verifiers.length > 0) {
    manifest.mcpVerifiers = mergeManifestVerifiers(manifest.mcpVerifiers, verifiers, serverId);
  }
  await mkdir(tfDir, { recursive: true });
  await writeFile(filePath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { ok: true, path: filePath, mcpTools: manifest.mcpTools, mcpVerifierCount: (manifest.mcpVerifiers || []).length };
}
