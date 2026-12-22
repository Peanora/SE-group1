import { useCallback, useEffect, useState } from 'react';
import { FileText, MessagesSquare, RefreshCw, RotateCcw, Save, Send, ShieldCheck, Users } from 'lucide-react';
import { useRunContext } from '../studio/RunContext';
import { studioApi } from '../studio/api';
import type {
  CollaborationBoard,
  ProjectMemoryEntry,
  ResidentBotMessage,
  ResidentBotSeat,
} from '../studio/types';
import { reason } from './bridge';
import { BotGroupRoom } from './BotGroupRoom';
import './resident-bots.css';

function seatStatusLabel(status: string): string {
  if (status === 'blocked') return '阻塞';
  if (status === 'busy') return '忙碌';
  return '待命';
}

function sessionBadge(bot: ResidentBotSeat): { text: string; tone: string } {
  const health = bot.sessionHealth;
  if (!health || health.state === 'fresh') return { text: '新会话', tone: '' };
  if (health.needsHandoff || health.state === 'rot_guard') {
    return { text: `需换班 · ${health.turnCount}轮`, tone: 'is-warn' };
  }
  return { text: `可续接 · ${health.turnCount}轮`, tone: 'is-warm' };
}

export function ResidentBotsPanel({
  repoRoot,
  onComposeFeedback,
}: {
  repoRoot?: string;
  onComposeFeedback?: (formattedPrompt: string) => void;
} = {}) {
  const { project, currentRun } = useRunContext();
  const projectId = project?.id || '';
  const effectiveRepoRoot = repoRoot || currentRun?.targetRepoPath || '';
  const [subtab, setSubtab] = useState<'group' | 'roster' | 'markdown' | 'hub'>('group');
  const [bots, setBots] = useState<ResidentBotSeat[]>([]);
  const [board, setBoard] = useState<CollaborationBoard>({
    openTickets: [],
    answeredTickets: [],
    notifications: [],
    blockedBots: [],
  });
  const [selectedBotId, setSelectedBotId] = useState('backend');
  const [messages, setMessages] = useState<ResidentBotMessage[]>([]);
  const [memories, setMemories] = useState<ProjectMemoryEntry[]>([]);
  const [soulMd, setSoulMd] = useState('');
  const [memoryMd, setMemoryMd] = useState('');
  const [syncNotice, setSyncNotice] = useState('');
  const [prompt, setPrompt] = useState('');
  const [callModel, setCallModel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [rulingDrafts, setRulingDrafts] = useState<Record<string, string>>({});

  const loadRoster = useCallback(async () => {
    if (!projectId) return;
    setError('');
    try {
      const data = await studioApi.getProjectRoster(projectId);
      setBots(data.bots || []);
      setBoard(data.board || { openTickets: [], answeredTickets: [], notifications: [], blockedBots: [] });
      if (data.bots?.length && !data.bots.some(b => b.botId === selectedBotId)) {
        setSelectedBotId(data.bots[0].botId);
      }
    } catch (err) {
      setError(reason(err));
    }
  }, [projectId, selectedBotId]);

  const loadMessages = useCallback(async () => {
    if (!projectId || !selectedBotId) return;
    try {
      const data = await studioApi.getResidentBotMessages(projectId, selectedBotId);
      setMessages(data.messages || []);
      setMemories(data.memories || []);
    } catch (err) {
      setError(reason(err));
    }
  }, [projectId, selectedBotId]);

  const loadMarkdown = useCallback(async () => {
    if (!projectId || !selectedBotId) return;
    try {
      const data = await studioApi.getBotMarkdown(projectId, selectedBotId, effectiveRepoRoot || undefined);
      setSoulMd(data.soulMarkdown || '');
      setMemoryMd(data.memoryMarkdown || '');
    } catch (err) {
      setError(reason(err));
    }
  }, [projectId, selectedBotId, effectiveRepoRoot]);

  useEffect(() => {
    void loadRoster();
  }, [loadRoster]);

  useEffect(() => {
    void loadMessages();
  }, [loadMessages]);

  useEffect(() => {
    if (subtab === 'markdown') void loadMarkdown();
  }, [subtab, loadMarkdown]);

  if (!projectId) {
    return (
      <div className="emptyCard inset">
        <p>请先创建或打开一个项目，再管理该项目的常驻 Bot 班底与主管协作台。</p>
      </div>
    );
  }

  const activeBot = bots.find(b => b.botId === selectedBotId) || bots[0] || null;

  async function handleSend() {
    const text = prompt.trim();
    if (!text || !activeBot || busy) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.chatWithResidentBot(projectId, activeBot.botId, {
        prompt: text,
        confirmed: callModel,
        recordOnly: !callModel,
        autoRotate: true,
      });
      setPrompt('');
      await Promise.all([loadRoster(), loadMessages()]);
    } catch (err) {
      setError(reason(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleHandoff() {
    if (!activeBot || busy) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.handoffResidentBot(projectId, activeBot.botId, {
        summary: `${activeBot.displayName}已由用户在桌面端触发换班蒸馏并重置线程上下文。`,
      });
      await Promise.all([loadRoster(), loadMessages()]);
    } catch (err) {
      setError(reason(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleAdjudicate(ticketId: string) {
    const ruling = (rulingDrafts[ticketId] || '').trim();
    if (!ruling || busy) return;
    setBusy(true);
    setError('');
    try {
      await studioApi.adjudicateCollaborationTicket(projectId, ticketId, { ruling });
      setRulingDrafts(prev => ({ ...prev, [ticketId]: '' }));
      await Promise.all([loadRoster(), loadMessages()]);
    } catch (err) {
      setError(reason(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncMarkdown() {
    if (!projectId || !effectiveRepoRoot || busy) return;
    setBusy(true);
    setError('');
    setSyncNotice('');
    try {
      const res = await studioApi.syncRosterMarkdown(projectId, {
        repoRoot: effectiveRepoRoot,
        direction: 'bidirectional',
      });
      setBots(res.bots || bots);
      setSyncNotice(
        res.conflicts.length
          ? `同步发现 ${res.conflicts.length} 处冲突，已保留双方内容，请检查后显式保存。`
          : `已双向同步 ${res.results.length} 份 .taskflow/bots/*.md 记忆文件。`,
      );
      await Promise.all([loadMessages(), loadMarkdown()]);
    } catch (err) {
      setError(reason(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveMarkdown() {
    if (!projectId || !activeBot || busy) return;
    setBusy(true);
    setError('');
    setSyncNotice('');
    try {
      const res = await studioApi.saveBotMarkdown(projectId, activeBot.botId, {
        ...(effectiveRepoRoot ? { repoRoot: effectiveRepoRoot } : {}),
        soulMarkdown: soulMd,
        memoryMarkdown: memoryMd,
      });
      setBots(res.bots || bots);
      setSyncNotice(
        res.ignoredForbiddenKeys?.length
          ? `已保存（安全策略已忽略受限字段：${res.ignoredForbiddenKeys.join(', ')}）。`
          : `已保存 ${activeBot.botId}.SOUL.md 与 ${activeBot.botId}.MEMORY.md。`,
      );
      await loadMessages();
    } catch (err) {
      setError(reason(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rb-panel" data-testid="resident-bots-panel">
      <div className="rb-head">
        <div className="rb-head-title">
          <Users size={15} />
          <span>项目常驻班底</span>
          {board.openTickets.length > 0 && (
            <span className="rb-chip is-blocked">待裁决 {board.openTickets.length}</span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          {effectiveRepoRoot && (
            <button
              type="button"
              className="minor"
              onClick={() => void handleSyncMarkdown()}
              disabled={busy}
              title="与仓库 .taskflow/bots/*.md 执行三方双向同步"
            >
              <FileText size={13} />
              同步 MD
            </button>
          )}
          <button type="button" className="minor" onClick={() => void loadRoster()} disabled={busy}>
            <RefreshCw size={13} />
            刷新
          </button>
        </div>
      </div>

      <div className="rb-subtabs">
        <button
          type="button"
          className={`rb-subtab ${subtab === 'group' ? 'is-active' : ''}`}
          onClick={() => setSubtab('group')}
        >
          <MessagesSquare size={12} style={{ verticalAlign: '-2px', marginRight: 3 }} />
          群聊协作室
        </button>
        <button
          type="button"
          className={`rb-subtab ${subtab === 'roster' ? 'is-active' : ''}`}
          onClick={() => setSubtab('roster')}
        >
          单席直聊（{bots.length}）
        </button>
        <button
          type="button"
          className={`rb-subtab ${subtab === 'markdown' ? 'is-active' : ''}`}
          onClick={() => setSubtab('markdown')}
        >
          SOUL / MEMORY
        </button>
        <button
          type="button"
          className={`rb-subtab ${subtab === 'hub' ? 'is-active' : ''}`}
          onClick={() => setSubtab('hub')}
        >
          主管裁决（{board.openTickets.length}）
        </button>
      </div>

      {error && <div className="rb-error">{error}</div>}
      {syncNotice && <div className="rb-seat-meta" style={{ padding: '4px 10px' }}>{syncNotice}</div>}

      {subtab === 'group' ? (
        <BotGroupRoom projectId={projectId} bots={bots} onComposeFeedback={onComposeFeedback} />
      ) : subtab === 'markdown' ? (
        <div className="rb-md-box">
          <div className="rb-roster-grid">
            {bots.map(bot => (
              <button
                key={bot.botId}
                type="button"
                className={`rb-seat-card ${activeBot?.botId === bot.botId ? 'is-selected' : ''}`}
                onClick={() => setSelectedBotId(bot.botId)}
              >
                <span className="rb-seat-name">{bot.displayName}</span>
                <span className="rb-seat-meta">.taskflow/bots/{bot.botId}.*.md</span>
              </button>
            ))}
          </div>
          {activeBot && (
            <div className="rb-md-editor">
              <label className="rb-seat-meta">
                {activeBot.botId}.SOUL.md（人格与专长；不可修改执行器权限或预算）
                <textarea
                  aria-label="SOUL.md 内容"
                  value={soulMd}
                  onChange={e => setSoulMd(e.target.value)}
                  rows={6}
                  disabled={busy}
                />
              </label>
              <label className="rb-seat-meta">
                {activeBot.botId}.MEMORY.md（长期决策、契约与踩坑条目）
                <textarea
                  aria-label="MEMORY.md 内容"
                  value={memoryMd}
                  onChange={e => setMemoryMd(e.target.value)}
                  rows={8}
                  disabled={busy}
                />
              </label>
              <div className="rb-composer-actions">
                <button type="button" className="minor" onClick={() => void handleSaveMarkdown()} disabled={busy}>
                  <Save size={12} />
                  保存并同步
                </button>
              </div>
            </div>
          )}
        </div>
      ) : subtab === 'roster' ? (
        <>
          <div className="rb-roster-grid">
            {bots.map(bot => {
              const badge = sessionBadge(bot);
              return (
                <button
                  key={bot.botId}
                  type="button"
                  className={`rb-seat-card ${activeBot?.botId === bot.botId ? 'is-selected' : ''}`}
                  onClick={() => setSelectedBotId(bot.botId)}
                >
                  <div className="rb-seat-row">
                    <span className="rb-seat-name">{bot.displayName}</span>
                    <span className={`rb-chip ${bot.status === 'blocked' ? 'is-blocked' : ''}`}>
                      {seatStatusLabel(bot.status)}
                    </span>
                  </div>
                  <div className="rb-seat-row">
                    <span className={`rb-chip ${badge.tone}`}>{badge.text}</span>
                    <span className="rb-seat-meta">记忆 {bot.memoryCount}</span>
                  </div>
                  <div className="rb-seat-meta">{bot.modulePaths.join(', ')}</div>
                </button>
              );
            })}
          </div>

          {activeBot && (
            <div className="rb-chat-box">
              <div className="rb-chat-bar">
                <span>
                  <strong>{activeBot.displayName}</strong> · {activeBot.specialty}
                </span>
                <button
                  type="button"
                  className="minor"
                  onClick={() => void handleHandoff()}
                  disabled={busy}
                  title="把当前决策蒸馏写入长期记忆，并清理旧线程防上下文腐化"
                >
                  <RotateCcw size={12} />
                  换班蒸馏（{activeBot.handoffCount}）
                </button>
              </div>

              <div className="rb-messages">
                {memories.length > 0 && (
                  <details>
                    <summary>已挂载长期记忆（{memories.length} 条）</summary>
                    {memories.slice(0, 6).map(m => (
                      <div key={m.id} className="rb-seat-meta">
                        [{m.category}] {m.title}：{m.content}
                      </div>
                    ))}
                  </details>
                )}
                {messages.length === 0 ? (
                  <div className="rb-seat-meta">
                    暂无对话记录。你可以直接给「{activeBot.displayName}」下达指令、记录约束，或勾选调用模型直聊。
                  </div>
                ) : (
                  messages.map(msg => (
                    <div
                      key={msg.id}
                      className={`rb-msg ${msg.sender === 'user' ? 'is-user' : ''} ${msg.sender === 'supervisor' ? 'is-supervisor' : ''}`}
                    >
                      <div className="rb-msg-head">
                        {msg.sender === 'user' ? '你' : msg.sender}
                      </div>
                      {msg.content}
                    </div>
                  ))
                )}
              </div>

              <div className="rb-composer">
                <textarea
                  aria-label="发给常驻成员的消息"
                  value={prompt}
                  onChange={e => setPrompt(e.target.value)}
                  placeholder={`直接对「${activeBot.displayName}」提问、交办修改或沉淀模块规范…`}
                  disabled={busy}
                />
                <div className="rb-composer-actions">
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
                    <input
                      type="checkbox"
                      checked={callModel}
                      onChange={e => setCallModel(e.target.checked)}
                    />
                    <span>确认调用模型回复（不勾选则仅记录为离线指令）</span>
                  </label>
                  <button type="button" className="minor" onClick={() => void handleSend()} disabled={busy || !prompt.trim()}>
                    <Send size={12} />
                    {callModel ? '发送并回复' : '记录指令'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      ) : (
        <div className="rb-board">
          <div>
            <strong>待主管裁决工单（Hub-and-Spoke）</strong>
            <div className="rb-seat-meta">成员遇阻塞或契约冲突时上报给主管，由主管统一裁决并唤醒受影响成员。</div>
          </div>
          {board.openTickets.length === 0 ? (
            <div className="rb-seat-meta">当前无未裁决的阻塞工单。</div>
          ) : (
            board.openTickets.map(ticket => (
              <div key={ticket.id} className="rb-ticket">
                <div className="rb-seat-row">
                  <strong>{ticket.fromRole} → 主管</strong>
                  <span className="rb-chip is-blocked">{ticket.kind}</span>
                </div>
                <div>{ticket.body}</div>
                <textarea
                  aria-label={`裁决工单 ${ticket.id}`}
                  value={rulingDrafts[ticket.id] || ''}
                  onChange={e => setRulingDrafts(prev => ({ ...prev, [ticket.id]: e.target.value }))}
                  placeholder="输入主管裁决与契约更新结论，提交后自动写入项目记忆并唤醒成员…"
                  disabled={busy}
                />
                <button
                  type="button"
                  className="minor"
                  onClick={() => void handleAdjudicate(ticket.id)}
                  disabled={busy || !(rulingDrafts[ticket.id] || '').trim()}
                >
                  <ShieldCheck size={13} />
                  提交裁决并唤醒成员
                </button>
              </div>
            ))
          )}

          {board.answeredTickets.length > 0 && (
            <div>
              <strong>已裁决记录（{board.answeredTickets.length}）</strong>
              {board.answeredTickets.slice(-5).map(ticket => (
                <div key={ticket.id} className="rb-ticket" style={{ marginTop: 6 }}>
                  <div className="rb-seat-meta">{ticket.fromRole} · {ticket.id}</div>
                  <div>原问题：{ticket.body}</div>
                  <div>裁决：{ticket.replyBody}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
