import path from 'node:path';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';

const FORMAT = 'taskflow-mcp-servers-v1';
const MAX_BYTES = 512 * 1024;
const MAX_SERVERS = 30;
const queues = new Map();

const fail = (status, message, code = 'invalid_mcp_config') => {
  throw Object.assign(new Error(message), { status, code });
};
const need = (value, status, message, code) => {
  if (!value) fail(status, message, code);
};
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function plainFields(value, allowed, required = []) {
  need(
    value && typeof value === 'object' && !Array.isArray(value)
      && [Object.prototype, null].includes(Object.getPrototypeOf(value))
      && !Object.getOwnPropertySymbols(value).length,
    400,
    'MCP 配置必须是普通对象。',
  );
  const entries = Object.getOwnPropertyDescriptors(value);
  need(
    Object.keys(entries).every(key => allowed.includes(key) && entries[key].enumerable && Object.hasOwn(entries[key], 'value'))
      && required.every(key => Object.hasOwn(entries, key)),
    400,
    'MCP 配置字段无效。',
  );
  return Object.fromEntries(Object.entries(entries).map(([key, d]) => [key, d.value]));
}

function cleanText(value, max, message, allowEmpty = false) {
  need(typeof value === 'string' && value.isWellFormed() && value.length <= max && !/[\x00-\x1f\x7f]/u.test(value), 400, message);
  const out = value.trim();
  need(allowEmpty || out, 400, message);
  return out;
}

function validateHttpUrl(value) {
  const raw = cleanText(value, 2000, 'MCP 服务地址无效。');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    fail(400, 'MCP 服务地址不是有效的 HTTP(S) URL。');
  }
  need(
    ['http:', 'https:'].includes(parsed.protocol)
      && parsed.hostname
      && !parsed.username
      && !parsed.password
      && !parsed.hash
      && !raw.includes('\\'),
    400,
    'MCP 服务地址必须是合法的 HTTP(S) URL，且不能在地址中直接嵌入凭据。',
  );
  return parsed.href;
}

function normalizeStringArray(raw, maxItems, maxLen, message) {
  if (raw === undefined || raw === null) return [];
  need(Array.isArray(raw) && raw.length <= maxItems, 400, message);
  return raw.map(item => cleanText(item, maxLen, message, false));
}

function normalizeEnvMap(raw, previousEnv = {}, clearEnvKeys = []) {
  const result = { ...previousEnv };
  for (const key of clearEnvKeys) delete result[key];
  if (raw === undefined || raw === null) return result;
  need(raw && typeof raw === 'object' && !Array.isArray(raw), 400, '环境变量格式无效。');
  const entries = Object.entries(raw);
  need(entries.length <= 24, 400, '单个 MCP 服务最多配置 24 个环境变量。');
  for (const [k, v] of entries) {
    const key = cleanText(k, 80, '环境变量名称无效。');
    need(/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key), 400, `环境变量名「${key}」格式无效。`);
    if (v === null) {
      delete result[key];
      continue;
    }
    const val = cleanText(String(v ?? ''), 4096, `环境变量「${key}」值格式无效。`, true);
    if (val) result[key] = val;
    else if (!Object.hasOwn(result, key)) result[key] = '';
  }
  return result;
}

function normalizeToolsSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const tools = Array.isArray(raw.tools)
    ? raw.tools.slice(0, 120).map(t => ({
        name: typeof t?.name === 'string' ? t.name.slice(0, 120) : '',
        description: typeof t?.description === 'string' ? t.description.slice(0, 400) : '',
      })).filter(t => t.name)
    : [];
  return {
    ok: Boolean(raw.ok),
    latencyMs: Number.isFinite(raw.latencyMs) ? Math.max(0, Math.round(raw.latencyMs)) : 0,
    serverName: typeof raw.serverName === 'string' ? raw.serverName.slice(0, 120) : '',
    serverVersion: typeof raw.serverVersion === 'string' ? raw.serverVersion.slice(0, 60) : '',
    toolCount: tools.length,
    tools,
    error: typeof raw.error === 'string' ? raw.error.slice(0, 500) : '',
    testedAt: typeof raw.testedAt === 'string' ? raw.testedAt : new Date().toISOString(),
  };
}

async function privateDirectory(directory, create = false) {
  let current = path.parse(directory).root;
  for (const part of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (create) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
    }
    const info = await lstat(current);
    const actual = await realpath(current);
    need(info.isDirectory() && !info.isSymbolicLink() && samePath(actual, current), 500, 'MCP 配置目录不可使用符号链接。');
  }
}

async function privateFile(filename, optional = false) {
  try {
    const info = await lstat(filename);
    const actual = await realpath(filename);
    need(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && samePath(actual, filename), 500, 'MCP 配置文件不可使用符号链接。');
    return info;
  } catch (err) {
    if (optional && err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function createMcpStore({ directory } = {}) {
  need(typeof directory === 'string' && path.isAbsolute(directory) && path.resolve(directory) !== path.parse(directory).root, 500, 'MCP 配置目录无效。');
  const absolute = path.resolve(directory);
  const filename = path.join(absolute, 'mcp-servers.json');
  const keyfile = path.join(absolute, 'mcp-servers.key');
  await privateDirectory(absolute, true);

  const secrets = new Set();
  let orderedSecrets = [];
  const remember = secret => {
    if (typeof secret === 'string' && secret.length >= 4 && !secrets.has(secret)) {
      secrets.add(secret);
      orderedSecrets = [...secrets].sort((a, b) => b.length - a.length);
    }
  };
  const scrub = value => {
    if (typeof value === 'string') {
      let out = value;
      for (const s of orderedSecrets) out = out.split(s).join('[已隐藏密钥]');
      return out;
    }
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), scrub(v)]));
    }
    return value;
  };

  let keyInfo = await privateFile(keyfile, true);
  if (!keyInfo) {
    need(!await privateFile(filename, true), 500, 'MCP 配置解密文件缺失，请恢复备份。');
    try {
      const handle = await open(keyfile, 'wx', 0o600);
      try {
        await handle.writeFile(randomBytes(32));
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    keyInfo = await privateFile(keyfile);
  }
  need(keyInfo.size === 32, 500, 'MCP 解密密钥文件无效。');
  const keyHandle = await open(keyfile, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  let encryptionKey;
  try {
    await keyHandle.chmod(0o600);
    encryptionKey = await keyHandle.readFile();
  } finally {
    await keyHandle.close();
  }
  need(encryptionKey.length === 32, 500, 'MCP 解密密钥无效。');

  function parseServers(rows, previous = [], stored = false) {
    need(Array.isArray(rows) && rows.length <= MAX_SERVERS, 400, `最多配置 ${MAX_SERVERS} 个 MCP 服务器。`);
    const ids = new Set();
    const names = new Set();
    const allowed = [
      'id', 'name', 'presetId', 'transport', 'enabled',
      'url', 'bearerToken', 'clearToken', 'hasToken',
      'command', 'args', 'env', 'clearEnvKeys', 'envKeys',
      'lastTest',
    ];
    return rows.map(raw => {
      const row = plainFields(raw, allowed, ['id', 'name', 'transport']);
      need(typeof row.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(row.id) && !ids.has(row.id), 400, 'MCP 服务器标识无效或重复。');
      ids.add(row.id);
      const name = cleanText(row.name, 80, 'MCP 名称须为 1 至 80 个字符。');
      need(!names.has(name), 400, `MCP 名称「${name}」重复。`);
      names.add(name);
      const transport = row.transport === 'stdio' ? 'stdio' : row.transport === 'http' ? 'http' : '';
      need(transport, 400, 'MCP 传输协议必须为 http 或 stdio。');
      const presetId = row.presetId ? cleanText(String(row.presetId), 40, '预设标识无效。', true) : '';
      const enabled = row.enabled === undefined ? true : Boolean(row.enabled);
      const prior = previous.find(p => p.id === row.id);

      let url = '';
      let bearerToken = '';
      let command = '';
      let args = [];
      let env = {};

      if (transport === 'http') {
        url = validateHttpUrl(row.url);
        bearerToken = prior?.transport === 'http' ? (prior.bearerToken || '') : '';
        if (row.bearerToken !== undefined) {
          const supplied = cleanText(String(row.bearerToken), 4096, 'Token 格式无效。', true);
          need(!row.clearToken || !supplied, 400, '不能同时填写和清除访问令牌。');
          if (supplied || stored) bearerToken = supplied;
        }
        if (row.clearToken) bearerToken = '';
        remember(bearerToken);
      } else {
        command = cleanText(row.command, 260, '请填写 Stdio 启动命令（例如 npx 或 node）。');
        args = normalizeStringArray(row.args, 40, 400, '启动参数无效。');
        const clearEnvKeys = Array.isArray(row.clearEnvKeys) ? row.clearEnvKeys.map(String) : [];
        env = normalizeEnvMap(row.env, prior?.transport === 'stdio' ? (prior.env || {}) : {}, clearEnvKeys);
        for (const val of Object.values(env)) remember(val);
      }

      const lastTest = row.lastTest !== undefined
        ? normalizeToolsSummary(row.lastTest)
        : (prior?.lastTest ?? null);

      return {
        id: row.id,
        name,
        presetId,
        transport,
        enabled,
        url,
        bearerToken,
        command,
        args,
        env,
        lastTest,
      };
    });
  }

  async function load() {
    await privateDirectory(absolute);
    const info = await privateFile(filename, true);
    if (!info) return { revision: 0, servers: [] };
    need(info.size <= MAX_BYTES, 500, 'MCP 配置文件过大。');
    try {
      const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      let raw;
      try {
        await handle.chmod(0o600);
        raw = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
      const envObj = plainFields(JSON.parse(raw), ['format', 'iv', 'tag', 'ciphertext'], ['format', 'iv', 'tag', 'ciphertext']);
      need(envObj.format === FORMAT, 500, 'MCP 配置文件格式无效。');
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(envObj.iv, 'base64'));
      decipher.setAAD(Buffer.from(FORMAT));
      decipher.setAuthTag(Buffer.from(envObj.tag, 'base64'));
      const decoded = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envObj.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
      const data = plainFields(decoded, ['revision', 'servers'], ['revision', 'servers']);
      need(Number.isSafeInteger(data.revision) && data.revision >= 0, 500, 'MCP 配置版本号无效。');
      return { revision: data.revision, servers: parseServers(data.servers, [], true) };
    } catch {
      fail(500, 'MCP 配置文件无法读取或解密。');
    }
  }

  async function persist(next) {
    await privateDirectory(absolute);
    await privateFile(filename, true);
    await privateFile(keyfile);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    cipher.setAAD(Buffer.from(FORMAT));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(next), 'utf8'), cipher.final()]);
    const payload = JSON.stringify({
      format: FORMAT,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    });
    need(Buffer.byteLength(payload) <= MAX_BYTES, 400, 'MCP 配置超出容量限制。');
    const tmp = path.join(absolute, `.mcp-servers-${randomUUID()}.tmp`);
    let created = false;
    try {
      const handle = await open(tmp, 'wx', 0o600);
      created = true;
      try {
        await handle.writeFile(payload);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, filename);
      created = false;
    } finally {
      if (created) await unlink(tmp).catch(() => {});
    }
  }

  let state = await load();

  function toPublicServer(row) {
    return {
      id: row.id,
      name: row.name,
      presetId: row.presetId || '',
      transport: row.transport,
      enabled: row.enabled,
      ...(row.transport === 'http'
        ? { url: row.url, hasToken: Boolean(row.bearerToken) }
        : { command: row.command, args: [...row.args], envKeys: Object.keys(row.env || {}).filter(k => Boolean(row.env[k])) }),
      lastTest: row.lastTest ? scrub(row.lastTest) : null,
    };
  }

  function view() {
    return scrub({
      revision: state.revision,
      servers: state.servers.map(toPublicServer),
    });
  }

  function resolveServer(serverId) {
    const row = state.servers.find(s => s.id === serverId);
    need(row, 404, '指定的 MCP 服务器不存在。');
    return { ...row, args: [...(row.args || [])], env: { ...(row.env || {}) } };
  }

  function listEnabledServers() {
    return state.servers
      .filter(s => s.enabled)
      .map(row => ({ ...row, args: [...(row.args || [])], env: { ...(row.env || {}) } }));
  }

  async function save(raw) {
    const prev = queues.get(absolute) || Promise.resolve();
    const op = prev.catch(() => {}).then(async () => {
      const body = plainFields(raw, ['revision', 'servers'], ['revision', 'servers']);
      need(Number.isSafeInteger(body.revision) && body.revision >= 0, 400, 'MCP 配置版本无效。');
      state = await load();
      need(body.revision === state.revision, 409, 'MCP 配置已被其他页面修改，请刷新后重试。', 'mcp_settings_conflict');
      const servers = parseServers(body.servers, state.servers, false);
      const next = { revision: state.revision + 1, servers };
      await persist(next);
      state = next;
      return view();
    });
    queues.set(absolute, op);
    try {
      return await op;
    } finally {
      if (queues.get(absolute) === op) queues.delete(absolute);
    }
  }

  async function recordTestResult(serverId, testResult) {
    const prev = queues.get(absolute) || Promise.resolve();
    const op = prev.catch(() => {}).then(async () => {
      state = await load();
      const idx = state.servers.findIndex(s => s.id === serverId);
      if (idx === -1) return view();
      const summary = normalizeToolsSummary(scrub(testResult));
      const servers = state.servers.map((s, i) => (i === idx ? { ...s, lastTest: summary } : s));
      const next = { revision: state.revision + 1, servers };
      await persist(next);
      state = next;
      return view();
    });
    queues.set(absolute, op);
    try {
      return await op;
    } finally {
      if (queues.get(absolute) === op) queues.delete(absolute);
    }
  }

  return Object.freeze({
    view,
    save,
    resolveServer,
    listEnabledServers,
    recordTestResult,
    redact: scrub,
  });
}
