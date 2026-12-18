import { callMcpTool } from '../integrations/mcp-client.mjs';

function parseMcpTextPayload(content) {
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string') {
      const trimmed = part.text.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          return JSON.parse(trimmed);
        } catch { /* fall through */ }
      }
    }
  }
  return null;
}

function interpolateArgValue(value, workspace) {
  if (typeof value === 'string') return value.replaceAll('${WORKSPACE}', workspace);
  if (Array.isArray(value)) return value.map(item => interpolateArgValue(item, workspace));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolateArgValue(v, workspace);
    return out;
  }
  return value;
}

function checkDeclaredFields(verifier, obj) {
  if (verifier.expectOkField && obj[verifier.expectOkField] !== true) {
    return { ok: false, reason: `字段 ${verifier.expectOkField} 未返回 true` };
  }
  if (verifier.expectZeroField) {
    const val = obj[verifier.expectZeroField];
    if (typeof val !== 'number' || val !== 0) {
      return { ok: false, reason: `字段 ${verifier.expectZeroField} 不为 0（实际 ${String(val)}）` };
    }
  }
  return null;
}

function checkDefaultFailureSignals(obj) {
  if (obj.ok === false || obj.passed === false || obj.failed === true || obj.compilationFailed === true) {
    return { ok: false, reason: obj.error || obj.summary || 'MCP 验收返回失败状态' };
  }
  if (typeof obj.failed === 'number' && obj.failed > 0) {
    return { ok: false, reason: `MCP 验收存在 ${obj.failed} 项失败` };
  }
  if (Array.isArray(obj.errors) && obj.errors.length > 0) {
    return { ok: false, reason: `MCP 验收返回 ${obj.errors.length} 条错误` };
  }
  if (typeof obj.counts?.error === 'number' && obj.counts.error > 0) {
    return { ok: false, reason: `MCP 控制台存在 ${obj.counts.error} 条错误日志` };
  }
  return null;
}

function hasZeroExecutedSignal(obj) {
  if (obj.executed === 0 || obj.total === 0 || obj.testsRun === 0 || obj.testCount === 0) return true;
  if (typeof obj.passed === 'number' && obj.passed === 0 && obj.ok !== true) return true;
  if (typeof obj.summary === 'string' && /\b(?:no tests executed|0 tests? (?:run|executed|passed))\b/iu.test(obj.summary)) return true;
  return false;
}

function hasPositivePassSignal(verifier, obj) {
  if (verifier.expectOkField && obj[verifier.expectOkField] === true) return true;
  if (verifier.expectZeroField && obj[verifier.expectZeroField] === 0) return !hasZeroExecutedSignal(obj);
  if (obj.ok === true || obj.passed === true) return !hasZeroExecutedSignal(obj);
  if (typeof obj.passed === 'number' && obj.passed > 0) return true;
  return false;
}

function evaluateStructuredVerdict(verifier, receipt, parsed) {
  if (!receipt || receipt.isError || receipt.ok === false) {
    return { ok: false, reason: 'MCP 工具返回错误回执' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'MCP 工具未返回结构化 JSON 验收结果，拒绝假通过' };
  }
  const fieldFailure = checkDeclaredFields(verifier, parsed);
  if (fieldFailure) return fieldFailure;
  const defaultFailure = checkDefaultFailureSignals(parsed);
  if (defaultFailure) return defaultFailure;
  if (hasZeroExecutedSignal(parsed)) {
    return { ok: false, reason: 'MCP 验收未执行任何测试用例，拒绝假通过' };
  }
  if (!hasPositivePassSignal(verifier, parsed)) {
    return { ok: false, reason: 'MCP 验收回执缺少明确通过信号（ok/passed），拒绝假通过' };
  }
  return { ok: true, reason: parsed.summary || 'MCP 外部宿主验收通过' };
}

function resolveMcpServerConfig(serverId, { mcpStore, resolveServer }) {
  if (typeof resolveServer === 'function') return resolveServer(serverId);
  if (!mcpStore) return null;
  if (typeof mcpStore.resolveServer === 'function') {
    try { return mcpStore.resolveServer(serverId); } catch { return null; }
  }
  if (typeof mcpStore.resolve === 'function') return mcpStore.resolve(serverId);
  if (typeof mcpStore.get === 'function') return mcpStore.get(serverId);
  return null;
}

async function runSingleMcpVerifier(verifier, opts) {
  const { workspace, signal, timeoutMs, callTool } = opts;
  const server = resolveMcpServerConfig(verifier.serverId, opts);
  if (!server || server.enabled === false) {
    return {
      id: verifier.id,
      serverId: verifier.serverId,
      tool: verifier.tool,
      level: verifier.level,
      ok: false,
      latencyMs: 0,
      summary: `MCP 服务「${verifier.serverId}」未配置或未启用，拒绝假通过。`,
    };
  }
  try {
    const args = interpolateArgValue(verifier.arguments || {}, workspace || '');
    const receipt = await callTool(server, { name: verifier.tool, arguments: args }, { signal, timeoutMs });
    const parsed = parseMcpTextPayload(receipt.content);
    const verdict = evaluateStructuredVerdict(verifier, receipt, parsed);
    return {
      id: verifier.id,
      serverId: verifier.serverId,
      tool: verifier.tool,
      level: verifier.level,
      ok: verdict.ok,
      latencyMs: receipt.latencyMs || 0,
      summary: verdict.reason,
      payload: parsed,
    };
  } catch (error) {
    return {
      id: verifier.id,
      serverId: verifier.serverId,
      tool: verifier.tool,
      level: verifier.level,
      ok: false,
      latencyMs: 0,
      summary: error?.message || 'MCP 验收调用异常',
    };
  }
}

function highestPassingMcpLevel(results) {
  const passed = results.filter(item => item.ok);
  if (!passed.length) return null;
  if (passed.some(item => item.level === 'L3_DOMAIN_ACCEPTANCE')) return 'L3_DOMAIN_ACCEPTANCE';
  return 'L2_ENGINEERING';
}

/**
 * Execute declarative `.taskflow/project.json` MCP verifiers (e.g. Unity EditMode/PlayMode,
 * Android CLI, external host bridges) and return structured verification evidence.
 * @param {any} [options]
 */
export async function runMcpVerifiers(options = {}) {
  const verifiers = Array.isArray(options.verifiers) ? options.verifiers : [];
  if (!verifiers.length) {
    return { ok: true, skipped: true, executed: 0, passedCount: 0, failedCount: 0, highestLevel: null, results: [] };
  }
  const execOpts = {
    mcpStore: options.mcpStore || null,
    resolveServer: options.resolveServer || null,
    callTool: options.callTool || callMcpTool,
    workspace: options.workspace || '',
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 60_000,
  };
  const results = [];
  for (const verifier of verifiers) {
    results.push(await runSingleMcpVerifier(verifier, execOpts));
  }
  const passedCount = results.filter(r => r.ok).length;
  const failedCount = results.length - passedCount;
  return {
    ok: failedCount === 0,
    skipped: false,
    executed: results.length,
    passedCount,
    failedCount,
    highestLevel: failedCount === 0 ? highestPassingMcpLevel(results) : null,
    results,
  };
}
