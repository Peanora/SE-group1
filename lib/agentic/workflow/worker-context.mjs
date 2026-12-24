import { presentationSummaryForTask } from '../spec/presentation-spec.mjs';
import { experienceSummary } from '../spec/experience-contract.mjs';
import { format3dWorkerGuidance, select3dQualityRulesForTask } from './domain-packs/game-3d-quality.mjs';
import { unity3dEngineMapping } from './domain-packs/unity.mjs';

/** @param {{repositoryProfile?:any, requirements?:any}} [facts] */
function taskGuidance(spec, task, facts = {}) {
  if (!task) return {};
  const repositoryProfile = facts.repositoryProfile || spec?.repositoryProfile;
  const engine = repositoryProfile?.engine || spec?.engine || repositoryProfile?.techStack;
  const rules = select3dQualityRulesForTask({
    task, spec, repositoryProfile, requirements: facts.requirements, engine,
    engineMapping: {unity: unity3dEngineMapping},
  });
  return rules.length ? {game3dGuidance: format3dWorkerGuidance(rules)} : {};
}

export function workerExperience(spec,taskPlan,facts = {}) {
  const contract = spec?.experienceContract;
  const task = taskPlan?.tasks?.length === 1 ? taskPlan.tasks[0] : null;
  const presentationSpec=presentationSummaryForTask(spec?.presentationSpec,task);
  const context={...taskGuidance(spec,task,facts), ...(presentationSpec ? {presentationSpec} : {})};
  if (!contract) return context;
  const subset = JSON.parse(experienceSummary(contract,task));
  return subset.criteria.length ? { ...context, experienceContract:subset } : context;
}

// Omit a new-file hunk only when the entire text is already present in the review packet.
export function compactReviewPatch(patch,files) {
  const sources=new Map(files.map(f=>[f.path,f.content]));
  return patch.split(/(?=^diff --git )/mu).map(section=>{
    const header=/^diff --git a\/(.+) b\/\1\nnew file mode 100\d{3}\nindex [\da-f]+\.\.[\da-f]+\n--- \/dev\/null\n\+\+\+ b\/\1\n@@ -0,0 \+1(?:,\d+)? @@\n/u.exec(section);
    if(!header || !sources.has(header[1])) return section;
    const lines=section.slice(header[0].length).replace(/\n$/u,'').split('\n');
    if(!lines.every(line=>line.startsWith('+'))) return section;
    const text=lines.map(line=>line.slice(1)).join('\n')+'\n';
    if(text!==sources.get(header[1])) return section;
    return header[0].split('@@')[0]+'[Full addition in candidateFiles: '+header[1]+']\n';
  }).join('');
}

// Keep original requirements and explicit human feedback. Filter only machine-generated failure lists.
export function workerBrief(requirements,task) {
  const marker='\n\n## 主管自动返工\n';
  if(typeof requirements!=='string') return '';
  const offset=requirements.lastIndexOf(marker);
  if(offset<0 || !task.writePaths?.length) return requirements;
  const lines=requirements.slice(offset+marker.length).split('\n');
  const owned=task.writePaths.map(file=>file.replaceAll('\\','/').toLowerCase());
  const relevant=line=>owned.some(file=>line.replaceAll('\\','/').toLowerCase().includes(file));
  const issue=line=>/^- \[[^\]]+\.(?:cs|js|ts|mjs|unity)\] /iu.test(line);
  if(!lines.some(line=>issue(line)&&relevant(line))) return requirements;
  const selected=lines.filter(line=>!issue(line)||relevant(line));
  return requirements.slice(0,offset)+marker+selected.join('\n');
}

export function workerPaths(paths,task) {
  if(!task?.writePaths?.length) return paths.slice(0,120);
  const owned=new Set(task.writePaths);
  const dirs=task.writePaths.map(file=>file.slice(0,file.lastIndexOf('/')+1)).filter(Boolean);
  const related=paths.filter(p=>!owned.has(p) && dirs.some(dir=>p.startsWith(dir)) &&
    !/\.(?:meta|png|jpg|mat|asset|wav|fbx)$/iu.test(p));
  return related.slice(0,24);
}
