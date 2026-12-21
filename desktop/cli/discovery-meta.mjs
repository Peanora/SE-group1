import { existsSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MODEL_ID_RE = /^[a-z0-9][a-z0-9._:/-]{0,198}$/iu;
export const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export function isValidModelId(value) {
  return typeof value === 'string' && MODEL_ID_RE.test(value.trim());
}

export function normalizeEffort(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().toLowerCase();
  return ALLOWED_EFFORTS.has(trimmed) ? trimmed : '';
}

export function supportedEffortsForCli(key) {
  if (key === 'codex') return ['low', 'medium', 'high', 'xhigh'];
  if (key === 'agy') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (key === 'opencode') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (key === 'claude') return ['low', 'medium', 'high', 'max'];
  if (key === 'pi') return ['low', 'medium', 'high'];
  return [];
}

export function knownContextWindowForModel(modelId) {
  if (typeof modelId !== 'string' || !modelId.trim()) return null;
  const id = modelId.trim().toLowerCase();
  if (/\[1m\]/i.test(id)) return 1_000_000;
  if (/gemini-2\.5|gemini-3|gemini-1\.5|gpt-4\.1/i.test(id)) return 1_000_000;
  if (/claude-(?:opus|sonnet|haiku)-4|claude-3\.7|claude-3\.5/i.test(id)) return 200_000;
  if (/gpt-6|gpt-5\.4|gpt-5\.3|gpt-5\.2|gpt-5\.1|gpt-5(?!-mini)|codex/i.test(id)) return 400_000;
  if (/gpt-4o|o1|o3|o4|deepseek|qwen|kimi|glm/i.test(id)) return 128_000;
  return null;
}

function safeReadJson(filename) {
  if (!filename || !existsSync(filename)) return null;
  try {
    return JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function parseCompactK(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const m = /^(\d+(?:\.\d+)?)([KM])?$/iu.exec(raw.trim());
  if (!m) return undefined;
  const value = Number.parseFloat(m[1]);
  if (!Number.isFinite(value)) return undefined;
  const unit = m[2]?.toUpperCase();
  if (unit === 'M') return Math.round(value * 1000);
  if (unit === 'K') return Math.round(value);
  return value >= 1000 ? Math.round(value / 1000) : Math.round(value);
}

function resolveShimTarget(dir, relPath, mustBeInside) {
  const target = path.resolve(dir, ...relPath.split(/[\\/]+/));
  if (!existsSync(target)) return null;
  if (mustBeInside) {
    const rel = path.relative(dir, target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  }
  return target;
}

/**
 * Unwrap Windows npm/winget `.cmd` shims to their underlying native `.exe` or
 * `.js`/`.cjs`/`.mjs` entrypoint without ever executing `cmd.exe`.
 */
export function unwrapWindowsCmdShim(candidate) {
  if (process.platform !== 'win32' || typeof candidate !== 'string' || !/\.cmd$/iu.test(candidate)) return null;
  if (!existsSync(candidate)) return null;
  try {
    const shim = readFileSync(candidate, 'utf8');
    const dir = path.dirname(candidate);
    const exeMatch = /"(?:%~dp0|%dp0%)\\?([^"\r\n]+\.(?:exe|com))"/iu.exec(shim);
    if (exeMatch?.[1]) {
      const target = resolveShimTarget(dir, exeMatch[1], false);
      if (target && /\.exe$/iu.test(target)) return target;
    }
    const jsMatch = /"(?:%~dp0|%dp0%)\\?([^"\r\n]+\.(?:js|cjs|mjs))"/iu.exec(shim);
    if (jsMatch?.[1]) return resolveShimTarget(dir, jsMatch[1], true);
  } catch {
    // Ignore unreadable shims.
  }
  return null;
}

async function queryWindowsRegistry(regExe, args) {
  const { stdout } = await execFileAsync(regExe, ['query', ...args], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 1500,
  });
  return stdout;
}

async function lookupAppxCodexFromRegistry(regExe) {
  const packagesKey =
    'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
  const keys = (await queryWindowsRegistry(regExe, [packagesKey]))
    .split(/\r?\n/u)
    .map((row) => row.trim())
    .filter((row) => /\\OpenAI\.Codex_[\d.]+_[^\\]+__2p2nqsd0c76g0$/iu.test(row))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  for (const key of keys) {
    const out = await queryWindowsRegistry(regExe, [key, '/v', 'PackageRootFolder']);
    const root = /REG_SZ\s+(.+)/u.exec(out)?.[1]?.trim();
    const candidate = root ? path.join(root, 'app', 'resources', 'codex.exe') : '';
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

let cachedAppxCodex;
export async function findWindowsCodexDesktopExe(environment = process.env) {
  if (process.platform !== 'win32') return null;
  const runtimeCli = environment.CODEX_APP_RUNTIME_CLI_PATH?.trim();
  if (runtimeCli && /\.exe$/iu.test(runtimeCli) && existsSync(runtimeCli)) return runtimeCli;
  if (cachedAppxCodex !== undefined) return cachedAppxCodex;
  cachedAppxCodex = null;
  const regExe = path.join(environment.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  if (!existsSync(regExe)) return null;
  try {
    cachedAppxCodex = await lookupAppxCodexFromRegistry(regExe);
  } catch {
    cachedAppxCodex = null;
  }
  return cachedAppxCodex;
}

function readCodexTomlDefaults(codexHome) {
  const configPath = path.join(codexHome, 'config.toml');
  if (!existsSync(configPath)) return { configuredModel: '', reviewModel: '', defaultEffort: '' };
  try {
    const toml = readFileSync(configPath, 'utf8');
    return {
      configuredModel: /^\s*model\s*=\s*"([^"]+)"/mu.exec(toml)?.[1]?.trim() || '',
      reviewModel: /^\s*review_model\s*=\s*"([^"]+)"/mu.exec(toml)?.[1]?.trim() || '',
      defaultEffort: normalizeEffort(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/mu.exec(toml)?.[1] || ''),
    };
  } catch {
    return { configuredModel: '', reviewModel: '', defaultEffort: '' };
  }
}

function codexModelEntry(id, label, contextK, isUserDefault) {
  return {
    id,
    label: label || id,
    provider: 'codex',
    contextK,
    reasoning: true,
    isUserDefault,
    supportedEfforts: supportedEffortsForCli('codex'),
  };
}

function parseCodexCacheEntry(item, configuredModel) {
  if (typeof item === 'string') {
    const id = item.trim();
    if (!isValidModelId(id) || id === 'codex-auto-review') return null;
    return codexModelEntry(id, id, undefined, id === configuredModel);
  }
  if (!item || typeof item !== 'object' || item.visibility === 'hide') return null;
  const id = String(item.slug || item.id || '').trim();
  if (!isValidModelId(id) || id === 'codex-auto-review') return null;
  const ctx = typeof item.context_window === 'number' && item.context_window > 0 ? Math.round(item.context_window / 1000) : undefined;
  return codexModelEntry(id, item.display_name ? String(item.display_name).trim() : id, ctx, id === configuredModel);
}

function prependConfiguredCodexModels(models, seen, configuredModel, reviewModel) {
  for (const cfgId of [configuredModel, reviewModel]) {
    if (!isValidModelId(cfgId) || seen.has(cfgId)) continue;
    seen.add(cfgId);
    const known = knownContextWindowForModel(cfgId);
    models.unshift(codexModelEntry(cfgId, cfgId, known ? Math.round(known / 1000) : undefined, cfgId === configuredModel));
  }
}

export function discoverCodexMeta({ homeDir = os.homedir(), env = process.env } = {}) {
  const codexHome = env.CODEX_HOME?.trim() || path.join(homeDir, '.codex');
  const authReady = existsSync(path.join(codexHome, 'auth.json'));
  const { configuredModel, reviewModel, defaultEffort } = readCodexTomlDefaults(codexHome);
  const parsed = safeReadJson(path.join(codexHome, 'models_cache.json'));
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
  const seen = new Set();
  const models = [];

  for (const item of rows) {
    const row = parseCodexCacheEntry(item, configuredModel);
    if (row && !seen.has(row.id)) {
      seen.add(row.id);
      models.push(row);
    }
  }
  prependConfiguredCodexModels(models, seen, configuredModel, reviewModel);
  models.sort((a, b) => Number(b.isUserDefault) - Number(a.isUserDefault));
  return {
    authReady,
    defaultModel: configuredModel || models[0]?.id || '',
    defaultEffort,
    models,
    authNote: '读取 ~/.codex/{config.toml,models_cache.json}（使用本机 Codex 登录）',
  };
}

function normalizeClaudeEntry(rawId, label, isUserDefault) {
  if (typeof rawId !== 'string') return null;
  let id = rawId.trim();
  if (!id || id === 'default') return null;
  let contextK;
  const bracket = /\[(\d+)m\]$/iu.exec(id);
  if (bracket) {
    contextK = Number.parseInt(bracket[1], 10) * 1000;
    id = id.slice(0, bracket.index);
  }
  if (!isValidModelId(id)) return null;
  const inferred = knownContextWindowForModel(id);
  return {
    id,
    label: typeof label === 'string' && label.trim() ? label.trim() : id,
    provider: 'anthropic',
    contextK: contextK ?? (inferred ? Math.round(inferred / 1000) : 200),
    reasoning: true,
    isUserDefault,
    supportedEfforts: supportedEffortsForCli('claude'),
  };
}

function collectClaudeJsonCandidates(claudeJson) {
  const raw = [];
  if (!claudeJson || typeof claudeJson !== 'object') return raw;
  for (const opt of claudeJson.additionalModelOptionsCache || []) {
    if (opt?.value && !opt.disabled) raw.push([opt.value, opt.label, false]);
  }
  for (const acc of claudeJson.modelAccessCache || []) {
    if (acc?.apiName && acc.entitled) raw.push([acc.apiName, acc.apiName, false]);
  }
  return raw;
}

function collectClaudeSettingsCandidates(settings, envMap) {
  const raw = [];
  const envKeys = [
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
  ];
  for (const key of envKeys) {
    const val = typeof envMap[key] === 'string' ? envMap[key].trim() : '';
    if (val) raw.push([val, val, key === 'ANTHROPIC_DEFAULT_SONNET_MODEL']);
  }
  for (const m of settings?.availableModels || []) raw.push([m, m, false]);
  if (typeof settings?.model === 'string' && settings.model.trim()) raw.push([settings.model, settings.model, true]);
  return raw;
}

function defaultClaudeAliases() {
  return [
    ['sonnet', 'Claude Sonnet (默认推荐)', true],
    ['opus', 'Claude Opus (强推理)', false],
    ['haiku', 'Claude Haiku (快速)', false],
  ];
}

function dedupeClaudeModels(source) {
  const seen = new Set();
  const models = [];
  for (const [id, label, isDef] of source) {
    const row = normalizeClaudeEntry(id, label, isDef);
    if (row && !seen.has(row.id)) {
      seen.add(row.id);
      models.push(row);
    }
  }
  models.sort((a, b) => Number(b.isUserDefault) - Number(a.isUserDefault));
  return models;
}

export function discoverClaudeMeta({ homeDir = os.homedir(), env = process.env } = {}) {
  const settings = safeReadJson(path.join(homeDir, '.claude', 'settings.json'));
  const claudeJson = safeReadJson(path.join(homeDir, '.claude.json'));
  const envMap = settings?.env && typeof settings.env === 'object' ? settings.env : {};
  const hasAuthEnv = Boolean(envMap.ANTHROPIC_AUTH_TOKEN || envMap.ANTHROPIC_API_KEY || env.ANTHROPIC_API_KEY);
  const authReady = existsSync(path.join(homeDir, '.claude', '.credentials.json')) || hasAuthEnv;
  const candidates = [...collectClaudeJsonCandidates(claudeJson), ...collectClaudeSettingsCandidates(settings, envMap)];
  const models = dedupeClaudeModels(candidates.length ? candidates : defaultClaudeAliases());
  const defaultRow = models.find((m) => m.isUserDefault) || models[0];
  return {
    authReady,
    defaultModel: defaultRow ? defaultRow.id : '',
    models,
    authNote: '读取 ~/.claude.json 与 ~/.claude/settings.json（使用本机 Claude Code 登录）',
  };
}

export function parsePiListModelsOutput(stdout, userDefaultRef = '') {
  const models = [];
  if (typeof stdout !== 'string') return models;
  let sawHeader = false;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^provider\s+model\b/iu.test(trimmed)) {
      sawHeader = true;
      continue;
    }
    if (!sawHeader || /^(?:warning|---)/iu.test(trimmed)) continue;
    const cols = trimmed.split(/\s+/u);
    if (cols.length < 2) continue;
    const fullId = `${cols[0]}/${cols[1]}`;
    if (!isValidModelId(fullId)) continue;
    models.push({
      id: fullId,
      label: `${cols[1]} (${cols[0]})`,
      provider: cols[0],
      contextK: parseCompactK(cols[2]),
      maxOutK: parseCompactK(cols[3]),
      reasoning: cols[4]?.toLowerCase() === 'yes',
      isUserDefault: userDefaultRef === fullId,
      supportedEfforts: supportedEffortsForCli('pi'),
    });
  }
  return models;
}

function buildPiModelRow(provId, m, defaultRef) {
  const mid = typeof m?.id === 'string' ? m.id.trim() : '';
  const fullId = mid ? `${provId}/${mid}` : '';
  if (!isValidModelId(fullId)) return null;
  const displayName = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : mid;
  return {
    id: fullId,
    label: `${displayName} (${provId})`,
    provider: provId,
    contextK: typeof m.contextWindow === 'number' ? Math.round(m.contextWindow / 1000) : undefined,
    maxOutK: typeof m.maxTokens === 'number' ? Math.round(m.maxTokens / 1000) : undefined,
    reasoning: Boolean(m.reasoning),
    isUserDefault: defaultRef === fullId,
    supportedEfforts: supportedEffortsForCli('pi'),
  };
}

function collectPiProviderModels(modelsFile, defaultRef) {
  const seen = new Set();
  const models = [];
  const providers = modelsFile?.providers && typeof modelsFile.providers === 'object' ? modelsFile.providers : {};
  for (const [provId, prov] of Object.entries(providers)) {
    for (const m of prov?.models || []) {
      const row = buildPiModelRow(provId, m, defaultRef);
      if (row && !seen.has(row.id)) {
        seen.add(row.id);
        models.push(row);
      }
    }
  }
  return { seen, models };
}

function readPiDefaultRef(piDir) {
  const settings = safeReadJson(path.join(piDir, 'settings.json'));
  if (!settings?.defaultProvider || !settings?.defaultModel) return '';
  return `${String(settings.defaultProvider).trim()}/${String(settings.defaultModel).trim()}`;
}

export function discoverPiMeta({ homeDir = os.homedir() } = {}) {
  const piDir = path.join(homeDir, '.pi', 'agent');
  const defaultRef = readPiDefaultRef(piDir);
  // Check provider key names only — never read or log secret values.
  const authObj = safeReadJson(path.join(piDir, 'auth.json'));
  const authCount = authObj && typeof authObj === 'object' ? Object.keys(authObj).length : 0;
  const { seen, models } = collectPiProviderModels(safeReadJson(path.join(piDir, 'models.json')), defaultRef);

  if (isValidModelId(defaultRef) && !seen.has(defaultRef)) {
    const [prov, ...rest] = defaultRef.split('/');
    models.unshift({
      id: defaultRef,
      label: rest.length ? `${rest.join('/')} (${prov})` : defaultRef,
      provider: prov,
      isUserDefault: true,
      supportedEfforts: supportedEffortsForCli('pi'),
    });
  }
  models.sort((a, b) => Number(b.isUserDefault) - Number(a.isUserDefault));
  return {
    authReady: authCount > 0 || models.length > 0,
    defaultModel: defaultRef || models[0]?.id || '',
    models,
    authNote: '读取 ~/.pi/agent/{settings,models,auth}.json 与 pi --list-models',
  };
}

function safeReadJsonc(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8');
    // Strip // and /* */ comments outside string literals for JSONC support.
    const stripped = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (m) => (m.startsWith('"') ? m : ''));
    return JSON.parse(stripped.replace(/,\s*([}\]])/gu, '$1'));
  } catch {
    return null;
  }
}

function extractOpenCodeModelEfforts(mod) {
  const fromVariants = Array.isArray(mod?.variants)
    ? mod.variants.map((v) => normalizeEffort(typeof v === 'string' ? v : v?.id)).filter(Boolean)
    : [];
  if (fromVariants.length) return [...new Set(fromVariants)];
  const fromCaps = Array.isArray(mod?.capabilities?.reasoning?.effort)
    ? mod.capabilities.reasoning.effort.map((e) => normalizeEffort(e)).filter(Boolean)
    : [];
  if (fromCaps.length) return [...new Set(fromCaps)];
  return null;
}

function addOpenCodeModel(seen, models, id, label, provider, opts = {}) {
  if (!isValidModelId(id) || seen.has(id)) return;
  seen.add(id);
  const efforts = Array.isArray(opts.supportedEfforts) ? opts.supportedEfforts : supportedEffortsForCli('opencode');
  models.push({
    id,
    label: label || id,
    provider,
    ...(opts.contextK ? { contextK: opts.contextK } : {}),
    reasoning: efforts.length > 0,
    isUserDefault: Boolean(opts.isUserDefault),
    supportedEfforts: efforts,
  });
}

function parseContextK(limit) {
  return Number.isFinite(limit?.context) ? Math.round(limit.context / 1000) : undefined;
}

function addOpenCodeProviderModels(seen, models, providerMap) {
  for (const [provId, prov] of Object.entries(providerMap || {})) {
    for (const [modId, mod] of Object.entries(prov?.models || {})) {
      const efforts = extractOpenCodeModelEfforts(mod);
      const contextK = parseContextK(mod?.limit);
      addOpenCodeModel(seen, models, `${provId}/${modId}`, mod?.name || `${modId} (${provId})`, provId, {
        ...(efforts ? { supportedEfforts: efforts } : {}),
        ...(contextK ? { contextK } : {}),
      });
    }
  }
}

function collectOpenCodeConfigModels(cfg) {
  const seen = new Set();
  const models = [];
  if (!cfg || typeof cfg !== 'object') return models;
  if (typeof cfg.model === 'string') {
    addOpenCodeModel(seen, models, cfg.model, cfg.model, cfg.model.split('/')[0], { isUserDefault: true });
  }
  if (typeof cfg.small_model === 'string') {
    addOpenCodeModel(seen, models, cfg.small_model, cfg.small_model, cfg.small_model.split('/')[0]);
  }
  addOpenCodeProviderModels(seen, models, cfg.providers);
  addOpenCodeProviderModels(seen, models, cfg.provider);
  return models;
}

function parseOpenCodeApiRow(row, userDefault, seen, models) {
  if (!row || row.enabled === false || (row.type && row.type !== 'chat')) return;
  const provId = typeof row.providerID === 'string' ? row.providerID.trim() : '';
  const modId = typeof row.id === 'string' ? row.id.trim() : '';
  if (!provId || !modId) return;
  const id = `${provId}/${modId}`;
  const contextK = parseContextK(row.limit);
  addOpenCodeModel(seen, models, id, row.name || `${modId} (${provId})`, provId, {
    isUserDefault: id === userDefault,
    supportedEfforts: extractOpenCodeModelEfforts(row) ?? [],
    ...(contextK ? { contextK } : {}),
  });
}

export function parseOpenCodeApiModels(out, userDefault = '') {
  const seen = new Set();
  const models = [];
  if (typeof out !== 'string' || !out.trim()) return models;
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    return models;
  }
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.data) ? parsed.data : [];
  for (const row of rows) parseOpenCodeApiRow(row, userDefault, seen, models);
  return models;
}

export function parseOpenCodeModelsOutput(out, userDefault = '') {
  const seen = new Set();
  const models = [];
  if (typeof out !== 'string') return models;
  for (const rawLine of out.split(/\r?\n/u)) {
    const id = rawLine.trim();
    if (!id || !id.includes('/') || !isValidModelId(id)) continue;
    const idx = id.indexOf('/');
    const provider = id.slice(0, idx);
    const modelName = id.slice(idx + 1);
    addOpenCodeModel(seen, models, id, `${modelName} (${provider})`, provider, { isUserDefault: id === userDefault });
  }
  return models;
}

function readOpenCodeConfig(xdgConfig) {
  const dir = path.join(xdgConfig, 'opencode');
  return safeReadJson(path.join(dir, 'opencode.json')) ?? safeReadJsonc(path.join(dir, 'opencode.jsonc'));
}

export function discoverOpenCodeMeta({ homeDir = os.homedir(), env = process.env } = {}) {
  const xdgData = env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share');
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config');
  const authObj = safeReadJson(path.join(xdgData, 'opencode', 'auth.json'));
  const authReady = Boolean(authObj && typeof authObj === 'object' && Object.keys(authObj).length > 0);
  const cfg = readOpenCodeConfig(xdgConfig);
  const models = collectOpenCodeConfigModels(cfg);
  const cfgModel = typeof cfg?.model === 'string' ? cfg.model : '';
  return {
    authReady,
    defaultModel: cfgModel || models[0]?.id || '',
    models,
    authNote: '读取 ~/.config/opencode、~/.local/share/opencode/auth.json 与 opencode models',
  };
}

export function discoverGeminiMeta({ homeDir = os.homedir(), env = process.env } = {}) {
  const settings = safeReadJson(path.join(homeDir, '.gemini', 'settings.json'));
  const hasCreds = existsSync(path.join(homeDir, '.gemini', 'oauth_creds.json'));
  const authReady = Boolean(hasCreds || env.GEMINI_API_KEY || env.GOOGLE_API_KEY);
  const raw = typeof settings?.model === 'string' ? settings.model : settings?.model?.name ?? '';
  const modelId = raw.trim();
  const models = isValidModelId(modelId)
    ? [{ id: modelId, label: modelId, provider: 'google', contextK: 1000, reasoning: true, isUserDefault: true, supportedEfforts: [] }]
    : [];
  return {
    authReady,
    defaultModel: models[0]?.id || '',
    models,
    authNote: '读取 ~/.gemini/settings.json（使用本机 Gemini CLI 登录）',
  };
}

export function parseAgyModelsOutput(out) {
  const models = [];
  if (typeof out !== 'string') return models;
  for (const rawLine of out.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching')) continue;
    const [id, label] = line.split(/\t+/u);
    if (id && isValidModelId(id.trim())) {
      models.push({
        id: id.trim(),
        label: (label ?? id).trim(),
        provider: 'antigravity',
        reasoning: true,
        supportedEfforts: supportedEffortsForCli('agy'),
      });
    }
  }
  return models;
}

export function discoverCliMetadata(key, options = {}) {
  if (key === 'codex') return discoverCodexMeta(options);
  if (key === 'claude') return discoverClaudeMeta(options);
  if (key === 'pi') return discoverPiMeta(options);
  if (key === 'opencode') return discoverOpenCodeMeta(options);
  if (key === 'gemini') return discoverGeminiMeta(options);
  return { authReady: false, defaultModel: '', models: [], authNote: '使用本机 CLI 自身账户与配置' };
}
