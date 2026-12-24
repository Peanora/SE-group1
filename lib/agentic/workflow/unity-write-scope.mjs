export function normalizeWriteRule(rule) {
  if (typeof rule !== 'string') return '';
  const file = rule.trim().replaceAll('\\','/').replace(/^\.\//u,'').replace(/\/+$/u,'');
  if (/[<>:"|?*\u0000-\u001f]/u.test(file) || file.split('/').some(p => !p || /[. ]$/u.test(p))) return '';
  return file;
}

export function isUnityProfile(profile) {
  return profile?.isUnity === true || profile?.engine === 'unity';
}

function parents(file) {
  const parts = file.split('/');
  const dirs = [];
  while (parts.length > 2) {
    parts.pop();
    dirs.push(parts.join('/'));
  }
  return dirs;
}

const restricted = /^(?:Assets\/ExternalAssets|ProjectSettings|Packages)(?:\.meta|\/|$)/iu;
const key = file => file.toLowerCase();
const meta = file => /\.meta$/iu.test(file);

function inventory(paths) {
  const known = new Set();
  for (const file of paths.map(normalizeWriteRule)) {
    known.add(key(file));
    for (const dir of parents(file)) known.add(key(dir));
  }
  return known;
}

function deriveMetadata(rules, known, denied, excluded) {
  const exactMetaAllowlist = new Set(), dirMetaAllowlist = new Set();
  function add(file, set) {
    const companion = file + '.meta';
    if (!known.has(key(file)) && !known.has(key(companion)) && !denied(file) &&
        !denied(companion) && !excluded.some(p=>key(p)===key(companion))) set.add(companion);
  }
  for (const rule of rules) {
    if (!key(rule).startsWith('assets/') || meta(rule) || denied(rule) || known.has(key(rule))) continue;
    add(rule, exactMetaAllowlist);
    for (const dir of parents(rule)) add(dir, dirMetaAllowlist);
  }
  return {exactMetaAllowlist, dirMetaAllowlist};
}

/**
 * @param {{writePaths:string[],existingPaths?:Iterable<string>,isUnity?:boolean,
 * protectedMatcher?:(file:string)=>boolean,exact?:boolean,excluded?:string[]}} options
 */
export function deriveUnityWriteScope({writePaths, existingPaths = [], isUnity = false,
  protectedMatcher = null, exact = false, excluded = []}) {
  const rules = [...new Set((writePaths || []).map(normalizeWriteRule).filter(Boolean))];
  const known = inventory(isUnity ? Array.from(existingPaths || []) : []);
  const denied = file => restricted.test(file) || Boolean(protectedMatcher?.(file));
  const {exactMetaAllowlist, dirMetaAllowlist} = deriveMetadata(isUnity ? rules : [], known, denied, excluded);
  const canonical = isUnity ? key : file=>file;
  const normalized = rules.map(canonical);
  const covers = file => normalized.includes(canonical(file)) ||
    (!exact && normalized.some(rule => !meta(rule) && canonical(file).startsWith(rule + '/')));
  const metadata = new Set([...exactMetaAllowlist,...dirMetaAllowlist].map(key));
  function allowsMeta(file, existedBefore, action) {
    if (excluded.some(p=>key(p)===key(file))) return false;
    if (normalized.includes(key(file))) return true;
    if (existedBefore || known.has(key(file)) || action !== 'create') return false;
    const asset = file.slice(0,-5);
    if (!key(asset).startsWith('assets/') || known.has(key(asset)) || denied(asset)) return false;
    return metadata.has(key(file)) || covers(asset);
  }
  function isAllowed(relPath, {existedBefore = false, action = 'create'} = {}) {
    const file = normalizeWriteRule(relPath);
    if (!file || (isUnity && (denied(file) || /^Assets\.meta$/iu.test(file)))) return false;
    return isUnity && meta(file) ? allowsMeta(file, existedBefore, action) : covers(file);
  }
  return {rules, exactMetaAllowlist, dirMetaAllowlist, isAllowed};
}

export function assignParentDirMetaOwners(tasks, existingPaths = []) {
  const owners = new Map();
  const scopes = new Map(tasks.map(task=>[task,deriveUnityWriteScope({writePaths:task.writePaths,existingPaths,isUnity:true})]));
  for (const task of tasks) {
    for (const file of task.writePaths || []) if (meta(file)) owners.set(key(normalizeWriteRule(file)),task.id);
  }
  for (const task of [...tasks].sort((a,b) => String(a.id).localeCompare(String(b.id)))) {
    const scope = scopes.get(task);
    for (const file of [...scope.dirMetaAllowlist,...scope.exactMetaAllowlist]) {
      if (!owners.has(key(file))) owners.set(key(file),task.id);
    }
  }
  return tasks.map(task => {
    const scope = scopes.get(task);
    const excludedMetaPaths = [...owners].filter(([file,id])=>id!==task.id && scope.isAllowed(file)).map(([file])=>file);
    return {...task,excludedMetaPaths};
  });
}

export function workerWriteScope(inspection, task, writePaths) {
  const existingPaths = inspection?.existingPaths || [];
  if (!isUnityProfile(inspection) && !/unity/iu.test(inspection?.techStack) &&
      !existingPaths.some(p=>key(p)==='projectsettings/projectversion.txt')) return null;
  return deriveUnityWriteScope({writePaths:writePaths ?? ['Assets'], existingPaths, isUnity:true,
    exact:task?.exactWrites, excluded:task?.excludedMetaPaths});
}
