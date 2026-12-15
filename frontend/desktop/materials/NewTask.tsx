import { useState, type ReactNode } from 'react';
import {
  ArrowRight,
  ChevronDown,
  Files,
  FolderOpen,
  GitFork,
  LoaderCircle,
  LockKeyhole,
  ScanLine,
  Sparkles,
  X,
} from 'lucide-react';
import { ModelPicker } from '../ModelPicker';
import { acceptance, Criteria, fromJob, type Draft } from './Criteria';
import type { ModelSelection } from '../bridge';
import {
  bindingText,
  formats,
  humanSize,
  kinds,
  roleName,
  roles,
  type Action,
  type Binding,
  type Controls,
  type Inventory,
  type Job,
  type Perform,
  type Request,
} from './types';

type Props = {
  send: Request;
  act: Action;
  perform: Perform;
  controls: Controls;
  busy: boolean;
  scan: Inventory;
  mapped: number;
  template?: Job;
};
type Estimate = { bindings: Record<string, Binding>; estimate: string };

export function Heading({ children, sub }: { children: ReactNode; sub: string }) {
  return (
    <div className="mf-heading">
      <h1>{children}</h1>
      <p>{sub}</p>
    </div>
  );
}
export function Welcome({ choose, busy }: { choose: () => void; busy: boolean }) {
  return (
    <div className="mf-welcome">
      <div className="mf-stack" aria-hidden="true">
        <span>
          <i />
          <i />
          <i />
          <i />
          <i />
        </span>
        <span>
          <i />
          <i />
          <i />
          <i />
        </span>
        <span>
          <i />
          <i />
          <i />
        </span>
      </div>
      <Heading sub="整理图像、文档和表格，做成可离线浏览的作品。">从一个文件夹开始创作</Heading>
      <button className="mf-primary" disabled={busy} onClick={choose}>
        <FolderOpen />
        选择资料文件夹
      </button>
      <small>
        <LockKeyhole />
        只读导入 · 默认本地处理 · 可自行分配模型
      </small>
      <div className="mf-examples">
        <div>
          <b>交互展览</b>按年代看图，展开原文与出处
        </div>
        <div>
          <b>数据报告</b>核对表格，查看统计与明细
        </div>
        <div>
          <b>文献阅读</b>检索段落，定位到原文行号
        </div>
      </div>
    </div>
  );
}

function Team({
  controls,
  selected,
  set,
  selection,
  change,
}: {
  controls: Controls;
  selected: string[];
  set: (value: string[]) => void;
  selection: ModelSelection;
  change: (value: ModelSelection) => void;
}) {
  const override = (step: string, next: ModelSelection | null) => {
    const overrides = { ...selection.overrides };
    if (next) overrides[step] = next;
    else delete overrides[step];
    change({ ...selection, overrides });
  };
  return (
    <div className="mf-team">
      <div className="mf-row">
        <strong>模型分工</strong>
        <button onClick={() => set(selected.length ? [] : roles.map((r) => r[0]))}>
          {selected.length ? '全部改用本地' : '全选角色'}
        </button>
      </div>
      <p>勾选角色后可单独选模型，其他步骤由本地程序完成。这里只调整当前任务。</p>
      <div className="mf-row">
        <span>本轮默认模型</span>
        <ModelPicker {...controls} selection={selection} onSelect={(v) => change(v ?? {})} />
      </div>
      {roles.map(([id, label, step, help]) => {
        const on = selected.includes(id);
        const custom = selection.overrides?.[step];
        const source = custom ?? selection;
        const native = source.executor === 'native' && (!!custom || step === 'coding');
        const canBeNative =
          source.targetId === 'codex-local' || (source.targetId === 'cli-agy' && id === 'editor');
        return (
          <div className="mf-person" key={id}>
            <label>
              <input
                type="checkbox"
                checked={on}
                onChange={() => set(on ? selected.filter((t) => t !== id) : [...selected, id])}
              />
              <span>
                {label}
                <small>{help}</small>
              </span>
            </label>
            {on ? (
              <div>
                <ModelPicker
                  {...controls}
                  selection={custom ?? { ...selection, overrides: undefined }}
                  onSelect={(v) => override(step, v)}
                />
                {canBeNative && (
                  <label>
                    <input
                      type="checkbox"
                      checked={native}
                      onChange={() =>
                        override(step, {
                          targetId: source.targetId,
                          model: source.model,
                          reasoningEffort: source.reasoningEffort,
                          executor: native ? 'managed' : 'native',
                        })
                      }
                    />
                    原生 Agent
                  </label>
                )}
                {custom && <button onClick={() => override(step, null)}>跟随默认</button>}
              </div>
            ) : (
              <small>本地处理</small>
            )}
          </div>
        );
      })}
      <p>规划、研究、设计和评阅只返回结构化结果。原生编辑仅能提交指定的作品配置。</p>
    </div>
  );
}

function Confirm({
  plan,
  start,
  back,
  busy,
}: {
  plan: Estimate;
  start: () => void;
  back: () => void;
  busy: boolean;
}) {
  const entries = Object.entries(plan.bindings);
  return (
    <div className="mf-overlay">
      <div className="mf-modal" role="dialog" aria-modal="true" aria-label="核对模型用量">
        <div className="mf-row">
          <h2>核对模型用量</h2>
          <button aria-label="关闭" onClick={back}>
            <X />
          </button>
        </div>
        <p>本轮最多发起 {entries.length} 次角色请求。失败后会停下，追加请求需要重新确认。</p>
        {entries.map(([id, binding]) => (
          <div className="mf-confirm-row" key={id}>
            <b>{roleName(id)}</b>
            <span>{bindingText(binding)}</span>
          </div>
        ))}
        <div className="mf-note">
          所选服务将收到任务说明、部分资料摘录、列名、统计和阶段成果。请确认资料可以发送，服务商可能计费。原生
          Agent 一次任务内可能有多轮模型推理。
        </div>
        <div className="mf-actions">
          <button onClick={back}>返回调整</button>
          <button disabled={busy} className="mf-primary" onClick={start}>
            确认并启动 {entries.length} 个角色
          </button>
        </div>
      </div>
    </div>
  );
}

export function NewTask({ send, act, perform, controls, busy, scan, mapped, template }: Props) {
  const [request, setRequest] = useState(template?.request ?? '');
  const [draft, setDraft] = useState<Draft>(() => fromJob(template));
  const [format, setFormat] = useState(template?.format ?? 'auto');
  const [explore, setExplore] = useState(template?.explore ?? true);
  const [isolate, setIsolate] = useState(template?.isolate ?? false);
  const [serial, setSerial] = useState(template?.width === 1);
  const [advanced, setAdvanced] = useState(false);
  const [selected, select] = useState<string[]>([]);
  const [selection, change] = useState<ModelSelection>(controls.selection ?? {});
  const [estimate, setEstimate] = useState<Estimate>();
  const opts = { selection, modelRoles: selected };
  const start = () => {
    act('start', {
      ...opts,
      source: scan.digest,
      criteria: acceptance(draft),
      request,
      format,
      explore,
      isolate,
      serial,
      estimate: estimate?.estimate,
      confirmed: !!estimate,
    });
    setEstimate(undefined);
  };
  const review = () =>
    selected.length ? perform(async () => setEstimate(await send<Estimate>('estimate', opts))) : start();
  return (
    <div className="mf-form">
      <Heading sub="描述希望读者看到什么。工作台会据此选取资料、安排分工，并在交付前实际打开作品检查。">
        想用这些资料做什么？
      </Heading>
      <div className="mf-inventory">
        <Files />
        <span>
          {scan.entries.length} 份 · {humanSize(scan.bytes)}
        </span>
        {Object.entries(kinds).map(([id, label]) => {
          const n = scan.entries.filter((f) => f.kind === id).length;
          return n ? (
            <small key={id}>
              {label} {n}
            </small>
          ) : null;
        })}
      </div>
      {template && (
        <p className="mf-note">
          已复制上次要求，原任务保留。模型用量需重新确认。
          {template.source !== scan.digest ? '资料已变化，请重新核对字段。' : ''}
        </p>
      )}
      {scan.entries.some((e) => e.kind === 'table') && (
        <p className="mf-hint">
          {mapped ? '已调整 ' + mapped + ' 张表的字段。' : '点击右侧表格，可核对标题、日期、分组和正文列。'}
        </p>
      )}
      <div className="mf-prompt">
        <textarea
          aria-label="创作要求"
          rows={4}
          maxLength={4000}
          value={request}
          onChange={(e) => setRequest(e.target.value)}
          placeholder="例如，把这些画作与年谱整理成可以按时间浏览的展览，每条记录都能查到出处。"
        />
        <div className="mf-row">
          <select aria-label="作品类型" value={format} onChange={(e) => setFormat(e.target.value)}>
            {Object.entries(formats).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <button
            className={advanced ? 'mf-on' : ''}
            aria-expanded={advanced}
            onClick={() => setAdvanced(!advanced)}
          >
            <GitFork />
            {selected.length ? selected.length + ' 个模型角色' : '分配模型'}
            <ChevronDown />
          </button>
        </div>
      </div>
      {advanced && <Team {...{ controls, selected, set: select, selection, change }} />}
      <div className="mf-options">
        <Criteria draft={draft} change={setDraft} />
        <label>
          <input type="checkbox" checked={explore} onChange={() => setExplore(!explore)} />
          比较两个方案，再由我选择
        </label>
        <label>
          <input type="checkbox" checked={isolate} onChange={() => setIsolate(!isolate)} />
          有疑问的资料先隔离，继续制作
        </label>
        <label>
          <input type="checkbox" checked={serial} onChange={() => setSerial(!serial)} />
          顺序执行，便于对比各步结果
        </label>
      </div>
      <div className="mf-row">
        <small>
          {selected.length ? <Sparkles /> : <LockKeyhole />}
          {selected.length ? '启动前会列出模型和用量' : '本地处理，不调用模型'}
        </small>
        <button className="mf-primary" disabled={busy || !request.trim()} onClick={review}>
          {busy ? <LoaderCircle className="spin" /> : selected.length ? <ScanLine /> : <ArrowRight />}
          {selected.length ? '核对用量' : '开始创作'}
        </button>
      </div>
      {estimate && <Confirm plan={estimate} start={start} back={() => setEstimate(undefined)} busy={busy} />}
    </div>
  );
}
