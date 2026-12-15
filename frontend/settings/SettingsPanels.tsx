import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Cable,
  CheckCircle2,
  Code2,
  FileText,
  FlaskConical,
  GitBranch,
  KeyRound,
  Loader2,
  Plug,
  ShieldCheck,
  Sparkles,
  Wifi,
  Workflow,
  XCircle,
} from 'lucide-react';
import { requestStartupReadiness, testProviderConnection } from './api';
import type { ConnectivityResult, Provider, Snapshot, StartupReadiness } from './api';
import { detectPresetByUrl, PROVIDER_PRESETS } from './presets';
import type { ProviderPreset } from './presets';
import { workbenchUrl } from '../tools/shell';

export type SettingsView = 'api' | 'agents';

const navigation = [
  { label: 'API 服务', href: '/api-settings.html', view: 'api', Icon: Plug },
  { label: 'Agent 角色', href: '/agent-settings.html', view: 'agents', Icon: Bot },
];
const current = new URLSearchParams(location.search);
const project = current.get('project');
const run = project ? current.get('run') : null;
const context = new URLSearchParams();
if (project) context.set('project', project);
if (run) context.set('run', run);
const settingsQuery = context.size ? `?${context}` : '';
context.set('view', 'mcp');

const ROLE_VISUALS: Record<string, { icon: typeof FileText; tone: string }> = {
  spec: { icon: FileText, tone: 'indigo' },
  engineering: { icon: GitBranch, tone: 'sky' },
  verification: { icon: FlaskConical, tone: 'emerald' },
  coding: { icon: Code2, tone: 'violet' },
  review: { icon: ShieldCheck, tone: 'amber' },
};

export function SettingsNavigation({ view }: { view: SettingsView }) {
  return (
    <header className="settings-header">
      <div className="settings-header-inner">
        <a className="settings-brand" href="/" aria-label="Taskflow 工作台首页">
          <span className="settings-brand-dot" aria-hidden="true"><Workflow size={15} /></span>
          <strong>Taskflow</strong>
          <span className="settings-brand-tag">配置中心</span>
        </a>
        <nav className="settings-navigation" aria-label="设置导航">
          {navigation.map(({ href, label, view: itemView, Icon }) => (
            <a key={href} href={href + settingsQuery} aria-current={itemView === view ? 'page' : undefined}>
              <Icon aria-hidden="true" size={15} />{label}
            </a>
          ))}
          <a href={`/factory.html?${context}`}><Cable aria-hidden="true" size={15} />MCP 工具</a>
        </nav>
        <a className="settings-back" href={workbenchUrl(project, run)}><ArrowLeft aria-hidden="true" size={14} />项目工作台</a>
      </div>
    </header>
  );
}

function StartupReadinessStatus({ snapshot }: { snapshot: Snapshot }) {
  const [observation, setObservation] = useState<{ snapshot: Snapshot; state: StartupReadiness }>();
  useEffect(() => {
    const controller = new AbortController();
    void requestStartupReadiness(controller.signal).then(state => {
      if (!controller.signal.aborted) setObservation({ snapshot, state });
    });
    return () => controller.abort();
  }, [snapshot]);

  const state = observation?.snapshot === snapshot ? observation.state : undefined;
  const title = !state ? '正在核对' : {
    ready: '启动前置已满足',
    blocked: '启动受阻',
    unavailable: '当前未开放',
    unknown: '状态未核对',
  }[state.kind];
  const reason = state?.kind === 'blocked'
    ? state.reason ?? '请在项目工作台查看启动条件。'
    : state?.kind === 'unavailable' ? state.reason
      : state?.kind === 'unknown' ? '可重新载入配置以核对当前服务状态。' : undefined;

  return (
    <section className="settings-start-readiness" aria-labelledby="settings-startup-heading">
      <h3 id="settings-startup-heading">自动交付就绪状态</h3>
      <p id="settings-startup-status" data-state={state?.kind ?? 'loading'} aria-live="polite">
        <strong>{title}</strong>
        {reason && <span>{reason}</span>}
      </p>
      <small>配置就绪后，回到项目工作台即可一键启动全自动交付。</small>
    </section>
  );
}

export function SettingsOverview({ snapshot, view }: { snapshot: Snapshot; view: SettingsView }) {
  const totalRoles = snapshot.roleDefinitions.length;
  const defaultRoles = Object.values(snapshot.roles).filter(provider => provider === 'env').length;
  const servicesWithKey = snapshot.providers.filter(provider => provider.hasKey).length;

  return (
    <aside className="settings-overview" aria-label="当前配置概览">
      <h2>当前配置概览</h2>
      <dl>
        <div className="settings-environment">
          <dt>环境默认 (.env)</dt>
          <dd>
            <span className="settings-status-dot" data-configured={snapshot.environment.configured} aria-hidden="true" />
            <strong id="environment-status">{snapshot.environment.configured ? snapshot.environment.model : '尚未配置'}</strong>
          </dd>
        </div>
        {snapshot.localClis && <div className="settings-environment">
          <dt>可绑定 CLI</dt>
          <dd><strong>{snapshot.localClis.filter(item => item.configured).map(item => item.name).join('、') || '暂无'}</strong></dd>
        </div>}
        {!snapshot.localClis && snapshot.codex && <div className="settings-environment">
          <dt>本机 Codex</dt>
          <dd>
            <span className="settings-status-dot" data-configured={snapshot.codex.configured} aria-hidden="true" />
            <strong>{snapshot.codex.configured ? '可用于需求分析' : '请核对登录和版本'}</strong>
          </dd>
        </div>}
        <div className="settings-stat-grid">
          <div className="settings-overview-stat">
            <dt>{view === 'api' ? '已填密钥服务' : '可用模型服务'}</dt>
            <dd>{view === 'api' ? <>{servicesWithKey}<span> / {snapshot.providers.length}</span></> : snapshot.providers.length + (snapshot.localClis?.filter(item => item.configured).length ?? 0)}</dd>
          </div>
          <div className="settings-overview-stat">
            <dt>已绑角色</dt>
            <dd>{totalRoles - defaultRoles}<span> / {totalRoles}</span></dd>
          </div>
        </div>
      </dl>
      <StartupReadinessStatus snapshot={snapshot} />
      {view === 'api' ? (
        <>
          <p className="settings-overview-note">远程服务需填写 API 密钥（AES-256-GCM 本机加密保存），本机 Ollama / localhost 可留空。</p>
          <a className="settings-inline-link" href={'/agent-settings.html' + settingsQuery}>去分配 Agent 角色<ArrowUpRight size={15} aria-hidden="true" /></a>
        </>
      ) : (
        <>
          <p className="settings-overview-note">支持为不同研发环节混搭不同大模型（例如强推理模型做规格与审查，高性价比模型做编码）。</p>
          <a className="settings-inline-link" href={'/api-settings.html' + settingsQuery}>管理 API 服务<ArrowUpRight size={15} aria-hidden="true" /></a>
        </>
      )}
    </aside>
  );
}

function savedRoleBinding(snapshot: Snapshot, roleId: string) {
  const providerId = snapshot.roles[roleId];
  if (providerId === 'env') {
    return snapshot.environment.configured
      ? { name: '环境默认', model: snapshot.environment.model, status: 'configured' }
      : { name: '环境默认', model: '尚未配置环境模型', status: 'blocked' };
  }

  const cli = snapshot.localClis?.find(item => item.id === providerId);
  if (cli) return cli.configured
    ? { name: cli.name, model: cli.model, status: 'configured' }
    : { name: cli.name, model: cli.installed ? '请检查 CLI 登录状态' : '本机未安装', status: 'blocked' };
  if (providerId === 'codex-local') {
    const local = snapshot.codex;
    return local?.configured
      ? { name: local.name, model: local.model, status: 'configured' }
      : { name: '本机 Codex 不可用', model: '请检查登录或改用 API 服务', status: 'blocked' };
  }
  const provider = snapshot.providers.find(item => item.id === providerId);
  if (provider) return { name: provider.name, model: provider.model, status: 'configured' };
  return providerId
    ? { name: '绑定服务不可用', model: '请选择其他服务', status: 'blocked' }
    : { name: '映射未核对', model: '重新载入配置后核对', status: 'unknown' };
}

interface RoleProps {
  snapshot: Snapshot;
  roles: Snapshot['roles'];
  dirty: boolean;
  busy: boolean;
  saving: boolean;
  onChange: (role: string, value: string) => void;
  onApplyAll: (value: string) => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void;
}

export function RolesPanel({ snapshot, roles, dirty, busy, saving, onChange, onApplyAll, onSave }: RoleProps) {
  const options = snapshot.localClis?.filter(item => item.installed || Object.values(snapshot.roles).includes(item.id));
  const active = options?.filter(item => item.configured) ?? [];
  const [batchTarget, setBatchTarget] = useState<string>(snapshot.providers[0]?.id ?? active[0]?.id ?? 'env');

  return (
    <form id="agent-settings-form" className="settings-paper" onSubmit={onSave}>
      <div className="settings-paper-heading settings-paper-heading-flex">
        <div>
          <h2>角色分工与服务映射</h2>
          <p className="settings-paper-sub">为 5 个核心研发 Agent 分别指定模型服务，也可一键统一套用</p>
        </div>
        {(snapshot.providers.length > 0 || active.length > 0) && (
          <div className="settings-batch-bar">
            <select
              aria-label="批量套用服务"
              value={batchTarget}
              disabled={busy}
              onChange={e => setBatchTarget(e.currentTarget.value)}
            >
              <option value="env">环境默认</option>
              {active.map(item => <option key={item.id} value={item.id}>CLI · {item.name}</option>)}
              {snapshot.providers.map(p => (
                <option key={p.id} value={p.id}>{p.name} / {p.model}</option>
              ))}
            </select>
            <button
              type="button"
              className="settings-button settings-btn-compact"
              disabled={busy}
              onClick={() => onApplyAll(batchTarget)}
            >
              套用到全部
            </button>
          </div>
        )}
      </div>
      <fieldset id="agent-settings-fields" className="settings-fields" disabled={busy}>
        <legend className="settings-visually-hidden">选择各 Agent 调用的 API 服务</legend>
        {options && <p className="settings-paper-sub" style={{ padding: '12px 20px' }}>
          {active.length ? '可将本机 CLI 分配给各角色，项目主管使用需求分析角色。工具请求由 Taskflow 核对后执行。' : '暂无可绑定的本机 CLI，请在桌面端「本机 CLI」面板重新检测。'}
        </p>}
        {!options && snapshot.codex && <p className="settings-paper-sub">
          本机 Codex 可用于需求分析和项目主管的纯文本咨询。编码等需要工具调用的步骤请配置兼容的 API 服务。
        </p>}
        <div className="settings-role-columns settings-table-head" aria-hidden="true">
          <span>Agent 角色</span><span>核心职责</span><span>当前已生效</span><span>切换模型服务</span>
        </div>
        <div id="agent-role-bindings">
          {snapshot.roleDefinitions.map(role => {
            const applied = savedRoleBinding(snapshot, role.id);
            const visual = ROLE_VISUALS[role.id] ?? { icon: Bot, tone: 'slate' };
            const RoleIcon = visual.icon;
            return (
              <div className="settings-role" key={role.id}>
                <div className="settings-role-identity">
                  <span className={`settings-role-ico settings-tone-${visual.tone}`} aria-hidden="true">
                    <RoleIcon size={15} />
                  </span>
                  <label htmlFor={`agent-role-${role.id}`}>{role.label}</label>
                </div>
                <p className="settings-role-description" id={`agent-role-description-${role.id}`}>{role.description}</p>
                <p className="settings-role-applied" data-status={applied.status}>
                  <span className="settings-mobile-label">已应用</span>
                  <strong>{applied.name}</strong>
                  <small>{applied.model}</small>
                </p>
                <select
                  id={`agent-role-${role.id}`}
                  data-agent-role={role.id}
                  data-changed={roles[role.id] !== snapshot.roles[role.id]}
                  aria-describedby={`agent-role-description-${role.id}`}
                  value={roles[role.id] ?? 'env'}
                  onChange={event => onChange(role.id, event.currentTarget.value)}
                >
                  <option value="env">{snapshot.environment.configured ? `环境默认 / ${snapshot.environment.model}` : '环境默认（尚未配置）'}</option>
                  {options?.map(item => (
                    <option key={item.id} value={item.id} disabled={!item.configured}>
                      CLI · {item.name}{!item.installed ? '（未安装）' : !item.configured ? '（需登录）' : item.status === 'unknown' ? '（登录待核实）' : ''}
                    </option>
                  ))}
                  {!options && (snapshot.codex && role.id === 'spec' || snapshot.roles[role.id] === 'codex-local') && (
                    <option value="codex-local" disabled={!snapshot.codex?.configured}>
                      {snapshot.codex?.name ?? '本机 Codex'} / {snapshot.codex?.configured ? snapshot.codex.model : '不可用'}
                    </option>
                  )}
                  {snapshot.providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name} / {provider.model}</option>)}
                </select>
              </div>
            );
          })}
        </div>
      </fieldset>
      <footer className="settings-save">
        <p id="agent-settings-save-state" data-dirty={dirty}>{dirty ? '有未保存的角色分配' : `已应用配置版本 ${snapshot.revision}`}</p>
        <button id="save-agent-settings" type="submit" className="settings-button settings-primary" disabled={busy}>{saving ? '正在保存…' : '保存并应用'}</button>
      </footer>
    </form>
  );
}

interface ServiceProps {
  snapshot: Snapshot;
  busy: boolean;
  rowErrors: Record<string, string>;
  onSelectPreset: (preset: ProviderPreset, trigger: HTMLElement) => void;
  onEdit: (provider: Provider, trigger: HTMLElement) => void;
  onDelete: (provider: Provider) => void;
}

function ServiceRow({ provider, assignments, busy, error, onEdit, onDelete }: {
  provider: Provider;
  assignments: number;
  busy: boolean;
  error: string;
  onEdit: ServiceProps['onEdit'];
  onDelete: ServiceProps['onDelete'];
}) {
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectivityResult | null>(null);
  const matchedPreset = detectPresetByUrl(provider.baseUrl);

  useLayoutEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  async function runRowTest() {
    if (testing || busy) return;
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await testProviderConnection({ providerId: provider.id }));
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="settings-provider-row" data-provider-id={provider.id}>
      <div className="settings-provider-name">
        <div className="settings-provider-title-line">
          <span className={`settings-vendor-pill settings-tone-${matchedPreset?.tone ?? 'slate'}`}>
            {matchedPreset?.badge ?? 'API'}
          </span>
          <strong>{provider.name}</strong>
        </div>
        <p>{provider.baseUrl}</p>
      </div>
      <div className="settings-provider-model">
        <span className="settings-mobile-label">模型</span>
        <code>{provider.model}</code>
        {provider.pricing && (
          <small className="settings-price-tag">
            {provider.pricing.currency} {provider.pricing.inputPerMillion}/{provider.pricing.outputPerMillion} /1M
          </small>
        )}
      </div>
      <div className="settings-provider-usage">
        <span className="settings-key-status" data-configured={provider.hasKey}>
          <span className="settings-status-dot" data-configured={provider.hasKey} aria-hidden="true" />
          {provider.hasKey ? '密钥已设置' : '密钥未设置'}
        </span>
        <small>{assignments ? `${assignments} 个角色使用` : '尚未分配角色'}</small>
      </div>
      <div className="settings-provider-actions">
        <button type="button" className="settings-row-test" disabled={busy || testing} onClick={() => void runRowTest()}>
          {testing ? <Loader2 size={12} className="st-spin" /> : <Wifi size={12} />} 测试
        </button>
        <button type="button" data-edit-provider="" aria-label={`编辑 ${provider.name}`} disabled={busy} onClick={event => onEdit(provider, event.currentTarget)}>编辑</button>
        <button type="button" data-delete-provider="" aria-label={`删除 ${provider.name}`} disabled={busy} onClick={() => onDelete(provider)}>删除</button>
      </div>
      {testResult && (
        <p className={`settings-row-test-result ${testResult.ok ? 'is-ok' : 'is-fail'}`}>
          {testResult.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
          {testResult.ok
            ? `连通成功 · ${testResult.latencyMs ?? 0}ms（回复：${testResult.replyPreview}）`
            : `连通失败：${testResult.error}`}
        </p>
      )}
      <p ref={errorRef} className="settings-message settings-error settings-provider-error" data-provider-error="" role="alert" hidden={!error}>{error}</p>
    </div>
  );
}

export function ServicesPanel({ snapshot, busy, rowErrors, onSelectPreset, onEdit, onDelete }: ServiceProps) {
  const assignments = Object.values(snapshot.roles);
  return (
    <div className="settings-services-stack">
      <section className="settings-paper settings-catalog-card" aria-label="主流大模型快捷接入">
        <div className="settings-paper-heading settings-paper-heading-flex">
          <div>
            <h2><Sparkles size={15} className="settings-h2-ico" /> 主流大模型快捷接入</h2>
            <p className="settings-paper-sub">点击任一厂商自动填入官方地址与推荐模型，粘贴 API 密钥即可开用</p>
          </div>
          <span className="settings-catalog-tip"><KeyRound size={12} /> 兼容所有 OpenAI Chat Completions 接口</span>
        </div>
        <div className="settings-preset-grid">
          {PROVIDER_PRESETS.map(preset => (
            <button
              key={preset.id}
              type="button"
              data-quick-preset={preset.id}
              className="settings-preset-card"
              disabled={busy}
              onClick={event => onSelectPreset(preset, event.currentTarget)}
            >
              <div className="settings-preset-card-top">
                <span className={`settings-vendor-pill settings-tone-${preset.tone}`}>{preset.badge}</span>
                <strong>{preset.vendor}</strong>
              </div>
              <span className="settings-preset-card-model">{preset.defaultModel}</span>
              <span className="settings-preset-card-hint">{preset.local ? '本机免密钥' : '填 Key 开用'}</span>
            </button>
          ))}
        </div>
      </section>

      <section id="api-services-section" className="settings-paper" aria-labelledby="providers-heading">
        <div className="settings-paper-heading">
          <h2 id="providers-heading">已配置的服务 <span id="provider-count" className="settings-count">{snapshot.providers.length}</span></h2>
        </div>
        <p id="agent-providers-empty" className="settings-empty" hidden={snapshot.providers.length > 0}>
          还没有配置 API 服务。点击上方主流大模型卡片或右上角「添加服务」，填入密钥即可开始使用。
        </p>
        {snapshot.providers.length > 0 && <div className="settings-provider-columns settings-table-head" aria-hidden="true">
          <span>服务 / 地址</span><span>模型与单价</span><span>凭据与使用情况</span><span>操作</span>
        </div>}
        <div id="agent-providers" className="settings-provider-list">
          {snapshot.providers.map(provider => <ServiceRow
            key={provider.id}
            provider={provider}
            assignments={assignments.filter(id => id === provider.id).length}
            busy={busy}
            error={rowErrors[provider.id] ?? ''}
            onEdit={onEdit}
            onDelete={onDelete}
          />)}
        </div>
      </section>
    </div>
  );
}
