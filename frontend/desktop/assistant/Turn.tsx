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
  Square,
  Users,
  X,
} from 'lucide-react';
import { HanserMark } from '../HanserMark';
import { MarkdownBody } from '../MarkdownBody';
import { Elapsed } from '../RunActivity';
import { reason } from '../bridge';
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
  running: '正在执行',
  approval: '等待确认',
  handed: '已转入开发流程',
  ready: '研发验收通过，等待继续',
  invalidated: '研发验收已变化',
  completed: '已完成',
  question: '需要补充',
  paused: '已暂停',
  failed: '执行未完成',
  limited: '已达授权上限',
  stopped: '已停止',
  interrupted: '上次运行中断',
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
function progress(turn: AgentTurn): { label: string; detail?: string } {
  if (turn.status !== 'completed') return { label: states[turn.status] };
  if (turn.workflow?.report?.verified) return { label: '已核对研发交付' };
  if (turn.publication) return { label: '已核对作品' };
  if (!turn.files.length) return { label: '已回复' };
  if (!turn.verification) return { label: '已生成文件' };
  const checks = turn.verification.proofs.filter((p) => p.checks.length);
  if (checks.some((p) => p.source === 'user'))
    return { label: '指定检查通过', detail: '具体检查项见「执行与验收」。' };
  if (checks.some((p) => p.source === 'original'))
    return { label: '原测试通过', detail: '已在最终代码上复跑原测试，覆盖范围以测试内容为准。' };
  if (turn.pages.length)
    return { label: '已实测页面', detail: '已在两种宽度下打开页面。交互验证范围见浏览器操作记录。' };
  if (checks.length)
    return { label: '自动检查通过', detail: '已完成列出的自动检查。业务结果还需对照需求确认。' };
  return { label: '已回读文件', detail: '已核对文件能否读取及版本是否一致，内容还需对照需求确认。' };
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

function Trace({
  turn,
  look,
}: {
  turn: AgentTurn;
  look: (verb: string, title: string, args: object) => void;
}) {
  const last = turn.steps.at(-1);
  const busy = turn.status === 'running';
  const scope = progress(turn);
  return (
    <details className="agentTrace">
      <summary>
        <ChevronRight />
        {busy ? (
          <LoaderCircle className="agentSpin" />
        ) : turn.status === 'completed' ? (
          <Check />
        ) : (
          <AlertCircle />
        )}
        <span>
          {turn.pending
            ? '等你确认操作'
            : busy
              ? last?.status === 'running'
                ? last.title
                : turn.workersLog.some((w) => w.status === 'running')
                  ? '正在协作'
                  : '正在思考'
              : scope.label}
        </span>
        <small>
          {turn.steps.length} 步，{turn.calls.length}/{turn.limit} 次
        </small>
        {busy && <Elapsed since={turn.created} title="本轮用时" />}
      </summary>
      {scope.detail && <p className="agentCoverage">{scope.detail}</p>}
      {turn.steps.map((s) => (
        <div key={s.id} className={'agentStep ' + s.status}>
          <i />
          <b>{s.title}</b>
          <small>{s.agent}</small>
          <span>{s.detail}</span>
        </div>
      ))}
      {turn.inputs.length + turn.references.length + turn.directories.length > 0 && (
        <details>
          <summary>
            查看来源（{turn.inputs.length + turn.references.length} 份文件，{turn.directories.length}{' '}
            份目录清单）
          </summary>
          {turn.inputs.map((f) => (
            <p key={f.path}>
              {f.path} <code title={f.hash}>{f.hash.slice(0, 16)}</code>
            </p>
          ))}
          {turn.references.map((f) => (
            <p key={f.path}>
              {f.kind === 'attachment' ? '附件' : '历史成果'}　{f.path.replace(/^attachment:/, '')} v
              {f.version} · {f.id.slice(0, 8)}　<code title={f.hash}>{f.hash.slice(0, 16)}</code>
            </p>
          ))}
          {turn.directories.map((f) => (
            <p key={f.key}>
              {f.prefix || '工作目录'} {f.deep ? '含子目录' : '当前层'} · {f.count} 项
              {f.truncated ? '（部分）' : ''}　<code title={f.hash}>{f.hash.slice(0, 16)}</code>
            </p>
          ))}
        </details>
      )}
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
      {turn.verification && <p className="agentDigest">核对记录　{turn.verification.key}</p>}
      <details>
        <summary>模型与用量（{turn.calls.length}）</summary>
        {turn.calls.map((item, i) => (
          <p key={i}>
            {item.agent}　{item.actualModel || item.model} {item.effort}　
            {item.executor === 'native' ? '原生' : '托管'}　{states[item.status]}
            <br />
            {item.unknown
              ? '用量不明'
              : '输入 ' + item.inputTokens + '，输出 ' + item.outputTokens + ' tokens'}
            {item.thread ? '　会话 ' + item.thread : ''}
          </p>
        ))}
      </details>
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
      <p>服务将收到以上参数，可能修改外部数据或产生费用。返回的文本会提供给当前模型。3 分钟后自动拒绝。</p>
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
                <HanserMark size={22} />
                <span>HANSER</span>
              </div>
              <MarkdownBody text={row.question} />
              <TextGoal text={row.reply} />
              <Attachments files={turn.attachments.filter((f) => row.files.includes(f.path))} />
            </div>
          ),
        )}
      <div className="speaker">
        <HanserMark size={22} />
        <span>HANSER</span>
        {firstCall && (
          <small className="speakerModel">
            {firstCall.model}{' '}
            {firstCall.executor === 'native'
              ? '原生'
              : firstCall.executor === 'managed'
                ? '托管'
                : ''}
          </small>
        )}
        {onOpenGraph && ((turn.routes?.length ?? 0) > 0 || turn.workersLog.length > 0 || turn.steps.length > 1) && (
          <button
            type="button"
            className="speakerGraphBtn"
            title="在右侧查看编排任务图"
            onClick={onOpenGraph}
          >
            <GitBranch />
            任务图
          </button>
        )}
      </div>
      {(!finished || turn.steps.length > 0 || turn.files.length > 0 || turn.calls.length > 1) && (
        <Trace turn={turn} look={look} />
      )}
      <Evidence turn={turn} inspect={(codeHash) => look('script', '临时程序', { codeHash })} />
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
      {turn.workersLog.length > 0 && (
        <div className="agentWorkers">
          {turn.workersLog.map((worker) => (
            <details key={worker.id} className={'workerDepth' + worker.depth}>
              <summary>
                <Users />
                {worker.name}
                <small>
                  {states[worker.status]} · {worker.used ?? 0}/{worker.allowance} 次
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
              {worker.reads?.map((f) => (
                <p key={f.step + f.path} className="agentDigest" title={f.hash}>
                  已读取　{f.path}　{f.hash.slice(0, 14)}
                </p>
              ))}
              {worker.files.map((f) => (
                <button key={f.id} onClick={() => look('artifact', f.path, { fileId: f.id })}>
                  <FileText />
                  {f.path} v{f.version} · {turn.files.some((a) => a.origin === f.id) ? '已纳入' : '候选稿'}
                </button>
              ))}
              {worker.evidence && (
                <p className="agentDigest" title={worker.evidence}>
                  协作记录　{worker.evidence.slice(0, 16)}
                </p>
              )}
            </details>
          ))}
        </div>
      )}
      {running && (
        <div className="agentLive">
          <span>
            {turn.pending
              ? '已暂停外部操作，等待你的决定'
              : turn.partial
                ? '正在回复…'
                : turn.publication?.active.length
                  ? turn.publication.active.join('、')
                  : turn.steps.at(-1)?.detail?.slice(0, 108) || '正在了解任务和可用工具…'}
          </span>
          <button disabled={disabled} onClick={() => control('pause')}>
            <Pause />
            暂停
          </button>
          <button disabled={disabled} onClick={() => control('stop')}>
            <Square />
            停止
          </button>
        </div>
      )}
      {running && turn.partial && (
        <div className="chatPreview" aria-label="正在生成的答复">
          {turn.partial}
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
      <Development turn={turn} disabled={disabled || running} open={() => develop(turn)} refresh={refresh} />
      {turn.publication && (
        <div className="agentProposal">
          <p>
            离线作品　{turn.publication.done}/{turn.publication.total} 步　
            {turn.publication.active.join('、')}
          </p>
          {turn.publication.hash && (
            <p title={turn.publication.hash}>
              作品 v{turn.publication.version} · {turn.publication.hash.slice(0, 16)}
            </p>
          )}
          <button disabled={turn.disconnected} onClick={() => materials(turn.publication!.id)}>
            <FolderOpen />
            {turn.disconnected ? '请先重新关联原目录' : '查看资料与作品'}
          </button>
        </div>
      )}
      {latest.length > 0 && (
        <div className="agentFiles">
          <div className="agentFilesHead">
            <strong>{finished ? '本轮成果' : '成果草稿'}</strong>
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
                    {size(f.size)}　{f.check.summary}
                    {f.version > 1 ? '　v' + f.version : ''}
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
                  onClick={() => look('shot', page.path + '　' + c.width + 'px', { fileId: c.image.id })}
                >
                  <Image />
                  {c.width}px 截图
                </button>
              ))}
              {!!page.checks[0]?.checked.length && (
                <details>
                  <summary>双宽度操作记录</summary>
                  {page.checks.map((c) => (
                    <p key={c.width}>
                      {c.width}px · {c.checked.join(' → ')}
                    </p>
                  ))}
                </details>
              )}
            </div>
          ))}
          {turn.files.length > latest.length && (
            <details className="agentOld">
              <summary>历史草稿</summary>
              {turn.files
                .filter((f) => !latest.includes(f))
                .map((f) => (
                  <button key={f.id} onClick={() => look('artifact', f.path, { fileId: f.id })}>
                    {f.path} v{f.version}
                  </button>
                ))}
            </details>
          )}
          {saved && <p className="agentSaved">已导出并核对　{saved}</p>}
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
        {['failed', 'interrupted', 'paused', 'limited', 'ready'].includes(turn.status) && !turn.unsafe && (
          <button disabled={disabled} onClick={resume}>
            <Play />
            {turn.status === 'ready' ? '确认用量并继续后续工作' : resumeLabel || '核对后继续'}
          </button>
        )}
      </div>
      {detail && <Detail data={detail} close={() => display(undefined)} />}
    </article>
  );
}
