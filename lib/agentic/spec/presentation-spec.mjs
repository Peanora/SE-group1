const profiles = ['none','minimal','standard','rich'];
const list = value => Array.isArray(value) ? value : [];
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const clean = value => typeof value === 'string' ? value.trim() : '';
const strings = value => [...new Set([value].flat().map(clean).filter(Boolean))];

/** @param {{requirements?:string, repositoryProfile?:any, spec?:any}} [input] */
export function resolvePresentationProfile({requirements='',repositoryProfile,spec}={}) {
  const text = [requirements,spec?.title,spec?.summary].join(' ');
  const selected = spec?.presentationSpec?.profile;
  if (profiles.includes(selected)) return selected;
  const kind=repositoryProfile?.productKind;
  if (['library','cli','headless','http_service'].includes(kind)) return 'none';
  return classify(text,[text,kind,repositoryProfile?.engine].join(' '),spec?.uiFlows?.length);
}

function classify(text,context,hasFlows) {
  if (/无界面|无需界面|不含界面|无\s*UI|headless|no UI|without (?:a )?UI|(?:http|api|cli)[ -]only|web\s+api\b(?!.*(?:frontend|界面|页面|\bui\b))/i.test(text)) return 'none';
  if (/按钮|widget|button|界面|页面|样式|\bUI\b/i.test(text) && /修复|调整|微调|fix|single|单个|仅改/i.test(text)) return 'minimal';
  const ui = /网页|网站|前端|界面|页面|桌面|按钮|游戏|dashboard|web应用|web端|website|platformer|可玩|塔防|\b(web|desktop|ui|gui|game|widget|button|frontend)\b/i.test(text);
  if (!ui && /命令行|后端|服务端|工具库|\b(cli|api|http|library|backend)\b/i.test(text)) return 'none';
  if (/unity|unreal|虚幻|[23]d.{0,12}(game|游戏)|(?:game|游戏).{0,12}[23]d|复杂游戏|大型游戏|多界面|多页面|multi[- ]surface|complex game|design.heavy/i.test(context)) return 'rich';
  return ui || hasFlows || /interactive_|web_app|desktop_app|\b(web|desktop)\b/i.test(context) ? 'standard' : 'none';
}

// Whitelist fields. Keep incomplete rows and duplicate mode IDs visible to design review.
function rows(value,fields,arrays='') {
  return list(value).filter(record).map(item=>{
    const row = {};
    for (const key of fields.split(' ')) if (key in item) row[key]=clean(item[key]);
    for (const key of arrays.split(' ').filter(Boolean)) row[key]=strings(item[key]);
    return row;
  });
}

function optionalBlocks(raw) {
  const result = {};
  const v=raw.visualSystem, m=raw.interactionModel, r=raw.renderingAndAssetIdiom;
  if (record(v)) result.visualSystem={direction:clean(v.direction),hierarchy:v.hierarchy,
    tokens:v.tokens,references:list(v.references),consistencyRules:strings(v.consistencyRules)};
  if (Array.isArray(raw.spatialOrLayoutArchitecture)) result.spatialOrLayoutArchitecture=raw.spatialOrLayoutArchitecture.filter(record)
    .map(({surfaceId,composition,regions,scaleAndConstraints,adaptation})=>({
      surfaceId:clean(surfaceId),composition,regions:list(regions),scaleAndConstraints,adaptation,
    }));
  if (record(m)) result.interactionModel={initialMode:clean(m.initialMode),
    modes:rows(m.modes,'id inputOwner focusPolicy','allowedActions'),
    transitions:rows(m.transitions,'from action to','effects experienceIds')};
  if (record(r)) result.renderingAndAssetIdiom={renderingPath:clean(r.renderingPath),compositionStrategy:clean(r.compositionStrategy),
    assets:rows(r.assets,'id sourceRef intendedUse fallback verificationScenarioId','preserve allowedTransforms'),
    deviations:rows(r.deviations,'decision rationale validation')};
  return result;
}

export function normalizePresentationSpec(raw) {
  if (!record(raw) || !profiles.slice(1).includes(clean(raw.profile))) return undefined;
  const source=list(raw.scenarios).filter(record);
  const scenarios=rows(source,'id milestone','experienceIds preconditions actions expectedObservations requiredEvidence');
  return {version:1,profile:clean(raw.profile),...optionalBlocks(raw),
    surfaces:rows(raw.surfaces,'id kind purpose parentId','experienceIds'),
    stateToViewBindings:rows(raw.stateToViewBindings,'stateRef surfaceId observableResult','experienceIds'),
    scenarios:scenarios.map((s,i)=>source[i].core===false ? {...s,core:false} : s)};
}

function identity(row,key) {
  if (!record(row)) return JSON.stringify(row);
  if (key==='spatialOrLayoutArchitecture') return row.surfaceId;
  if (key==='stateToViewBindings') return JSON.stringify([row.surfaceId,row.stateRef]);
  if (key==='transitions') return JSON.stringify([row.from,row.action,row.to]);
  return row.id || JSON.stringify(row);
}

function combine(approved,generated,key) {
  if (Array.isArray(approved)) {
    const pending=[...list(generated)];
    const merged=approved.map(item=>{
      const index=pending.findIndex(other=>identity(item,key)===identity(other,key));
      return index<0 ? item : combine(item,pending.splice(index,1)[0],key);
    });
    return [...merged,...pending];
  }
  if (!record(approved)) return approved === '' ? generated : approved ?? generated;
  const output=record(generated) ? {...generated} : {};
  for (const [field,value] of Object.entries(approved)) {
    if (field!=='__proto__') output[field]=combine(value,output[field],field);
  }
  return output;
}

export function mergePresentationSpec(meeting,spec) {
  const approved=meeting?.prd?.presentationSpec ?? meeting?.presentationSpec ?? meeting;
  const generated=spec?.presentationSpec ?? spec;
  if (!normalizePresentationSpec(approved)) return normalizePresentationSpec(generated);
  return normalizePresentationSpec(combine(approved,normalizePresentationSpec(generated),''));
}

export function presentationSummaryForTask(raw,task) {
  const p=normalizePresentationSpec(raw);
  if (!p) return undefined;
  const ids=new Set(strings(task?.experienceIds));
  const requested=strings(task?.scenarioIds);
  const milestone=task?.milestone;
  if (!ids.size && !milestone && !requested.length) return p;
  const matches=item=>item.experienceIds.some(id=>ids.has(id));
  p.scenarios=p.scenarios.filter(s=>matches(s) || requested.includes(s.id) || (milestone && s.milestone===milestone));
  for (const s of p.scenarios) for (const id of s.experienceIds) ids.add(id);
  const surfaces=new Set(p.surfaces.filter(matches).map(s=>s.id));
  for (const b of p.stateToViewBindings.filter(matches)) surfaces.add(b.surfaceId);
  p.surfaces=p.surfaces.filter(s=>surfaces.has(s.id));
  p.stateToViewBindings=p.stateToViewBindings.filter(b=>surfaces.has(b.surfaceId));
  if (p.spatialOrLayoutArchitecture) p.spatialOrLayoutArchitecture=p.spatialOrLayoutArchitecture.filter(l=>surfaces.has(l.surfaceId));
  const rendering=p.renderingAndAssetIdiom;
  if (rendering) rendering.assets=rendering.assets.filter(a=>p.scenarios.some(s=>s.id===a.verificationScenarioId));
  return p;
}
