import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ArrowUpRight,
  Cable,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  KeyRound,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Terminal,
  Trash2,
  Wifi,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';

export interface McpToolSummary {
  name: string;
  description: string;
}

export interface McpLastTest {
  ok: boolean;
  latencyMs: number;
  serverName: string;
  serverVersion: string;
  toolCount: number;
  tools: McpToolSummary[];
  error: string;
  testedAt: string;
}

export interface McpServerRecord {
  id: string;
  name: string;
  presetId?: string;
  transport: 'http' | 'stdio';
  enabled: boolean;
  url?: string;
  hasToken?: boolean;
  command?: string;
  args?: string[];
  envKeys?: string[];
  lastTest?: McpLastTest | null;
}

interface McpSnapshot {
  revision: number;
  servers: McpServerRecord[];
}

export interface McpPreset {
  id: string;
  vendor: string;
  badge: string;
  tone: 'indigo' | 'emerald' | 'sky' | 'violet' | 'amber' | 'teal' | 'slate';
  transport: 'http' | 'stdio';
  defaultName: string;
  url?: string;
  command?: string;
  args?: string[];
  envKey?: string;
  envPlaceholder?: string;
  tokenPlaceholder?: string;
  hint: string;
  needsAuth: boolean;
}

export const MCP_PRESETS: McpPreset[] = [
  {
    id: 'unity-mcp',
    vendor: 'Unity 6 编辑器',
    badge: 'Unity',
    tone: 'violet',
    transport: 'stdio',
    defaultName: 'Unity 6 Live Editor MCP',
    command: 'unity',
    args: ['mcp', '--no-banner'],
    hint: '连接本机运行中的 Unity 6 编辑器（需安装 com.unity.pipeline），支持实时编译、搭景、EditMode 测试与 PlayMode 截屏。',
    needsAuth: false,
  },
  {
    id: 'github-http',
    vendor: 'GitHub（远程）',
    badge: 'GitHub',
    tone: 'indigo',
    transport: 'http',
    defaultName: 'GitHub MCP',
    url: 'https://api.githubcopilot.com/mcp/',
    tokenPlaceholder: 'ghp_... 或 github_pat_...',
    hint: 'GitHub 官方远程 MCP，填入 PAT 令牌即可读写仓库、Issues、PR 与检索代码。',
    needsAuth: true,
  },
  {
    id: 'github-stdio',
    vendor: 'GitHub（本地）',
    badge: 'GH CLI',
    tone: 'slate',
    transport: 'stdio',
    defaultName: 'GitHub Stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    envKey: 'GITHUB_PERSONAL_ACCESS_TOKEN',
    envPlaceholder: 'ghp_... 或 github_pat_...',
    hint: '通过本机 npx 启动官方 GitHub MCP 进程。',
    needsAuth: true,
  },
  {
    id: 'context7',
    vendor: 'Context7 文档',
    badge: 'Docs',
    tone: 'sky',
    transport: 'http',
    defaultName: 'Context7 Docs',
    url: 'https://mcp.context7.com/mcp',
    tokenPlaceholder: '可选，公开接口可留空',
    hint: '实时查询 React、Node、Tailwind 等主流框架最新官方文档。',
    needsAuth: false,
  },
  {
    id: 'playwright',
    vendor: 'Playwright',
    badge: 'Browser',
    tone: 'emerald',
    transport: 'stdio',
    defaultName: 'Playwright MCP',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    hint: '本机无头浏览器操控、页面快照与交互调试。',
    needsAuth: false,
  },
  {
    id: 'postgres',
    vendor: 'PostgreSQL',
    badge: 'SQL',
    tone: 'amber',
    transport: 'stdio',
    defaultName: 'PostgreSQL MCP',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://user:pass@localhost:5432/mydb'],
    hint: '连接数据库查询 Schema 与数据，请将参数中的连接串替换为实际地址。',
    needsAuth: false,
  },
  {
    id: 'fetch',
    vendor: 'Fetch 抓取',
    badge: 'Fetch',
    tone: 'teal',
    transport: 'stdio',
    defaultName: 'Fetch MCP',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-fetch'],
    hint: '抓取外部网页正文与在线接口文档。',
    needsAuth: false,
  },
  {
    id: 'memory',
    vendor: 'Memory 记忆',
    badge: 'Memory',
    tone: 'violet',
    transport: 'stdio',
    defaultName: 'Memory MCP',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    hint: '基于本地知识图谱持久化项目上下文与决策记忆。',
    needsAuth: false,
  },
  {
    id: 'filesystem',
    vendor: 'Filesystem 目录',
    badge: 'FS',
    tone: 'slate',
    transport: 'stdio',
    defaultName: 'Filesystem MCP',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    hint: '授权访问指定的本机工作目录文件。',
    needsAuth: false,
  },
];

function uniqueName(base: string, existing: string[]): string {
  const used = new Set(existing.map(s => s.trim()));
  if (!used.has(base)) return base;
  for (let i = 2; i <= 30; i += 1) {
    const next = `${base} ${i}`;
    if (!used.has(next)) return next;
  }
  return `${base} ${Date.now() % 1000}`;
}

function serverPayload(row: McpServerRecord) {
  return {
    id: row.id,
    name: row.name,
    presetId: row.presetId || '',
    transport: row.transport,
    enabled: row.enabled,
    ...(row.transport === 'http'
      ? { url: row.url || '' }
      : { command: row.command || '', args: row.args ?? [] }),
  };
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { cache: 'no-store', ...init });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = typeof data?.error === 'string' ? data.error : data?.error?.message || data?.message || `请求失败（HTTP ${res.status}）`;
    throw new Error(msg);
  }
  return data as T;
}

interface EditorState {
  id: string;
  server?: McpServerRecord;
  preset?: McpPreset;
}

function McpDrawer({
  editor,
  existingNames,
  busy,
  onClose,
  onSave,
}: {
  editor: EditorState | null;
  existingNames: string[];
  busy: boolean;
  onClose: () => void;
  onSave: (payload: Record<string, unknown>, isNew: boolean) => Promise<void>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const tokenInputRef = useRef<HTMLInputElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const server = editor?.server;
  const preset = editor?.preset ?? (server?.presetId ? MCP_PRESETS.find(p => p.id === server.presetId) : undefined);

  const [transport, setTransport] = useState<'http' | 'stdio'>(server?.transport ?? preset?.transport ?? 'http');
  const [presetId, setPresetId] = useState(server?.presetId ?? preset?.id ?? '');
  const [name, setName] = useState(server?.name ?? (preset ? uniqueName(preset.defaultName, existingNames) : ''));
  const [url, setUrl] = useState(server?.url ?? preset?.url ?? '');
  const [bearerToken, setBearerToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [command, setCommand] = useState(server?.command ?? preset?.command ?? '');
  const [argsText, setArgsText] = useState((server?.args ?? preset?.args ?? []).join('\n'));
  const [envKey, setEnvKey] = useState(server?.envKeys?.[0] ?? preset?.envKey ?? '');
  const [envVal, setEnvVal] = useState('');
  const [enabled, setEnabled] = useState(server ? server.enabled : true);
  const [error, setError] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<McpLastTest | null>(null);

  useLayoutEffect(() => {
    const dlg = dialogRef.current;
    if (editor && dlg && !dlg.open) {
      dlg.showModal();
      if (editor.preset?.needsAuth && editor.preset.transport === 'http') {
        tokenInputRef.current?.focus();
      } else {
        nameInputRef.current?.focus();
      }
    }
  }, [editor]);

  function applyPreset(p: McpPreset) {
    setPresetId(p.id);
    setTransport(p.transport);
    if (!server) setName(uniqueName(p.defaultName, existingNames));
    setUrl(p.url ?? '');
    setCommand(p.command ?? '');
    setArgsText((p.args ?? []).join('\n'));
    setEnvKey(p.envKey ?? '');
    setEnvVal('');
    setBearerToken('');
    setClearToken(false);
    setTestResult(null);
    setError('');
    if (p.needsAuth && p.transport === 'http') {
      setTimeout(() => tokenInputRef.current?.focus(), 20);
    }
  }

  function parseArgs(): string[] {
    return argsText
      .split(/\r?\n/u)
      .map(s => s.trim())
      .filter(Boolean);
  }

  async function handleTest() {
    if (testing || busy) return;
    setTesting(true);
    setTestResult(null);
    setError('');
    try {
      const body: Record<string, unknown> = {
        ...(server ? { serverId: server.id } : {}),
        transport,
      };
      if (transport === 'http') {
        body.url = url.trim();
        if (bearerToken.trim()) body.bearerToken = bearerToken.trim();
        if (clearToken) body.clearToken = true;
      } else {
        body.command = command.trim();
        body.args = parseArgs();
        if (envKey.trim() && envVal.trim()) body.env = { [envKey.trim()]: envVal.trim() };
      }
      const res = await apiJson<McpLastTest>('/api/mcp-servers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      setTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '连通测试失败');
    } finally {
      setTesting(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!editor || busy) return;
    setError('');
    const payload: Record<string, unknown> = {
      id: editor.id,
      name: name.trim(),
      presetId,
      transport,
      enabled,
    };
    if (transport === 'http') {
      payload.url = url.trim();
      if (bearerToken.trim()) payload.bearerToken = bearerToken.trim();
      if (clearToken) payload.clearToken = true;
    } else {
      payload.command = command.trim();
      payload.args = parseArgs();
      if (envKey.trim() && envVal.trim()) {
        payload.env = { [envKey.trim()]: envVal.trim() };
      }
    }
    if (testResult?.ok) payload.lastTest = testResult;
    try {
      await onSave(payload, !server);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    }
  }

  const activePreset = MCP_PRESETS.find(p => p.id === presetId);

  return (
    <dialog
      id="mcp-dialog"
      ref={dialogRef}
      className="mcp-drawer"
      aria-labelledby="mcp-dialog-title"
      onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}
    >
      <form onSubmit={e => void handleSubmit(e)}>
        <header className="mcp-drawer-head">
          <div>
            <h2 id="mcp-dialog-title">{server ? '编辑 MCP 服务器' : '添加 MCP 服务器'}</h2>
            <p>支持远程 Streamable HTTP（如 GitHub）与本机 Stdio 命令行 MCP</p>
          </div>
          <button type="button" className="mcp-icon-close" onClick={onClose} disabled={busy} aria-label="关闭">
            <X size={16} />
          </button>
        </header>

        <div className="mcp-drawer-body">
          {error && <p className="tools-message tools-error" role="alert">{error}</p>}

          {!server && (
            <div className="mcp-preset-bar">
              <span className="mcp-preset-label"><Sparkles size={12} /> 快捷预设</span>
              <div className="mcp-preset-chips">
                {MCP_PRESETS.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className={`mcp-preset-chip${presetId === p.id ? ' is-active' : ''}`}
                    onClick={() => applyPreset(p)}
                  >
                    {p.vendor}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="mcp-segmented" role="group" aria-label="传输协议">
            <button type="button" aria-selected={transport === 'http'} onClick={() => setTransport('http')}>
              <Globe size={13} /> Streamable HTTP（远程）
            </button>
            <button type="button" aria-selected={transport === 'stdio'} onClick={() => setTransport('stdio')}>
              <Terminal size={13} /> 本地 Stdio（命令）
            </button>
          </div>

          <label className="mcp-field">
            <span>服务名称</span>
            <input
              ref={nameInputRef}
              id="mcp-name"
              value={name}
              onChange={e => setName(e.target.value)}
              maxLength={80}
              placeholder="例如：GitHub MCP"
              required
            />
          </label>

          {transport === 'http' ? (
            <>
              <label className="mcp-field">
                <span>MCP 服务地址（URL）</span>
                <input
                  id="mcp-url"
                  type="url"
                  value={url}
                  onChange={e => setUrl(e.target.value)}
                  maxLength={2000}
                  spellCheck={false}
                  placeholder="https://api.githubcopilot.com/mcp/"
                  required
                />
                {activePreset?.hint && <small>{activePreset.hint}</small>}
              </label>

              <label className="mcp-field">
                <span>访问令牌（Bearer Token / PAT）</span>
                <input
                  ref={tokenInputRef}
                  id="mcp-token"
                  type="password"
                  value={bearerToken}
                  onChange={e => setBearerToken(e.target.value)}
                  autoComplete="new-password"
                  spellCheck={false}
                  placeholder={server?.hasToken ? '已设置，留空保留原令牌' : (activePreset?.tokenPlaceholder || '无鉴权的服务可留空')}
                />
                <small>以 AES-256-GCM 加密保存在本机，永不回传浏览器。</small>
              </label>

              {server?.hasToken && (
                <label className="mcp-check-row">
                  <input type="checkbox" checked={clearToken} onChange={e => setClearToken(e.target.checked)} />
                  <span>清除已保存的访问令牌</span>
                </label>
              )}
            </>
          ) : (
            <>
              <label className="mcp-field">
                <span>启动命令</span>
                <input
                  id="mcp-command"
                  value={command}
                  onChange={e => setCommand(e.target.value)}
                  maxLength={260}
                  spellCheck={false}
                  placeholder="例如：npx / node / uvx"
                  required
                />
                {activePreset?.hint && <small>{activePreset.hint}</small>}
              </label>

              <label className="mcp-field">
                <span>启动参数（每行一个参数）</span>
                <textarea
                  id="mcp-args"
                  rows={3}
                  value={argsText}
                  onChange={e => setArgsText(e.target.value)}
                  spellCheck={false}
                  placeholder={'-y\n@modelcontextprotocol/server-github'}
                />
              </label>

              <div className="mcp-env-grid">
                <label className="mcp-field">
                  <span>密钥环境变量名（选填）</span>
                  <input
                    id="mcp-env-key"
                    value={envKey}
                    onChange={e => setEnvKey(e.target.value)}
                    spellCheck={false}
                    placeholder="GITHUB_PERSONAL_ACCESS_TOKEN"
                  />
                </label>
                <label className="mcp-field">
                  <span>环境变量值（加密存储）</span>
                  <input
                    id="mcp-env-val"
                    type="password"
                    value={envVal}
                    onChange={e => setEnvVal(e.target.value)}
                    autoComplete="new-password"
                    spellCheck={false}
                    placeholder={server?.envKeys?.length ? '已设置，留空保留' : (activePreset?.envPlaceholder || '输入令牌或连接串')}
                  />
                </label>
              </div>
            </>
          )}

          <label className="mcp-check-row">
            <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
            <span>启用此 MCP 服务器</span>
          </label>

          {testResult && (
            <div className={`mcp-test-box ${testResult.ok ? 'is-ok' : 'is-fail'}`} role="status">
              <div className="mcp-test-box-head">
                {testResult.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                <strong>
                  {testResult.ok
                    ? `连接成功（${testResult.latencyMs}ms · 发现 ${testResult.toolCount} 个工具${testResult.serverName ? ` · ${testResult.serverName}` : ''}）`
                    : `连接失败：${testResult.error}`}
                </strong>
              </div>
              {testResult.ok && testResult.tools.length > 0 && (
                <div className="mcp-tool-chips">
                  {testResult.tools.slice(0, 14).map(t => <code key={t.name}>{t.name}</code>)}
                  {testResult.tools.length > 14 && <span>+{testResult.tools.length - 14}</span>}
                </div>
              )}
            </div>
          )}
        </div>

        <footer className="mcp-drawer-foot">
          <button type="button" id="mcp-test-btn" className="mcp-btn mcp-btn-soft" disabled={busy || testing} onClick={() => void handleTest()}>
            {testing ? <><Loader2 size={14} className="mcp-spin" /> 探测中…</> : <><Wifi size={14} /> 测试并拉取工具</>}
          </button>
          <div className="mcp-drawer-foot-right">
            <button type="button" className="mcp-btn" disabled={busy} onClick={onClose}>取消</button>
            <button type="submit" id="mcp-save-btn" className="mcp-btn mcp-btn-primary" disabled={busy}>保存并应用</button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}

function McpServerRow({
  server,
  busy,
  onToggleEnabled,
  onEdit,
  onDelete,
  onProbed,
}: {
  server: McpServerRecord;
  busy: boolean;
  onToggleEnabled: (server: McpServerRecord) => void;
  onEdit: (server: McpServerRecord) => void;
  onDelete: (server: McpServerRecord) => void;
  onProbed: (snapshot: McpSnapshot | null, result: McpLastTest) => void;
}) {
  const [probing, setProbing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [argsJson, setArgsJson] = useState('{}');
  const [calling, setCalling] = useState(false);
  const [callOutput, setCallOutput] = useState<{ ok: boolean; text: string; latencyMs?: number } | null>(null);

  const preset = server.presetId ? MCP_PRESETS.find(p => p.id === server.presetId) : undefined;
  const tools = server.lastTest?.tools ?? [];

  async function runProbe() {
    if (probing || busy) return;
    setProbing(true);
    try {
      const res = await apiJson<McpLastTest & { snapshot?: McpSnapshot }>('/api/mcp-servers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: server.id }),
      });
      onProbed(res.snapshot ?? null, res);
      if (res.ok && res.toolCount > 0) setExpanded(true);
    } finally {
      setProbing(false);
    }
  }

  async function runToolCall(toolName: string) {
    if (calling) return;
    let parsed: Record<string, unknown> = {};
    try {
      const val = JSON.parse(argsJson || '{}');
      if (!val || typeof val !== 'object' || Array.isArray(val)) throw new Error('参数需为 JSON 对象');
      parsed = val;
    } catch (err) {
      setCallOutput({ ok: false, text: err instanceof Error ? err.message : 'JSON 参数格式错误' });
      return;
    }
    setCalling(true);
    setCallOutput(null);
    try {
      const res = await apiJson<{ ok: boolean; latencyMs?: number; content?: unknown; error?: string }>('/api/mcp-servers/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serverId: server.id, toolName, arguments: parsed }),
      });
      setCallOutput({
        ok: res.ok,
        latencyMs: res.latencyMs,
        text: res.ok ? JSON.stringify(res.content, null, 2) : (res.error || '调用失败'),
      });
    } catch (err) {
      setCallOutput({ ok: false, text: err instanceof Error ? err.message : '调用失败' });
    } finally {
      setCalling(false);
    }
  }

  return (
    <div className={`mcp-server-row${server.enabled ? '' : ' is-disabled'}`} data-mcp-id={server.id}>
      <div className="mcp-server-main">
        <div className="mcp-server-ident">
          <div className="mcp-server-title-row">
            <span className={`mcp-badge mcp-tone-${preset?.tone ?? (server.transport === 'http' ? 'indigo' : 'slate')}`}>
              {preset?.badge ?? (server.transport === 'http' ? 'HTTP' : 'Stdio')}
            </span>
            <strong>{server.name}</strong>
            <span className="mcp-proto-tag">{server.transport === 'http' ? 'Streamable HTTP' : 'Stdio'}</span>
          </div>
          <p className="mcp-server-endpoint">
            {server.transport === 'http'
              ? server.url
              : `${server.command} ${(server.args ?? []).join(' ')}`.trim()}
          </p>
        </div>

        <div className="mcp-server-meta">
          <span className={`mcp-auth-pill ${(server.hasToken || (server.envKeys?.length ?? 0) > 0) ? 'is-set' : ''}`}>
            <KeyRound size={11} />
            {server.transport === 'http'
              ? (server.hasToken ? '已配 Token' : '无鉴权')
              : ((server.envKeys?.length ?? 0) > 0 ? `已配 ${server.envKeys!.join(', ')}` : '无密钥环境变量')}
          </span>
          {server.lastTest && (
            <span className={`mcp-probe-pill ${server.lastTest.ok ? 'is-ok' : 'is-fail'}`}>
              {server.lastTest.ok ? `已发现 ${server.lastTest.toolCount} 个工具 · ${server.lastTest.latencyMs}ms` : '上次探测失败'}
            </span>
          )}
        </div>

        <div className="mcp-server-actions">
          <button
            type="button"
            className={`mcp-toggle-pill${server.enabled ? ' is-on' : ''}`}
            disabled={busy}
            onClick={() => onToggleEnabled(server)}
          >
            {server.enabled ? '已启用' : '已停用'}
          </button>
          <button type="button" className="mcp-row-btn" disabled={busy || probing} onClick={() => void runProbe()}>
            {probing ? <Loader2 size={12} className="mcp-spin" /> : <Wifi size={12} />} 探测工具
          </button>
          {tools.length > 0 && (
            <button type="button" className="mcp-row-btn" onClick={() => setExpanded(v => !v)}>
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />} 工具 ({tools.length})
            </button>
          )}
          <button type="button" className="mcp-row-btn" disabled={busy} onClick={() => onEdit(server)}>编辑</button>
          <button type="button" className="mcp-row-btn is-del" disabled={busy} onClick={() => onDelete(server)} aria-label={`删除 ${server.name}`}>
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      {server.lastTest && !server.lastTest.ok && server.lastTest.error && (
        <p className="mcp-row-err">{server.lastTest.error}</p>
      )}

      {expanded && tools.length > 0 && (
        <div className="mcp-tools-drawer">
          <div className="mcp-tools-list">
            {tools.map(t => (
              <div key={t.name} className={`mcp-tool-item${activeTool === t.name ? ' is-active' : ''}`}>
                <div className="mcp-tool-info">
                  <code><Wrench size={11} /> {t.name}</code>
                  {t.description && <span>{t.description}</span>}
                </div>
                <button
                  type="button"
                  className="mcp-row-btn"
                  disabled={!server.enabled}
                  onClick={() => {
                    setActiveTool(prev => (prev === t.name ? null : t.name));
                    setArgsJson('{}');
                    setCallOutput(null);
                  }}
                >
                  <Play size={11} /> 试运行
                </button>
              </div>
            ))}
          </div>

          {activeTool && (
            <div className="mcp-tool-runner">
              <div className="mcp-runner-head">
                <strong>调用 <code>{activeTool}</code></strong>
                <button type="button" className="mcp-btn mcp-btn-primary mcp-btn-xs" disabled={calling} onClick={() => void runToolCall(activeTool)}>
                  {calling ? '执行中…' : '执行调用'}
                </button>
              </div>
              <textarea
                rows={2}
                value={argsJson}
                onChange={e => setArgsJson(e.target.value)}
                placeholder='输入 JSON 参数，例如 {"owner":"octocat","repo":"hello-world"}'
              />
              {callOutput && (
                <pre className={`mcp-runner-out ${callOutput.ok ? 'is-ok' : 'is-fail'}`}>
                  {callOutput.latencyMs != null ? `/* ${callOutput.latencyMs}ms */\n` : ''}{callOutput.text}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface ParsedMcpIntent {
  ok: boolean;
  error?: string;
  summary?: string;
  draft?: McpServerRecord;
  warnings?: string[];
  detectedHost?: { unityCliFound: boolean; unityCliPath: string; extractedRepoPath: string };
  suggestedManifestVerifiers?: Array<{ id: string; serverId: string; tool: string; level: string }>;
  syncRepoPath?: string;
  requiresConfirmation?: boolean;
}

interface QuickAddResponse {
  ok: boolean;
  server: McpServerRecord | null;
  probe: McpLastTest | null;
  snapshot: McpSnapshot;
  manifestSynced: { ok: boolean; path: string; mcpTools: string[]; mcpVerifierCount: number } | null;
}

function McpChatQuickConnect({
  disabled,
  onAdded,
}: {
  disabled: boolean;
  onAdded: (res: QuickAddResponse) => void;
}) {
  const [prompt, setPrompt] = useState('');
  const [parsing, setParsing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [parsed, setParsed] = useState<ParsedMcpIntent | null>(null);
  const [syncManifest, setSyncManifest] = useState(true);
  const [localErr, setLocalErr] = useState('');

  async function handleParse(e: FormEvent) {
    e.preventDefault();
    if (!prompt.trim()) return;
    setParsing(true);
    setLocalErr('');
    try {
      const res = await apiJson<ParsedMcpIntent>('/api/mcp-servers/parse-intent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
      });
      setParsed(res);
      setSyncManifest(Boolean(res.syncRepoPath && res.suggestedManifestVerifiers?.length));
      if (!res.ok) setLocalErr(res.error || '未能解析出 MCP 配置');
    } catch (err) {
      setLocalErr(err instanceof Error ? err.message : '解析失败');
    } finally {
      setParsing(false);
    }
  }

  async function handleConfirm() {
    if (!parsed?.ok || !parsed.draft) return;
    setConfirming(true);
    setLocalErr('');
    try {
      const res = await apiJson<QuickAddResponse>('/api/mcp-servers/quick-add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          server: parsed.draft,
          runProbe: true,
          ...(syncManifest && parsed.syncRepoPath ? {
            syncManifestRepoPath: parsed.syncRepoPath,
            manifestVerifiers: parsed.suggestedManifestVerifiers ?? [],
          } : {}),
        }),
      });
      setParsed(null);
      setPrompt('');
      onAdded(res);
    } catch (err) {
      setLocalErr(err instanceof Error ? err.message : '接入失败');
    } finally {
      setConfirming(false);
    }
  }

  return (
    <section className="mcp-card mcp-nl-card" aria-label="一句话对话接入 MCP">
      <div className="mcp-card-head">
        <div>
          <h2><Sparkles size={15} className="mcp-h2-ico" /> 一句话对话接入 MCP</h2>
          <p>直接描述要接的工具（如「帮我接本机 Unity MCP，项目在 E:\GameDev\TaskflowFighter3D」）或粘贴 URL / npx 命令，先预览确认再加密接入</p>
        </div>
      </div>
      <form className="mcp-nl-form" onSubmit={e => void handleParse(e)}>
        <input
          id="mcp-nl-input"
          type="text"
          value={prompt}
          disabled={disabled || parsing || confirming}
          onChange={e => setPrompt(e.target.value)}
          placeholder="例如：帮我接上本机 Unity MCP，项目在 E:\GameDev\TaskflowFighter3D"
        />
        <button type="submit" className="mcp-btn mcp-btn-primary" disabled={disabled || parsing || confirming || !prompt.trim()}>
          {parsing ? <Loader2 size={13} className="mcp-spin" /> : <Sparkles size={13} />} 解析配置
        </button>
      </form>
      <div className="mcp-nl-examples">
        <span>快捷示例：</span>
        <button type="button" className="mcp-nl-chip" onClick={() => setPrompt('帮我接上本机 Unity MCP，项目在 E:\\GameDev\\TaskflowFighter3D')}>本机 Unity MCP</button>
        <button type="button" className="mcp-nl-chip" onClick={() => setPrompt('帮我接 Playwright MCP')}>Playwright 浏览器</button>
        <button type="button" className="mcp-nl-chip" onClick={() => setPrompt('帮我接 Context7 文档 MCP')}>Context7 文档</button>
      </div>
      {localErr && <p className="mcp-row-err" style={{ margin: '0 18px 14px' }}>{localErr}</p>}
      {parsed?.ok && parsed.draft && (
        <div className="mcp-nl-preview" role="region" aria-label="待确认的 MCP 接入配置">
          <div className="mcp-nl-preview-head">
            <strong>{parsed.summary}</strong>
            <span className="mcp-proto-tag">{parsed.draft.transport === 'http' ? 'Streamable HTTP' : 'Stdio 命令行'}</span>
          </div>
          <div className="mcp-nl-preview-body">
            <div><span>ID / 名称：</span><code>{parsed.draft.id}</code> · {parsed.draft.name}</div>
            <div>
              <span>执行目标：</span>
              <code>
                {parsed.draft.transport === 'http'
                  ? parsed.draft.url
                  : `${parsed.draft.command} ${(parsed.draft.args ?? []).join(' ')}`.trim()}
              </code>
            </div>
            {parsed.detectedHost?.unityCliFound && parsed.draft.presetId === 'unity-mcp' && (
              <div className="mcp-nl-ok"><CheckCircle2 size={12} /> 已自动定位本机 Unity CLI：<code>{parsed.detectedHost.unityCliPath}</code></div>
            )}
            {parsed.warnings?.map(w => (
              <div key={w} className="mcp-nl-warn">{w}</div>
            ))}
            {parsed.syncRepoPath && (parsed.suggestedManifestVerifiers?.length ?? 0) > 0 && (
              <label className="mcp-nl-checkbox">
                <input type="checkbox" checked={syncManifest} onChange={e => setSyncManifest(e.target.checked)} />
                同步写入 <code>{parsed.syncRepoPath}\.taskflow\project.json</code> 的 Unity MCP 验收器（{parsed.suggestedManifestVerifiers!.length} 项）
              </label>
            )}
          </div>
          <div className="mcp-nl-preview-actions">
            <button type="button" className="mcp-btn" disabled={confirming} onClick={() => setParsed(null)}>取消</button>
            <button type="button" id="mcp-nl-confirm" className="mcp-btn mcp-btn-primary" disabled={confirming} onClick={() => void handleConfirm()}>
              {confirming ? <Loader2 size={13} className="mcp-spin" /> : <Wifi size={13} />} 确认接入并测活
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

export function McpManagerPanel() {
  const [snapshot, setSnapshot] = useState<McpSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editor, setEditor] = useState<EditorState | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const data = await apiJson<McpSnapshot>('/api/mcp-servers');
      setSnapshot(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法读取 MCP 配置');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function persistServers(nextServers: Record<string, unknown>[], okMessage: string) {
    if (!snapshot) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const updated = await apiJson<McpSnapshot>('/api/mcp-servers', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: snapshot.revision, servers: nextServers }),
      });
      setSnapshot(updated);
      setNotice(okMessage);
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveServer(payload: Record<string, unknown>, isNew: boolean) {
    if (!snapshot) return;
    const list = snapshot.servers.map(s => (s.id === payload.id ? payload : serverPayload(s)));
    if (isNew) list.push(payload);
    await persistServers(list, 'MCP 服务器已保存并加密存储。');
    setEditor(null);
  }

  async function handleToggle(server: McpServerRecord) {
    if (!snapshot) return;
    const list = snapshot.servers.map(s => ({
      ...serverPayload(s),
      ...(s.id === server.id ? { enabled: !s.enabled } : {}),
    }));
    try {
      await persistServers(list, server.enabled ? `已停用「${server.name}」` : `已启用「${server.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换失败');
    }
  }

  async function handleDelete(server: McpServerRecord) {
    if (!snapshot) return;
    if (!window.confirm(`删除 MCP 服务器「${server.name}」？已加密保存的 Token 或环境变量也将移除。`)) return;
    const remaining = snapshot.servers.filter(s => s.id !== server.id).map(serverPayload);
    try {
      await persistServers(remaining, `已删除「${server.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    }
  }

  const servers = snapshot?.servers ?? [];
  const enabledCount = servers.filter(s => s.enabled).length;
  const totalTools = servers.reduce((sum, s) => sum + (s.lastTest?.ok ? s.lastTest.toolCount : 0), 0);

  return (
    <div className="mcp-root">
      <header className="mcp-hero">
        <div>
          <h1>MCP 工具</h1>
          <p>接入 GitHub、数据库、浏览器与文档检索等外部 MCP 服务，实时拉取并试运行工具。</p>
        </div>
        <div className="mcp-hero-actions">
          <button type="button" className="mcp-btn" disabled={busy} onClick={() => void load()}>
            <RefreshCw size={14} /> 刷新
          </button>
          <button
            type="button"
            id="add-mcp-server"
            className="mcp-btn mcp-btn-primary"
            disabled={busy || !snapshot}
            onClick={() => setEditor({ id: crypto.randomUUID() })}
          >
            <Plus size={15} /> 添加 MCP 服务
          </button>
        </div>
      </header>

      {error && <p className="tools-message tools-error" role="alert">{error}</p>}
      {notice && <p className="tools-message mcp-notice" role="status">{notice}</p>}

      <div className="mcp-content-grid">
        <div className="mcp-main-stack">
          <McpChatQuickConnect
            disabled={busy || !snapshot}
            onAdded={res => {
              setSnapshot(res.snapshot);
              const name = res.server?.name || 'MCP 服务';
              const probeText = res.probe?.ok
                ? `已连通（发现 ${res.probe.toolCount} 个工具 · ${res.probe.latencyMs}ms）`
                : `已保存，但当前探测未通过：${res.probe?.error || '请确认目标服务/编辑器已启动'}`;
              const manifestText = res.manifestSynced ? `；已同步写入 ${res.manifestSynced.path}` : '';
              if (res.probe?.ok) {
                setError('');
                setNotice(`已接入「${name}」：${probeText}${manifestText}`);
              } else {
                setNotice(`已保存「${name}」${manifestText}`);
                setError(probeText);
              }
            }}
          />

          <section className="mcp-card" aria-label="快捷接入 MCP 服务">
            <div className="mcp-card-head">
              <div>
                <h2><Sparkles size={15} className="mcp-h2-ico" /> 主流 MCP 服务快捷接入</h2>
                <p>点选 GitHub、Context7、Playwright 等常用服务自动填好配置，填入令牌即可连通</p>
              </div>
              <span className="mcp-proto-hint"><Cable size={12} /> 支持 Streamable HTTP 与本地 Stdio</span>
            </div>
            <div className="mcp-preset-grid">
              {MCP_PRESETS.map(preset => (
                <button
                  key={preset.id}
                  type="button"
                  data-mcp-preset={preset.id}
                  className="mcp-preset-card"
                  disabled={busy || !snapshot}
                  onClick={() => setEditor({ id: crypto.randomUUID(), preset })}
                >
                  <div className="mcp-preset-card-top">
                    <span className={`mcp-badge mcp-tone-${preset.tone}`}>{preset.badge}</span>
                    <strong>{preset.vendor}</strong>
                  </div>
                  <span className="mcp-preset-card-proto">{preset.transport === 'http' ? 'Streamable HTTP' : 'Stdio 命令行'}</span>
                  <span className="mcp-preset-card-auth">{preset.needsAuth ? '填 Token 开用' : '免鉴权直连'}</span>
                </button>
              ))}
            </div>
          </section>

          <section id="mcp-servers-section" className="mcp-card" aria-label="已接入的 MCP 服务器">
            <div className="mcp-card-head">
              <h2>已接入的 MCP 服务器 <span className="mcp-count-pill">{servers.length}</span></h2>
            </div>
            {servers.length === 0 ? (
              <p className="mcp-empty">还没有接入 MCP 服务器。点击上方 GitHub 等预设卡片或「添加 MCP 服务」即可配置。</p>
            ) : (
              <div className="mcp-server-list">
                {servers.map(s => (
                  <McpServerRow
                    key={s.id}
                    server={s}
                    busy={busy}
                    onToggleEnabled={row => void handleToggle(row)}
                    onEdit={row => setEditor({ id: row.id, server: row })}
                    onDelete={row => void handleDelete(row)}
                    onProbed={(nextSnap, res) => {
                      if (nextSnap) setSnapshot(nextSnap);
                      setNotice(res.ok ? `已连通「${s.name}」，发现 ${res.toolCount} 个可用工具。` : '');
                      setError(res.ok ? '' : `「${s.name}」探测失败：${res.error}`);
                    }}
                  />
                ))}
              </div>
            )}
          </section>
        </div>

        <aside className="mcp-overview-card" aria-label="MCP 运行概览">
          <h3>接入概览</h3>
          <div className="mcp-stat-grid">
            <div className="mcp-stat-box">
              <span>已启用服务</span>
              <strong>{enabledCount}<small> / {servers.length}</small></strong>
            </div>
            <div className="mcp-stat-box">
              <span>已发现工具</span>
              <strong>{totalTools}</strong>
            </div>
          </div>
          <p className="mcp-overview-note">
            所有 GitHub PAT、访问令牌与环境变量均使用 AES-256-GCM 加密保存在本机服务端，探测与试运行均由本机后端发起。
          </p>
          <div className="mcp-overview-links">
            <a href="/api-settings.html">管理 API 模型服务 <ArrowUpRight size={14} /></a>
            <a href="/agent-settings.html">分配 Agent 角色 <ArrowUpRight size={14} /></a>
          </div>
        </aside>
      </div>

      {editor && (
        <McpDrawer
          key={`${editor.id}-${editor.preset?.id ?? ''}`}
          editor={editor}
          existingNames={servers.map(s => s.name)}
          busy={busy}
          onClose={() => setEditor(null)}
          onSave={handleSaveServer}
        />
      )}
    </div>
  );
}
