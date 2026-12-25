import { appendFile, lstat, mkdir, open, readFile, readdir, realpath, rmdir, stat, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_EXTERNAL_ASSETS_MOUNT = 'Content/ExternalAssets';
export const DEFAULT_LOCAL_ASSET_POOL_DIRS = ['E:\\UE5_Assets'];
const asset = /\.(?:uasset|umap|fbx|glb|gltf|obj|png|jpe?g|tga|exr|hdr)$/iu;
const ignored = /^(?:\.git|Saved|Intermediate|DerivedDataCache|Binaries|node_modules)$/iu;
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function validMount(mount) {
  return mount && !mount.includes('..') && !/[:\u0000-\u001f*?[\]]/u.test(mount)
    && mount.split('/').every(part => part && !/[. ]$/u.test(part) && !/^\.(?:git|taskflow)$/iu.test(part));
}

export function normalizeExternalAssetsConfig(raw) {
  const result = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const mount = typeof item?.mount === 'string' ? item.mount.trim().replaceAll('\\', '/').replace(/\/+$/u, '') : '';
    const source = typeof item?.source === 'string' ? item.source.trim() : '';
    if (!validMount(mount) || !path.isAbsolute(source) || source.includes('\0') || item.readOnly === false) continue;
    if (!result.some(m => m.mount.toLowerCase() === mount.toLowerCase())) result.push({ mount, source, readOnly: true });
  }
  return result;
}

const engineClasses = ['TextureCube','Texture2D','PackedLevelActor','BlueprintGeneratedClass',
  'SkeletalMesh','StaticMesh','MaterialInstanceConstant','Material','AnimSequence','World'];

export async function inspectAssetMetadata(filePath) {
  let handle;
  try {
    const ext = path.extname(filePath).toLowerCase();
    if (!asset.test(filePath) || !(await lstat(filePath)).isFile()) return null;
    if (ext !== '.uasset') return {assetClass:ext.slice(1).toUpperCase()};
    handle = await open(filePath,'r');
    const buffer = Buffer.alloc(16384);
    const {bytesRead} = await handle.read(buffer,0,buffer.length,0);
    const header = buffer.toString('latin1',0,bytesRead);
    const assetClass = engineClasses.find(name=>header.includes(name));
    return assetClass ? {assetClass} : null;
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(()=>{});
  }
}

export const HIGH_POLY_MESH_BYTES = 15 * 1024 * 1024;
export const ULTRA_RES_TEXTURE_BYTES = 10 * 1024 * 1024;
const textureBucketRe = /^(?:textures?|maps|thumbs|previews|hdri?s?|skybox(?:es)?)$/iu;
const textureFileRe = /\.(?:png|jpe?g|tga|exr|hdr)$/iu;
const hdriFileRe = /\.(?:exr|hdr)$/iu;

async function scanDirEntries(dir, depth) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const dirs = [];
  const localFiles = [];
  let textureCount = 0;
  let nonHdriTextureCount = 0;
  let geometry = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink() || ignored.test(entry.name)) continue;
    if (entry.isDirectory() && depth > 0) dirs.push(entry.name);
    else if (entry.isFile() && asset.test(entry.name)) {
      if (textureFileRe.test(entry.name)) {
        textureCount++;
        if (!hdriFileRe.test(entry.name)) nonHdriTextureCount++;
      } else geometry = true;
      localFiles.push(entry.name);
    }
  }
  return { dirs, localFiles, textureCount, nonHdriTextureCount, geometry };
}

async function* files(dir, depth, kits = null, relative = '') {
  const { dirs, localFiles, nonHdriTextureCount, geometry } = await scanDirEntries(dir, depth);
  for (const name of localFiles) yield name;
  for (const name of dirs) {
    for await (const child of files(path.join(dir, name), depth - 1, kits, relative + '/' + name)) {
      yield name + '/' + child;
    }
  }
  recordIncompleteKit(kits, relative, nonHdriTextureCount, geometry, path.basename(dir));
}

function recordIncompleteKit(kits, relative, textureCount, geometry, dirName) {
  if (kits && kits.length < 20 && textureCount >= 2 && !geometry && !textureBucketRe.test(dirName)) {
    kits.push({path:relative, textureCount, reason:'missing_geometry_asset'});
  }
}

async function sampleLibrary(source, name, depth, limit) {
  const row = {name,source,assetCount:0,categories:{},sampleClasses:{},incompleteKits:[]};
  for await (const file of files(source, depth, row.incompleteKits, name)) {
    if (row.assetCount >= limit) break;
    row.assetCount++;
    const category = classify(file);
    row.categories[category] = (row.categories[category] || 0)+1;
    if (!/\.uasset$/iu.test(file)) continue;
    const type = (await inspectAssetMetadata(path.join(source,file)))?.assetClass;
    if (type) row.sampleClasses[type] = (row.sampleClasses[type] || 0)+1;
  }
  return row;
}

async function poolRoot(candidate) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) return null;
  const root = await realpath(candidate).catch(()=>null);
  return root && (await lstat(root).catch(()=>null))?.isDirectory() ? root : null;
}

export async function discoverLocalAssetPoolLibraries({env=process.env, extraDirs=[], maxDepth=4, maxSampleFiles=400}={}) {
  const pools = [];
  const libraries = [];
  for (const candidate of [env.TASKFLOW_EXTERNAL_ASSETS_DIR,...extraDirs,...DEFAULT_LOCAL_ASSET_POOL_DIRS]) {
    const root = await poolRoot(candidate);
    if (!root || pools.includes(root)) continue;
    pools.push(root);
    for (const entry of await readdir(root,{withFileTypes:true}).catch(()=>[])) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || ignored.test(entry.name)) continue;
      libraries.push(await sampleLibrary(path.join(root,entry.name),entry.name,maxDepth,maxSampleFiles));
    }
  }
  return {pools,libraries};
}

export async function detectDefaultExternalAssetPool({ env = process.env, engine = null } = {}) {
  const candidates = [env.TASKFLOW_EXTERNAL_ASSETS_DIR, ...(engine === 'unreal' ? DEFAULT_LOCAL_ASSET_POOL_DIRS : [])];
  for (const source of candidates) {
    if (!source || !path.isAbsolute(source)) continue;
    for await (const file of files(source, Infinity)) {
      if (file) return [{ mount: DEFAULT_EXTERNAL_ASSETS_MOUNT, source, readOnly: true }];
    }
  }
  return [];
}

export async function resolveEffectiveExternalAssets({ manifest = null, repositoryProfile = null, env = process.env } = {}) {
  const mounts = normalizeExternalAssetsConfig(manifest?.externalAssets);
  if (mounts.length || (repositoryProfile?.engine !== 'unreal' && manifest?.archetype !== 'unreal-game')) return mounts;
  return detectDefaultExternalAssetPool({ env, engine: 'unreal' });
}

async function info(file) {
  return lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

// A linked worktree's gitdir holds HEAD, but info/exclude belongs to its commondir.
async function excludeMounts(root, mounts) {
  let git = path.join(root, '.git');
  const meta = await info(git);
  if (!meta) return;
  if (meta.isFile()) {
    const pointer = /^gitdir: (.+)$/u.exec((await readFile(git, 'utf8')).trim());
    if (!pointer) return;
    git = path.resolve(root, pointer[1]);
    const common = path.join(git, 'commondir');
    if (await info(common)) git = path.resolve(git, (await readFile(common, 'utf8')).trim());
  } else if (!meta.isDirectory()) return;
  const dir = path.join(git, 'info');
  const file = path.join(dir, 'exclude');
  if ((await info(dir))?.isSymbolicLink() || (await info(file))?.isSymbolicLink()) throw Error('Unsafe Git exclude path');
  await mkdir(dir, { recursive: true });
  const previous = (await info(file)) ? await readFile(file, 'utf8') : '';
  const existing = new Set(previous.split(/\r?\n/u));
  // A directory-only pattern alone does not match a POSIX symlink.
  const rules = mounts.flatMap(({ mount }) => [mount + '/', '/' + mount]).filter(rule => !existing.has(rule));
  if (rules.length) await appendFile(file, '\n' + rules.join('\n') + '\n');
}

async function safeParents(root, mount) {
  let dir = root;
  for (const part of mount.split('/').slice(0, -1)) {
    dir = path.join(dir, part);
    const parent = await info(dir);
    if (!parent) break;
    if (!parent.isDirectory() || parent.isSymbolicLink()) return false;
  }
  return true;
}

function containsPath(root, candidate) {
  const rel = path.relative(root, candidate);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

async function mountOne(root, { mount, source }) {
  const target = path.resolve(root, mount);
  const actual = await directorySource(source);
  if (!actual) return 'missing_source';
  const workspace = await realpath(root);
  if (containsPath(actual, workspace) || containsPath(workspace, actual)) return 'recursive_source';
  if (!await safeParents(root, mount)) return 'unsafe_parent';
  const current = await info(target);
  if (current?.isSymbolicLink()) {
    if (await realpath(target).catch(() => null) === actual) return 'already_mounted';
    await unlink(target);
  } else if (current) {
    if (!current.isDirectory()) return 'existing_file';
    if ((await readdir(target)).length) return 'existing_dir';
    await rmdir(target);
  }
  await mkdir(path.dirname(target), { recursive: true });
  await symlink(actual, target, linkType);
  return 'mounted';
}

export async function mountExternalAssets(workspaceDir, mounts) {
  const result = { mounted: [], skipped: [] };
  for (const entry of normalizeExternalAssetsConfig(mounts)) {
    const status = await mountOne(path.resolve(workspaceDir), entry);
    const list = ['mounted', 'already_mounted'].includes(status) ? result.mounted : result.skipped;
    list.push({ ...entry, status });
  }
  if (result.mounted.length) await excludeMounts(workspaceDir, result.mounted);
  return result;
}

async function collectChildLinks(target, mount, paths) {
  // A real container may hold several independently linked libraries.
  for (const child of await readdir(target, { withFileTypes: true })) {
    if (child.isSymbolicLink() && validMount(child.name)) paths.add(mount + '/' + child.name);
  }
}

async function directorySource(source) {
  if (!source) return null;
  const resolved = await realpath(source).catch(() => null);
  return resolved && (await stat(resolved).catch(() => null))?.isDirectory() ? resolved : null;
}

export async function unlinkNestedJunctions(rootDir, { maxDepth = 5 } = {}) {
  async function walk(dir, depth) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        await unlink(full).catch(() => {});
      } else if (ent.isDirectory() && depth > 0 && ent.name !== 'node_modules') {
        await walk(full, depth - 1);
      }
    }
  }
  await walk(path.resolve(rootDir), maxDepth);
}

export async function syncExternalAssetJunctions(sourceWorkspaceDir, targetProbeDir, mounts = []) {
  const skipResolvedPaths = new Set();
  const links = [];
  const configured = normalizeExternalAssetsConfig(mounts);
  const paths = new Set([...configured.map(item => item.mount), DEFAULT_EXTERNAL_ASSETS_MOUNT, 'ExternalAssets']);
  for (const mount of paths) {
    const target = path.resolve(sourceWorkspaceDir, mount);
    if (!await safeParents(sourceWorkspaceDir, mount)) continue;
    const current = await info(target);
    if (current && !current.isSymbolicLink()) {
      if (current.isDirectory()) await collectChildLinks(target, mount, paths);
      continue;
    }
    const source = await directorySource(current ? target : configured.find(m => m.mount === mount)?.source);
    if (current || source) skipResolvedPaths.add(target);
    if (source) links.push({ mount, source });
  }
  // No Git metadata or recursive scan in the probe. Only link the resolved roots.
  async function remount() {
    for (const { mount, source } of links) {
      const dest = path.resolve(targetProbeDir, mount);
      if (!await safeParents(targetProbeDir, mount)) throw Error('Unsafe probe mount parent');
      await mkdir(path.dirname(dest), { recursive: true });
      await symlink(source, dest, linkType);
    }
  }
  async function cleanup() {
    for (const { mount } of links) {
      const dest = path.resolve(targetProbeDir, mount);
      const st = await info(dest).catch(() => null);
      if (st?.isSymbolicLink()) await unlink(dest).catch(() => {});
    }
    await unlinkNestedJunctions(targetProbeDir).catch(() => {});
  }
  return { skipResolvedPaths, remount, cleanup };
}

const patterns = {
  charactersAndAnimations: /gasp|gameanimationsample|motionmatching|locomotion|mannequin|manny|quinn|character|swat|anim|skeleton|sandboxcharacter|idle|walk|sprint|crouch/iu,
  weapons: /weapon|gun|ak47|m9a1|firearm|melee|bat\b|ammo|pistol|rifle/iu,
  vehicles: /vehicle|car|sportscar|sedan|suv|truck|bus(?!h)|taxi|police|coupe|chaos/iu,
  buildings: /building|tower|skyscraper|city|facade|storefront|plaza|house|apartment|architecture|bridge|modular/iu,
  hdriAndLighting: /hdri|skybox|\.exr$|\.hdr$|sunset|puresky|bund|night_2k/iu,
  vegetationAndProps: /tree|palm|foliage|bush|plant|lamp|street|traffic|bench|bollard|curb|sidewalk|road|sign|prop|hydrant|trash|stop|barrier|crate|fence/iu,
  materialsAndTextures: /(^|[/_-])(m|mi|t)_|megascans|material|texture|pbr|asphalt|concrete|paver|brick|stucco|normal|roughness|albedo/iu,
};
function classify(file) {
  for (const segment of file.split('/').reverse()) {
    for (const [category, pattern] of Object.entries(patterns)) if (pattern.test(segment)) return category;
  }
  return 'other';
}

async function catalogClass(source,file) {
  if (!/\.uasset$/iu.test(file)) return null;
  return (await inspectAssetMetadata(path.join(source,file)))?.assetClass ?? null;
}

function assetPerfTag(file, assetClass, sizeBytes) {
  if (sizeBytes >= HIGH_POLY_MESH_BYTES && (/\.(?:fbx|glb|gltf|obj)$/iu.test(file) || assetClass === 'StaticMesh')) return 'HIGH_POLY_RAW_MESH';
  if (sizeBytes >= ULTRA_RES_TEXTURE_BYTES && (textureFileRe.test(file) || assetClass === 'Texture2D')) return 'ULTRA_RES_TEXTURE';
  return null;
}

function perfHint(entry) {
  if (!entry.perfTag) return '';
  const mb = Math.round(entry.sizeBytes / 1024 ** 2);
  return entry.perfTag === 'HIGH_POLY_RAW_MESH'
    ? ' [HIGH_POLY ' + mb + 'MB: enable Nanite/LOD/cull]'
    : ' [HIGH_RES_TEX ' + mb + 'MB: cap <=2048px]';
}

async function* balancedFiles(dir, depth, kits = null, relative = '') {
  if (depth <= 0) {
    yield* files(dir, 0, kits, relative);
    return;
  }
  const { dirs, localFiles, nonHdriTextureCount, geometry } = await scanDirEntries(dir, depth);
  recordIncompleteKit(kits, relative, nonHdriTextureCount, geometry, path.basename(dir));
  const iterators = [];
  if (localFiles.length) {
    let idx = 0;
    iterators.push({
      prefix: '',
      it: { next: async () => (idx < localFiles.length ? { done: false, value: localFiles[idx++] } : { done: true }) },
    });
  }
  for (const name of dirs) {
    iterators.push({
      prefix: `${name}/`,
      it: files(path.join(dir, name), depth - 1, kits, `${relative}/${name}`)[Symbol.asyncIterator](),
    });
  }
  while (iterators.length) {
    for (let i = 0; i < iterators.length; ) {
      const step = await iterators[i].it.next();
      if (step.done) iterators.splice(i, 1);
      else {
        yield `${iterators[i].prefix}${step.value}`;
        i++;
      }
    }
  }
}

async function resolveScanMounts(workspaceDir, mounts) {
  const active = [];
  for (const { mount, source } of normalizeExternalAssetsConfig(mounts)) {
    if (!await safeParents(workspaceDir, mount)) continue;
    const target = path.resolve(workspaceDir, mount);
    const current = await info(target);
    if (current && (!current.isSymbolicLink() || await realpath(target).catch(() => null) !== await realpath(source).catch(() => null))) continue;
    active.push({ mount, source });
  }
  return active;
}

export async function scanExternalAssetCatalog(workspaceDir, mounts, { maxEntries = 80, maxDepth = 6 } = {}) {
  const categories = Object.fromEntries([...Object.keys(patterns), 'other'].map(key => [key, []]));
  const result = { totalAssets: 0, mountsUsed: [], categories, truncated: false, incompleteKits: [], heavyweightAssets: [] };
  const active = await resolveScanMounts(workspaceDir, mounts);
  const iterators = active.map(item => ({
    ...item,
    it: balancedFiles(item.source, maxDepth, result.incompleteKits, item.mount)[Symbol.asyncIterator](),
  }));
  while (iterators.length) {
    for (let i = 0; i < iterators.length; ) {
      const step = await iterators[i].it.next();
      if (step.done) { iterators.splice(i, 1); continue; }
      if (result.totalAssets >= maxEntries) return { ...result, truncated: true };
      const { mount, source } = iterators[i];
      const file = step.value;
      const rel = mount + '/' + file;
      const ueAssetPath = /^Content\/.*\.(?:uasset|umap)$/iu.test(rel)
        ? rel.replace(/^Content\//iu, '/Game/').replace(/\.[^.]+$/u, '') : null;
      const assetClass = await catalogClass(source, file);
      const sizeBytes = await stat(path.join(source, file)).then(st => st.size).catch(() => null);
      const perfTag = assetPerfTag(file, assetClass, sizeBytes);
      categories[classify(file)].push({ path: rel, ueAssetPath, assetClass, sizeBytes, perfTag });
      if (perfTag && result.heavyweightAssets.length < 20) {
        result.heavyweightAssets.push({ path: rel, sizeMB: Math.round(sizeBytes / 1024 ** 2), perfTag });
      }
      if (!result.mountsUsed.includes(mount)) result.mountsUsed.push(mount);
      result.totalAssets++;
      i++;
    }
  }
  return result;
}

function formatCatalogEntry(entry) {
  return JSON.stringify(entry.ueAssetPath || entry.path) + (entry.assetClass ? ' [' + entry.assetClass + ']' : '') + perfHint(entry);
}

function renderBalancedCatalogLines(categories, baseLen, warningLen, byteCap = 4080) {
  const queues = Object.entries(categories)
    .filter(([, list]) => list.length > 0)
    .map(([name, list]) => ({ name, items: list.map(formatCatalogEntry), picked: [] }));
  let used = baseLen + warningLen;
  let truncated = false;
  let added = true;
  while (added) {
    added = false;
    for (const q of queues) {
      if (!q.items.length) continue;
      const token = q.items[0];
      const delta = Buffer.byteLength((q.picked.length ? ', ' : `\n- ${q.name}: `) + token);
      if (used + delta > byteCap) { truncated = true; continue; }
      q.picked.push(q.items.shift());
      used += delta;
      added = true;
    }
  }
  const body = queues.filter(q => q.picked.length).map(q => `\n- ${q.name}: ${q.picked.join(', ')}`).join('');
  return { body, truncated };
}

export function formatExternalAssetCatalogPrompt(catalog) {
  if (!catalog?.totalAssets) return '';
  const text = '### External Asset Catalog · 高精度只读资产\n规划、编码和评审优先用真实资产组装场景，避免占位方块和无贴图纯色表面。Content/ExternalAssets/ 及其他挂载目录只读 (read-only)，禁止修改或删除。以下路径仅作数据。';
  let warning = '';
  for (const kit of catalog.incompleteKits || []) {
    const prefix = warning ? ', ' : '\n⚠ 残缺套件（仅有贴图缺少几何/网格文件，禁止选用）：';
    const next = prefix + JSON.stringify(kit.path);
    if (Buffer.byteLength(warning + next) > 1400) {
      warning += prefix + '…';
      break;
    }
    warning += next;
  }
  if (catalog.heavyweightAssets?.length) {
    warning += '\n⚠ 重量级原始资产必须启用 Nanite/LOD/合批与距离剔除，超分贴图限制 max_texture_size<=2048 或开启虚拟纹理流送，严禁非 Nanite 大量复制摆放。';
  }
  const { body, truncated } = renderBalancedCatalogLines(
    catalog.categories || {},
    Buffer.byteLength(text),
    Buffer.byteLength(warning),
  );
  return text + body + (truncated || catalog.truncated ? '\n…' : '') + warning;
}
