import { normalizePresentationSpec } from './presentation-spec.mjs';

function checkModes(model,issue) {
  if (!model) return;
  const {initialMode,modes,transitions}=model;
  const graph=new Map(modes.map(m=>[m.id,[]]));
  if (graph.size!==modes.length || modes.some(m=>!m.id || !m.inputOwner || !m.focusPolicy))
    issue('04','模式 ID 必须唯一且具备 inputOwner 和 focusPolicy');
  if (!initialMode || !graph.has(initialMode)) return issue('03','initialMode 未指向有效模式');
  for (const edge of transitions) {
    if (!graph.has(edge.from) || !graph.has(edge.to)) return issue('03','未知模式 '+edge.from+' → '+edge.to);
    graph.get(edge.from).push(edge.to);
  }
  const reached=new Set([initialMode]);
  for (const id of reached) for (const next of graph.get(id)) reached.add(next);
  for (const id of graph.keys()) if (!reached.has(id)) issue('03','无法从初始模式到达 '+id);
}

function checkLinks(p,criteria,issue) {
  const linked=new Set([...p.surfaces,...p.scenarios].flatMap(s=>s.experienceIds));
  for (const c of criteria) {
    if (c.required!==false && /^EXP-/u.test(c.id) && !linked.has(c.id)) issue('02','缺少界面或场景关联 '+c.id);
  }
  const surfaces=new Set(p.surfaces.map(s=>s.id).filter(Boolean));
  for (const b of p.stateToViewBindings) {
    if (!surfaces.has(b.surfaceId) || !b.observableResult) issue('05','无效界面或缺少可观察结果 '+b.stateRef);
  }
  const scenarios=new Set(p.scenarios.map(s=>s.id).filter(Boolean));
  for (const a of p.renderingAndAssetIdiom?.assets || []) {
    if (!a.sourceRef || !a.preserve.length || !scenarios.has(a.verificationScenarioId))
      issue('06','资产缺少来源、保真约束或有效验证场景 '+a.id);
  }
}

function directlyClaims(task,s) {
  return task.scenarioIds?.includes(s.id) || s.experienceIds.some(id=>task.experienceIds?.includes(id));
}

function checkPlan(p,plan,issue) {
  const tasks=plan?.tasks || [];
  const core=p.scenarios.filter(s=>s.core!==false);
  for (const s of core) {
    if (p.profile==='rich' && !s.requiredEvidence.some(e=>['full_frame','motion_sequence','input_trace'].includes(e)))
      issue('07','核心场景缺少运行证据 '+s.id);
    if (!tasks.some(t=>directlyClaims(t,s) || (s.milestone && t.milestone===s.milestone)))
      issue('08','没有任务认领场景 '+s.id);
  }
  const first=tasks.filter(t=>t.milestone==='M1');
  const later=new Set(tasks.filter(t=>/^M(?:[2-9]|\d{2,})$/u.test(t.milestone)).map(t=>t.id));
  for (const t of first) if (t.dependsOn?.some(id=>later.has(id))) issue('09','M1 任务依赖后续里程碑 '+t.id);
  if (plan?.planningStrategy==='vertical_first') checkLead(first,core,issue);
}

function checkLead(first,core,issue) {
  const scenarios=core.filter(s=>s.milestone==='M1');
  const lead=first.some(t=>scenarios.every(s=>directlyClaims(t,s) ||
    (first.length===1 && !t.scenarioIds?.length && !t.experienceIds?.length)));
  if (!lead || first.length>3 || !scenarios.length) issue('10','M1 需由一个主任务覆盖首批核心场景，总任务数不超过 3');
}

export function presentationFindings({spec,taskPlan,enforcePresentationSpec,presentationProfile},contract) {
  const result=[];
  const issue=(code,detail)=>result.push({id:'DR-P'+code,target:Number(code)<8?'spec':'planning',title:'表现与交互架构检查',detail});
  const p=normalizePresentationSpec(spec?.presentationSpec);
  if (!p) {
    if (enforcePresentationSpec===true || ['minimal','standard','rich'].includes(presentationProfile))
      issue('01','交互产品缺少 presentationSpec');
    return result;
  }
  checkLinks(p,contract?.criteria || [],issue);
  checkModes(p.interactionModel,issue);
  checkPlan(p,taskPlan,issue);
  return result;
}
