import { useState } from 'react';
import { ArrowRight, Blocks, Download, FileJson, Layers, Sparkles, UserRound } from 'lucide-react';
import { deriveDesign, renderDerivedDesign, specJson } from '../../lib/agentic/spec/requirements.mjs';
import { renderMarkdownHtml } from './api';
import './presentation-evidence.css';
import type { PresentationSpec } from './types';

type Design = ReturnType<typeof deriveDesign>;
type Interaction = { id: string; title: string; actor: string; context: string; steps: string[]; result: string };
type Component = { id: string; title: string; serviceIds: string[]; acceptanceIds: string[]; qualityIds: string[] };

export function download(name: string, text: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(new Blob([text], { type: name.endsWith('.json') ? 'application/json' : 'text/markdown' }));
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ServiceView({ design }: { design: Design }) {
  const [index, setIndex] = useState(0);
  const interactions: Interaction[] = design.interactions;
  const flow = interactions[index];
  const service = design.services[index];
  if (!service || !flow) return null;
  const modules: Component[] = design.modules.filter((m: Component) => service.requires.includes(m.id));
  return <section className="tf-service">
    <label>场景与模块依赖
      <select value={index} onChange={event => setIndex(Number(event.target.value))}>
        {interactions.map((item, i) => <option key={item.id} value={i}>{item.title}</option>)}
      </select>
    </label>
    <div className="tf-service-route">
      <div><small>发起角色</small><strong><UserRound size={16} />{flow.actor || '待明确'}</strong></div>
      <ArrowRight size={18} />
      <div><small>应用服务</small><strong>{flow.title}</strong><code>{service.id}</code></div>
      <ArrowRight size={18} />
      <div><small>依赖模块</small>
        {modules.map(m => <p key={m.id}><b>{m.title}</b>{m.serviceIds.length > 1 && <em>{m.serviceIds.length} 个服务共用</em>}</p>)}
        {!modules.length && <p>未提供明确关联</p>}
      </div>
    </div>
    <div className="tf-service-result" aria-live="polite">
      {flow.context && <p><b>前提</b>{flow.context}</p>}
      {!!flow.steps.length && <p><b>交互</b>{flow.steps.join(' → ')}</p>}
      {flow.result && <p><b>预期</b>{flow.result}</p>}
    </div>
  </section>;
}

function InteractionModelBlock({ spec }: { spec: PresentationSpec }) {
  const model = spec.interactionModel;
  if (!model || (!model.initialMode && !model.modes?.length && !model.transitions?.length)) return null;
  return <div className="tf-pres-box" data-testid="presentation-interaction-model">
    <strong>交互模式与状态切换</strong>
    {model.initialMode && <small>初始模式：<code>{model.initialMode}</code></small>}
    {!!model.modes?.length && <ul className="tf-pres-list">
      {model.modes.map(mode => <li key={mode.id}>
        <code>{mode.id}</code>
        {mode.inputOwner && <> · 输入归属：{mode.inputOwner}</>}
        {mode.focusPolicy && <> · 焦点策略：{mode.focusPolicy}</>}
        {!!mode.allowedActions?.length && <> · 允许操作：{mode.allowedActions.join('、')}</>}
      </li>)}
    </ul>}
    {!!model.transitions?.length && <ul className="tf-pres-list">
      {model.transitions.map((tr, i) => <li key={`${tr.from}-${tr.action}-${tr.to}-${i}`}>
        <code>{tr.from}</code> → <b>{tr.action}</b> → <code>{tr.to}</code>
        {!!tr.effects?.length && <small>（{tr.effects.join('；')}）</small>}
      </li>)}
    </ul>}
  </div>;
}

function AssetFidelityBlock({ spec }: { spec: PresentationSpec }) {
  const rendering = spec.renderingAndAssetIdiom;
  if (!rendering) return null;
  const assets = rendering.assets ?? [];
  const deviations = rendering.deviations ?? [];
  if (!rendering.renderingPath && !rendering.compositionStrategy && !assets.length && !deviations.length) return null;
  return <div className="tf-pres-box" data-testid="presentation-asset-fidelity">
    <strong>渲染管线与素材保真约束</strong>
    {(rendering.renderingPath || rendering.compositionStrategy) && (
      <small>{[rendering.renderingPath, rendering.compositionStrategy].filter(Boolean).join(' · ')}</small>
    )}
    {!!assets.length && <ul className="tf-pres-list">
      {assets.map(asset => <li key={asset.id}>
        <code>{asset.id}</code>
        {asset.intendedUse && <>（{asset.intendedUse}）</>}
        {!!asset.preserve?.length && <> · <b>必须保留</b>：{asset.preserve.join('、')}</>}
        {!!asset.allowedTransforms?.length && <> · 允许变换：{asset.allowedTransforms.join('、')}</>}
        {asset.verificationScenarioId && <> · 核验场景：<code>{asset.verificationScenarioId}</code></>}
      </li>)}
    </ul>}
    {!!deviations.length && <ul className="tf-pres-list">
      {deviations.map((dev, i) => <li key={i}>偏差决策：{dev.decision}（{dev.rationale || '待补充依据'}）</li>)}
    </ul>}
  </div>;
}

export function PresentationSpecPanel({ spec }: { spec?: PresentationSpec | null }) {
  if (!spec || spec.profile === 'none') return null;
  const surfaces = spec.surfaces ?? [];
  const scenarios = spec.scenarios ?? [];
  const bindings = spec.stateToViewBindings ?? [];
  const visual = spec.visualSystem;
  return <section className="tf-pres-card" data-testid="presentation-spec-panel">
    <div className="tf-pres-head">
      <h4><Sparkles size={15} /> 表现层与交互规格（PresentationSpec）</h4>
      <div className="tf-pres-pills">
        <span className={`tf-pres-pill is-${spec.profile}`}>档位：{spec.profile}</span>
        {!!surfaces.length && <span className="tf-pres-pill"><Layers size={12} /> {surfaces.length} 个界面/视图面</span>}
        {!!scenarios.length && <span className="tf-pres-pill">{scenarios.length} 条体验验收场景</span>}
        {!!bindings.length && <span className="tf-pres-pill">{bindings.length} 条状态绑定</span>}
      </div>
    </div>
    <div className="tf-pres-grid">
      {visual && (visual.direction || visual.consistencyRules?.length) && (
        <div className="tf-pres-box" data-testid="presentation-visual-system">
          <strong>视觉体系与一致性约束</strong>
          {visual.direction && <small>{visual.direction}</small>}
          {!!visual.consistencyRules?.length && <ul className="tf-pres-list">
            {visual.consistencyRules.map((rule, idx) => <li key={idx}>{rule}</li>)}
          </ul>}
        </div>
      )}
      {!!surfaces.length && (
        <div className="tf-pres-box" data-testid="presentation-surfaces">
          <strong>界面 / 视口表面（Surfaces）</strong>
          <ul className="tf-pres-list">
            {surfaces.map(surface => <li key={surface.id}>
              <code>{surface.id}</code>
              {surface.kind && <> [{surface.kind}]</>}
              {surface.purpose && <> — {surface.purpose}</>}
              {!!surface.experienceIds?.length && <small> ({surface.experienceIds.join(', ')})</small>}
            </li>)}
          </ul>
        </div>
      )}
      <InteractionModelBlock spec={spec} />
      <AssetFidelityBlock spec={spec} />
    </div>
    {!!scenarios.length && <details className="tf-fold">
      <summary>体验验收场景与证据要求（{scenarios.length}）</summary>
      <ul className="tf-pres-list">
        {scenarios.map(sc => <li key={sc.id}>
          <code>{sc.id}</code>
          {sc.milestone && <> [{sc.milestone}]</>}
          {!!sc.experienceIds?.length && <> · {sc.experienceIds.join(' / ')}</>}
          {!!sc.requiredEvidence?.length && <> · 必需证据：{sc.requiredEvidence.join('、')}</>}
        </li>)}
      </ul>
    </details>}
  </section>;
}

export function DesignPreview({ source, recorded, presentationSpec }: {
  source: unknown;
  recorded?: string;
  presentationSpec?: PresentationSpec | null;
}) {
  let design: Design;
  try {
    design = deriveDesign(source);
  } catch (error) {
    return <p className="tf-gap-note" role="alert">{error instanceof Error ? error.message : '请检查需求规格内容。'}</p>;
  }
  const resolvedPresentation = presentationSpec ?? (
    source && typeof source === 'object' && 'presentationSpec' in source
      ? (source as { presentationSpec?: PresentationSpec | null }).presentationSpec
      : null
  );
  const markdown = renderDerivedDesign(design);
  const json = specJson(design);
  return <section className="tf-derived" data-testid="derived-design">
    <div className="tf-heading-line">
      <h3><Blocks size={17} /> 程序生成的设计规格</h3>
      <div className="st-btn-row">
        <button type="button" className="st-btn st-btn-ghost st-btn-sm" onClick={() => download('design-base.json', json)}><FileJson size={14} /> JSON</button>
        <button type="button" className="st-btn st-btn-ghost st-btn-sm" onClick={() => download('design-base.md', markdown)}><Download size={14} /> Markdown</button>
      </div>
    </div>
    <p role="status">{recorded ? (recorded === json ? '与本轮归档的逻辑设计一致。' : '与本轮归档存在差异，请核对需求版本。') :
      '根据当前需求在本机生成，仅供预览。'}本次生成未调用模型，未改动运行记录。</p>
    <PresentationSpecPanel spec={resolvedPresentation} />
    <ServiceView design={design} />
    <details className="tf-fold" open={!design.services.length}>
      <summary>完整逻辑设计　{design.modules.length} 个模块 · {design.contracts.length} 条行为契约 · {design.constraints.length} 项质量约束</summary>
      <article className="st-md" dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(markdown) }} />
    </details>
  </section>;
}
