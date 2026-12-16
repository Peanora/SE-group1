import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Check, FolderOpen, LoaderCircle, X } from 'lucide-react';
import { WorkflowControls, type WorkflowControlsProps } from '../WorkflowControls';
import { desktop, reason } from '../bridge';
import { agentCall, uploadDescriptor, type AgentTurn, type PermissionRequest } from './session';
import { Criteria, emptyCriterion, requirements } from './Criteria';
import { Attachments } from './Attachments';

type Quote = {
  id: string;
  servers: string[];
  targets: { role: string; targetId: string; model: string; executor: string; reasoningEffort?: string }[];
};
type Props = {
  request: PermissionRequest;
  folder?: string;
  runId?: string;
  controls: WorkflowControlsProps;
  cancel: () => void;
  started: (t: AgentTurn) => void;
  pick: () => void;
};
const roles: Record<string, string> = { lead: '主 Agent', spec: '研究', planning: '分析', review: '复核' };

export function Grant({ request, controls, folder, runId, cancel, started, pick }: Props) {
  const { existing, projectId, text } = request;
  const [readOnly, setReadOnly] = useState(existing?.readOnly ?? request.readOnly ?? false);
  const [workers, setWorkers] = useState(existing?.workers ?? request.workers ?? true);
  const [contribute, setContribute] = useState(existing?.contribute ?? true);
  const [compute, setCompute] = useState(existing?.compute ?? true);
  const [execute, setExecute] = useState(existing ? !!existing.execute : (request.execute ?? true));
  const [external, setExternal] = useState(existing?.external ?? false);
  const [limit, setLimit] = useState(String(request.cap ?? 6));
  const [criteria, setCriteria] = useState([emptyCriterion()]);
  const [busy, setBusy] = useState(false);
  const [error, show] = useState('');
  const [estimate, setEstimate] = useState<{ quote: Quote; payload: object }>();
  const [retry, setRetry] = useState(0);
  const close = useRef<HTMLButtonElement>(null);
  const payload = useMemo(
    () => ({
      text,
      id: existing?.id,
      runId,
      selection: controls.selection,
      folder,
      attachments: request.uploads?.map(uploadDescriptor),
      readOnly,
      workers,
      contribute: workers && !readOnly && contribute,
      compute,
      execute,
      external: external && !readOnly,
      limit: Number(limit),
      required: existing?.required ?? (readOnly ? [] : requirements(criteria)),
    }),
    [
      text,
      request.uploads,
      existing,
      runId,
      controls.selection,
      folder,
      readOnly,
      workers,
      contribute,
      compute,
      execute,
      external,
      limit,
      criteria,
    ],
  );
  const quote = estimate?.payload === payload ? estimate.quote : undefined;
  useEffect(() => {
    close.current?.focus();
  }, []);
  useEffect(() => {
    let live = true;
    show('');
    const timer = window.setTimeout(() => {
      void agentCall<Quote>(projectId, 'estimate', payload)
        .then((next) => {
          if (live) setEstimate({ quote: next, payload });
        })
        .catch((e) => {
          if (live) show(reason(e));
        });
    }, 120);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [payload, projectId, controls.catalog, retry]);
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy && !document.querySelector('.deskPopover, dialog[open]')) cancel();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [busy, cancel]);
  async function start() {
    if (!quote || busy) return;
    setBusy(true);
    try {
      started(
        await agentCall<AgentTurn>(projectId, 'start', {
          ...payload,
          upload: request.uploads?.map((f) => f.data),
          confirmed: true,
          grant: quote.id,
        }),
      );
    } catch (e) {
      setEstimate(undefined);
      show(reason(e));
    } finally {
      setBusy(false);
    }
  }
  const installed = controls.catalog?.localClis.find((c) => c.id === 'codex-local' && c.configured);
  return (
    <div className="shade agentShade">
      <section role="dialog" aria-modal="true" aria-label="确认本轮任务" className="agentGrant">
        <header>
          <h2>{existing ? '继续这轮任务' : '确认本轮任务'}</h2>
          <button type="button" ref={close} disabled={busy} onClick={cancel} aria-label="取消本次授权">
            <X />
          </button>
        </header>
        <div className="agentOptions scroll">
          <div className="agentGoal">{text}</div>
          <Attachments files={existing?.attachments ?? request.uploads ?? []} />
          <button className="agentDir" type="button" disabled={!!existing || busy} onClick={pick} title={folder}>
            <FolderOpen />
            <span>{folder || '添加工作目录（可选）'}</span>
          </button>
          <div className="agentConfig">
            <WorkflowControls {...controls} assistant busy={busy || controls.busy} />
          </div>
          {estimate && (
            <div className="agentTargets" aria-busy={!quote}>
              {estimate.quote.targets.map((q) => (
                <span key={q.role} title={q.targetId}>
                  <b>{roles[q.role]}</b> {q.model} {q.executor === 'native' ? '原生' : '托管'}{' '}
                  {q.reasoningEffort || ''}
                </span>
              ))}
            </div>
          )}
          <fieldset disabled={!!existing || busy}>
            <label>
              <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
              只读分析，不生成文件
            </label>
            <label>
              <input type="checkbox" checked={compute} onChange={(e) => setCompute(e.target.checked)} />
              允许用 JavaScript 计算数据
            </label>
            <label>
              <input type="checkbox" checked={execute} onChange={(e) => setExecute(e.target.checked)} />
              在断网副本中运行程序和测试，保留原件
            </label>
            <label>
              <input type="checkbox" checked={workers} onChange={(e) => setWorkers(e.target.checked)} />
              按需分派子任务，共享本轮次数
            </label>
            {workers && !readOnly && (
              <label className="agentSubGrant">
                <input type="checkbox" checked={contribute} onChange={(e) => setContribute(e.target.checked)} />
                允许协作者提交独立候选稿，由主 Agent 选用
              </label>
            )}
            <div className="agentExternal">
              <label>
                <input
                  type="checkbox"
                  disabled={readOnly}
                  checked={!readOnly && external}
                  onChange={(e) => setExternal(e.target.checked)}
                />
                使用 MCP 工具，每次单独确认
              </label>
              <button type="button" onClick={() => void desktop('mcp').catch((e) => show(reason(e)))}>
                管理工具
              </button>
            </div>
          </fieldset>
          {!!quote?.servers.length && <p>本轮可见服务　{quote.servers.join('、')}。审批前不会连接服务。</p>}
          {!readOnly && !existing && <Criteria items={criteria} change={setCriteria} />}
          {existing && (
            <p>保留原有权限、验收条件与已记录的 {existing.calls.length} 次请求。尚不明确的用量也记在原轮次中。</p>
          )}

          <p>
            只读访问关联目录，成果单独保存。任务、读取的内容和上下文会发给所选服务。
            所有协作者共享次数，按托管请求或原生回合计数，原生回合内可能有多次推理。
          </p>
        </div>
        {error && (
          <div className="grantError" role="alert">
            {error}
            <div>
              <button onClick={() => setRetry((v) => v + 1)}>重新核对</button>
              {installed && (
                <button
                  onClick={() =>
                    controls.onSelect({
                      targetId: 'codex-local',
                      model: installed.defaultModel || installed.model,
                      executor: 'native',
                    })
                  }
                >
                  使用本机 Codex
                </button>
              )}
            </div>
          </div>
        )}
        <footer>
          <label className="grantCap">
            {existing ? '追加授权' : '本轮最多'}
            <input
              aria-label="本次授权次数"
              disabled={busy}
              min="1"
              max="100"
              type="number"
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
            />{' '}
            次模型请求
          </label>
          <button disabled={busy} onClick={cancel}>
            返回修改
          </button>
          <button className="primary" disabled={!quote || busy || controls.busy} onClick={() => void start()}>
            {busy ? <LoaderCircle /> : quote ? <ArrowUp /> : <Check />}
            {existing ? '授权并继续' : '授权并执行'}
          </button>
        </footer>
      </section>
    </div>
  );
}
