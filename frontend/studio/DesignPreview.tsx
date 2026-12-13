import { useState } from 'react';
import { ArrowRight, Blocks, Download, FileJson, UserRound } from 'lucide-react';
import { deriveDesign, renderDerivedDesign, specJson } from '../../lib/agentic/spec/requirements.mjs';
import { renderMarkdownHtml } from './api';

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

export function DesignPreview({ source, recorded }: { source: unknown; recorded?: string }) {
  let design: Design;
  try {
    design = deriveDesign(source);
  } catch (error) {
    return <p className="tf-gap-note" role="alert">{error instanceof Error ? error.message : '请检查需求规格内容。'}</p>;
  }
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
    <ServiceView design={design} />
    <details className="tf-fold" open={!design.services.length}>
      <summary>完整逻辑设计　{design.modules.length} 个模块 · {design.contracts.length} 条行为契约 · {design.constraints.length} 项质量约束</summary>
      <article className="st-md" dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(markdown) }} />
    </details>
  </section>;
}
