import { HttpRequestError, requestJson } from '../shared/http';

export interface Pricing {
  currency: string;
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface ProviderInput {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  jsonMode: boolean;
  thinking: string;
  pricing?: Pricing | null;
  apiKey?: string;
  clearKey?: true;
}

export interface Provider extends Omit<ProviderInput, 'apiKey' | 'clearKey'> {
  hasKey: boolean;
}

export interface DiscoveredCliModel {
  id: string;
  label: string;
  provider?: string;
  contextK?: number;
  maxOutK?: number;
  reasoning?: boolean;
  isUserDefault?: boolean;
  supportedEfforts?: string[];
}

export interface LocalCli {
  id: string;
  key: string;
  name: string;
  command: string;
  model: string;
  defaultModel?: string;
  defaultEffort?: string;
  models?: DiscoveredCliModel[];
  supportedEfforts?: string[];
  version?: string | null;
  authNote?: string;
  installed: boolean;
  configured: boolean;
  role: boolean;
  status: 'missing' | 'ready' | 'login' | 'unknown' | 'terminal';
}

export interface Snapshot {
  localClis?: LocalCli[];
  revision: number;
  providers: Provider[];
  roles: Record<string, string>;
  roleDefinitions: { id: string; label: string; description: string }[];
  environment: { configured: boolean; model: string };
  codex?: { id: 'codex-local'; name: string; model: string; configured: boolean } | null;
}

interface SettingsUpdate {
  revision: Snapshot['revision'];
  providers: ProviderInput[];
  roles: Snapshot['roles'];
}

export type StartupReadiness =
  | { kind: 'ready' }
  | { kind: 'blocked' | 'unavailable'; reason?: string }
  | { kind: 'unknown' };

export async function requestStartupReadiness(signal: AbortSignal): Promise<StartupReadiness> {
  try {
    const response = await fetch('/api/health', { cache: 'no-store', signal });
    if (!response.ok) return { kind: 'unknown' };
    const config = (await response.json())?.automaticDelivery;
    const reason = typeof config?.reason === 'string' && config.reason.trim() ? config.reason.trim() : undefined;
    if (config?.available === false) return { kind: 'unavailable', reason };
    if (config?.available === true && config.ready === false) return { kind: 'blocked', reason };
    if (config?.available === true && config.ready === true) return { kind: 'ready' };
  } catch {
    return { kind: 'unknown' };
  }
  return { kind: 'unknown' };
}

export function providerFields({ id, name, baseUrl, model, jsonMode, thinking, pricing }: Provider): ProviderInput {
  return { id, name, baseUrl, model, jsonMode, thinking, pricing };
}

export async function requestSettings(update?: SettingsUpdate): Promise<Snapshot> {
  try {
    return await requestJson<Snapshot>('/api/agent-settings', {
      ...(update ? { method: 'PUT', body: update } : {}),
      fallbackError: '配置未能保存。',
    });
  } catch (err) {
    if (err instanceof HttpRequestError) {
      if (err.status === 0) {
        throw new Error('无法连接本机工作台。请检查服务后重试，当前填写内容仍保留。');
      }
      if (err.status === 401 || err.status === 403) {
        throw new Error('请使用本机工作台的负责人账号配置 API。可先到「团队账号」登录，再返回重试。');
      }
      if (err.status === 409) {
        throw new Error(`${err.message} 当前修改仍保留。请关闭编辑并重新载入最新配置，再核对本次修改；其他页面的保存不会被覆盖。`);
      }
      throw new Error(err.message);
    }
    throw new Error('服务返回了无法读取的结果。请检查当前服务版本，当前填写内容仍保留。');
  }
}

export interface ConnectivityResult {
  ok: boolean;
  model?: string;
  latencyMs?: number;
  replyPreview?: string;
  error?: string;
}

export async function testProviderConnection(payload: {
  providerId?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  clearKey?: boolean;
  jsonMode?: boolean;
  thinking?: string;
}): Promise<ConnectivityResult> {
  try {
    return await requestJson<ConnectivityResult>('/api/agent-settings/test', {
      method: 'POST',
      body: payload,
      fallbackError: '连通测试失败。',
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '连通测试失败。' };
  }
}
