import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, LockKeyhole, SlidersHorizontal, Terminal, X } from 'lucide-react';
import type { ModelCatalog } from '../bridge';
import { limits, type Brief, type Environment, type QuickChat } from './quick';

const roles: Record<string, string> = { lead: '主 Agent', spec: '研究', planning: '分析', review: '复核' };
function RuntimeProbe({ quick }: { quick: QuickChat }) {
  const [busy, setBusy] = useState(false);
  const [result, save] = useState<Environment>();
  const [error, showError] = useState('');
  const inspect = async () => {
    setBusy(true);
    save(undefined);
    showError('');
    try {
      save(await quick.inspect());
    } catch {
      showError('检查未完成，请重试。');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="runtimeProbe">
      <button type="button" onClick={() => void inspect()} disabled={busy}>
        {busy ? '正在检查…' : result ? '重新检查' : '检查运行环境'}
      </button>
      <small role="status">
        {error ||
          result?.reason ||
          (result
            ? [
                'Node ' + result.node,
                result.python ? 'Python ' + result.python : '未检测到 Python',
                result.packages?.join('、'),
              ]
                .filter(Boolean)
                .join(' · ')
            : '只检查本机，不调用模型')}
      </small>
    </div>
  );
}
function provider(target: Brief['targets'][number], catalog: ModelCatalog | null) {
  if (target.api) {
    const entry = catalog?.providers.find((p) => p.id === target.targetId);
    const url = target.targetId === 'env' ? catalog?.environment.baseUrl : entry?.baseUrl;
    const host = url && URL.canParse(url) ? new URL(url).host : '';
    return [entry?.name, host || (!entry?.name && '环境默认'), 'API'].filter(Boolean).join(' ');
  }
  const cli = catalog?.localClis.find((c) => c.id === target.targetId)?.name || target.targetId;
  return cli + (target.executor === 'native' ? ' 原生' : ' 托管');
}
function recipients(info: Brief, catalog: ModelCatalog | null) {
  return [...new Set(info.targets.map((t) => provider(t, catalog)))].join('、');
}
type Props = {
  quick: QuickChat;
  catalog: ModelCatalog | null;
  disabled: boolean;
  custom: () => void;
  canReview: boolean;
};
export function ChatOptions({ quick, catalog, disabled, custom, canReview }: Props) {
  const [open, show] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const info = quick.brief;
  useEffect(() => {
    if (!open) return;
    const el = panel.current!;
    const position = () => {
      const rect = ref.current?.getBoundingClientRect();
      if (!rect) return;
      el.style.left = Math.max(12, Math.min(rect.left - 20, innerWidth - el.offsetWidth - 12)) + 'px';
      el.style.top =
        Math.max(12, Math.min(innerHeight - el.offsetHeight - 12, rect.top - el.offsetHeight - 8)) + 'px';
    };
    function outside(event: MouseEvent) {
      if (!ref.current?.contains(event.target as Node) && !el.contains(event.target as Node)) show(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        show(false);
        ref.current?.focus();
      }
    }
    const obs = new ResizeObserver(position);
    position();
    obs.observe(el);
    el.querySelector('button')?.focus({ preventScroll: true });
    window.addEventListener('resize', position);
    document.addEventListener('mousedown', outside);
    window.addEventListener('keydown', escape, true);
    return () => {
      obs.disconnect();
      window.removeEventListener('resize', position);
      document.removeEventListener('mousedown', outside);
      window.removeEventListener('keydown', escape, true);
    };
  }, [open]);
  return (
    <>
      <button
        type="button"
        ref={ref}
        aria-label="本轮设置"
        title="用量、权限和详细验收"
        className="chatOptionsBtn"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => show(!open)}
      >
        {info?.readOnly ? <LockKeyhole /> : <SlidersHorizontal />}
        {info?.readOnly ? '只读' : ''}
      </button>
      {open &&
        createPortal(
          <div className="deskPopover chatOptions" ref={panel} role="dialog" aria-label="本轮设置">
            <header>
              <strong>本轮设置</strong>
              <button
                aria-label="关闭本轮设置"
                onClick={() => {
                  show(false);
                  ref.current?.focus();
                }}
              >
                <X />
              </button>
            </header>
            <p>每次发送的默认上限 · 自动保存</p>
            <div className="chatLimits">
              {limits.map((n) => (
                <button key={n} onClick={() => quick.changeLimit(n)} aria-pressed={quick.cap === n}>
                  {n} 次
                </button>
              ))}
            </div>
            <small>按托管请求或原生回合计数，所有协作者共用。原生回合可能包含多次推理。</small>
            {quick.pending ? (
              <p>正在回答上一条提问，沿用原任务的权限和验收条件。</p>
            ) : (
              <div className="chatSwitches">
                <button aria-pressed={quick.readOnly} onClick={() => quick.toggleReadOnly(!quick.readOnly)}>
                  <LockKeyhole />
                  只读分析，不生成文件 {quick.readOnly && <Check />}
                </button>
                <button aria-pressed={quick.workers} onClick={() => quick.toggleWorkers(!quick.workers)}>
                  <SlidersHorizontal />
                  需要时分派子任务 {quick.workers && <Check />}
                </button>
                <button aria-pressed={quick.execute} onClick={() => quick.toggleExecute(!quick.execute)}>
                  <Terminal /> 断网副本中运行程序和测试 {quick.execute && <Check />}
                </button>
                {quick.execute && <RuntimeProbe quick={quick} />}
              </div>
            )}
            {info && !info.workers && quick.workers && !quick.pending && (
              <small>部分协作者暂不可用，本轮仅由主 Agent 处理。</small>
            )}
            {info && (
              <div className="chatRecipients">
                {info.targets.map((t) => (
                  <div key={t.role}>
                    <b>{roles[t.role]}</b>
                    <span>
                      {provider(t, catalog)} · {t.model}
                      {t.reasoningEffort ? ' · ' + t.reasoningEffort : ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <small>
              任务、上下文和读到的内容会发送给上述服务。原目录只读。{info?.compute ? '可在隔离环境计算。' : ''}
              {info?.contribute ? '协作者可交候选稿。' : ''}
              {!!info?.servers.length && '已启用 ' + info.servers.join('、') + '，外部操作仍要逐次确认。'}
            </small>
            {!quick.pending && (
              <button
                className="chatReview"
                disabled={!canReview}
                onClick={() => {
                  show(false);
                  custom();
                }}
              >
                <span>
                  本次单独确认
                  <small>
                    {canReview ? '指定验收条件、调整权限或启用 MCP' : '输入任务后可设置验收条件或启用 MCP'}
                  </small>
                </span>
                <ChevronRight />
              </button>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
export function SendNotice({ quick, catalog }: Pick<Props, 'quick' | 'catalog'>) {
  const info = quick.brief;
  if (!info)
    return (
      <span id="send-notice" className="quickNotice">
        {quick.issue ? '未发送' : '正在检查模型…'}
      </span>
    );
  const receivers = recipients(info, catalog);
  const api = info.targets.some((t) => t.api);
  const verb = info.remaining ? '沿用剩余' : '发送即授权最多';
  return (
    <span
      id="send-notice"
      className={'quickNotice' + (api ? ' usesApi' : '')}
      title={
        '任务、上下文和读取内容将交给 ' +
        receivers +
        '。' +
        (api ? 'API 可能产生费用。' : '') +
        (info.execute ? '允许在断网副本运行程序，原目录只读。' : '不运行程序。') +
        '按请求或原生回合计数。'
      }
    >
      <span className="quickProviders">{receivers}</span>
      {api && <b>可能计费</b>}
      {info.execute && <Terminal className="runEnabled" aria-label="允许在副本中运行程序" />}
      <span>
        {verb} {info.allowance} 次
      </span>
    </span>
  );
}
export function MissingModel({
  quick,
  catalog,
  settings,
  refresh,
  chooseCodex,
}: {
  quick: QuickChat;
  catalog: ModelCatalog | null;
  settings: () => void;
  refresh: () => void;
  chooseCodex: () => void;
}) {
  if (!quick.issue) return null;
  const codex = catalog?.localClis.some((c) => c.id === 'codex-local' && c.configured);
  const modelIssue = /模型|CLI|服务|配置|登录|账号/.test(quick.issue);
  const message =
    /有研发角色未配置|所选模型尚未配置/.test(quick.issue) && !quick.pending
      ? '选择一个可用模型，或在本机登录 Codex 后点「重新检查」。'
      : quick.issue;
  return (
    <div className="quickError" role="alert">
      <span>{message}</span>
      {codex && modelIssue && !quick.pending && <button onClick={chooseCodex}>使用本机 Codex</button>}
      {modelIssue && <button onClick={settings}>模型设置</button>}
      <button onClick={modelIssue ? refresh : quick.retry}>重新检查</button>
    </div>
  );
}
