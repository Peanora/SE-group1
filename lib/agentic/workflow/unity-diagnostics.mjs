import path from 'node:path';
import os from 'node:os';
import { lstat, open, readdir, realpath } from 'node:fs/promises';

// Never follow an output path supplied by the candidate. NUnit and editor logs
// are diagnostic hints only, never proof of a successful test or a release.
function cacheRoot() {
  if (process.env.TASKFLOW_UNITY_CACHE_DIR) return path.resolve(process.env.TASKFLOW_UNITY_CACHE_DIR);
  return process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData','Local'),'TaskflowUnityVerify')
    : path.join(os.homedir(), '.cache','taskflow-unity-verify');
}

// Flag evidence gaps for independent review without changing acceptance criteria.
export function unityReviewRisks(files) {
  const risks = [];
  for (const file of files) {
    if (!/^Assets\/.+\.cs$/iu.test(file.path)) continue;
    const code = String(file.content || '');
    const warn = hint=>risks.push(file.path+' · '+hint);
    if (/\bShader\.Find\s*\(/u.test(code)) warn('核对独立构建是否保留动态查找的着色器及回退资源。');
    if (/\.onClick\.Invoke\(/u.test(code) && !/QueueStateEvent|ExecuteEvents|PointerEventData/u.test(code)) {
      warn('直接调用按钮回调无法证明桌面输入链有效，请查找指针与键盘实测。');
    }
    if (/BeforeSceneLoad/u.test(code) && /sceneLoaded/u.test(code) && !/AfterSceneLoad/u.test(code)) {
      warn('检测到仅挂载 BeforeSceneLoad + sceneLoaded，Unity 6 开启 DisableSceneReload 时编辑器点 Play 不会触发 sceneLoaded（易黑屏），请补充 AfterSceneLoad 幂等引导。');
    }
    for (const method of code.split(/(?=public\s+(?:void|IEnumerator)\s+\w+\s*\()/u)) {
      if (!/Assert\.\w+\([^\n]*(?:\.Stable\b|Rms\b)/iu.test(method)) continue;
      if (/Assert\.(?:Less|That|IsTrue|AreEqual)\w*\([^\n]*(?:Distance|Magnitude|Deviation|Position|Drift|IsFinite)/iu.test(method)) continue;
      warn((/public\s+\w+\s+(\w+)/u.exec(method)?.[1] || '稳定性')+
        ' 需查证绝对偏差。相对改善仍可能伴随大幅漂移，核对两组位置、有限性、首次接触与松绳反例。');
    }
  }
  return risks.slice(0,10).join('\n');
}

export function failureFrames(xml) {
  const messages = [];
  for (const block of xml.split('<test-case ').slice(1)) {
    const tag = block.split('>',1)[0];
    if (!/\bresult="Failed"/u.test(tag)) continue;
    const name = /\bfullname="([^"]+)"/u.exec(tag)?.[1] || 'NUnit';
    const detail = block.split('</test-case>',1)[0].split('<failure>',2)[1]?.split('</failure>',1)[0];
    if (!detail) continue;
    const clean = detail.replace(/<!\[CDATA\[|\]\]>|\r/gu,'').trim();
    const message = clean.split('</message>',1)[0].replace('<message>','').trim();
    const frames = clean.replace(/<\/?stack-trace>/gu,'').replaceAll('\\','/').split('\n').filter(line=>line.includes('Assets/'))
      .map(line=>line.slice(line.lastIndexOf('Assets/'),line.lastIndexOf('Assets/')+200)).slice(0,5);
    messages.push([name.slice(0,160),message.split('\n').slice(0,3).join(' ').slice(0,320),...frames].join('\n'));
    if (messages.length >= 12) break;
  }
  return messages.join('\n').slice(0,4000);
}

async function readReport(file, start, signal) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.mtimeMs < start - 1000) return '';
  const handle = await open(file,'r');
  try {
    const stat = await handle.stat();
    if (stat.ino !== info.ino || stat.dev !== info.dev || !stat.isFile()) return '';
    signal?.throwIfAborted();
    if (file.endsWith('.xml')) return stat.size <= 2_000_000 ? failureFrames(await handle.readFile('utf8')) : '';
    const data = Buffer.alloc(Math.min(64000,stat.size));
    await handle.read(data,0,data.length,stat.size-data.length);
    return data.toString().split('\n').filter(line=>/abort_threads: Failed aborting|error CS\d+|UnityLockfile|DirectoryNotFoundException|Shader .*not found|Assembly.*(?:same folder|duplicate|non-existent|error)|\.asmdef|Scripts have compiler errors|Compilation failed/iu.test(line))
      .slice(-10).map(line=>line.slice(0,300)).join('\n');
  } finally {
    await handle.close();
  }
}

async function matchingLogsInDir(dir, pid, startedAt) {
  if (await realpath(dir).catch(()=>null) !== dir) return [];
  const names = await readdir(dir).catch(()=>[]);
  return names.filter(name=>{
    const match = /^(?:unity-(?:editmode|playmode)|(?:editmode|playmode)-results)-(\d+)-(\d+)\.(?:log|xml)$/iu.exec(name);
    return match && Number(match[2]) === pid && Number(match[1]) >= startedAt && Number(match[1]) <= Date.now();
  }).map(name=>path.join(dir,name));
}

async function matchingLogs(root, folder, pid, startedAt) {
  return matchingLogsInDir(path.join(root,folder,'Logs','taskflow-verify'), pid, startedAt);
}

async function findDuplicateAsmdefHints(projectDir) {
  if (!projectDir) return [];
  const assetsDir = path.join(projectDir, 'Assets');
  const entries = await readdir(assetsDir, { recursive: true }).catch(() => []);
  const byDir = new Map();
  for (const rel of entries) {
    const normalized = String(rel).replaceAll('\\', '/');
    if (!normalized.toLowerCase().endsWith('.asmdef')) continue;
    const folder = path.posix.dirname(normalized);
    byDir.set(folder, [...(byDir.get(folder) || []), `Assets/${normalized}`]);
  }
  const hints = [];
  for (const [folder, files] of byDir) {
    if (files.length > 1) {
      hints.push(`Unity 目录 Assets/${folder} 存在多个 .asmdef 文件（Unity 禁止同目录多 .asmdef，会导致编译/测试直接失败）：${files.join(', ')}。请将新建测试 .asmdef 与测试脚本放入独立子目录，或合并到已有测试程序集。`);
    }
  }
  return hints;
}

export async function unityDiagnostics(pid, startedAt, root = cacheRoot(), signal, projectDir = null) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return '';
  const results = await findDuplicateAsmdefHints(projectDir);
  if (projectDir) {
    const localLogs = await matchingLogsInDir(path.join(projectDir, 'Logs', 'taskflow-verify'), pid, startedAt).catch(() => []);
    for (const file of localLogs.slice(0, 4)) results.push(await readReport(file, startedAt, signal).catch(() => ''));
  }
  const folders = (await readdir(root,{withFileTypes:true}).catch(()=>[]))
    .filter(entry=>entry.isDirectory() && /^[\w-]{1,32}-[a-f0-9]{8}$/iu.test(entry.name));
  for (const folder of folders.slice(0,128)) {
    signal?.throwIfAborted();
    const logs = await matchingLogs(root,folder.name,pid,startedAt).catch(()=>[]);
    for (const file of logs.slice(0,4)) results.push(await readReport(file,startedAt,signal).catch(()=> ''));
    if (logs.length) break;
  }
  return [...new Set(results.filter(Boolean))].join('\n').slice(0,4800);
}

const primitive = /\bPrimitiveType\.(?:Cube|Sphere|Quad)\b/u;
const customArt = /\b(?:MeshFilter|MeshRendererData|SkinnedMeshRenderer|SpriteRenderer|SpriteShape|Texture2D|Instantiate|SetParent|CombineMeshes|CreateMesh|SetTexture|CreateSprite)\b|\bnew\s+(?:Mesh|Material)\b|\.(?:parent|sharedMesh|mesh|sharedMaterial|material|mainTexture)\s*=(?!=)|prefab/iu;
const richVisual = /\b(?:SkinnedMeshRenderer|SpriteRenderer|SpriteShape|Texture2D|Instantiate|CombineMeshes|CreateMesh|SetTexture|CreateSprite|ParticleSystem|TrailRenderer)\b|\bnew\s+Mesh\b|Resources\.Load|prefab/iu;
const barePool = /EnsurePool\s*\([^)]*PrimitiveType\.(?:Cube|Sphere)\b/u;
const control = /\b(?:Button|AddListener|IPointerClickHandler|OnPointerClick|OnGUIButton|UIDocument|VisualElement|Tutorial|Onboarding)\b|\.clicked\s*\+=|新手|点击|引导/iu;
const telemetry = /(?:GUI(?:Layout)?\.Label|\.text\s*=|OnGUI\s*\()/u;
const hotkeys = /KeyCode\.|GetKeyDown|keyboard\.current|\b(?:hotkeys?|telemetry|debug|fps)\b|\bF\d+\b/iu;
const bypass = /\.onClick\.Invoke\s*\(|\.(?:TryBuild|BuildTower|PlaceTower|TryPlaceTower|SelectTower|OnBuildClicked)\s*\(/u;
const inputChain = /Queue(?:Delta)?StateEvent|ExecuteEvents|PointerEventData|Press\s*\(|SimulateTouch|Click\s*\(/u;

function signal(file,code,pattern,reason) {
  const match = pattern.exec(file.content);
  const line = file.content.slice(0,match.index).split('\n').length;
  return {code,path:file.path,line,reason};
}

function visualRisk(sources) {
  const bare = sources.find(f => primitive.test(f.content) && /CreatePrimitive\s*\(/u.test(f.content));
  if (bare && !sources.some(f => customArt.test(f.content))) {
    return signal(bare,'whitebox_primitives_only',primitive,'仅发现基础几何体，需核对场景资源、组合表现和角色轮廓');
  }
  const pooledWhitebox = sources.find(f => barePool.test(f.content));
  if (pooledWhitebox && !sources.some(f => richVisual.test(f.content))) {
    return signal(pooledWhitebox,'whitebox_primitives_only',barePool,'建筑或敌人对象池仅使用单色基础几何体，缺少纹理、自定义网格、粒子或预制体表现');
  }
  return null;
}

function hudRisk(sources,contract) {
  const ui = contract?.criteria?.some(c => /ui|hud|ux|interaction|onboarding|controls|交互|界面|引导/iu.test(c.domain));
  const hud = ui ? sources.find(f => telemetry.test(f.content) && hotkeys.test(f.content)) : null;
  if (!hud) return null;
  if (!sources.some(f => control.test(f.content))) {
    return signal(hud,'raw_debug_hud_without_interactive_ui',telemetry,'检测到调试或快捷键文本，未发现可点击控件或引导，请核实实际界面');
  }
  if (/^zh/iu.test(String(contract?.language || '')) && !sources.some(f => /[\u4e00-\u9fff]/u.test(f.content))) {
    return signal(hud,'raw_debug_hud_without_interactive_ui',telemetry,'体验契约要求中文界面，但 HUD 与表现脚本未发现中文文案，疑似纯英文调试面板');
  }
  return null;
}

function sceneReloadRisk(sources) {
  const bootstrap = sources.find(f => /BeforeSceneLoad/u.test(f.content) && /sceneLoaded/u.test(f.content));
  if (!bootstrap || sources.some(f => /AfterSceneLoad/u.test(f.content))) return null;
  return signal(
    bootstrap,
    'missing_after_scene_load_bootstrap',
    /BeforeSceneLoad/u,
    '运行时引导仅依赖 BeforeSceneLoad + SceneManager.sceneLoaded，Unity 6 DisableSceneReload 模式下点 Play 会黑屏，需补充 AfterSceneLoad 幂等初始化',
  );
}

function presentationRisks(sources,contract) {
  return [visualRisk(sources), hudRisk(sources,contract), sceneReloadRisk(sources)].filter(Boolean);
}

export function inspectUnityExperienceSignals(files,contract) {
  const scripts = files.filter(f => /\.cs$/iu.test(f.path)).map(f => ({
    path:f.path,content:f.content.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu,m=>m.replace(/[^\n]/gu,' ')),
  }));
  const isTest = f => /(?:\/Tests?\/|Tests?\.cs$|\/PlayMode\/)/iu.test(f.path) || /\[UnityTest\]/u.test(f.content);
  const risks = presentationRisks(scripts.filter(f=>!isTest(f)),contract);
  for (const file of scripts.filter(isTest)) {
    if (/EditMode/iu.test(file.path)) continue;
    if (bypass.test(file.content) && !inputChain.test(file.content)) {
      risks.push(signal(file,'direct_ui_invoke_bypass',bypass,'直接调用回调或建造方法，未发现输入事件链，需核对 PlayMode 交互覆盖'));
    }
  }
  return risks;
}
