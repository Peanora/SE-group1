import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowUpRight, X } from 'lucide-react';
import type { AgentTurn } from './session';

const numbers = new Intl.NumberFormat('zh-CN');
const short = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const statuses: Record<string, string> = {
  running: '执行中',
  paused: '已暂停',
  failed: '未完成',
  limited: '用量已到上限',
  interrupted: '已中断',
  stopped: '已停止',
  approval: '待确认',
  handed: '已转入开发流程',
  ready: '待继续后续工作',
  invalidated: '验收已变化',
  question: '待补充',
};

function summarize(turns: AgentTurn[]) {
  const calls = turns.flatMap((t) => t.calls);
  let inputs = 0,
    outputs = 0,
    cached = 0,
    unknown = 0,
    cacheReceipts = 0;
  for (const call of calls) {
    if (call.unknown) unknown++;
    if (call.cachedInputTokens != null) {
      cacheReceipts++;
      cached += call.cachedInputTokens;
    }
    inputs += call.inputTokens ?? 0;
    outputs += call.outputTokens ?? 0;
  }
  return {
    count: calls.length,
    inputs,
    outputs,
    cached,
    unknown,
    cacheReceipts,
    native: calls.filter((c) => c.executor === 'native').length,
  };
}
function outcome(t: AgentTurn) {
  if (t.status !== 'completed') return statuses[t.status] || '待核对';
  const count = new Set(t.files.map((f) => f.path)).size;
  return count ? count + ' 份成果' : t.publication ? '离线作品' : '已回复';
}

export function ActivityButton({ turns }: { turns: AgentTurn[] }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const stats = summarize(turns);
  const last = turns.at(-1);
  const total = stats.inputs + stats.outputs;
  const running = last?.status === 'running';
  useEffect(() => {
    const dialog = ref.current;
    if (open) dialog?.showModal();
    return () => dialog?.close();
  }, [open]);
  function visit(id: string) {
    setOpen(false);
    const el = document.getElementById('turn-' + id);
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollIntoView({ block: 'start', behavior: 'smooth' });
      el.querySelector('summary')?.focus({ preventScroll: true });
    });
  }
  return (
    <>
      <button
        className="agentMeter"
        title="会话记录与用量"
        aria-label="会话记录与用量"
        onClick={() => setOpen(true)}
      >
        <Activity />
        <span>
          {running
            ? last.calls.length + '/' + last.limit
            : total
              ? short.format(total)
              : stats.count
                ? '待回执'
                : '用量'}
        </span>
      </button>
      {open && (
        <dialog
          className="agentDetail agentActivity"
          ref={ref}
          onCancel={() => setOpen(false)}
          aria-label="会话记录与用量"
        >
          <header>
            <strong>会话记录与用量</strong>
            <span className="grow" />
            <button title="关闭" onClick={() => setOpen(false)}>
              <X />
            </button>
          </header>
          <div className="agentNumbers">
            <div>
              <span>本会话请求</span>
              <strong>{stats.count}</strong>
            </div>
            <div>
              <span>已知输入</span>
              <strong>{numbers.format(stats.inputs)}</strong>
            </div>
            <div>
              <span>已知输出</span>
              <strong>{numbers.format(stats.outputs)}</strong>
            </div>
            <div>
              <span>其中缓存输入</span>
              <strong>{stats.cacheReceipts ? numbers.format(stats.cached) : '—'}</strong>
            </div>
          </div>
          <p>
            统计当前显示的 {turns.length} 轮通用任务，包含子任务。托管请求 {stats.count - stats.native}{' '}
            次，原生回合 {stats.native} 次。输入与输出按服务回执累计，单位为 token。原生回合内部请求数不可见。
          </p>
          {stats.unknown > 0 && (
            <p className="agentMissing">有 {stats.unknown} 次请求的用量回执不完整，已计入授权次数。</p>
          )}
          <div className="agentActivityList">
            {[...turns].reverse().map((t) => (
              <button key={t.id} onClick={() => visit(t.id)}>
                <strong>{t.goal}</strong>
                <span>
                  {outcome(t)} · {t.calls.length} 次请求 · {t.workersLog.length} 个子任务
                </span>
                <small>
                  {new Date(t.created).toLocaleString('zh-CN', {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </small>
                <ArrowUpRight />
              </button>
            ))}
          </div>
          {!turns.length && (
            <p>发送任务前可确认模型和授权次数。开始后，这里可以回到对应的答复、文件和检查记录。</p>
          )}
        </dialog>
      )}
    </>
  );
}
