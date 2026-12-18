import { useState } from 'react';
import { Cable, CheckCircle2, Loader2, Sparkles, Wifi, X } from 'lucide-react';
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

export interface ChatMcpIntent {
  rawText: string;
  summary: string;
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

export function ChatMcpConnectCard({
  intent,
  result,
  onDismiss,
  onSendAsChat,
  onCompleted,
}: {
  intent: ChatMcpIntent | null;
  result: ChatMcpResult | null;
  onDismiss: () => void;
  onSendAsChat: (rawText: string) => void;
  onCompleted: (res: ChatMcpResult) => void;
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
          ...(syncManifest && intent.syncRepoPath ? {
            syncManifestRepoPath: intent.syncRepoPath,
            manifestVerifiers: intent.suggestedManifestVerifiers,
          } : {}),
        }),
      });
      onCompleted({
        ok: true,
        serverName: res.server?.name || intent.draft.name,
        probeOk: Boolean(res.probe?.ok),
        toolCount: res.probe?.toolCount ?? 0,
        latencyMs: res.probe?.latencyMs ?? 0,
        error: res.probe?.error,
        manifestPath: res.manifestSynced?.path,
      });
    } catch (error) {
      setErr(error instanceof Error ? error.message : '接入 MCP 失败');
    } finally {
      setBusy(false);
    }
  }

  if (result && !intent) {
    return (
      <div className={`chatMcpBanner${result.probeOk ? ' ok' : ' warn'}`} role="status">
        <CheckCircle2 size={15} />
        <span>
          <strong>已接入「{result.serverName}」</strong>
          {result.probeOk
            ? ` · 实时连通，发现 ${result.toolCount} 个工具（${result.latencyMs}ms）`
            : ` · 已加密保存，当前探测未通过：${result.error || '请确认目标服务或 Unity 编辑器已启动'}`}
          {result.manifestPath ? ` · 已同步 ${result.manifestPath}` : ''}
        </span>
        <button type="button" className="chatMcpClose" aria-label="关闭提示" onClick={onDismiss}>
          <X size={14} />
        </button>
      </div>
    );
  }

  if (!intent) return null;

  return (
    <div className="chatMcpCard" role="region" aria-label="对话识别的 MCP 接入确认">
      <div className="chatMcpHead">
        <div className="chatMcpTitle">
          <Sparkles size={14} />
          <strong>{intent.summary}</strong>
          <span className="chatMcpTag"><Cable size={11} /> {intent.draft.transport === 'http' ? 'HTTP' : 'Stdio'}</span>
        </div>
        <button type="button" className="chatMcpClose" aria-label="取消接入" disabled={busy} onClick={onDismiss}>
          <X size={14} />
        </button>
      </div>

      <div className="chatMcpBody">
        <div><span>服务：</span><code>{intent.draft.id}</code> · {intent.draft.name}</div>
        <div>
          <span>目标：</span>
          <code>
            {intent.draft.transport === 'http'
              ? intent.draft.url
              : `${intent.draft.command} ${(intent.draft.args ?? []).join(' ')}`.trim()}
          </code>
        </div>
        {intent.detectedHost?.unityCliFound && intent.draft.presetId === 'unity-mcp' && (
          <div className="chatMcpOk"><CheckCircle2 size={12} /> 已自动定位本机 Unity CLI</div>
        )}
        {intent.warnings.map(w => <div key={w} className="chatMcpWarn">{w}</div>)}
        {intent.syncRepoPath && intent.suggestedManifestVerifiers.length > 0 && (
          <label className="chatMcpCheck">
            <input type="checkbox" checked={syncManifest} onChange={e => setSyncManifest(e.target.checked)} />
            同时写入 <code>{intent.syncRepoPath}\.taskflow\project.json</code> 的 MCP 验收器（{intent.suggestedManifestVerifiers.length} 项）
          </label>
        )}
        {err && <div className="chatMcpErr">{err}</div>}
      </div>

      <div className="chatMcpActions">
        <button type="button" className="chatMcpBtnGhost" disabled={busy} onClick={() => onSendAsChat(intent.rawText)}>
          作为普通对话发送
        </button>
        <button type="button" className="chatMcpBtnPrimary" disabled={busy} onClick={() => void confirmAdd()}>
          {busy ? <Loader2 size={13} className="mcp-spin" /> : <Wifi size={13} />} 确认接入并测活
        </button>
      </div>
    </div>
  );
}
