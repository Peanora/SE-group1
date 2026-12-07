import { useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Code2,
  Download,
  FileText,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  Loader2,
  PackageCheck,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  XCircle,
} from 'lucide-react';
import { formatDuration } from './api';
import type { AutomaticDeliveryStatus, RunRecord } from './types';

type NodeStatus = 'passed' | 'running' | 'failed' | 'idle';
type FlowNodeId = 'spec' | 'plan' | 'coding' | 'commit' | 'http' | 'edge' | 'review' | 'gate' | 'zip' | 'release';

function StatusIcon({ status }: { status: NodeStatus }) {
  if (status === 'passed') return <CheckCircle2 size={13} />;
  if (status === 'running') return <Loader2 size={13} className="st-spin" />;
  if (status === 'failed') return <XCircle size={13} />;
  return <Circle size={11} />;
}

export function ExecutionFlowChart({
  run,
  automatic,
  downloadUrl,
  busy,
  onRetryArchive,
}: {
  run: RunRecord;
  automatic: AutomaticDeliveryStatus | null;
  downloadUrl: string | null;
  busy: boolean;
  onRetryArchive: () => void;
}) {
  const ad = automatic ?? run.automaticDelivery ?? null;
  const status = ad?.status ?? run.status ?? 'idle';
  const stage = ad?.stage ?? '';
  const phase = ad?.phase ?? '';
  const attempts = ad?.attempts ?? [];
  const lastAttempt = attempts.at(-1);
  const rv = ad?.releaseVerification;

  const isRunning = ['queued', 'running', 'stop_requested'].includes(status);
  const isCompleted = status === 'completed' || status === 'succeeded';
  const isFailed = ['failed', 'stopped', 'interrupted'].includes(status);

  const hasSpec = Boolean(run.specRevision || run.spec || ad?.specRevision);
  const hasPlan = Boolean(run.planRevision || (run.tasks?.length ?? 0) > 0 || ad?.planRevision);
  const hasCommit = Boolean(lastAttempt?.candidateCommit || ad?.delivery?.candidateCommit);
  const accepted = attempts.some(a => a.routing === 'accepted' && a.status === 'passed');

  const httpData = lastAttempt?.http ?? rv?.http;
  const edgeData = lastAttempt?.browser ?? rv?.browserSuite;
  const reviewData = lastAttempt?.review;

  const specSt: NodeStatus = hasSpec ? 'passed' : (stage === 'spec' ? (isFailed ? 'failed' : 'running') : 'idle');
  const planSt: NodeStatus = hasPlan ? 'passed' : (stage === 'plan' ? (isFailed ? 'failed' : 'running') : 'idle');
  const codingSt: NodeStatus = hasCommit || accepted || isCompleted
    ? 'passed'
    : (stage === 'coding' ? (isFailed ? 'failed' : 'running') : 'idle');
  const commitSt: NodeStatus = hasCommit ? 'passed' : (stage === 'coding' && isFailed ? 'failed' : 'idle');

  const httpSt: NodeStatus = httpData
    ? ((httpData.failed ?? 0) === 0 ? 'passed' : 'failed')
    : ((stage === 'verification' || stage === 'testing') && isRunning ? 'running' : 'idle');
  const edgeSt: NodeStatus = edgeData
    ? ((edgeData.failed ?? 0) === 0 ? 'passed' : 'failed')
    : (phase === 'execute_tests' && isRunning ? 'running' : 'idle');
  const reviewSt: NodeStatus = reviewData
    ? (reviewData.verdict === 'pass' && reviewData.openBlockingIssues === 0 ? 'passed' : 'failed')
    : (phase === 'independent_review' && isRunning ? 'running' : 'idle');

  const gateSt: NodeStatus = accepted || isCompleted
    ? 'passed'
    : (attempts.length > 0 && isFailed && phase !== 'verifying_archive' ? 'failed'
      : (stage === 'testing' && isRunning ? 'running' : 'idle'));

  const zipSt: NodeStatus = rv
    ? (rv.status === 'checks_passed' ? 'passed' : 'failed')
    : (isCompleted ? 'passed' : ((phase === 'sealing' || phase === 'verifying_archive') && isRunning ? 'running' : 'idle'));

  const releaseSt: NodeStatus = isCompleted && downloadUrl ? 'passed' : (isFailed && phase === 'verifying_archive' ? 'failed' : 'idle');

  const defaultSelected: FlowNodeId = zipSt === 'failed'
    ? 'zip'
    : edgeSt === 'failed'
      ? 'edge'
      : httpSt === 'failed'
        ? 'http'
        : reviewSt === 'failed'
          ? 'review'
          : isCompleted
            ? 'release'
            : 'http';

  const [selected, setSelected] = useState<FlowNodeId>(defaultSelected);
  const reworkRounds = Math.max(0, attempts.length - 1);

  const NodeBtn = ({
    id,
    icon: Icon,
    title,
    metric,
    st,
  }: {
    id: FlowNodeId;
    icon: typeof FileText;
    title: string;
    metric: string;
    st: NodeStatus;
  }) => (
    <button
      type="button"
      className={`ef-node ef-st-${st}${selected === id ? ' is-selected' : ''}`}
      onClick={() => setSelected(id)}
      aria-pressed={selected === id}
    >
      <div className="ef-node-head">
        <span className="ef-node-ico"><Icon size={13} /></span>
        <span className="ef-node-state"><StatusIcon status={st} /></span>
      </div>
      <div className="ef-node-title">{title}</div>
      <div className="ef-node-metric">{metric}</div>
    </button>
  );

  const edgeTone = (st: NodeStatus) => (
    st === 'passed' ? 'is-passed' : st === 'running' ? 'is-running' : st === 'failed' ? 'is-failed' : ''
  );

  return (
    <section className="ef-wrap" aria-label="执行与验收门禁流程图">
      <div className="ef-header">
        <div>
          <h3>执行与独立验收门禁流水线</h3>
          <span className="ef-sub">点击任意节点查看该环节的实时用例明细与审查依据</span>
        </div>
        <div className="ef-legend">
          <span className="ef-leg ef-leg-pass">已通过</span>
          <span className="ef-leg ef-leg-run">执行中</span>
          <span className="ef-leg ef-leg-fail">未通过</span>
        </div>
      </div>

      <div className="ef-diagram-scroll">
        <div className="ef-diagram">
          {/* Left sequential pipeline */}
          <NodeBtn id="spec" icon={FileText} title="设计规格" metric={run.spec?.requirements?.length ? `${run.spec.requirements.length} 条需求` : '待生成'} st={specSt} />
          <div className={`ef-wire ${edgeTone(specSt)}`} />
          <NodeBtn id="plan" icon={GitBranch} title="PM 编排" metric={run.tasks?.length ? `${run.tasks.length} 项任务` : '待拆解'} st={planSt} />
          <div className={`ef-wire ${edgeTone(planSt)}`} />
          <NodeBtn
            id="coding"
            icon={Code2}
            title="编码与自检"
            metric={lastAttempt?.selfCheck ? `单测 ${lastAttempt.selfCheck.testsPassed}/${lastAttempt.selfCheck.testsPassed + lastAttempt.selfCheck.testsFailed}` : (lastAttempt ? `${lastAttempt.turns ?? 0} 步` : '待编码')}
            st={codingSt}
          />
          <div className={`ef-wire ${edgeTone(codingSt)}`} />
          <NodeBtn
            id="commit"
            icon={GitCommitHorizontal}
            title="固定候选"
            metric={hasCommit ? String(ad?.delivery?.candidateCommit || lastAttempt?.candidateCommit).slice(0, 7) : '未固定'}
            st={commitSt}
          />

          {/* Fork SVG into 3 parallel independent checks */}
          <svg className={`ef-fork-svg ${edgeTone(commitSt)}`} viewBox="0 0 42 220" preserveAspectRatio="none" aria-hidden="true">
            <path d="M 0 110 C 20 110, 20 34, 42 34" />
            <path d="M 0 110 L 42 110" />
            <path d="M 0 110 C 20 110, 20 186, 42 186" />
          </svg>

          {/* 3-Way Parallel Independent Verification Stack */}
          <div className="ef-parallel-col">
            <span className="ef-parallel-tag">同版本并行验收</span>
            <NodeBtn
              id="http"
              icon={Terminal}
              title="HTTP & SQLite"
              metric={httpData ? `${httpData.passed}/${httpData.passed + (httpData.failed || 0)} 通过` : '待执行'}
              st={httpSt}
            />
            <NodeBtn
              id="edge"
              icon={Globe}
              title="Edge 双视口"
              metric={edgeData ? `${edgeData.passed}/${edgeData.passed + (edgeData.failed || 0)} 通过` : '待执行'}
              st={edgeSt}
            />
            <NodeBtn
              id="review"
              icon={ShieldCheck}
              title="独立代码审查"
              metric={reviewData ? (reviewData.verdict === 'pass' ? '0 阻塞通过' : `${reviewData.openBlockingIssues} 阻塞`) : '待审查'}
              st={reviewSt}
            />
          </div>

          {/* Join SVG back to Gate */}
          <svg className={`ef-fork-svg ${edgeTone(gateSt)}`} viewBox="0 0 42 220" preserveAspectRatio="none" aria-hidden="true">
            <path d="M 0 34 C 22 34, 22 110, 42 110" />
            <path d="M 0 110 L 42 110" />
            <path d="M 0 186 C 22 186, 22 110, 42 110" />
          </svg>

          {/* Right convergence pipeline */}
          <NodeBtn
            id="gate"
            icon={ShieldCheck}
            title="门禁判定"
            metric={gateSt === 'passed' ? '全部达标' : gateSt === 'failed' ? '触发返工' : '等待三项'}
            st={gateSt}
          />
          <div className={`ef-wire ${edgeTone(gateSt)}`} />
          <NodeBtn
            id="zip"
            icon={PackageCheck}
            title="ZIP 复验"
            metric={rv ? (rv.status === 'checks_passed' ? `HTTP ${rv.coldStart?.httpStatus ?? 200}` : '复验失败') : '待复验'}
            st={zipSt}
          />
          <div className={`ef-wire ${edgeTone(zipSt)}`} />
          <NodeBtn
            id="release"
            icon={Download}
            title="正式交付"
            metric={downloadUrl ? '可下载 ZIP' : '门禁拦截中'}
            st={releaseSt}
          />
        </div>

        {/* Feedback rework loop track underneath */}
        <div className={`ef-rework-bar${reworkRounds > 0 ? ' is-triggered' : ''}`}>
          <RotateCcw size={12} />
          <span>
            {reworkRounds > 0
              ? `三分类审查闭环：已自动触发 ${reworkRounds} 轮定点返工并重新验证`
              : '自动返工闭环：若独立测试或代码审查发现阻塞缺陷，将自动携证据回流「编码与自检」生成新候选复验（本次零返工）'}
          </span>
        </div>
      </div>

      {/* Interactive Node Detail Strip */}
      <div className="ef-detail-strip">
        {selected === 'spec' && (
          <div className="ef-detail-box">
            <strong>设计规格（作业 1）</strong>
            <p>{run.spec?.summary || '已依据原始需求生成结构化设计规格。'} 共 <b>{run.spec?.requirements?.length ?? 0}</b> 条可追溯需求条款。</p>
          </div>
        )}

        {selected === 'plan' && (
          <div className="ef-detail-box">
            <strong>PM 任务拆解与 DAG 编排（作业 2）</strong>
            <p>{run.review?.summary || `已拆解 ${run.tasks?.length ?? 0} 项开发任务并校验依赖无环。`}</p>
          </div>
        )}

        {selected === 'coding' && (
          <div className="ef-detail-box">
            <strong>受控工具循环编码与自检</strong>
            <p>
              共执行 <b>{attempts.length}</b> 轮编码尝试，最新一轮 <b>{lastAttempt?.turns ?? 0}</b> 步；
              {lastAttempt?.selfCheck
                ? `沙盒单元测试 ${lastAttempt.selfCheck.testsPassed} 通过 / ${lastAttempt.selfCheck.testsFailed} 失败，无头 Edge 双视口冒烟${lastAttempt.selfCheck.smokeOk ? '通过' : '未通过'}。`
                : '等待自检结果。'}
            </p>
          </div>
        )}

        {selected === 'commit' && (
          <div className="ef-detail-box">
            <strong>固定 Git 候选提交</strong>
            <p>
              {hasCommit
                ? <>已冻结不可变候选提交 <code>{ad?.delivery?.candidateCommit || lastAttempt?.candidateCommit}</code>，后续独立测试与代码审查均严格绑定该同一源码快照。</>
                : '尚未冻结候选提交。'}
            </p>
          </div>
        )}

        {selected === 'http' && (
          <div className="ef-detail-box">
            <strong>HTTP 接口与 SQLite 重启持久化用例（{httpData ? `${httpData.passed}/${httpData.passed + (httpData.failed || 0)}` : '暂无'}）</strong>
            {(httpData?.cases ?? []).length > 0 ? (
              <div className="ef-case-grid">
                {(httpData?.cases ?? []).map((c, idx) => (
                  <div key={idx} className={`ef-case-pill ${c.passed ? 'is-pass' : 'is-fail'}`}>
                    {c.passed ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                    <span>{c.name}</span>
                    {c.durationMs != null && <small>{formatDuration(c.durationMs)}</small>}
                  </div>
                ))}
              </div>
            ) : <p>等待独立 HTTP 测试执行结果。</p>}
          </div>
        )}

        {selected === 'edge' && (
          <div className="ef-detail-box">
            <strong>真实 Microsoft Edge 双视口验收（1280×800 桌面 + 390×844 窄屏）</strong>
            {(edgeData?.cases ?? []).length > 0 ? (
              <div className="ef-case-grid">
                {(edgeData?.cases ?? []).map((c, idx) => (
                  <div key={idx} className={`ef-case-pill ${c.passed ? 'is-pass' : 'is-fail'}`}>
                    {c.passed ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                    <span>{c.name}</span>
                    {c.durationMs != null && <small>{formatDuration(c.durationMs)}</small>}
                  </div>
                ))}
              </div>
            ) : <p>等待浏览器端到端验收结果。</p>}
            {(rv?.browserSuite?.failures ?? []).length > 0 && (
              <div className="ef-fail-box">
                {(rv?.browserSuite?.failures ?? []).map((f, idx) => (
                  <div key={idx}><b>{f.name}</b>：{String(f.message).split('\n')[0]}</div>
                ))}
              </div>
            )}
          </div>
        )}

        {selected === 'review' && (
          <div className="ef-detail-box">
            <strong>独立代码审查结论</strong>
            <p>{reviewData?.summary || '等待独立审查结论。'}</p>
            {(reviewData?.issues ?? []).length > 0 && (
              <div className="ef-case-grid">
                {(reviewData?.issues ?? []).map((iss, idx) => (
                  <div key={idx} className={`ef-case-pill ${iss.severity === 'blocking' ? 'is-fail' : 'is-pass'}`}>
                    <span>[{iss.category || 'review'}] {iss.title || iss.detail}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {selected === 'gate' && (
          <div className="ef-detail-box">
            <strong>质量门禁判定</strong>
            <p>
              {gateSt === 'passed'
                ? '同版本候选已满足全部硬门禁（HTTP 零失败 + Edge 双视口零失败 + 独立审查零阻塞），放行至 ZIP 封存与空目录复验。'
                : '需同时满足 HTTP、Edge 双视口与独立审查零阻塞后才允许进入封存。'}
            </p>
          </div>
        )}

        {selected === 'zip' && (
          <div className="ef-detail-box">
            <div className="ef-detail-row">
              <div>
                <strong>干净目录解包复验（npm start + 冻结脚本）</strong>
                <p>
                  {rv
                    ? rv.status === 'checks_passed'
                      ? `冷启动 npm start 返回 HTTP ${rv.coldStart?.httpStatus ?? 200}，STOP_CONFIRMED 且端口已释放；HTTP ${rv.http?.passed ?? 0} 项与 Edge ${rv.browserSuite?.passed ?? 0} 项全部复验通过。`
                      : (ad?.error || '干净目录复验未通过。')
                    : '等待封存后在全新临时目录冷启动复验。'}
                </p>
              </div>
              {ad?.canRetryArchiveVerification && (
                <button type="button" className="st-btn st-btn-primary st-btn-sm" onClick={onRetryArchive} disabled={busy}>
                  <RefreshCw size={13} /> 重新复验 ZIP（不调模型）
                </button>
              )}
            </div>
            {(rv?.browserSuite?.failures ?? []).length > 0 && (
              <div className="ef-fail-box">
                {(rv?.browserSuite?.failures ?? []).map((f, idx) => (
                  <div key={idx}><b>{f.name}</b>：{String(f.message).split('\n')[0]}</div>
                ))}
              </div>
            )}
          </div>
        )}

        {selected === 'release' && (
          <div className="ef-detail-box ef-detail-row">
            <div>
              <strong>正式源码包交付</strong>
              <p>
                {downloadUrl
                  ? '已通过全链路门禁与空目录复验，源码包内含受保护启动外壳、设计规格、PM 任务编排、独立测试脚本与证据索引。'
                  : '在空目录 ZIP 复验全部通过前，系统严格拦截下载。'}
              </p>
            </div>
            {downloadUrl && (
              <a className="st-btn st-btn-emerald st-btn-sm" href={downloadUrl}>
                <Download size={13} /> 下载正式源码 ZIP
              </a>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
