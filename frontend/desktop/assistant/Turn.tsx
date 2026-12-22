import { useState, useRef, useEffect } from 'react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  Code2,
  Copy,
  Download,
  FileText,
  FolderOpen,
  GitBranch,
  Image,
  LoaderCircle,
  MonitorPlay,
  PanelRight,
  Pause,
  Play,
  Quote,
  Square,
  Users,
  X,
} from 'lucide-react';
import { HanserMark } from '../HanserMark';
import { MarkdownBody } from '../MarkdownBody';
import { Elapsed } from '../RunActivity';
import { reason, shortModelName } from '../bridge';
import { agentCall, type AgentTurn, type FileItem } from './session';
import { Evidence } from './Evidence';
import { Development } from './Development';
import { Attachments } from './Attachments';

function decodeLink(path: string) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const states: Record<string, string> = {
  running: '思考与执行中',
  approval: '等待确认',
  handed: '已在后台执行',
  ready: '等待继续',
  invalidated: '状态已更新',
  completed: '已完成',
  question: '等待回复',
  paused: '已暂停',
  failed: '未完成',
  limited: '已达单轮上限',
  stopped: '已停止',
  interrupted: '运行中断',
  unknown: '回执不明',
  sent: '已发出',
};

const size = (n: number) => (n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB');

const externalState: Record<string, string> = {
  pending: '等待确认',
  sent: '已发送',
  unknown: '回执不明',
  received: '收到回执',
  declined: '未批准',
  error: '工具异常',
};

function buildCompactActivityLabel(turn: AgentTurn): string {
  const routeCount = turn.routes?.length ?? 0;
  const workerCount = turn.workersLog.length;
  const stepCount = turn.steps.length;
  const runCount = turn.runs?.length ?? 0;
  const parts: string[] = [];
  if (routeCount > 0) parts.push(`${routeCount} 项任务`);
  else if (workerCount > 0) parts.push(`${workerCount} 个协作者`);
  else if (stepCount > 0) parts.push(`${stepCount} 步工具调用`);
  if (runCount > 0) parts.push(`${runCount} 次运行`);
  if (turn.files.length > 0) {
    const fileCount = new Set(turn.files.map((f) => f.path)).size;
    parts.push(`${fileCount} 个文件`);
  }
  return parts.join(' · ') || states[turn.status] || '执行记录';
}

type Props = {
  turn: AgentTurn;
  disabled: boolean;
  control: (verb: string) => void;
  resume: () => void;
  reply?: (text: string) => void;
  resumeLabel?: string;
  materials: (id: string) => void;
  develop: (turn: AgentTurn) => void;
  refresh: () => void;
  error: (message: string) => void;
  onInspectInPane?: (path: string) => void;
  onOpenGraph?: () => void;
  onQuoteReply?: (quoted: string) => void;
};
type Sheet = { name: string; rows: string[][]; count: number };
type View = { title: string; text?: string; url?: string; truncated?: boolean; sheets?: Sheet[] };

function GridPreview({ sheets }: { sheets: Sheet[] }) {
  const [selected, select] = useState(0);
  const table = sheets[selected];
  return (
    <section className="agentGrid">
      <nav>
        {sheets.map(({ name, count }, i) => (
          <button aria-pressed={selected === i} key={i} onClick={() => select(i)}>
            {name} · {count} 行
          </button>
        ))}
      </nav>
      <div>
        <table>
          <thead>
            <tr>
              {table.rows[0]?.map((cell, i) => (
                <th key={i} scope="col">
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.slice(1).map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Detail({ data, close }: { data: View; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);
  return (
    <dialog ref={ref} className="agentDetail" aria-label={data.title} onCancel={close}>
      <header>
        <strong>{data.title}</strong>
        <span className="grow" />
        {data.text && (
          <button title="复制内容" onClick={() => void navigator.clipboard.writeText(data.text!)}>
            <Copy />
          </button>
        )}
        <button title="关闭预览" onClick={close}>
          <X />
        </button>
      </header>
      {data.url ? (
        <img alt={data.title} src={data.url} />
      ) : data.sheets ? (
        <GridPreview sheets={data.sheets} />
      ) : (
        <pre>{data.text}</pre>
      )}
      {data.truncated && <p className="agentClip">仅显示部分内容，导出文件保留完整数据。</p>}
    </dialog>
  );
}

function TextGoal({ text }: { text: string }) {
  return (
    <div className="user sourceText">
      {text.length > 900 ? (
        <details>
          <summary>{text.slice(0, 100)}…</summary>
          {text}
        </details>
      ) : (
        text
      )}
    </div>
  );
}

function CompactProcessDrawer({
  turn,
  look,
  onOpenGraph,
}: {
  turn: AgentTurn;
  look: (verb: string, title: string, args: object) => void;
  onOpenGraph?: () => void;
}) {
  const busy = turn.status === 'running';
  const summaryLabel = buildCompactActivityLabel(turn);
  const hasEvidence = Boolean(
    (turn.routes?.length ?? 0) > 0 ||
      (turn.runs?.length ?? 0) > 0 ||
      turn.workersLog.some((w) => (w.runs?.length ?? 0) > 0) ||
      (turn.verification?.proofs?.length ?? 0) > 0,
  );

  return (
    <details className="agentTrace isCompact">
      <summary>
        <ChevronRight />
        {busy ? (
          <LoaderCircle className="agentSpin" />
        ) : turn.status === 'completed' ? (
          <Check />
        ) : (
          <AlertCircle />
        )}
        <span>{summaryLabel}</span>
        {onOpenGraph && (
          <button
            type="button"
            className="traceGraphLink"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onOpenGraph();
            }}
          >
            <GitBranch />
            查看编排图
          </button>
        )}
      </summary>

      <div className="traceDrawerBody">
        {turn.steps.map((s) => (
          <div key={s.id} className={'agentStep ' + s.status}>
            <i />
            <b>{s.title}</b>
            <small>{s.agent}</small>
            <span>{s.detail}</span>
          </div>
        ))}

        {turn.workersLog.length > 0 && (
          <div className="agentWorkers">
            {turn.workersLog.map((worker) => (
              <details key={worker.id} className={'workerDepth' + worker.depth}>
                <summary>
                  <Users />
                  {worker.name}
                  <small>
                    {states[worker.status] ?? worker.status} · {worker.used ?? 0}/{worker.allowance} 次
                  </small>
                </summary>
                <p>{turn.routes?.find((r) => r.workerId === worker.id)?.goal ?? worker.goal}</p>
                {worker.verdict && (
                  <p className={worker.verdict.accept ? '' : 'runError'}>
                    <strong>{worker.verdict.accept ? '复核通过' : '退回修改'}</strong>　{worker.verdict.reason}
                  </p>
                )}
                {worker.answer &&
                  worker.answer !== worker.verdict?.reason &&
                  worker.verdict?.accept !== false && <MarkdownBody text={worker.answer} />}
                {worker.files.map((f) => (
                  <button key={f.id} onClick={() => look('artifact', f.path, { fileId: f.id })}>
                    <FileText />
                    {f.path} v{f.version}
                  </button>
                ))}
              </details>
            ))}
          </div>
        )}

        {hasEvidence && <Evidence turn={turn} inspect={(codeHash) => look('script', '临时程序', { codeHash })} />}

        {turn.extensionsLog.map((op, i) => (
          <p key={i} title={op.argumentHash}>
            {op.server} / {op.name}　{externalState[op.status]}
          </p>
        ))}

        {turn.calculations.map((c, i) => (
          <button key={i} onClick={() => look('script', '隔离计算 ' + (i + 1), { codeHash: c.codeHash })}>
            <Code2 /> 查看计算脚本 {i + 1}
          </button>
        ))}

        {turn.calls.length > 0 && (
          <details>
            <summary>模型用量（{turn.calls.length} 次调用）</summary>
            {turn.calls.map((item, i) => (
              <p key={i}>
                {item.agent} · {shortModelName(item.actualModel || item.model)}
                {' · '}
                {item.unknown
                  ? '用量未知'
                  : `${item.inputTokens ?? 0} in / ${item.outputTokens ?? 0} out`}
              </p>
            ))}
          </details>
        )}
      </div>
    </details>
  );
}

function ConfirmExternal({
  request,
  decide,
}: {
  request: NonNullable<AgentTurn['pending']>;
  decide: (allow: boolean) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  function send(allow: boolean) {
    setBusy(true);
    void decide(allow).finally(() => setBusy(false));
  }
  return (
    <section className="agentDecision" role="group" aria-label="确认外部操作">
      <strong>
        是否允许{request.describe ? '从' : '连接'} {request.server}{' '}
        {request.describe ? '读取参数说明' : '调用'} {request.name}？
      </strong>
      <p>{request.destination}</p>
      <pre>{JSON.stringify(request.arguments, null, 2)}</pre>
      <p>服务将收到以上参数，可能修改外部数据或产生费用。3 分钟后自动拒绝。</p>
      <footer>
        <button disabled={busy} onClick={() => send(false)}>
          拒绝
        </button>
        <button disabled={busy} onClick={() => send(true)}>
          仅允许这一次
        </button>
      </footer>
    </section>
  );
}

export function Turn({
  turn,
  disabled,
  control,
  resume,
  reply,
  resumeLabel,
  materials,
  develop,
  refresh,
  error,
  onInspectInPane,
  onOpenGraph,
  onQuoteReply,
}: Props) {
  const [detail, display] = useState<View>();
  const [saved, setSaved] = useState('');
  const [copied, copy] = useState(false);
  const running = turn.status === 'running';
  const finished = turn.status === 'completed';
  const latest = [...new Map(turn.files.map((f) => [f.path, f])).values()];
  const firstCall = turn.calls[0];
  const call = <T,>(verb: string, extra: object = {}) =>
    agentCall<T>(turn.owner, verb, { id: turn.id, ...extra });
  const fail = (err: unknown) => error(reason(err));
  const look = (verb: string, title: string, args: object) =>
    void call<View>(verb, args)
      .then((result) => display({ ...result, title }))
      .catch(fail);

  function save(item?: FileItem) {
    void call<string | null>('export', { fileId: item?.id })
      .then((file) => {
        if (file) setSaved(file);
      })
      .catch(fail);
  }

  const hasProcessDetails =
    turn.steps.length > 0 ||
    turn.workersLog.length > 0 ||
    (turn.routes?.length ?? 0) > 0 ||
    (turn.runs?.length ?? 0) > 0 ||
    turn.calculations.length > 0 ||
    turn.extensionsLog.length > 0;

  const liveStep = turn.steps.at(-1);
  const liveStatusText = turn.pending
    ? '等待确认外部工具调用…'
    : turn.partial
      ? '正在回复…'
      : turn.publication?.active.length
        ? turn.publication.active.join('、')
        : liveStep?.title
          ? `${liveStep.title}${liveStep.detail ? ' · ' + liveStep.detail.slice(0, 72) : ''}`
          : '正在思考…';

  return (
    <article className="agentTurn" id={'turn-' + turn.id} data-status={turn.status}>
      <TextGoal text={turn.goal} />
      <Attachments
        files={turn.attachments.filter((f) => !turn.clarifications?.some((c) => c.files.includes(f.path)))}
      />

      {[...turn.steering, ...(turn.clarifications ?? [])]
        .sort((a, b) => a.time.localeCompare(b.time))
        .map((row, index) =>
          'text' in row ? (
            <div className="chatAddition" key={row.time + index}>
              <TextGoal text={row.text} />
              {running && <small>{row.delivered === 'current' ? '已收到补充' : '已排入下一步'}</small>}
            </div>
          ) : (
            <div className="chatClarification" key={row.time + index}>
              <div className="speaker">
                <HanserMark size={20} />
                <span>HANSER</span>
              </div>
              <MarkdownBody text={row.question} />
              <TextGoal text={row.reply} />
              <Attachments files={turn.attachments.filter((f) => row.files.includes(f.path))} />
            </div>
          ),
        )}

      <div className="speaker">
        <HanserMark size={20} />
        <span>HANSER</span>
        {firstCall && (
          <small className="speakerModel">{shortModelName(firstCall.actualModel || firstCall.model)}</small>
        )}
      </div>

      {/* Single quiet live status bar while running */}
      {running && (
        <div className="agentLive">
          <LoaderCircle className="agentSpin" />
          <span title={liveStatusText}>{liveStatusText}</span>
          <Elapsed since={turn.created} title="本轮用时" />
          {onOpenGraph && hasProcessDetails && (
            <button type="button" className="agentLiveLink" onClick={onOpenGraph}>
              <GitBranch />
              进度
            </button>
          )}
          <button type="button" disabled={disabled} title="暂停" onClick={() => control('pause')}>
            <Pause />
          </button>
          <button type="button" disabled={disabled} title="停止" onClick={() => control('stop')}>
            <Square />
          </button>
        </div>
      )}

      {turn.pending && running && (
        <ConfirmExternal
          key={turn.pending.id}
          request={turn.pending}
          decide={async (allow) => {
            try {
              await call('decide', { challenge: turn.pending!.id, allow });
            } catch (e) {
              fail(e);
            }
          }}
        />
      )}

      {/* Natural-language streaming or final Markdown response FIRST */}
      {running && turn.partial && (
        <div className="chatPreview isMarkdownStream" aria-label="正在生成的答复">
          <MarkdownBody text={turn.partial} />
        </div>
      )}

      {turn.answer && (
        <MarkdownBody
          text={turn.answer}
          fileLink={(path, label) => {
            const file =
              latest.find((f) => f.path === path) ?? latest.find((f) => f.path === decodeLink(path));
            if (!file || !finished) return undefined;
            if (/下载|导出|download/iu.test(label)) return () => save(file);
            if (turn.pages.some((p) => p.path === file.path))
              return () => void call('preview', { path: file.path }).catch(fail);
            return () => look('artifact', file.path, { fileId: file.id });
          }}
        />
      )}

      {reply && !!turn.choices?.length && (
        <div className="chatChoices" role="group" aria-label="建议回答">
          {turn.choices.map((value) => (
            <button
              key={value}
              disabled={disabled}
              title="填入回答，按 Enter 发送"
              onClick={() => reply(value)}
            >
              {value}
            </button>
          ))}
        </div>
      )}

      {turn.issue && (
        <div className="agentIssue">
          <AlertCircle />
          <span>{turn.issue}</span>
        </div>
      )}

      {/* Secondary collapsed process summary ONLY when tools/workers/routes ran */}
      {!running && hasProcessDetails && (
        <CompactProcessDrawer turn={turn} look={look} onOpenGraph={onOpenGraph} />
      )}

      <Development turn={turn} disabled={disabled || running} open={() => develop(turn)} refresh={refresh} />

      {turn.publication && (
        <div className="agentProposal">
          <p>
            离线作品　{turn.publication.done}/{turn.publication.total} 步
            {turn.publication.active.length ? ' · ' + turn.publication.active.join('、') : ''}
          </p>
          <button disabled={turn.disconnected} onClick={() => materials(turn.publication!.id)}>
            <FolderOpen />
            {turn.disconnected ? '请先重新关联原目录' : '查看作品'}
          </button>
        </div>
      )}

      {latest.length > 0 && (
        <div className="agentFiles">
          <div className="agentFilesHead">
            <strong>{finished ? '产出文件' : '文件草稿'}</strong>
            {finished && (
              <button onClick={() => save()}>
                <Download />
                导出 ZIP
              </button>
            )}
          </div>
          {latest.map((f) => (
            <div key={f.id} className="agentFile">
              <button
                className="agentFilename"
                title={f.path}
                onClick={() => look('artifact', f.path, { fileId: f.id })}
              >
                <FileText />
                <span>
                  <strong>{f.path}</strong>
                  <small>
                    {size(f.size)}
                    {f.version > 1 ? ' · v' + f.version : ''}
                  </small>
                </span>
              </button>
              {finished && turn.pages.some((p) => p.path === f.path) && (
                <button
                  title="打开交互预览"
                  onClick={() => void call('preview', { path: f.path }).catch(fail)}
                >
                  <MonitorPlay />
                  预览
                </button>
              )}
              {onInspectInPane && (
                <button
                  type="button"
                  title="在右侧文件栏查看"
                  aria-label={'在右侧查看 ' + f.path}
                  onClick={() => onInspectInPane(f.path)}
                >
                  <PanelRight />
                </button>
              )}
              {finished && (
                <button aria-label={'导出 ' + f.path} title="导出文件" onClick={() => save(f)}>
                  <Download />
                </button>
              )}
            </div>
          ))}
          {turn.pages.map((page) => (
            <div key={page.path} className="agentShots">
              {page.checks.map((c) => (
                <button
                  key={c.width}
                  onClick={() => look('shot', page.path + ' · ' + c.width + 'px', { fileId: c.image.id })}
                >
                  <Image />
                  {c.width}px 截图
                </button>
              ))}
            </div>
          ))}
          {saved && <p className="agentSaved">已导出　{saved}</p>}
        </div>
      )}

      {latest.length > 0 && (
        <div className="turnReceiptStrip" data-testid="turn-file-receipts">
          <span>文件回执</span>
          {latest.slice(0, 6).map(f => (
            <button
              key={`rcpt-${f.id}`}
              type="button"
              className="turnReceiptChip"
              title={`${f.path} · v${f.version} (${size(f.size)})`}
              onClick={() => (onInspectInPane ? onInspectInPane(f.path) : look('artifact', f.path, { fileId: f.id }))}
            >
              <FileText size={11} />
              {f.path}
              <small>v{f.version}</small>
            </button>
          ))}
          {latest.length > 6 && <small>+{latest.length - 6}</small>}
        </div>
      )}

      <div className="agentFooter">
        {turn.answer && (
          <button
            className="copyReply"
            title="复制答复"
            onClick={() =>
              void navigator.clipboard
                .writeText(turn.answer!)
                .then(() => {
                  copy(true);
                  setTimeout(() => copy(false), 1500);
                })
                .catch(fail)
            }
          >
            {copied ? <Check /> : <Copy />}
          </button>
        )}
        {turn.answer && onQuoteReply && (
          <button
            type="button"
            className="copyReply"
            title="引用本轮答复继续追问"
            onClick={() => {
              const snippet = turn.answer!.trim().slice(0, 180).replace(/\n+/g, ' ');
              onQuoteReply(`> 引用上一轮回复：${snippet}${turn.answer!.length > 180 ? '…' : ''}\n\n`);
            }}
          >
            <Quote size={13} />
          </button>
        )}
        {onOpenGraph && hasProcessDetails && (
          <button type="button" className="copyReply" title="在监控矩阵/编排图查看" onClick={onOpenGraph}>
            <GitBranch size={13} />
          </button>
        )}
        {['failed', 'interrupted', 'paused', 'limited', 'ready'].includes(turn.status) && !turn.unsafe && (
          <button disabled={disabled} onClick={resume}>
            <Play />
            {turn.status === 'ready' ? '继续' : resumeLabel || '继续'}
          </button>
        )}
      </div>

      {detail && <Detail data={detail} close={() => display(undefined)} />}
    </article>
  );
}
