import { useCallback, useEffect, useMemo, useState } from 'react';
import { AtSign, BookmarkPlus, Bot, MessageSquarePlus, RefreshCw, Send, Sparkles, Users } from 'lucide-react';
import { formatTime, studioApi } from '../studio/api';
import type { BotGroupMessage, ResidentBotSeat } from '../studio/types';
import { reason } from './bridge';
import './bot-group-room.css';

export function BotGroupRoom({
  projectId,
  bots: initialBots,
  onComposeFeedback,
}: {
  projectId: string;
  bots: ResidentBotSeat[];
  onComposeFeedback?: (formattedPrompt: string) => void;
}) {
  const [bots, setBots] = useState<ResidentBotSeat[]>(initialBots);
  const [messages, setMessages] = useState<BotGroupMessage[]>([]);
  const [selectedMentions, setSelectedMentions] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [callModel, setCallModel] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (initialBots.length) setBots(initialBots);
  }, [initialBots]);

  const loadRoom = useCallback(async () => {
    if (!projectId) return;
    setError('');
    try {
      const res = await studioApi.getBotGroupRoom(projectId, 'default');
      setBots(res.bots || initialBots);
      setMessages(res.messages || []);
    } catch (err) {
      setError(reason(err));
    }
  }, [projectId, initialBots]);

  useEffect(() => {
    void loadRoom();
  }, [loadRoom]);

  const mentionSuggestions = useMemo(() => {
    const match = /@([^\s@]*)$/u.exec(draft);
    if (!match) return null;
    const q = match[1].toLowerCase();
    const list = [
      { id: 'all', label: '全体成员接力', sub: '按顺序全员发言' },
      ...bots.map(b => ({ id: b.botId, label: b.displayName, sub: b.specialty || b.role })),
    ];
    return list.filter(item => !q || item.id.toLowerCase().includes(q) || item.label.toLowerCase().includes(q));
  }, [draft, bots]);

  const toggleMention = (botId: string) => {
    setSelectedMentions(prev => (prev.includes(botId) ? prev.filter(id => id !== botId) : [...prev, botId]));
  };

  const insertMentionToken = (id: string, label: string) => {
    setDraft(prev => prev.replace(/@([^\s@]*)$/u, `@${id === 'all' ? '全体' : label} `));
    if (id === 'all') setSelectedMentions(bots.map(b => b.botId));
    else if (!selectedMentions.includes(id)) setSelectedMentions(prev => [...prev, id]);
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await studioApi.postBotGroupChat(projectId, {
        prompt: text,
        mentions: selectedMentions,
        confirmed: callModel,
        recordOnly: !callModel,
        roomId: 'default',
      });
      setMessages(res.messages || []);
      setBots(res.bots || bots);
      setDraft('');
      setNotice(
        callModel
          ? `已完成 ${res.replies.length} 席常驻成员接力回复。`
          : '已记录群聊讨论（未调用模型；勾选下方“确认调用模型接力回复”可触发多席联动）。',
      );
    } catch (err) {
      setError(reason(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDistill = async () => {
    if (busy || messages.length === 0) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await studioApi.distillBotGroup(projectId, {
        roomId: 'default',
        title: `群聊决议 · ${new Date().toLocaleDateString('zh-CN')}`,
        category: 'adr',
      });
      setNotice(`已沉淀为项目长期记忆（${res.memory.id}），后续开发与审查将自动召回。`);
    } catch (err) {
      setError(reason(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTurnIntoTask = () => {
    if (!onComposeFeedback || messages.length === 0) return;
    const recent = messages.slice(-6).map(m => `- ${m.senderName}：${m.content.slice(0, 260)}`).join('\n');
    onComposeFeedback(`请基于以下常驻班底群聊讨论结论推进实现或修改：\n\n${recent}`);
  };

  return (
    <div className="bgr-room" data-testid="bot-group-room">
      <div className="bgr-members">
        <span className="bgr-members-label">
          <AtSign size={12} /> 点名席位：
        </span>
        <button
          type="button"
          className={`bgr-member-pill${selectedMentions.length === bots.length && bots.length > 0 ? ' is-selected' : ''}`}
          onClick={() => setSelectedMentions(selectedMentions.length === bots.length ? [] : bots.map(b => b.botId))}
        >
          <Users size={11} /> @全体 ({bots.length})
        </button>
        {bots.map(bot => {
          const active = selectedMentions.includes(bot.botId);
          return (
            <button
              key={bot.botId}
              type="button"
              className={`bgr-member-pill${active ? ' is-selected' : ''}`}
              title={`${bot.displayName} · ${bot.specialty}`}
              onClick={() => toggleMention(bot.botId)}
            >
              <Bot size={11} />
              <span>@{bot.displayName}</span>
            </button>
          );
        })}
        <button type="button" className="bgr-refresh" title="刷新群聊" onClick={() => void loadRoom()}>
          <RefreshCw size={12} />
        </button>
      </div>

      {error && <div className="rb-error">{error}</div>}
      {notice && <div className="bgr-notice">{notice}</div>}

      <div className="bgr-feed">
        {messages.length === 0 ? (
          <div className="bgr-empty">
            <Sparkles size={20} />
            <strong>多 Agent 群聊协作室已就绪</strong>
            <p>
              点击上方席位或在输入框键入 <code>@</code> 点名指定成员（如 <code>@架构师 @独立测试</code>），
              成员会按顺序读取彼此发言并接力讨论。讨论结束后可一键沉淀为长期记忆或转为开发任务。
            </p>
          </div>
        ) : (
          messages.map(msg => {
            const isUser = msg.senderType === 'user';
            return (
              <div key={msg.id} className={`bgr-msg${isUser ? ' is-user' : ' is-bot'}`}>
                <div className="bgr-msg-head">
                  <strong>{msg.senderName}</strong>
                  {!isUser && <span className="bgr-role-chip">{msg.senderId}</span>}
                  {msg.mentions.length > 0 && (
                    <span className="bgr-mentions">
                      → {msg.mentions.map(id => `@${bots.find(b => b.botId === id)?.displayName || id}`).join(' ')}
                    </span>
                  )}
                  <small>{formatTime(msg.createdAt)}</small>
                </div>
                <div className="bgr-msg-body">{msg.content}</div>
              </div>
            );
          })
        )}
      </div>

      <div className="bgr-composer">
        {mentionSuggestions && mentionSuggestions.length > 0 && (
          <div className="bgr-mention-pop" role="listbox" aria-label="点名补全">
            {mentionSuggestions.map(s => (
              <button
                key={s.id}
                type="button"
                className="bgr-mention-opt"
                onClick={() => insertMentionToken(s.id, s.label)}
              >
                <strong>@{s.label}</strong>
                <small>{s.sub}</small>
              </button>
            ))}
          </div>
        )}
        <textarea
          rows={2}
          aria-label="群聊消息"
          value={draft}
          onChange={e => setDraft(e.target.value)}
          placeholder="输入 @架构师 @独立测试 提问或组织方案评审（Enter 发送，Shift+Enter 换行）…"
          disabled={busy}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
        <div className="bgr-composer-bar">
          <label className="bgr-check">
            <input type="checkbox" checked={callModel} onChange={e => setCallModel(e.target.checked)} />
            <span>确认调用模型接力回复</span>
          </label>
          <div className="bgr-bar-right">
            {messages.length > 0 && (
              <>
                <button type="button" className="minor" disabled={busy} onClick={() => void handleDistill()} title="写入项目长期记忆 SQLite">
                  <BookmarkPlus size={12} /> 沉淀记忆
                </button>
                {onComposeFeedback && (
                  <button type="button" className="minor" disabled={busy} onClick={handleTurnIntoTask} title="将群聊决议带入主对话发起开发">
                    <MessageSquarePlus size={12} /> 转为任务
                  </button>
                )}
              </>
            )}
            <button type="button" className="minor isPrimary" disabled={busy || !draft.trim()} onClick={() => void handleSend()}>
              <Send size={12} /> {callModel ? '发送并接力' : '记录发言'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
