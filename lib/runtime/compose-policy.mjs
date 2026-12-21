import { createHash } from 'node:crypto';
import path from 'node:path';
import { HttpError } from '../core/documents.mjs';

const FORBIDDEN_HOST_PATH_RE = /(?:docker\.sock|docker_engine|\/etc\/|\/proc\/|\/sys\/|\/root|c:\\windows|c:\\users)/iu;
const ENV_INTERPOLATION_RE = /\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*/u;

const validPortNum = n => Number.isInteger(n) && n > 0 && n <= 65535;

function parseSimplePort(raw) {
  if (typeof raw === 'number') return validPortNum(raw) ? { containerPort: raw, protocol: 'tcp' } : null;
  if (raw && typeof raw === 'object') {
    const target = Number(raw.target);
    return validPortNum(target) ? { containerPort: target, protocol: String(raw.protocol || 'tcp').toLowerCase() } : null;
  }
  const [portSpec = '', proto = 'tcp'] = String(raw || '').trim().split('/');
  const containerPort = Number(portSpec.split(':').at(-1));
  if (!validPortNum(containerPort)) return null;
  return { containerPort, protocol: proto.toLowerCase() === 'udp' ? 'udp' : 'tcp' };
}

function parseVolumeSpecParts(spec) {
  if (spec && typeof spec === 'object') {
    return { isObj: true, source: String(spec.source || ''), target: String(spec.target || ''), type: String(spec.type || 'volume') };
  }
  const [source = '', target = ''] = String(spec || '').split(':');
  const isBind = source.startsWith('.') || source.startsWith('/') || /^[A-Za-z]:\\/u.test(source);
  return { isObj: false, source, target, type: isBind ? 'bind' : 'volume' };
}

function validateVolumeSpec(spec, serviceName, workspaceRoot, isolatedVolumes, violations) {
  const { isObj, source, target, type } = parseVolumeSpecParts(spec);
  if (FORBIDDEN_HOST_PATH_RE.test(source) || FORBIDDEN_HOST_PATH_RE.test(target)) {
    violations.push(`服务 ${serviceName} 尝试挂载禁止的宿主敏感路径或 Docker Socket：${source}`);
    return null;
  }
  if (type === 'bind') {
    const resolved = path.resolve(workspaceRoot, source);
    const rel = path.relative(path.resolve(workspaceRoot), resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      violations.push(`服务 ${serviceName} 尝试绑定工作区之外的宿主目录：${source}`);
      return null;
    }
    return isObj ? { type: 'bind', source: resolved, target, read_only: spec.read_only !== false } : `${resolved}:${target}:ro`;
  }
  if (source && !isolatedVolumes.has(source)) {
    violations.push(`服务 ${serviceName} 引用了未在隔离清单声明的卷：${source}`);
    return null;
  }
  return spec;
}

function assertNoEnvInterpolation(value, pathLabel, violations) {
  if (typeof value === 'string') {
    if (ENV_INTERPOLATION_RE.test(value)) violations.push(`配置 ${pathLabel} 包含未经授权的环境变量插值：${value.slice(0, 80)}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoEnvInterpolation(item, `${pathLabel}[${i}]`, violations));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertNoEnvInterpolation(v, `${pathLabel}.${k}`, violations);
  }
}

function collectIsolatedResources(section, label, violations) {
  const allowed = new Set();
  if (!section || typeof section !== 'object') return allowed;
  for (const [name, def] of Object.entries(section)) {
    if (def && typeof def === 'object' && (def.external || def.name)) {
      violations.push(`禁止使用外部或固定名称${label}：${name}`);
    } else {
      allowed.add(name);
    }
  }
  return allowed;
}

function validateTopLevelSections(raw, violations) {
  if (raw.include) violations.push('禁止 Compose 使用未授权的顶层 include。');
  if (raw.secrets) violations.push('禁止 Compose 引用宿主顶层 secrets。');
  return {
    isolatedVolumes: collectIsolatedResources(raw.volumes, '卷', violations),
    isolatedNetworks: collectIsolatedResources(raw.networks, '网络', violations),
  };
}

const FORBIDDEN_SERVICE_RULES = [
  [svc => Boolean(svc.privileged), n => `服务 ${n} 禁止开启 privileged 模式。`],
  [svc => svc.network_mode === 'host', n => `服务 ${n} 禁止使用 host 网络模式。`],
  [svc => svc.pid === 'host' || svc.ipc === 'host', n => `服务 ${n} 禁止共享宿主 pid/ipc 命名空间。`],
  [svc => Boolean(svc.container_name), n => `服务 ${n} 禁止设置固定 container_name（会引发多 Worktree 冲突）。`],
  [svc => Array.isArray(svc.devices) && svc.devices.length > 0, n => `服务 ${n} 禁止挂载宿主 devices。`],
  [svc => Array.isArray(svc.cap_add) && svc.cap_add.length > 0, n => `服务 ${n} 禁止添加额外 Linux capabilities。`],
  [svc => Boolean(svc.env_file), n => `服务 ${n} 禁止未经授权加载 env_file。`],
  [svc => Boolean(svc.extends), n => `服务 ${n} 禁止使用外部 extends。`],
];

function validateServiceSecurity(name, svc, violations) {
  for (const [pred, msg] of FORBIDDEN_SERVICE_RULES) {
    if (pred(svc)) violations.push(msg(name));
  }
  if (svc.build) {
    const ctx = typeof svc.build === 'string' ? svc.build : String(svc.build.context || '');
    if (!ctx || ctx.includes('..') || path.isAbsolute(ctx)) {
      violations.push(`服务 ${name} 的 build context 超出工作区边界：${ctx}`);
    }
  }
}

function normalizeServiceEntry(serviceName, svc, { workspaceRoot, isolatedVolumes, violations }) {
  validateServiceSecurity(serviceName, svc, violations);
  const normalizedPorts = [];
  const containerPorts = [];
  for (const rawPort of Array.isArray(svc.ports) ? svc.ports : []) {
    const parsed = parseSimplePort(rawPort);
    if (!parsed) violations.push(`服务 ${serviceName} 包含无效端口映射：${String(rawPort)}`);
    else {
      normalizedPorts.push(`127.0.0.1:0:${parsed.containerPort}/${parsed.protocol}`);
      containerPorts.push(parsed.containerPort);
    }
  }
  const normalizedVolumes = (Array.isArray(svc.volumes) ? svc.volumes : [])
    .map(v => validateVolumeSpec(v, serviceName, workspaceRoot, isolatedVolumes, violations))
    .filter(Boolean);

  const picked = {};
  for (const key of ['image', 'build', 'command', 'working_dir', 'environment', 'depends_on', 'healthcheck']) {
    if (svc[key]) picked[key] = svc[key];
  }
  return {
    containerPorts,
    definition: {
      ...picked,
      ...(normalizedPorts.length ? { ports: normalizedPorts } : {}),
      ...(normalizedVolumes.length ? { volumes: normalizedVolumes } : {}),
      networks: ['taskflow_isolated'],
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
    },
  };
}

function assertValidComposeRoot(rawConfig) {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw new HttpError(400, 'Compose 配置必须是有效的对象。');
  }
  if (!rawConfig.services || typeof rawConfig.services !== 'object' || !Object.keys(rawConfig.services).length) {
    throw new HttpError(400, 'Compose 配置缺少 services 定义。');
  }
}

export function validateAndNormalizeComposeConfig({ rawConfig, workspaceRoot, projectName, allowEnvInterpolation = false }) {
  assertValidComposeRoot(rawConfig);
  const violations = [];
  if (!allowEnvInterpolation) assertNoEnvInterpolation(rawConfig, 'compose', violations);
  const { isolatedVolumes, isolatedNetworks } = validateTopLevelSections(rawConfig, violations);

  const normalizedServices = {};
  const exposedPorts = {};
  for (const [serviceName, svc] of Object.entries(rawConfig.services)) {
    if (!/^[a-zA-Z0-9._-]+$/u.test(serviceName) || !svc || typeof svc !== 'object') {
      violations.push(`无效的服务定义：${serviceName}`);
      continue;
    }
    const { containerPorts, definition } = normalizeServiceEntry(serviceName, svc, { workspaceRoot, isolatedVolumes, violations });
    exposedPorts[serviceName] = containerPorts;
    normalizedServices[serviceName] = definition;
  }
  if (violations.length) {
    throw Object.assign(new HttpError(403, `Compose 安全策略校验失败（共 ${violations.length} 项）：${violations[0]}`), { code: 'compose_policy_violation', violations });
  }
  const normalized = {
    name: String(projectName || 'tf-compose'),
    services: normalizedServices,
    networks: { taskflow_isolated: { driver: 'bridge' }, ...Object.fromEntries([...isolatedNetworks].map(n => [n, { driver: 'bridge' }])) },
    ...(isolatedVolumes.size ? { volumes: Object.fromEntries([...isolatedVolumes].map(v => [v, {}])) } : {}),
  };
  return { normalized, exposedPorts, policyDigest: createHash('sha256').update(JSON.stringify(normalized)).digest('hex') };
}
