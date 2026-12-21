import { useState } from 'react';
import { AlertTriangle, Cable, CheckCircle2, Loader2, Play, RefreshCw, Settings2, Sparkles, Wifi, X } from 'lucide-react';
import { requestJson } from '../shared/http';

export interface ChatMcpDraft {
  id: string;
  name: string;
  presetId?: string;
  transport: 'http' | 'stdio';
  enabled: boolean;
  url?: string;
  command?: string;
  args?: string[];
}

export type ChatMcpIntentMode = 'install' | 'missing_unity' | 'probe_failed';

export interface ChatMcpIntent {
  mode: ChatMcpIntentMode;
  rawText: string;
  summary: string;
  reason?: string;
  serverId?: string;
  draft: ChatMcpDraft;
  warnings: string[];
  detectedHost?: { unityCliFound: boolean; unityCliPath: string; extractedRepoPath: string };
  suggestedManifestVerifiers: Array<{ id: string; serverId: string; tool: string; level: string }>;
  syncRepoPath: string;
}

export interface ChatMcpResult {
  ok: boolean;
  serverName: string;
  probeOk: boolean;
  toolCount: number;
  latencyMs: number;
  error?: string;
  manifestPath?: string;
  pendingPrompt?: string;
}

interface StoredMcpServer {
  id: string;
  name: string;
  presetId?: string;
  transport: 'http' | 'stdio';
  enabled: boolean;
  url?: string;
  command?: string;
  args?: string[];
  lastTest?: { ok?: boolean; error?: string; toolCount?: number; latencyMs?: number } | null;
}

interface McpListApiRes {
  revision: number;
  servers: StoredMcpServer[];
}

interface McpProbeApiRes {
  ok: boolean;
  latencyMs?: number;
  toolCount?: number;
  error?: string;
}

interface ParseApiRes {
  ok: boolean;
  skipped?: boolean;
  summary?: string;
  draft?: ChatMcpDraft;
  warnings?: string[];
  detectedHost?: { unityCliFound: boolean; unityCliPath: string; extractedRepoPath: string };
  suggestedManifestVerifiers?: Array<{ id: string; serverId: string; tool: string; level: string }>;
  syncRepoPath?: string;
}

interface QuickAddApiRes {
  ok: boolean;
  server?: { id: string; name: string } | null;
  probe?: { ok: boolean; toolCount: number; latencyMs: number; error?: string } | null;
  manifestSynced?: { ok: boolean; path: string } | null;
}

const UNITY_TASK_RE =
  /\bunity(?:\s*6|\s*3d|\s*2d|\s*hub|\s*editor|\s*cli)?\b|unity\s*(?:编辑器|工程|项目|场景|游戏|脚本|运行|测试)|playmode|editmode|\.unity\b/iu;

export function isUnityTaskPrompt(text: string): boolean {
  return UNITY_TASK_RE.test(String(text || '').trim());
}

export function findUnityMcpServer(servers: StoredMcpServer[] = []): StoredMcpServer | null {
  return (
    servers.find((s) =>
      /unity/iu.test(`${s.id || ''} ${s.presetId || ''} ${s.name || ''} ${s.command || ''}`),
    ) ?? null
  );
}

export async function tryParseChatMcpIntent(text: string, repoPath?: string): Promise<ChatMcpIntent | null> {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 420 || !/mcp/i.test(trimmed)) return null;
  try {
    const res = await requestJson<ParseApiRes>('/api/mcp-servers/parse-intent', {
      method: 'POST',
      body: JSON.stringify({ prompt: trimmed, repoPath: repoPath || '', strictChatTrigger: true }),
    });
    if (!res?.ok || res.skipped || !res.draft) return null;
    return {
      mode: 'install',
      rawText: trimmed,
      summary: res.summary || `已识别 MCP：${res.draft.name}`,
      draft: res.draft,
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      detectedHost: res.detectedHost,
      suggestedManifestVerifiers: Array.isArray(res.suggestedManifestVerifiers) ? res.suggestedManifestVerifiers : [],
      syncRepoPath: res.syncRepoPath || '',
    };
  } catch {
    return null;
  }
}

function hasUsableMcpProbe(
  probe?: { ok?: boolean; toolCount?: number } | null,
): boolean {
  return Boolean(
    probe?.ok === true && (typeof probe.toolCount !== 'number' || probe.toolCount > 0),
  );
}

const EMPTY_UNITY_TOOLS_ERROR =
  'Unity MCP CLI 已响应，但返回 0 个可用工具——未检测到已打开的 Unity 编辑器或可达的 Pipeline 服务。请先在 Unity Hub 打开目标工程并确认 Pipeline 已启动。';

/**
 * Preflight check before launching a chat turn:
 * 1. Explicit MCP connection requests -> open confirmation card.
 * 2. Unity tasks without an enabled & reachable Unity MCP -> pause and notify clearly before running.
 */
export async function preflightChatMcp(text: string, repoPath?: string): Promise<ChatMcpIntent | null> {
  const explicit = await tryParseChatMcpIntent(text, repoPath);
  if (explicit) return explicit;

  const trimmed = text.trim();
  if (!isUnityTaskPrompt(trimmed)) return null;

  try {
    const listRes = await requestJson<McpListApiRes>('/api/mcp-servers', { method: 'GET' });
    const servers = Array.isArray(listRes?.servers) ? listRes.servers : [];
    const unityServer = findUnityMcpServer(servers);

    if (!unityServer || !unityServer.enabled) {
      const parsed = await requestJson<ParseApiRes>('/api/mcp-servers/parse-intent', {
        method: 'POST',
        body: JSON.stringify({
          prompt: `接入 unity mcp ${repoPath || ''}`.trim(),
          repoPath: repoPath || '',
          strictChatTrigger: false,
        }),
      }).catch(() => null);

      const fallbackDraft: ChatMcpDraft = parsed?.draft ?? {
        id: 'unity-mcp',
        name: 'Unity 6 Live Editor MCP',
        presetId: 'unity-mcp',
        transport: 'stdio',
        enabled: true,
        command: 'unity.exe',
        args: repoPath ? ['mcp', '--project-path', repoPath, '--no-banner'] : ['mcp', '--no-banner'],
      };

      return {
        mode: 'missing_unity',
        rawText: trimmed,
        summary: !unityServer
          ? '检测到 Unity 任务，但尚未接入 Unity MCP'
          : `Unity MCP（${unityServer.name}）当前已停用`,
        reason:
          '未接入并连通 Unity MCP 时，平台无法操作 Unity 编辑器、读取编译报错或运行 PlayMode/EditMode 验收。已暂停直接开跑，请先接入测活，或明确选择仅做脚本/文本处理。',
        draft: unityServer
          ? {
              id: unityServer.id,
              name: unityServer.name,
              presetId: unityServer.presetId || 'unity-mcp',
              transport: unityServer.transport,
              enabled: true,
              ...(unityServer.transport === 'http'
                ? { url: unityServer.url || '' }
                : { command: unityServer.command || fallbackDraft.command, args: unityServer.args ?? fallbackDraft.args }),
            }
          : fallbackDraft,
        warnings: Array.isArray(parsed?.warnings) ? parsed.warnings : [],
        detectedHost: parsed?.detectedHost,
        suggestedManifestVerifiers: Array.isArray(parsed?.suggestedManifestVerifiers)
          ? parsed.suggestedManifestVerifiers
          : [],
        syncRepoPath: parsed?.syncRepoPath || repoPath || '',
      };
    }

    if (!hasUsableMcpProbe(unityServer.lastTest)) {
      const probe = await requestJson<McpProbeApiRes>('/api/mcp-servers/test', {
        method: 'POST',
        body: JSON.stringify({ serverId: unityServer.id }),
      }).catch((err: unknown) => ({
        ok: false,
        toolCount: 0,
        error: err instanceof Error ? err.message : 'Unity MCP 探测请求失败',
      }));

      if (hasUsableMcpProbe(probe)) return null;

      return {
        mode: 'probe_failed',
        rawText: trimmed,
        serverId: unityServer.id,
        summary: `Unity MCP（${unityServer.name}）当前未连通，已暂停直接运行`,
        reason:
          probe?.error ||
          (probe?.ok && probe?.toolCount === 0 ? EMPTY_UNITY_TOOLS_ERROR : '') ||
          unityServer.lastTest?.error ||
          '实时测活未通过，请先打开目标 Unity 编辑器并确认本机 Unity CLI 可用。',
        draft: {
          id: unityServer.id,
          name: unityServer.name,
          presetId: unityServer.presetId || 'unity-mcp',
          transport: unityServer.transport,
          enabled: true,
          ...(unityServer.transport === 'http'
            ? { url: unityServer.url || '' }
            : { command: unityServer.command || 'unity.exe', args: unityServer.args ?? ['mcp'] }),
        },
        warnings: ['如需让 Agent 实机操作 Unity 编辑器，请先确认 Unity 编辑器已打开后再点击重新测活。'],
        suggestedManifestVerifiers: [],
        syncRepoPath: repoPath || '',
      };
    }

    return null;
  } catch {
    return null;
  }
}

export function ChatMcpConnectCard({
  intent,
  result,
  onDismiss,
  onSendAsChat,
  onCompleted,
  onOpenMcpSettings,
}: {
  intent: ChatMcpIntent | null;
  result: ChatMcpResult | null;
  onDismiss: () => void;
  onSendAsChat: (rawText: string) => void;
  onCompleted: (res: ChatMcpResult) => void;
  onOpenMcpSettings?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [syncManifest, setSyncManifest] = useState(true);
  const [err, setErr] = useState('');

  async function confirmAdd() {
    if (!intent) return;
    setBusy(true);
    setErr('');
    try {
      const res = await requestJson<QuickAddApiRes>('/api/mcp-servers/quick-add', {
        method: 'POST',
        body: JSON.stringify({
          server: intent.draft,
          runProbe: true,
          ...(syncManifest && intent.syncRepoPath
            ? {
                syncManifestRepoPath: intent.syncRepoPath,
                manifestVerifiers: intent.suggestedManifestVerifiers,
              }
            : {}),
        }),
      });
      const probeOk = hasUsableMcpProbe(res.probe);
      onCompleted({
        ok: true,
        serverName: res.server?.name || intent.draft.name,
        probeOk,
        toolCount: res.probe?.toolCount ?? 0,
        latencyMs: res.probe?.latencyMs ?? 0,
        error: res.probe?.error || (res.probe?.ok && res.probe.toolCount === 0 ? EMPTY_UNITY_TOOLS_ERROR : undefined),
        manifestPath: res.manifestSynced?.path,
        pendingPrompt: intent.mode !== 'install' ? intent.rawText : undefined,
      });
    } catch (error) {
      setErr(error instanceof Error ? error.message : '接入 MCP 失败');
    } finally {
      setBusy(false);
    }
  }

  async function retestExisting() {
    if (!intent?.serverId) return;
    setBusy(true);
    setErr('');
    try {
      const probe = await requestJson<McpProbeApiRes>('/api/mcp-servers/test', {
        method: 'POST',
        body: JSON.stringify({ serverId: intent.serverId }),
      });
      if (hasUsableMcpProbe(probe)) {
        onCompleted({
          ok: true,
          serverName: intent.draft.name,
          probeOk: true,
          toolCount: probe.toolCount ?? 0,
          latencyMs: probe.latencyMs ?? 0,
          pendingPrompt: intent.rawText,
        });
      } else {
        setErr(
          probe.error ||
            (probe.ok && probe.toolCount === 0 ? EMPTY_UNITY_TOOLS_ERROR : '实时测活仍未通过，请确认 Unity 编辑器已启动。'),
        );
      }
    } catch (error) {
      setErr(error instanceof Error ? error.message : '重新测活失败');
    } finally {
      setBusy(false);
    }
  }

  if (result && !intent) {
    return (
      <div className={`chatMcpBanner${result.probeOk ? ' ok' : ' warn'}`} role="status">
        {result.probeOk ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
        <span>
          <strong>已接入「{result.serverName}」</strong>
          {result.probeOk
            ? ` · 实时连通，发现 ${result.toolCount} 个工具（${result.latencyMs}ms）`
            : ` · 已保存配置，但实时探测未通过：${result.error || '请确认 Unity 编辑器已启动'}`}
          {result.manifestPath ? ` · 已同步 ${result.manifestPath}` : ''}
        </span>
        {result.pendingPrompt && (
          <button
            type="button"
            className="chatMcpContinueBtn"
            onClick={() => onSendAsChat(result.pendingPrompt!)}
          >
            <Play size={12} />
            {result.probeOk ? '继续发送原任务' : '仍仅做脚本/对话继续'}
          </button>
        )}
        <button type="button" className="chatMcpClose" aria-label="关闭提示" onClick={onDismiss}>
          <X size={14} />
        </button>
      </div>
    );
  }

  if (!intent) return null;

  const isGuard = intent.mode === 'missing_unity' || intent.mode === 'probe_failed';

  return (
    <div className={`chatMcpCard${isGuard ? ' isGuard' : ''}`} role="region" aria-label="MCP 连接检查">
      <div className="chatMcpHead">
        <div className="chatMcpTitle">
          {isGuard ? <AlertTriangle size={14} /> : <Sparkles size={14} />}
          <strong>{intent.summary}</strong>
          <span className="chatMcpTag">
            <Cable size={11} /> {intent.draft.transport === 'http' ? 'HTTP' : 'Stdio'}
          </span>
        </div>
        <button type="button" className="chatMcpClose" aria-label="取消" disabled={busy} onClick={onDismiss}>
          <X size={14} />
        </button>
      </div>

      <div className="chatMcpBody">
        {intent.reason && <div className="chatMcpReason">{intent.reason}</div>}
        <div>
          <span>服务：</span>
          <code>{intent.draft.id}</code> · {intent.draft.name}
        </div>
        <div>
          <span>目标：</span>
          <code>
            {intent.draft.transport === 'http'
              ? intent.draft.url
              : `${intent.draft.command} ${(intent.draft.args ?? []).join(' ')}`.trim()}
          </code>
        </div>
        {intent.detectedHost?.unityCliFound && intent.draft.presetId === 'unity-mcp' && (
          <div className="chatMcpOk">
            <CheckCircle2 size={12} /> 已自动定位本机 Unity CLI（<code>{intent.detectedHost.unityCliPath}</code>）
          </div>
        )}
        {intent.warnings.map((w) => (
          <div key={w} className="chatMcpWarn">
            {w}
          </div>
        ))}
        {intent.syncRepoPath && intent.suggestedManifestVerifiers.length > 0 && (
          <label className="chatMcpCheck">
            <input type="checkbox" checked={syncManifest} onChange={(e) => setSyncManifest(e.target.checked)} />
            同时写入 <code>{intent.syncRepoPath}\.taskflow\project.json</code> 的 Unity MCP 验收器（
            {intent.suggestedManifestVerifiers.length} 项）
          </label>
        )}
        {err && err !== intent.reason && <div className="chatMcpErr">{err}</div>}
      </div>

      <div className="chatMcpActions">
        <button type="button" className="chatMcpBtnGhost" disabled={busy} onClick={() => onSendAsChat(intent.rawText)}>
          {isGuard ? '不接 MCP，仅改脚本/对话' : '作为普通对话发送'}
        </button>
        {onOpenMcpSettings && isGuard && (
          <button type="button" className="chatMcpBtnGhost" disabled={busy} onClick={onOpenMcpSettings}>
            <Settings2 size={13} />
            MCP 设置
          </button>
        )}
        {intent.mode === 'probe_failed' ? (
          <button type="button" className="chatMcpBtnPrimary" disabled={busy} onClick={() => void retestExisting()}>
            {busy ? <Loader2 size={13} className="mcp-spin" /> : <RefreshCw size={13} />} 重新测活
          </button>
        ) : (
          <button type="button" className="chatMcpBtnPrimary" disabled={busy} onClick={() => void confirmAdd()}>
            {busy ? <Loader2 size={13} className="mcp-spin" /> : <Wifi size={13} />} 一键接入并测活
          </button>
        )}
      </div>
    </div>
  );
}
